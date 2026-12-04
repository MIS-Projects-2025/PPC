<?php

namespace App\Http\Controllers;

use App\Models\PlacementRecommendation;
use App\Models\Rack;
use App\Models\RackPage;
use App\Services\RackFloorMapService;
use App\Services\RecommendationService;
use Carbon\Carbon;
use Inertia\Inertia;
use Inertia\Response;

class SlotDashboardController extends Controller
{
    // {page} is a rack_pages.key (PL1 / PL6 / RESCON), same as the lot-upstream pages.
    public function index(string $page, RecommendationService $recommendations): Response
    {
        $rackPage = RackPage::where('key', strtoupper($page))->firstOrFail();
        $days     = min(max((int) request('days', 30), 1), 365);

        $inspection = $recommendations->inspect($rackPage->id);

        // Shelf letter => slot ids in slot order (slot 1 = top), same grouping as Rack::shelves.
        $racks = Rack::with('slots')
            ->where('rack_page_id', $rackPage->id)
            ->orderBy('label')
            ->get()
            ->map(fn($rack) => [
                'id'      => $rack->id,
                'label'   => $rack->label,
                'shelves' => $rack->shelves->map(fn($slots) => $slots->pluck('id')->values()->all())->all(),
            ])
            ->values();

        $floorMap = collect(
            app(RackFloorMapService::class)->forPages(RackPage::whereKey($rackPage->id)->get())
        )->first();

        return Inertia::render('SlotDashboard', [
            'rackPage'               => ['id' => $rackPage->id, 'key' => $rackPage->key, 'label' => $rackPage->label],
            'pages'                  => RackPage::orderBy('id')->get(['id', 'key', 'label']),
            'racks'                  => $racks,
            'slots'                  => $inspection['slots'],
            'settings'               => $inspection['settings'],
            'floorMap'               => $floorMap,
            'recommendations'        => $this->recommendationStats($rackPage->id, $days),
            'recommendationsVisible' => $recommendations->isVisible($rackPage->id),
            'days'                   => $days,
        ]);
    }

    /**
     * What the recommendation did on this page, per slot. This is the "what went wrong" feed:
     *  - didnt_fit:    the operator tapped "didn't fit" on a slot we recommended
     *  - contradicted: the operator used this slot although the model said the lot would not fit
     *  - followed:     the recommended slot was the one actually used
     */
    private function recommendationStats(int $pageId, int $days): array
    {
        $rows = PlacementRecommendation::where('rack_page_id', $pageId)
            ->where('created_at', '>=', Carbon::now('UTC')->subDays($days))
            ->orderByDesc('id')
            ->limit(3000)
            ->get();

        $totals = [
            'requests'          => 0,
            'committed'         => 0,
            'followed'          => 0,
            'partial'           => 0,
            'ignored'           => 0,
            'no_recommendation' => 0,
            'didnt_fit'         => 0,
            'contradicted'      => 0,
        ];
        $bySlot = [];

        foreach ($rows as $row) {
            $recIds = array_values(array_unique(array_map('intval', array_column($row->recommended ?? [], 'slot_id'))));
            $actual = array_map('intval', $row->actual_slot_ids ?? []);
            $fit    = $row->didnt_fit_at !== null;

            $totals['requests']++;
            if ($row->committed_at) {
                $totals['committed']++;
            }
            if (!$recIds) {
                $totals['no_recommendation']++;
            }
            if ($row->adherence === 'full') {
                $totals['followed']++;
            } elseif ($row->adherence === 'partial') {
                $totals['partial']++;
            } elseif ($row->adherence === 'none') {
                $totals['ignored']++;
            }
            if ($fit) {
                $totals['didnt_fit']++;
            }
            if ($row->model_contradicted) {
                $totals['contradicted']++;
            }

            foreach ($recIds as $id) {
                $bySlot[$id] ??= $this->emptySlotStats($id);
                $bySlot[$id]['recommended']++;
                if (in_array($id, $actual, true)) {
                    $bySlot[$id]['followed']++;
                }
                if ($fit) {
                    $bySlot[$id]['didnt_fit']++;
                }
                $this->pushRecent($bySlot[$id], $row, 'recommended', $fit, false);
            }

            foreach ($actual as $id) {
                $bySlot[$id] ??= $this->emptySlotStats($id);
                if ($row->model_contradicted) {
                    $bySlot[$id]['contradicted']++;
                }
                if (!in_array($id, $recIds, true)) {
                    $this->pushRecent($bySlot[$id], $row, 'placed', false, (bool) $row->model_contradicted);
                }
            }
        }

        return ['totals' => $totals, 'slots' => array_values($bySlot)];
    }

    private function emptySlotStats(int $id): array
    {
        return ['slot_id' => $id, 'recommended' => 0, 'followed' => 0, 'didnt_fit' => 0, 'contradicted' => 0, 'recent' => []];
    }

    private function pushRecent(array &$stats, $row, string $kind, bool $didntFit, bool $contradicted): void
    {
        if (count($stats['recent']) >= 8) {
            return;
        }

        $stats['recent'][] = [
            'lot'          => $row->lot_code,
            'kind'         => $kind,
            'adherence'    => $row->adherence,
            'didnt_fit'    => $didntFit,
            'contradicted' => $contradicted,
            'at'           => $row->created_at,
        ];
    }
}
