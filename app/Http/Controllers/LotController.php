<?php

namespace App\Http\Controllers;

use App\Models\Lot;
use App\Models\ProductionLine;
use App\Models\RackPage;
use Inertia\Inertia;
use Inertia\Response;
use App\Services\LotService;
use App\Repositories\Interfaces\LotRepositoryInterface;
use App\Repositories\Interfaces\RackRepositoryInterface;
use App\Repositories\Interfaces\RackSlotRepositoryInterface;
use App\Repositories\Interfaces\LotPositionRepositoryInterface;
use App\Repositories\Interfaces\LotRunRepositoryInterface;
use Illuminate\Support\Facades\Log;
use App\Models\BoxDimension;
use App\Models\PlacementRecommendation;
use App\Services\RecommendationService;
use Carbon\Carbon;
use Illuminate\Support\Facades\Validator;
use App\Services\RackFloorMapService;
use App\Repositories\LotSourceRepository;
use App\Models\QdnMachine;
use Illuminate\Support\Facades\Cache;

class LotController extends Controller
{
    public function __construct(
        protected LotService              $lotService,
        protected LotRepositoryInterface  $lotRepo,
        protected LotPositionRepositoryInterface  $lotPositionRepo,
        protected RackRepositoryInterface $rackRepo,
        protected RackSlotRepositoryInterface $rackSlotRepo,
        protected LotRunRepositoryInterface $lotRunRepo,
    ) {}

    public function receive(): Response
    {
        return Inertia::render('Lots/Receive', [
            'todayLots' => $this->lotRepo->today(),
            'racks'     => $this->rackRepo->all(),
        ]);
    }

    public function machines()
    {
        try {
            // A thrown query is not cached, so the next request retries.
            $machines = Cache::remember('qdn_machine_nums', 600, fn() => QdnMachine::active()
                ->pluck('machine_num')
                ->map(fn($v) => trim((string) $v))
                ->filter()
                ->unique()
                ->sort(SORT_NATURAL | SORT_FLAG_CASE)
                ->values()
                ->all());
        } catch (\Throwable $e) {
            Log::warning('Machine list unavailable', ['error' => $e->getMessage()]);
            $machines = [];
        }

        return response()->json(['data' => $machines]);
    }

    public function all()
    {
        return $this->lotRepo->all();
    }

    // {productionLine} route segment now resolves a rack_pages.key
    // (PL1 / PL6 / RESCON), not a production_lines.name. Kept the param name
    // to avoid touching the route file / frontend links.
    public function index(string $productionLine, RecommendationService $recommendations): Response
    {
        $page = RackPage::where('key', strtoupper($productionLine))
            ->firstOrFail();

        $filters = request()->only([
            'status',
            'search',
            'date',
            'received_date_from',
            'received_date_to',
            'released_date_from',
            'released_date_to',
            'aging',
            'unslotted',
            'per_page',
            'sort',
            'restocked',
        ]);

        $todayStart = now('Asia/Manila')->startOfDay()->utc();
        $todayEnd   = now('Asia/Manila')->endOfDay()->utc();

        return Inertia::render('LotsUpstream', [
            'lots' => Inertia::always(function () use ($filters, $page) {
                $lots = $this->lotRepo->paginate($filters, $page->id);

                // Separate data source (different DB schema, may be
                // unavailable) — attach AFTER pagination, never inside the
                // main lots query, so a failure here can't affect $lots.
                $this->healBoxInfo($lots->items());

                $lotIds = collect($lots->items())->pluck('lot_id')->all();
                $runs   = $this->lotRunRepo->latestForLots($lotIds);

                foreach ($lots->items() as $lot) {
                    $lot->setAttribute(
                        'latest_run',
                        $runs->get(\Illuminate\Support\Str::lower($lot->lot_id))
                    );
                }

                return $lots;
            }),
            'racks' => fn() => $this->rackRepo->getAllByRackPage($page->id),
            'occupancy' => fn() => $this->lotPositionRepo->getOccupancyByRackPage($page->id),
            'filters' => $filters,
            'dimensions' => fn() => BoxDimension::orderBy('length')->orderBy('height')->get(),
            'productionLine' => $page->key,
            'productionLineId' => $page->id,
            'recommendationsVisible' => fn() => $recommendations->isVisible($page->id),
            'untrackedSlots' => fn() => $recommendations->isVisible($page->id)
                ? $recommendations->untrackedSummary($page->id)
                : null,
            'totalEntries' => fn() => Lot::whereHas(
                'positions',
                fn($q) => $q->where('rack_page_id', $page->id)
            )->count(),
            'totalReleased' => fn() => Lot::whereHas(
                'stagings',
                fn($q) => $q
                    ->whereBetween('released_at', [$todayStart, $todayEnd])
                    ->whereHas('positions', fn($p) => $p->where('rack_page_id', $page->id))
            )->count(),
            'totalReceived' => fn() => Lot::whereHas('positions', fn($q) => $q->where('rack_page_id', $page->id))
                ->whereBetween('received_at', [$todayStart, $todayEnd])
                ->count(),
            'floorMaps' => fn() => app(RackFloorMapService::class)->forPages(RackPage::orderBy('id')->get()),
        ]);
    }

