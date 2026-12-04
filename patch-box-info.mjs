#!/usr/bin/env node
// Run from the Laravel project root (the folder that has "app" and "resources"):
//
//     node patch-box-info.mjs          apply
//     node patch-box-info.mjs --dry    only check that every anchor is found
//
// All edits are computed in memory first. If one anchor is not found, NOTHING is written.
// Running it twice is safe (already-applied edits are skipped). Line endings (CRLF/LF) are kept.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DRY = process.argv.includes("--dry");
const ROOT = process.cwd();

// ---------- payload (code snippets) lives at the bottom of this file ----------
const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").replace(/\r\n/g, "\n");
const block = self.match(/\/\*__PAYLOAD__\n([\s\S]*?)\n__END_PAYLOAD__\*\//);
if (!block) {
    console.error("Payload block not found. Was the end of this file cut off?");
    process.exit(1);
}
const P = {};
for (const part of block[1].split(/^@@ /m).slice(1)) {
    const nl = part.indexOf("\n");
    P[part.slice(0, nl).trim()] = part.slice(nl + 1).replace(/\n+$/, "");
}

// ---------- tiny patch engine ----------
const cache = new Map();
const log = [];
const problems = [];

function read(rel) {
    if (!cache.has(rel)) {
        const p = path.join(ROOT, rel);
        if (!fs.existsSync(p)) {
            problems.push(`missing file: ${rel}  (run this from the project root)`);
            cache.set(rel, null);
        } else {
            const raw = fs.readFileSync(p, "utf8");
            cache.set(rel, {
                eol: raw.includes("\r\n") ? "\r\n" : "\n",
                text: raw.replace(/\r\n/g, "\n"),
                changed: false,
            });
        }
    }
    return cache.get(rel);
}

function edit(rel, name, { done, find, replace }) {
    const f = read(rel);
    if (!f) return;

    const isDone = done instanceof RegExp ? done.test(f.text) : f.text.includes(done);
    if (isDone) {
        log.push(`skip   ${rel} :: ${name} (already applied)`);
        return;
    }

    const hits =
        typeof find === "string"
            ? f.text.split(find).length - 1
            : (f.text.match(new RegExp(find.source, find.flags.replace("g", "") + "g")) || []).length;

    if (hits !== 1) {
        problems.push(`${rel} :: ${name}  (anchor found ${hits}x, expected exactly 1)`);
        return;
    }

    const make = typeof replace === "function" ? replace : () => replace;
    f.text = f.text.replace(find, make);
    f.changed = true;
    log.push(`patch  ${rel} :: ${name}`);
}

// =====================================================================
// 1. New helper: box type + number of boxes from a staging / from the source match
// =====================================================================
const BOX_INFO = "resources/js/Utils/boxInfo.js";
{
    const p = path.join(ROOT, BOX_INFO);
    const wanted = P.boxinfo_js + "\n";
    if (fs.existsSync(p) && fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n") === wanted) {
        log.push(`skip   ${BOX_INFO} (already up to date)`);
    } else {
        cache.set(BOX_INFO, { eol: "\n", text: wanted, changed: true, isNew: true });
        log.push(`write  ${BOX_INFO}`);
    }
}

// =====================================================================
// 2. LotsUpstream.jsx: row badge/chip, edit panel box line, source "Apply" note
// =====================================================================
const LU = "resources/js/Pages/LotsUpstream.jsx";

edit(LU, "import boxInfo helpers", {
    done: "@/Utils/boxInfo",
    find: 'import formatLocalTime from "@/Utils/formatLocalTime";',
    replace:
        'import formatLocalTime from "@/Utils/formatLocalTime";\n' +
        'import { sourceBoxText, stagingBoxInfo } from "@/Utils/boxInfo";',
});

edit(LU, "ReceivedList takes dimensions", {
    done: "function ReceivedList({ onEdit, lotActions, dimensions = [] })",
    find: "function ReceivedList({ onEdit, lotActions })",
    replace: "function ReceivedList({ onEdit, lotActions, dimensions = [] })",
});

edit(LU, "row: boxUnknown from real box info", {
    done: "stagingBoxInfo(lastStaging, dimensions)",
    find: /const boxUnknown = [^;]*;/,
    replace: P.box_unknown,
});

edit(LU, "row: box chip + accurate badge", {
    done: 'box.status === "unmapped" ? "unknown box size"',
    find: /\{boxUnknown && \(\s*<span\s+className="badge badge-warning badge-xs"\s+title="Box info unknown\. This lot's slot is untracked for recommendations\."\s*>\s*no box info\s*<\/span>\s*\)\}/,
    replace: P.row_badge,
});

edit(LU, "pass dimensions to ReceivedList", {
    done: "<ReceivedList onEdit={handleEdit} lotActions={lotActions} dimensions={dimensions} />",
    find: "<ReceivedList onEdit={handleEdit} lotActions={lotActions} />",
    replace: "<ReceivedList onEdit={handleEdit} lotActions={lotActions} dimensions={dimensions} />",
});

edit(LU, "ScanPanel: source-has-it logic", {
    done: "const sourceText =",
    find: "const inputRefs = useRef({});",
    replace: (m) => m + "\n" + P.scan_logic,
});

edit(LU, "edit panel: compute box per staging", {
    done: "stagingBoxInfo(staging, dimensions)",
    find: "const withdrawer = staging.withdrawer;",
    replace: (m) => m + "\n" + P.staging_box_const,
});

edit(LU, "edit panel: show box type + count per staging", {
    done: 'box: {stagingBox.text ?? "unknown"}',
    find: /quantity: \{staging\.qty\}\s*<\/div>\s*\)\}/,
    replace: (m) => m + "\n" + P.staging_box_line,
});

