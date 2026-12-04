<?php

namespace App\Http\Controllers;

use Illuminate\Http\RedirectResponse;
use Inertia\Response;
use Inertia\Inertia;
use App\Repositories\Interfaces\RackSlotRepositoryInterface;
use App\Repositories\Interfaces\RackRepositoryInterface;
use App\Services\RackSlotService;
use Illuminate\Validation\ValidationException;

class RackSlotController extends Controller
{
    public function __construct(
        protected RackSlotRepositoryInterface $repo,
        protected RackRepositoryInterface     $racks,
        protected RackSlotService             $service,
    ) {}

    public function index(int $rackId): Response
    {
        return Inertia::render('RackSlots/Index', [
            'rack'  => $this->racks->findWithSlots($rackId),
            'slots' => $this->repo->byRack($rackId),
        ]);
    }

    public function all()
    {
        return $this->repo->all();
    }

    public function store(int $rackId)
    {
        request()->validate([
            'label' => [
                'required',
                'string',
                'max:10',
                \Illuminate\Validation\Rule::unique('rack_slots', 'label')
                    ->where('rack_id', $rackId)
                    ->whereNull('deleted_at'), // soft-deleted slots must not block re-using their label
            ],
        ]);

        $this->repo->create([
            'rack_id' => $rackId,
            'label'   => strtoupper(request('label')),
        ]);

        return response()->json([
            'status'  => 'success',
            'message' => "Rack updated successfully.",
        ]);
    }

    public function update(int $id)
    {
        request()->validate([
            'label' => [
                'required',
                'string',
                'max:10',
                \Illuminate\Validation\Rule::unique('rack_slots', 'label')
                    ->where('rack_id', $this->repo->find($id)->rack_id)
                    ->whereNull('deleted_at')
                    ->ignore($id),
            ],
        ]);

        $updated = $this->repo->update($id, ['label' => strtoupper(request('label'))]);

        return response()->json([
            'status'  => 'success',
            'message' => "Rack updated successfully.",
            'data'    => $updated,
        ]);
    }

    // PASTE this method INSIDE app/Http/Controllers/RackSlotController.php, and add at the top:

    // PATCH rack-slot/{id}/geometry
    // Slot dimensions and the "tracked" flag the recommendation model reads.
    public function updateGeometry(int $id)
    {
        session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');

        $data = request()->validate([
            'length'  => 'nullable|numeric|min:0|max:100000',
            'height'  => 'nullable|numeric|min:0|max:100000',
            'tracked' => 'required|boolean',
        ]);

        $length  = ($data['length'] ?? null) ?: null; // 0 or blank = unmeasured
        $height  = ($data['height'] ?? null) ?: null;
        $tracked = (bool) $data['tracked'];

        // The model only trusts a slot that is tracked AND has both measurements.
        if ($tracked && (!$length || !$height)) {
            throw ValidationException::withMessages([
                'tracked' => 'A tracked slot needs a length and a height above 0.',
            ]);
        }

        $slot = $this->repo->update($id, [
            'length'  => $length,
            'height'  => $height,
            'tracked' => $tracked,
        ]);

        return response()->json([
            'status'  => 'success',
            'message' => 'Slot updated.',
            'data'    => $slot,
        ]);
    }

    public function destroy(int $id)
    {
        $this->repo->delete($id);
        return response()->json([
            'status'  => 'success',
            'message' => "Rack deleted successfully.",
            'id'      => $id
        ]);
    }

    public function markFull(int $id)
    {
        $by = session('emp_data')['emp_id'] ?? abort(401, 'Session expired. Please log in again.');
        $this->service->markFull($id, $by);
        return response()->json([
            'status'  => 'success',
            'message' => "Rack updated successfully.",
        ]);
    }

    public function clearFull(int $id)
    {
        $this->service->clearFull($id);
        return response()->json([
            'status'  => 'success',
            'message' => "Rack updated successfully.",
        ]);
    }
}