    // Lots stocked before the source had their box info (or while it was unreachable) would keep "no box info"
    // forever. Retry the few visible ones on each page load, at most once per 5 minutes per lot. Never throws.
    private function healBoxInfo(array $lots): void
    {
        $tried = 0;

        foreach ($lots as $lot) {
            if ($tried >= 10) {
                break;
            }

            if ($lot->status !== 'staged') {
                continue;
            }

            $last = $lot->stagings->last();

            if (!$last || !empty($last->boxItems())) {
                continue;
            }

            if (!\Illuminate\Support\Facades\Cache::add("box_heal:{$lot->id}", 1, 300)) {
                continue;
            }

            $tried++;

            try {
                $result = $this->lotService->recheckLot($lot->lot_id);

                if (!empty($result['updated'])) {
                    $lot->unsetRelation('stagings')->load([
                        'stagings' => fn($q) => $q->with('withdrawer')->orderBy('cycle'),
                        'stagings.positions.rackSlot.rack.productionLine',
                        'stagings.positions.rackSlot.rack.rackPage',
                    ]);
                }
            } catch (\Throwable $e) {
                Log::warning('Box info heal failed', ['lot' => $lot->lot_id, 'error' => $e->getMessage()]);
            }
        }
    }

    // GET /lots/aging
    // Supervisor/WCO view of all lots past the 3-day threshold
    public function aging(): Response
    {
        return Inertia::render('Lots/Aging', [
            'lots' => $this->lotRepo->aging(),
        ]);
    }

    // POST lot-upstream/recommendation/{id}/didnt-fit
    // The optional tap: the recommended slot was physically full. Slot IDs come from `recommended`.
    public function didntFit(int $id)
    {
        PlacementRecommendation::whereKey($id)
            ->whereNull('didnt_fit_at')
            ->update(['didnt_fit_at' => Carbon::now('UTC')]);

        return response()->json(['status' => 'success']);
    }

    // POST /lots
    // Called when WCO confirms a scan + slot assignment
    public function store()
    {
        $data = request()->validate([
            'lot_id'    => 'required|string|max:50',
            'partname' => 'nullable|string|max:255',
            'qty'       => 'required|integer|min:1|max:9999999',
            'slot_ids'  => 'sometimes|array|min:0',
            'slot_ids.*' => ['sometimes', 'integer', \Illuminate\Validation\Rule::exists('rack_slots', 'id')->whereNull('deleted_at')],
            'recommendation_id' => 'nullable|integer',
        ]);

        $data['received_by'] = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        try {
            $result = $this->lotService->receive($data);
        } catch (\Illuminate\Database\QueryException $e) {
            // 1062 = duplicate key: two terminals received the same lot at the same instant
            if (($e->errorInfo[1] ?? null) === 1062) {
                throw \Illuminate\Validation\ValidationException::withMessages([
                    'lot_id' => 'This lot was just received on another terminal. Refresh and check the list.',
                ]);
            }

            throw $e;
        }

        return response()->json([
            'status'  => 'success',
            'message' => "Lot {$data['lot_id']} received successfully.",
            'data'    => $result,
        ]);
    }

    // POST lot-upstream/match
    // Read-only source match + recommendation in one round trip. Fail-open like recommend().
    public function match(LotSourceRepository $source, RecommendationService $recommendations)
    {
        $v = Validator::make(request()->all(), [
            'lot_id'       => 'required|string|max:50',
            'partname'     => 'nullable|string|max:255',
            'qty'          => 'nullable|integer|min:1|max:9999999',
            'rack_page_id' => 'required|integer|exists:rack_pages,id',
            'recommend' => 'sometimes|boolean',
        ]);

        if ($v->fails()) {
            return response()->json([
                'match' => ['status' => 'error'],
                'warnings' => [],
                'recommendation' => null
            ]);
        }

        $in    = $v->validated();
        $match = $source->resolve($in['lot_id']);

        return response()->json([
            'match'          => $match,
            'warnings'       => $source->warnings($match, $in['partname'] ?? null, $in['qty'] ?? null),
            'recommendation' => ($in['recommend'] ?? true)
                ? $recommendations->forRequest($in + ['match' => $match])
                : null,
        ]);
    }

    // POST lot-upstream/box-override
    public function boxOverride()
    {
        $by = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $data = request()->validate([
            'lot_id'      => 'required|string|max:50',
            'set_key'     => 'present|nullable|string|max:500', // '' arrives as null for a set with no box name
            'box_details' => ['required', 'string', 'max:2000', function ($attr, $value, $fail) {
                // one box name, or a list "[15, 15, 18]"
                $dims  = BoxDimension::all()->keyBy(fn($d) => mb_strtolower(trim($d->name)));
                $items = \App\Support\BoxDetails::items($value, 1, $dims);

                if (!$items || in_array(null, array_column($items, 'dimension_id'), true)) {
                    $fail('Unknown box size.');
                }
            }],
            'no_of_box'   => 'required|integer|min:1|max:999',
        ]);

        return response()->json([
            'status'  => 'success',
            'message' => 'Box info corrected.',
            'data'    => $this->lotService->correctBoxInfo($data['lot_id'], (string) ($data['set_key'] ?? ''), $data['box_details'], (int) $data['no_of_box'], $by),
        ]);
    }