edit(LU, "edit panel: 'Apply' note when source has box info", {
    done: "Stocked without box info. Source now has",
    find: /Staging History\s*<\/label>/,
    replace: (m) => m + "\n" + P.apply_note,
});

edit(LU, "keep open edit form in step with reload", {
    done: 'live.editPendingLot("stagings", freshLot.stagings)',
    find: "setTotalReleased(serverTotalReleased);",
    replace: (m) => m + "\n" + P.effect_sync,
});

// =====================================================================
// 3. useLotActions.jsx: recheck updates list + edit form at once
// =====================================================================
const ULA = "resources/js/Hooks/useLotActions.jsx";

edit(ULA, "refreshServerState can add props", {
    done: "refreshServerState = (extra = [])",
    find: /const refreshServerState = \(\) =>\s*router\.reload\(\{\s*only: \[/,
    replace: "const refreshServerState = (extra = []) =>\n    router.reload({\n        only: [\n            ...extra,",
});

edit(ULA, "recheckLot uses fresh rows", {
    done: "result?.data?.lots",
    find: /const recheckLot = async \(lot\) => \{[\s\S]*?\};\s*const releaseLotWithdrawerPrompt/,
    replace: P.recheck_fn + "\n\n    const releaseLotWithdrawerPrompt",
});

edit(ULA, "correctBoxInfo refreshes untracked badge", {
    done: /bumpMatchRefresh\(\);[^\n]*\n\s*refreshServerState\(\["untrackedSlots"\]\)/,
    find: /(store\.bumpMatchRefresh\(\);[^\n]*\n\s*)refreshServerState\(\);/,
    replace: (m, g1) => g1 + 'refreshServerState(["untrackedSlots"]);',
});

// =====================================================================
// 4. LotService.php
// =====================================================================
const LS = "app/Services/LotService.php";

edit(LS, "receive(): joined set no longer inherits 'unknown'", {
    done: "$fromSource",
    find: /\$data\['slot_ids'\]\s*=\s*\$group\['slot_ids'\];\s*\$data\['dimension_id'\]\s*=\s*\$group\['dimension_id'\];\s*\$data\['box_count'\]\s*=\s*\$group\['box_count'\];\s*\$data\['box_items'\]\s*=\s*\$group\['box_items'\];/,
    replace: P.receive_group,
});

edit(LS, "stagingsOfSet(): lots without a source group can be corrected", {
    done: "orWhereNull('source_group_id')",
    find: /LotStaging::whereNull\('released_at'\)->whereNull\('box_source'\)(\s*->whereHas\('lot')/,
    replace: (m, g1) =>
        "LotStaging::whereNull('released_at')->where(fn($q) => $q->whereNull('box_source')->orWhereNull('source_group_id'))" + g1,
});

edit(LS, "recheckLot(): return fresh lots", {
    done: "recheckStagings",
    find: "public function recheckLot(string $lotId): array",
    replace: P.recheck_wrapper,
});

edit(LS, "recheckLot(): say why it still fails", {
    done: "is not a known box size (or its count",
    find: "'Source still has no usable box info for this lot.'",
    replace: P.recheck_message,
});

// ---------- result ----------
console.log(log.join("\n"));

if (problems.length) {
    console.error("\nNOTHING WAS WRITTEN. These edits could not be placed:\n  - " + problems.join("\n  - "));
    console.error("\nThe file probably differs from the version this patch was made for. Send me that file.");
    process.exit(1);
}

if (DRY) {
    console.log("\nDry run OK: every anchor was found exactly once. Nothing written.");
    process.exit(0);
}

let written = 0;
for (const [rel, f] of cache) {
    if (!f || !f.changed) continue;
    const out = path.join(ROOT, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.text.replace(/\n/g, f.eol), "utf8");
    written++;
}
console.log(`\nDone. ${written} file(s) written. Review with:  git diff`);
console.log("Then rebuild the frontend if Vite is not running (npm run dev / npm run build). No PHP restart needed.");

/*__PAYLOAD__
@@ boxinfo_js
// Box type and number of boxes, as shown on the lot list rows and in the edit panel.

const listEntries = (text) => {
    const t = String(text ?? "").trim();
    if (!t.startsWith("[")) return null;
    return t.replace(/^\[|\]$/g, "").split(/[;,]/).map((s) => s.trim()).filter(Boolean);
};

const plural = (n) => `${n} ${n === 1 ? "box" : "boxes"}`;

const describe = (parts) => {
    const boxes = parts.reduce((sum, p) => sum + p.boxes, 0);
    const label = parts
        .map((p) => `${p.name}${parts.length > 1 && p.boxes > 1 ? ` ×${p.boxes}` : ""}`)
        .join(" + ");
    return { label, boxes, text: `${label} · ${plural(boxes)}` };
};

const NONE = { status: "none", label: null, boxes: null, text: null };

// What a staging recorded about its boxes.
//   known    = box sizes are known (tracked for recommendations)
//   unmapped = the source gave a box name, but it is not a known box size (untracked)
//   none     = nothing recorded
export function stagingBoxInfo(staging, dimensions = []) {
    if (!staging) return NONE;

    const byId = new Map((dimensions ?? []).map((d) => [Number(d.id), d]));

    let items = staging.box_items;
    if (typeof items === "string") {
        try {
            items = JSON.parse(items);
        } catch {
            items = [];
        }
    }
    items = Array.isArray(items) ? items : [];

    if (!items.length && staging.dimension_id && staging.box_count) {
        items = [{ dimension_id: staging.dimension_id, boxes: staging.box_count }];
    }

    const merged = new Map();
    for (const i of items) {
        const id = Number(i?.dimension_id);
        const n = Number(i?.boxes) || 0;
        if (id && n > 0) merged.set(id, (merged.get(id) ?? 0) + n);
    }

    if (merged.size) {
        const parts = [...merged].map(([id, boxes]) => ({
            name: byId.get(id)?.label ?? byId.get(id)?.name ?? `size #${id}`,
            boxes,
        }));
        return { status: "known", ...describe(parts) };
    }

    const details = String(staging.box_details ?? "").trim();
    if (details) {
        const entries = listEntries(details);
        return {
            status: "unmapped",
            label: details,
            boxes: entries ? entries.length : null,
            text: entries ? `${details} · ${plural(entries.length)}` : details,
        };
    }

    return NONE;
}

// Box text of the scanned lot's set in the source, only when it is fully usable (known sizes and a count).
export function sourceBoxText(match) {
    const data = match?.data;
    if (!data || data.status !== "found") return null;

    const set = (data.sets ?? []).find((s) => s.key === data.lot_set_key);
    const items = set?.items ?? [];

    if (!items.length || items.some((i) => !i.dimension_id) || !(set.no_of_box > 0)) return null;

    return describe(items.map((i) => ({ name: i.name ?? i.label ?? "?", boxes: Number(i.boxes) || 0 }))).text;
}
@@ box_unknown
const box = stagingBoxInfo(lastStaging, dimensions);
                        const boxUnknown = !lot.released_at && !!lastStaging && box.status !== "known";
@@ row_badge
{box.text && (
                                                <span
                                                    className="text-[10px] font-semibold rounded bg-base-200 text-base-content border border-base-300 px-1 truncate max-w-64"
                                                    title="Box type and number of boxes"
                                                >
                                                    {box.text}
                                                </span>
                                            )}
                                            {boxUnknown && (
                                                <span
                                                    className="badge badge-warning badge-xs"
                                                    title={
                                                        box.status === "unmapped"
                                                            ? "The box name is not a known box size, so this lot's slot is untracked. Use Correct in the Source match panel."
                                                            : "No box info was recorded. Use Re-check to read it from the source again."
                                                    }
                                                >
                                                    {box.status === "unmapped" ? "unknown box size" : "no box info"}
                                                </span>
                                            )}
@@ scan_logic
    const match = useLotStore((s) => s.match);
    // Lot was stocked without usable box info but the source has it now: offer to apply it from the edit form.
    const activeStaging = (pendingLotToBeAdded?.stagings ?? []).find((s) => !s.released_at);
    const sourceText =
        isEditMode && activeStaging && stagingBoxInfo(activeStaging, dimensions).status !== "known"
            ? sourceBoxText(match)
            : null;
@@ staging_box_const
const stagingBox = stagingBoxInfo(staging, dimensions);
@@ staging_box_line
<div className={stagingBox.status === "known" ? "" : "text-warning"}>
                                                box: {stagingBox.text ?? "unknown"}
                                            </div>
@@ apply_note
{sourceText && (
                        <div className="mb-1 flex items-center justify-between gap-2 rounded border border-warning/50 bg-warning/10 p-1.5 text-[10px] normal-case tracking-normal font-normal">
                            <span>
                                Stocked without box info. Source now has <b>{sourceText}</b>.
                            </span>
                            <button
                                type="button"
                                data-no-scanner
                                className="btn btn-warning btn-xs shrink-0"
                                disabled={!!lotMutations[pendingLotToBeAdded?.lot_id]?.isLoading}
                                onClick={(e) => {
                                    e.currentTarget.blur();
                                    lotActions.recheckLot(pendingLotToBeAdded);
                                }}
                            >
                                Apply
                            </button>
                        </div>
                    )}
@@ effect_sync
        // Keep an open edit form in step with the reload (box info corrected or re-checked).
        const live = useLotStore.getState();
        const editingLot = live.isEditMode ? live.pendingLotToBeAdded : null;
        const freshLot = editingLot?.id ? received.data.find((l) => l.id === editingLot.id) : null;
        if (freshLot) live.editPendingLot("stagings", freshLot.stagings);
@@ recheck_fn
const recheckLot = async (lot) => {
        const lotId = lot?.lot_id?.trim();
        if (!lotId || store.lotMutations[lotId]?.isLoading) return;

        store.setLotLoading(lotId, true);
        try {
            const result = await mutateLot(route("lot-upstream.recheck"), {
                cancelPrevious: false,
                method: "POST",
                body: { lot_id: lotId },
            });
            const updated = !!result?.data?.updated;
            const message = updated
                ? `Box info found for ${lotId}`
                : (result?.data?.message ?? "Still no usable box info in the source");
            (updated ? toast.success : toast.info)(message, toastOptions);

            // Use the fresh rows right away, so the list and an open edit form do not wait for the reload.
            const fresh = result?.data?.lots ?? [];
            fresh.forEach((l) => store.updateLot(l.id, l));

            const editing = store.isEditMode ? store.pendingLotToBeAdded : null;
            const mine = editing?.id ? fresh.find((l) => l.id === editing.id) : null;
            if (mine) store.editPendingLot("stagings", mine.stagings);

            refreshServerState(["untrackedSlots"]);
        } catch (error) {
            reportFailure(lotId, error);
        } finally {
            store.setLotLoading(lotId, false);
        }
    };
@@ receive_group
$data['slot_ids'] = $group['slot_ids'];

                // The rack can hold this box set with no usable box info (stocked before the source had it).
                // Then the source's answer for the same set beats inheriting "unknown".
                $fromSource = empty($group['box_items']) && !empty($box['box_items']);

                $data['dimension_id'] = $fromSource ? $box['dimension_id'] : $group['dimension_id'];
                $data['box_count']    = $fromSource ? $box['box_count']    : $group['box_count'];
                $data['box_items']    = $fromSource ? $box['box_items']    : $group['box_items'];
@@ recheck_wrapper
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
@@ recheck_message
($box['box_details']
                    ? "Source has \"{$box['box_details']}\", but it is not a known box size (or its count is missing). Use Correct in the Source match panel."
                    : 'Source still has no usable box info for this lot.')
__END_PAYLOAD__*/
