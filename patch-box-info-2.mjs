#!/usr/bin/env node
// Run AFTER patch-box-info.mjs, from the Laravel project root:
//     node patch-box-info-2.mjs --dry
//     node patch-box-info-2.mjs
// Same rules as before: nothing is written unless every edit point is found; safe to run twice.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DRY = process.argv.includes("--dry");
const ROOT = process.cwd();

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
            cache.set(rel, { eol: raw.includes("\r\n") ? "\r\n" : "\n", text: raw.replace(/\r\n/g, "\n"), changed: false });
        }
    }
    return cache.get(rel);
}

function edit(rel, name, { done, find, replace }) {
    const f = read(rel);
    if (!f) return;
    if (f.text.includes(done)) {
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

// ---------------------------------------------------------------------
// LotService: recheck decides "unknown" the same way the UI does (boxItems() empty),
// instead of requiring box_items to be SQL NULL (a '[]' value was silently skipped).
// ---------------------------------------------------------------------
edit("app/Services/LotService.php", "recheck: find unknown stagings the same way the UI does", {
    done: "->filter(fn($st) => empty($st->boxItems()))",
    find: /\$stagings = LotStaging::whereNull\('released_at'\)\s*->whereNull\('box_items'\)\s*->where\(fn\(\$q\) => \$q->whereNull\('dimension_id'\)->orWhereNull\('box_count'\)\)\s*->whereHas\('lot', fn\(\$q\) => \$q->where\('lot_id', \$lotId\)\)\s*->lockForUpdate\(\)->get\(\);/,
    replace: P.recheck_query,
});

// ---------------------------------------------------------------------
// LotController: lots on the visible page that were stocked without box info are retried
// automatically (max 10 per load, once per 5 minutes per lot). Never throws.
// ---------------------------------------------------------------------
const LC = "app/Http/Controllers/LotController.php";

edit(LC, "index(): heal visible lots before they are sent", {
    done: "$this->healBoxInfo(",
    find: "$lotIds = collect($lots->items())->pluck('lot_id')->all();",
    replace: (m) => "$this->healBoxInfo($lots->items());\n\n                " + m,
});

edit(LC, "add healBoxInfo()", {
    done: "private function healBoxInfo(",
    find: "// GET /lots/aging",
    replace: (m) => P.heal_method + "\n\n    " + m,
});

console.log(log.join("\n"));

if (problems.length) {
    console.error("\nNOTHING WAS WRITTEN. These edits could not be placed:\n  - " + problems.join("\n  - "));
    process.exit(1);
}
if (DRY) {
    console.log("\nDry run OK. Nothing written.");
    process.exit(0);
}

let written = 0;
for (const [rel, f] of cache) {
    if (!f || !f.changed) continue;
    fs.writeFileSync(path.join(ROOT, rel), f.text.replace(/\n/g, f.eol), "utf8");
    written++;
}
console.log(`\nDone. ${written} file(s) written. Reload the lot list page.`);

/*__PAYLOAD__
@@ recheck_query
$stagings = LotStaging::whereNull('released_at')
                ->whereHas('lot', fn($q) => $q->where('lot_id', $lotId))
                ->lockForUpdate()->get()
                ->filter(fn($st) => empty($st->boxItems()))
                ->values();
@@ heal_method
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
__END_PAYLOAD__*/
