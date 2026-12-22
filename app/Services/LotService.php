<?php

namespace App\Services;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Validation\ValidationException;
use App\Models\Lot;
use App\Models\LotStaging;
use App\Repositories\Interfaces\LotRepositoryInterface;
use App\Repositories\Interfaces\LotPositionRepositoryInterface;
use App\Repositories\Interfaces\RackSlotRepositoryInterface;
use Carbon\Carbon;
use App\Traits\ExportTrait;
use Illuminate\Support\Facades\Cache;
use Box\Spout\Writer\Common\Creator\Style\StyleBuilder;
use App\Models\LotPosition;
use App\Repositories\LotSourceRepository;
use App\Models\PlacementRecommendation;
use App\Models\BoxDimension;
use App\Support\BoxDetails;

class LotService
{
    use ExportTrait;

    public function __construct(
        protected LotRepositoryInterface         $lots,
        protected LotPositionRepositoryInterface $positions,
        protected RackSlotRepositoryInterface    $slots,
        protected RecommendationService $recommendations,
        protected LotSourceRepository $source
    ) {}

    /**
     * Receive a lot into the WCO room.
     * Creates the lot record and assigns it to one or more rack slots.
     *
     * @param  array  $data  { lot_id, partname, qty, date_code, slot_ids[], received_by }
     * @return array
     */
    public function receive(array $data)
    {
        return DB::transaction(function () use ($data) {
            $now = Carbon::now('UTC');

            // Box facts come from the source tables, never from the client.
            $box = $this->boxFacts($this->source->resolve($data['lot_id']));

            // Same box set (same source group and box_details) already staged: join its slots and boxes.
            $joined = $this->findJoinedSet($box);
            $group  = $joined ? $this->resolveSharedGroup((int) $joined->box_group_id) : null;

            if ($group) {
                $data['slot_ids'] = $group['slot_ids'];

                // The rack can hold this box set with no usable box info (stocked before the source had it).
                // Then the source's answer for the same set beats inheriting "unknown".
                $fromSource = empty($group['box_items']) && !empty($box['box_items']);

                $data['dimension_id'] = $fromSource ? $box['dimension_id'] : $group['dimension_id'];
                $data['box_count']    = $fromSource ? $box['box_count']    : $group['box_count'];
                $data['box_items']    = $fromSource ? $box['box_items']    : $group['box_items'];
            } else {
                $data['dimension_id'] = $box['dimension_id'];
                $data['box_count']    = $box['box_count'];
                $data['box_items']    = $box['box_items'];
            }

            // lots can be placed in multiple slots, in different racks.

            $data['slot_ids'] = array_values(array_unique($data['slot_ids'] ?? []));

            if (empty($data['slot_ids'])) {
                throw ValidationException::withMessages([
                    'slot_ids' => 'At least one slot must be selected.',
                ]);
            }

            $slotModels = \App\Models\RackSlot::withTrashed()
                ->with('rack')
                ->whereIn('id', $data['slot_ids'])
                ->get()
                ->keyBy('id');

            foreach ($data['slot_ids'] as $slotId) {
                $slot = $slotModels->get($slotId);

                if (!$slot) {
                    throw ValidationException::withMessages([
                        'slot_ids' => 'A selected slot no longer exists. Refresh and try again.',
                    ]);
                }

                if ($slot->trashed() || !$slot->rack || $slot->rack->trashed()) {
                    throw ValidationException::withMessages([
                        'slot_ids' => $group
                            ? "Slot {$slot->label} was deleted, but the boxes of this set are still recorded there. Edit the lot that holds them and move it to a live slot first."
                            : "Slot {$slot->label} belongs to a deleted rack.",
                    ]);
                }

                if (!$slot->is_active) {
                    throw ValidationException::withMessages([
                        'slot_ids' => "Slot {$slot->label} is disabled.",
                    ]);
                }

                // A full slot must not block a lot joining boxes that are already there.
                if (!$group && !$slot->isAvailable()) {
                    throw ValidationException::withMessages([
                        'slot_ids' => "Slot {$slot->label} is marked full.",
                    ]);
                }
            }

            $productionLineIds = $slotModels
                ->map(fn($slot) => $slot->rack->production_line_id)
                ->unique();

            if ($productionLineIds->count() > 1) {
                throw ValidationException::withMessages([
                    'slot_ids' => 'All selected slots must belong to the same production line.',
                ]);
            }

            $wasCreated = false;

            $data['partname'] = filled($data['partname'] ?? null) ? trim($data['partname']) : null;

            // An edit-triggered re-stock names the exact row; a scan resolves it by lot_id + partname.
            $lot = !empty($data['lot_pk'])
                ? Lot::whereKey($data['lot_pk'])->lockForUpdate()->first()
                : $this->resolveLot($data['lot_id'], $data['partname']);

            // A blank scan must never wipe a known partname on a re-stock.
            if ($lot && $data['partname'] === null) {
                $data['partname'] = $lot->partname;
            }

            $data['qty'] = $data['qty'] ?? $lot?->qty;

            if ($lot && $lot->status === 'staged') {
                throw ValidationException::withMessages([
                    'lot_id' => 'Lot is already staged.',
                ]);
            }

            if ($lot) {
                $lot->update([
                    'qty'         => $data['qty'],
                    'partname'    => $data['partname'],
                    'status'      => 'staged',
                    'received_by' => $data['received_by'],
                    'received_at' => $now,
                    'released_at' => null,
                    'released_by' => null,
                ]);
            } else {
                $wasCreated = true;
                $lot = $this->lots->create([
                    'lot_id'      => $data['lot_id'],
                    'partname'    => $data['partname'],
                    'qty'         => $data['qty'],
                    'status'      => 'staged',
                    'received_by' => $data['received_by'],
                    'received_at' => $now,
                ]);
            }

            // Shadow mode: evaluate against the state BEFORE this placement. Never throws.
            $shadow = $this->recommendations->shadow(
                $data['slot_ids'],
                $data['box_items'] ?? [],
                $lot->id,
                sharesBoxes: (bool) $group,
            );

            // The exact split is only tracked for single-size sets; mixed sets use the upper bound.
            $slotBoxes = ($group || count($data['box_items'] ?? []) !== 1) ? [] : $this->knownSplit($data['recommendation_id'] ?? null, $data['lot_id'], $data['slot_ids']);

            $staging = $this->lots->createStaging(
                $lot,
                $data['slot_ids'],
                $data['received_by'],
                $now,
                [
                    'dimension_id'    => $data['dimension_id'] ?? null,
                    'box_items'       => $data['box_items'] ?? null,
                    'box_count'       => $data['box_count'] ?? null,
                    'box_group_id'    => $group['id'] ?? null,
                    'box_source'      => $box['box_source'],
                    'source_group_id' => $box['source_group_id'],
                    'box_details'     => $box['box_details'],
                    'slot_boxes'      => $slotBoxes,
                ],
            );

            $this->recommendations->record($staging, $shadow, $group ? null : ($data['recommendation_id'] ?? null));

            return ['lot' => $lot->fresh(['stagings.withdrawer', 'stagings.positions.rackSlot.rack', 'modifiedBy', 'receivedBy']), 'created' => $wasCreated];
        });
    }