    // POST lot-upstream/recheck
    public function recheck()
    {
        session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $data = request()->validate(['lot_id' => 'required|string|max:50']);

        return response()->json([
            'status' => 'success',
            'data'   => $this->lotService->recheckLot($data['lot_id']),
        ]);
    }

    // POST /lots/{id}/remove
    // Manual removal from rack — outside normal release flow
    // deprecated, not used
    public function remove(int $id)
    {
        request()->validate([
            'reason' => 'required|string|max:500',
        ]);

        $removedBy = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $this->lotService->remove($id, $removedBy, request('reason'));

        return response()->json([
            'status'  => 'success',
            'message' => 'Lot removed from rack.'
        ]);
    }

    public function release()
    {
        $releasedBy = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $data = request()->validate([
            'lot_id'    => 'required|string|max:50',
            'partname' => 'nullable|string|max:255',
            'withdrawer_id' => [
                'required',
                'string',
                'max:50',
                // a typo'd badge number would otherwise be written to the audit trail permanently
                // the masterlist isn't reliable enough, I can't enforce it as a hard rule. so commented out.
                // fn($attribute, $value, $fail) => \App\Models\Employee::where('EMPLOYID', $value)->exists()
                //     || $fail('Unknown employee ID. Re-scan the badge.'),
            ],
            'machine_num' => 'required|string|max:50',
        ]);

        $releasedLot = $this->lotService->release($data['lot_id'], $data['withdrawer_id'] ?? "", $releasedBy, $data['partname'] ?? null, $data['machine_num']);

        return response()->json([
            'status'  => 'success',
            'message' => 'Lot released to MH.',
            'data'    => $releasedLot

        ]);
    }

    public function update(int $id)
    {
        $userId = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $data = request()->validate([
            'lot_id'    => 'sometimes|string|max:50', // i can't assume lot_id is unique, so allow it to be updated
            'partname' => 'sometimes|string|max:255',
            'qty'       => 'sometimes|required|integer|min:1|max:9999999',
            'status'    => 'sometimes|string|in:staged,removed,released',
            'slot_ids'  => 'sometimes|array|min:0',
            'slot_ids.*' => ['sometimes', 'integer', \Illuminate\Validation\Rule::exists('rack_slots', 'id')->whereNull('deleted_at')],
        ]);

        // status is owned by receive/release/remove, never by a generic edit
        unset($data['status']);

        // A released lot has no active positions, so its slots cannot be "moved". Slots picked while
        // editing it mean a RE-STOCK (new staging/cycle, stamped with the editor), done through
        // LotService::receive below. Without slots it is a plain field edit.
        $restock = false;
        if (Lot::whereKey($id)->toBase()->value('status') === 'released') {
            $restock = !empty($data['slot_ids']);

            if (!$restock) {
                unset($data['slot_ids']);
            }
        }

        if (array_key_exists('slot_ids', $data) && empty($data['slot_ids'])) {
            throw \Illuminate\Validation\ValidationException::withMessages([
                'slot_ids' => 'A staged lot must keep at least one slot.',
            ]);
        }

        $data['modified_by'] = $userId;

        try {
            if ($restock) {
                // Field edits and the re-stock commit together or not at all.
                $slotIds = $data['slot_ids'];
                unset($data['slot_ids']);

                $updated = \Illuminate\Support\Facades\DB::transaction(function () use ($id, $data, $slotIds, $userId) {
                    $lot = $this->lotRepo->update($id, $data);

                    $result = $this->lotService->receive([
                        'lot_id'      => $lot->lot_id,
                        'lot_pk'      => $lot->id, // re-stock THIS row, not whichever lot shares the lot_id
                        'partname'    => $lot->partname,
                        'qty'         => $lot->qty,
                        'slot_ids'    => $slotIds,
                        'received_by' => $userId,  // the editor becomes the restocker in the history
                    ]);

                    return $result['lot']->setAttribute('restocked', true);
                });
            } else {
                $updated = $this->lotRepo->update($id, $data);
            }
        } catch (\Illuminate\Database\QueryException $e) {
            if (($e->errorInfo[1] ?? null) === 1062) {
                throw \Illuminate\Validation\ValidationException::withMessages([
                    'lot_id' => 'Another staged lot already has this lot ID and part name.',
                ]);
            }

            throw $e;
        }

        return response()->json([
            'status' => 'success',
            'message' => 'Lot updated successfully',
            'data' => $updated,
        ]);
    }

    public function download(string $productionLine)
    {
        $page = RackPage::where('key', strtoupper($productionLine))
            ->firstOrFail();

        $filters = request()->only([
            'status',
            'search',
            'date',
            'received_date_from',
            'received_date_to',
            'released_date_from',
            'released_date_to',
            'aging',
            'unslotted',
            'per_page',
            'sort',
            'restocked',
        ]);

        return $this->lotService->downloadFilteredExport(
            $filters,
            $page->id,
        );
    }
}
