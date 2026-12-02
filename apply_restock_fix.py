#!/usr/bin/env python3
"""
Fix: editing a RELEASED lot and picking slots now re-stocks it (new staging/cycle,
editor recorded as restocker) instead of silently discarding the slots.

Run from the project root:   python3 apply_restock_fix.py

- Every anchor is verified BEFORE anything is written (all-or-nothing).
- Safe to run twice (already-applied edits are skipped).
- CRLF / LF line endings are preserved.
"""
import sys
from pathlib import Path

PATCHES = []

# ---------------------------------------------------------------------------
# 1. LotController::update  -> released lot + slots = re-stock via LotService::receive
# ---------------------------------------------------------------------------
PATCHES.append((
    "app/Http/Controllers/LotController.php",
    [
        (
            # --- A: decide whether this edit is a re-stock
            r"""        // A released lot has no active positions; re-slotting it would create phantom rack occupancy.
        if (Lot::whereKey($id)->toBase()->value('status') === 'released') {
            unset($data['slot_ids']);
        }""",
            r"""        // A released lot has no active positions, so its slots cannot be "moved". Slots picked while
        // editing it mean a RE-STOCK (new staging/cycle, stamped with the editor), done through
        // LotService::receive below. Without slots it is a plain field edit.
        $restock = false;
        if (Lot::whereKey($id)->toBase()->value('status') === 'released') {
            $restock = !empty($data['slot_ids']);

            if (!$restock) {
                unset($data['slot_ids']);
            }
        }""",
        ),
        (
            # --- B: run the edit (+ re-stock) atomically
            r"""            $updated = $this->lotRepo->update($id, $data);""",
            r"""            if ($restock) {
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
            }""",
        ),
    ],
))

# ---------------------------------------------------------------------------
# 2. LotService::receive -> accept an explicit lot row (lot_pk)
# ---------------------------------------------------------------------------
PATCHES.append((
    "app/Services/LotService.php",
    [
        (
            r"""$lot = $this->resolveLot($data['lot_id'], $data['partname']);""",
            r"""// An edit-triggered re-stock names the exact row; a scan resolves it by lot_id + partname.
            $lot = !empty($data['lot_pk'])
                ? Lot::whereKey($data['lot_pk'])->lockForUpdate()->first()
                : $this->resolveLot($data['lot_id'], $data['partname']);""",
        ),
    ],
))

# ---------------------------------------------------------------------------
# 3. useLotActions.jsx -> say "Re-stocked" when the edit re-stocked the lot
# ---------------------------------------------------------------------------
PATCHES.append((
    "resources/js/Hooks/useLotActions.jsx",
    [
        (
            r"""`You edited ${result?.data?.lot_id ?? lotId}`,""",
            r"""result?.data?.restocked
                    ? `Re-stocked ${result?.data?.lot_id ?? lotId}`
                    : `You edited ${result?.data?.lot_id ?? lotId}`,""",
        ),
    ],
))

# ---------------------------------------------------------------------------
# 4. LotsUpstream.jsx -> ScanPanel tells the operator that Save = Re-stock
# ---------------------------------------------------------------------------
PATCHES.append((
    "resources/js/Pages/LotsUpstream.jsx",
    [
        (
            r"""toQty(pendingLotToBeAdded?.qty) !== null;""",
            r"""toQty(pendingLotToBeAdded?.qty) !== null;
    // Editing a released lot and giving it slots re-stocks it (new history entry), it does not just save.
    const willRestock =
        isEditMode &&
        pendingLotToBeAdded?.status === "released" &&
        slotPendingLot.length > 0;""",
        ),
        (
            r"""buttonText={isEditMode ? "Save changes" : "Confirm receive"}""",
            r"""buttonText={willRestock ? "Re-stock" : isEditMode ? "Save changes" : "Confirm receive"}""",
        ),
        (
            r"""loadingMessage={isEditMode ? "Saving..." : "Receiving..."}""",
            r"""loadingMessage={willRestock ? "Re-stocking..." : isEditMode ? "Saving..." : "Receiving..."}""",
        ),
        (
            r"""Scan to {isEditMode ? "save" : "confirm receive"}""",
            r"""Scan to {willRestock ? "re-stock" : isEditMode ? "save" : "confirm receive"}""",
        ),
    ],
))


def main() -> None:
    root = Path.cwd()
    staged = []   # (path, new_text, used_crlf)
    errors = []

    for rel, edits in PATCHES:
        path = root / rel
        if not path.exists():
            errors.append(f"{rel}: file not found (run this from the project root)")
            continue

        raw = path.read_bytes().decode("utf-8")
        crlf = "\r\n" in raw
        text = raw.replace("\r\n", "\n")
        changed = False

        for n, (old, new) in enumerate(edits, 1):
            if new in text:
                print(f"  skip   {rel} [{n}] already applied")
                continue
            count = text.count(old)
            if count != 1:
                errors.append(
                    f"{rel} [{n}]: anchor matched {count} times (expected 1). "
                    "The file has changed since this patch was written."
                )
                continue
            text = text.replace(old, new)
            changed = True
            print(f"  patch  {rel} [{n}]")

        if changed:
            staged.append((path, text, crlf))

    if errors:
        print("\nNothing was written. Problems:")
        for e in errors:
            print("  - " + e)
        sys.exit(1)

    for path, text, crlf in staged:
        out = text.replace("\n", "\r\n") if crlf else text
        path.write_bytes(out.encode("utf-8"))

    print(f"\nDone. {len(staged)} file(s) updated." if staged else "\nNothing to do, already patched.")


if __name__ == "__main__":
    main()