    private function boxFacts(array $match): array
    {
        $none = ['box_source' => null, 'source_group_id' => null, 'box_details' => null, 'dimension_id' => null, 'box_count' => null, 'box_items' => null];

        if (($match['status'] ?? null) !== 'found') {
            return $none; // not found or source down: unknown box facts, the slot becomes untracked
        }

        $set = collect($match['sets'])->firstWhere('key', $match['lot_set_key']);

        if (!$set) {
            return $none;
        }

        // All or nothing: one unknown box name makes the whole set untracked.
        $items = collect($set['items'] ?? [])
            ->groupBy(fn($i) => $i['dimension_id'] ?? 'unknown')
            ->map(fn($g) => ['dimension_id' => $g->first()['dimension_id'] ?? null, 'boxes' => (int) $g->sum('boxes')])
            ->values();
        $known = $items->isNotEmpty() && $items->every(fn($i) => $i['dimension_id'] && $i['boxes'] > 0);

        return [
            'box_source'      => $match['source'],
            'source_group_id' => $match['group_id'],
            'box_details'     => $set['original_box_details'], // identity of the set = the original text
            'dimension_id'    => $known && $items->count() === 1 ? (int) $items->first()['dimension_id'] : null,
            'box_count'       => $known ? (int) $items->sum('boxes') : null,
            'box_items'       => $known
                ? $items->map(fn($i) => ['dimension_id' => (int) $i['dimension_id'], 'boxes' => (int) $i['boxes']])->values()->all()
                : null,
        ];
    }

    private function findJoinedSet(array $box): ?LotStaging
    {
        if (!$box['box_source'] || !$box['source_group_id'] || $box['box_details'] === null) {
            return null;
        }

        $key = BoxDetails::key($box['box_details']);

        return LotStaging::whereNull('released_at')
            ->where('box_source', $box['box_source'])
            ->where('source_group_id', $box['source_group_id'])
            ->lockForUpdate()
            ->get()
            ->first(fn($st) => BoxDetails::key($st->box_details) === $key);
    }

    // The exact split is only known when the operator placed the lot where the recommendation said.
    private function knownSplit(?int $recommendationId, string $lotId, array $slotIds): array
    {
        if (!$recommendationId || count($slotIds) < 2) {
            return [];
        }

        $row = PlacementRecommendation::find($recommendationId);

        if (!$row || !$row->recommended || $row->lot_code !== $lotId) {
            return [];
        }

        $rec = collect($row->recommended);
        $a   = $rec->pluck('slot_id')->map(fn($v) => (int) $v)->sort()->values()->all();
        $b   = collect($slotIds)->map(fn($v) => (int) $v)->sort()->values()->all();

        return $a === $b ? $rec->pluck('boxes', 'slot_id')->map(fn($v) => (int) $v)->all() : [];
    }

    // The unique key is lot_id + partname, so match on both. A blank partname falls back to lot_id
    // alone (as before). A lot first stocked without a partname is adopted, not duplicated.
    private function resolveLot(string $lotId, ?string $partname): ?Lot
    {
        $query = Lot::where('lot_id', $lotId)->lockForUpdate();

        if ($partname === null) {
            return $query->orderByRaw("status = 'staged' desc")->orderByDesc('id')->first();
        }

        return (clone $query)->where('partname', $partname)->latest('id')->first()
            ?? $query->whereNull('partname')->latest('id')->first();
    }

    /**
     * Remove a lot from the rack manually (outside normal release flow).
     * Frees all slots the lot occupies. Requires a reason for audit.
     *
     * @param  int     $lotId
     * @param  string  $removedBy
     * @param  string  $reason
     * @return void
     * 
     * @deprecated This method is not used and may be removed in future versions.
     */
    public function remove(int $lotId, string $removedBy, string $reason): void
    {
        DB::transaction(function () use ($lotId, $removedBy, $reason) {
            $lot = $this->lots->find($lotId);

            if ($lot->status === 'released') {
                throw ValidationException::withMessages([
                    'lot' => 'This lot has already been released and cannot be removed.',
                ]);
            }

            // Free all slot positions
            $this->positions->releaseByLot($lotId, $removedBy);

            // Mark lot as cancelled
            $this->lots->update($lotId, ['status' => 'cancelled']);

            // Log the removal — extend this to write to a lot_removal_logs table
            // when that table is added to the schema
            Log::info('Lot manually removed from rack', [
                'lot_id'     => $lot->lot_id,
                'removed_by' => $removedBy,
                'reason'     => $reason,
            ]);
        });
    }

    public function correctBoxInfo(string $lotId, string $setKey, string $details, int $count, string $by): array
    {
        $match = $this->source->resolve($lotId);

        if (($match['status'] ?? null) !== 'found') {
            throw ValidationException::withMessages([
                'lot_id' => 'Lot not found in source. Box info cannot be corrected without a source row.',
            ]);
        }

        $set = collect($match['sets'])->firstWhere('key', $setKey);

        if (!$set) {
            throw ValidationException::withMessages(['set_key' => 'Box set not found for this lot. Refresh and try again.']);
        }

        // $details is one box name (then $count boxes) or a list "[15, 15, 18]".
        $dims  = BoxDimension::all()->keyBy(fn($d) => mb_strtolower(trim($d->name)));
        $items = BoxDetails::items($details, $count, $dims);

        if (!$items || in_array(null, array_column($items, 'dimension_id'), true)) {
            throw ValidationException::withMessages(['box_details' => 'Unknown box size.']);
        }

        $names = [];
        foreach ($items as $i) {
            $canon = $dims->get(mb_strtolower($i['name']))->name;
            for ($n = 0; $n < $i['boxes']; $n++) {
                $names[] = $canon;
            }
        }

        $total     = count($names);
        $canonical = '[' . implode(', ', $names) . ']';
        $facts     = [
            'dimension_id' => count($items) === 1 ? (int) $items[0]['dimension_id'] : null,
            'box_count'    => $total,
            'box_items'    => array_map(fn($i) => ['dimension_id' => (int) $i['dimension_id'], 'boxes' => (int) $i['boxes']], $items),
        ];

        return DB::transaction(function () use ($match, $set, $setKey, $lotId, $canonical, $total, $facts, $by) {
            $this->source->saveOverride(
                $match['source'],
                $match['group_key'],
                $setKey,
                $set['original_box_details'],
                $set['original_no_of_box'],
                $canonical,
                $total,
                $by,
            );

            $stagings = $this->stagingsOfSet($match, $setKey, $lotId);

            foreach ($stagings as $st) {
                $st->update($facts + [
                    'box_source'      => $st->box_source ?? $match['source'],
                    'source_group_id' => $st->box_source ? $st->source_group_id : $match['group_id'],
                    'box_details'     => $st->box_details ?? $set['original_box_details'],
                ]);

                // A known split is replaced by the upper bound (the full count per slot): safe, never over-fills.
                LotPosition::where('lot_staging_id', $st->id)->whereNull('released_at')->update(['box_count' => $total]);
            }

            return ['staging_updated' => $stagings->count()];
        });
    }

    // Active stagings of one box set: by source group, plus this lot's own staging when it was stocked unmatched.
    private function stagingsOfSet(array $match, string $setKey, string $lotId)
    {
        $byGroup = $match['group_id']
            ? LotStaging::whereNull('released_at')
            ->where('box_source', $match['source'])
            ->where('source_group_id', $match['group_id'])
            ->lockForUpdate()->get()
            ->filter(fn($s) => BoxDetails::key($s->box_details) === $setKey)
            : collect();

        $byLot = $setKey === $match['lot_set_key']
            ? LotStaging::whereNull('released_at')->where(fn($q) => $q->whereNull('box_source')->orWhereNull('source_group_id'))
            ->whereHas('lot', fn($q) => $q->where('lot_id', $lotId))
            ->lockForUpdate()->get()
            : collect();

        return $byGroup->concat($byLot)->unique('id')->values();
    }

    public function recheckLot(string $lotId): array
    {
        $result = $this->recheckStagings($lotId);

        // The caller needs the fresh rows to update the list and an open edit form without waiting for a reload.
        $result['lots'] = Lot::with(['stagings.withdrawer', 'stagings.positions.rackSlot.rack', 'modifiedBy', 'receivedBy'])
            ->where('lot_id', $lotId)
            ->get();

        return $result;
    }

    private function recheckStagings(string $lotId): array
    {
        return DB::transaction(function () use ($lotId) {
            $stagings = LotStaging::whereNull('released_at')
                ->whereHas('lot', fn($q) => $q->where('lot_id', $lotId))
                ->lockForUpdate()->get()
                ->filter(fn($st) => empty($st->boxItems()))
                ->values();

            if ($stagings->isEmpty()) {
                return ['updated' => false, 'message' => 'Box info is already known for this lot.'];
            }

            $box = $this->boxFacts($this->source->resolve($lotId));

            if (!$box['box_items']) {
                return ['updated' => false, 'message' => ($box['box_details']
                    ? "Source has \"{$box['box_details']}\", but it is not a known box size (or its count is missing). Use Correct in the Source match panel."
                    : 'Source still has no usable box info for this lot.')];
            }

            foreach ($stagings as $st) {
                $st->update([
                    'dimension_id'    => $box['dimension_id'],
                    'box_count'       => $box['box_count'],
                    'box_items'       => $box['box_items'],
                    'box_source'      => $box['box_source'],
                    'source_group_id' => $box['source_group_id'],
                    'box_details'     => $box['box_details'],
                ]);

                LotPosition::where('lot_staging_id', $st->id)->whereNull('released_at')->update(['box_count' => $box['box_count']]);
            }

            return ['updated' => true, 'message' => null];
        });
    }

    /**
     * Release a lot to the MH (normal flow through loading plan).
     * Frees all slots and flips status to released.
     *
     * @param  string  $lotId
     * @param  string  $releasedBy
     * @return Lot
     */
    public function release(string $lotId, string $withdrawerId, string $releasedBy, ?string $partname = null, ?string $machineNum = null): Lot
    {
        $lock = Cache::lock("releasing_lot_{$lotId}", 10);

        if (!$lock->get()) {
            throw ValidationException::withMessages([
                'lot' => 'Release already in progress for this lot.',
            ]);
        }
        try {
            return DB::transaction(function () use ($lotId, $withdrawerId, $releasedBy, $partname, $machineNum) {
                $now = Carbon::now('UTC');
                $lot = $this->lots->findLastStaged($lotId, $partname);

                if (!$lot) {
                    throw ValidationException::withMessages([
                        'lot' => $this->releasedTogetherNote($lotId, $now)
                            ?? 'No staged lot found for this scan. It may have already been released.',
                    ]);
                }

                if ($lot->status !== 'staged') {
                    throw ValidationException::withMessages([
                        'lot' => "Lot is not in staged status (current: {$lot->status}).",
                    ]);
                }

                $rackSlotIds = $lot->activePositions->pluck('rack_slot_id')->filter()->all();

                $staging = LotStaging::where('lot_id', $lot->id)
                    ->whereNull('released_at')
                    ->latest('staged_at')
                    ->lockForUpdate()
                    ->first();

                if (!$staging) {
                    throw ValidationException::withMessages([
                        'lot' => 'No active staging record found for this lot.',
                    ]);
                }

                // Boxes shared by several lots leave the rack together: release the whole group with the same
                // withdrawer, in this one transaction.
                // FUTURE: a "release only this lot" option would skip this block. If it is ever added, it
                // needs an "unlink from group" action too, or the remaining lots are left staged in a slot
                // whose boxes are gone.
                // The whole external group leaves together (every box set of it that is staged).
                // Stagings from before the source fields existed fall back to the old box_group_id rule.
                $siblings = $staging->box_source && $staging->source_group_id
                    ? LotStaging::where('box_source', $staging->box_source)
                    ->where('source_group_id', $staging->source_group_id)
                    ->where('id', '!=', $staging->id)
                    ->whereNull('released_at')
                    ->lockForUpdate()
                    ->get()
                    : ($staging->box_group_id
                        ? LotStaging::where('box_group_id', $staging->box_group_id)
                        ->where('id', '!=', $staging->id)
                        ->whereNull('released_at')
                        ->lockForUpdate()
                        ->get()
                        : collect());

                if ($siblings->isNotEmpty()) {
                    // Their slots must be known before their positions are released below.
                    $rackSlotIds = array_values(array_unique(array_merge(
                        $rackSlotIds,
                        LotPosition::whereIn('lot_staging_id', $siblings->pluck('id'))
                            ->whereNull('released_at')
                            ->pluck('rack_slot_id')
                            ->all(),
                    )));
                }

                foreach ($siblings as $sibling) {
                    $sibling->update([
                        'released_at'   => $now,
                        'released_by'   => $releasedBy,
                        'withdrawer_id' => $withdrawerId,
                        'machine_num' => $machineNum,
                    ]);

                    $this->positions->releaseByLot($sibling->lot_id, $releasedBy);
                    $this->lots->update($sibling->lot_id, [
                        'status'      => 'released',
                        'released_by' => $releasedBy,
                        'released_at' => $now,
                    ]);
                }

                $staging->update([
                    'released_at' => $now,
                    'released_by' => $releasedBy,
                    'withdrawer_id' => $withdrawerId,
                    'machine_num' => $machineNum,
                ]);

                $this->positions->releaseByLot($lot->id, $releasedBy);
                $updated = $this->lots->update($lot->id, [
                    'status'      => 'released',
                    'released_by' => $releasedBy,
                    'released_at' => $now,
                ])->fresh(['activePositions']);

                // Own positions are already released above, so what is left belongs to other lots.
                $stillOccupied = LotPosition::whereIn('rack_slot_id', $rackSlotIds)
                    ->whereNull('released_at')
                    ->pluck('rack_slot_id')
                    ->all();

                $toClear = array_values(array_diff($rackSlotIds, $stillOccupied));

                if (!empty($toClear)) {
                    $this->slots->clearManyFull($toClear);
                }

                $fresh = ['stagings.withdrawer', 'stagings.positions.rackSlot.rack', 'modifiedBy', 'receivedBy'];

                $result = $updated->fresh($fresh);

                // The other lots released with it, so the frontend can update their rows.
                $result->setAttribute(
                    'also_released',
                    $siblings->isEmpty()
                        ? collect()
                        : Lot::with($fresh)->whereIn('id', $siblings->pluck('lot_id'))->get(),
                );

                return $result;
            });
        } finally {
            $lock->release();
        }
    }

    // The chosen group must still have lots in the rack. Location and box facts come from it.
    private function resolveSharedGroup(int $groupId): array
    {
        $positions = LotPosition::whereNull('released_at')
            ->whereHas('staging', fn($q) => $q->where('box_group_id', $groupId))
            ->get(['rack_slot_id', 'lot_staging_id']);

        if ($positions->isEmpty()) {
            throw ValidationException::withMessages([
                'box_group_id' => 'Those boxes are no longer in the rack. Stock this lot normally.',
            ]);
        }

        $facts = LotStaging::whereIn('id', $positions->pluck('lot_staging_id'))
            ->orderByDesc('box_count') // a staging with unknown box facts sorts last
            ->first(['dimension_id', 'box_count', 'box_items']);

        return [
            'id'           => $groupId,
            'slot_ids'     => $positions->pluck('rack_slot_id')->unique()->values()->all(),
            'dimension_id' => $facts?->dimension_id,
            'box_count'    => $facts?->box_count,
            'box_items'    => $facts?->boxItems() ?: null,
        ];
    }

    // A scan of a lot that was just released together with others (e.g. LOT-B scanned after LOT-A
    // released both) gets a clear message instead of the generic "not found".
    // "Together" = the same external group (box_source + source_group_id) released in the same release.
    // Stagings from before the source fields existed fall back to the old box_group_id rule.
    private function releasedTogetherNote(string $lotId, Carbon $now): ?string
    {
        $recent = LotStaging::join('lots', 'lots.id', '=', 'lot_stagings.lot_id')
            ->where('lots.lot_id', $lotId)
            ->whereNotNull('lot_stagings.box_group_id')
            ->where('lot_stagings.released_at', '>=', $now->copy()->subMinutes(10))
            ->orderByDesc('lot_stagings.released_at')
            ->first([
                'lot_stagings.id',
                'lot_stagings.box_group_id',
                'lot_stagings.box_source',
                'lot_stagings.source_group_id',
                'lot_stagings.released_at',
            ]);

        if (!$recent) {
            return null;
        }

        $othersQuery = LotStaging::join('lots', 'lots.id', '=', 'lot_stagings.lot_id')
            ->where('lot_stagings.id', '!=', $recent->id)
            ->where('lots.lot_id', '!=', $lotId)
            // release() stamps the scanned lot and every sibling with the same $now. Without this, an older
            // released cycle of another lot in the same external group would be listed as "released together".
            ->where('lot_stagings.released_at', $recent->released_at);

        if ($recent->box_source && $recent->source_group_id) {
            $othersQuery
                ->where('lot_stagings.box_source', $recent->box_source)
                ->where('lot_stagings.source_group_id', $recent->source_group_id);
        } else {
            $othersQuery->where('lot_stagings.box_group_id', $recent->box_group_id);
        }

        $others = $othersQuery
            ->pluck('lots.lot_id')
            ->unique()
            ->values()
            ->all();

        return $others
            ? "{$lotId} was already released together with " . implode(', ', $others) . '.'
            : null;
    }

    public function downloadFilteredExport(array $filters, $rackPageId)
    {
        $sheets = [
            'LOTS' => function () use ($filters, $rackPageId) {
                return $this->lots->buildLotQuery($filters, null)
                    ->whereHas('stagings.positions', fn($q) => $q->where('rack_page_id', $rackPageId))
                    ->with([
                        'positions' => fn($q) => $q
                            ->where('rack_page_id', $rackPageId)
                            ->with(['staging', 'rackSlot.rack.productionLine'])
                            ->orderBy('assigned_at'),
                    ])
                    ->get()
                    ->sortBy(fn($lot) => strtolower($lot->lot_id))
                    ->flatMap(function ($lot) {
                        return $lot->positions
                            ->groupBy(fn($pos) => $pos->staging?->cycle ?? '?')
                            ->map(function ($cyclePositions, $cycle) use ($lot) {
                                $first   = $cyclePositions->first();
                                $staging = $first->staging;

                                $slots = $cyclePositions
                                    ->map(fn($p) => ($p->rackSlot?->rack?->label ?? '—') . '/' . ($p->rackSlot?->label ?? '—'))
                                    ->join(', ');

                                $assignedAt = Carbon::createFromFormat('Y-m-d H:i:s', $first->getRawOriginal('assigned_at'), 'UTC')
                                    ->setTimezone('Asia/Manila')
                                    ->toDateTimeString();

                                $rawReleased = $first->getRawOriginal('released_at');
                                $releasedAt  = $rawReleased
                                    ? Carbon::createFromFormat('Y-m-d H:i:s', $rawReleased, 'UTC')
                                    ->setTimezone('Asia/Manila')
                                    ->toDateTimeString()
                                    : null;

                                $isFullyReleased     = $cyclePositions->every(fn($p) => $p->getRawOriginal('released_at'));
                                $isPartiallyReleased = !$isFullyReleased && $cyclePositions->some(fn($p) => $p->getRawOriginal('released_at'));

                                return [
                                    'Lot ID'      => $lot->lot_id,
                                    'Cycle'       => $cycle,
                                    'Part Name'   => $staging?->partname ?? $lot->partname,
                                    'Quantity'    => $staging?->qty ?? $lot->qty,
                                    'Line'        => $first->rackSlot?->rack?->productionLine?->name,
                                    'Slots'       => $slots,
                                    'Received At' => $assignedAt,
                                    'Received By' => $first->assigned_by,
                                    'Released At' => $releasedAt,
                                    'Released By' => $first->released_by,
                                    'Machine' => $staging?->machine_num,
                                    'Status'      => $isFullyReleased ? 'Released' : ($isPartiallyReleased ? 'Partial' : 'Staged'),
                                ];
                            })
                            ->values();
                    })
                    ->values();
            },
        ];

        return $this->downloadRawXlsx(
            $sheets,
            'lots_' . now()->format('Y-m-d'),
            function (array $row) {
                return match ($row['Status'] ?? null) {
                    'Released' => (new StyleBuilder())
                        ->setShouldWrapText(false)
                        ->setBackgroundColor('D8F0D8')
                        ->setFontColor('1E6B1E')
                        ->build(),
                    'Staged' => (new StyleBuilder())
                        ->setShouldWrapText(false)
                        ->setBackgroundColor('FFF3CD')
                        ->setFontColor('856404')
                        ->build(),
                    'Partial' => (new StyleBuilder())
                        ->setShouldWrapText(false)
                        ->setBackgroundColor('FFE0B2')
                        ->setFontColor('7B3F00')
                        ->build(),
                    default => null,
                };
            }
        );
    }
}
