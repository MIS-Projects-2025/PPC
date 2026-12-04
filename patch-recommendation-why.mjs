#!/usr/bin/env node
// Run from the Laravel project root:
//     node patch-recommendation-why.mjs --dry
//     node patch-recommendation-why.mjs
// Nothing is written unless every edit point is found. Safe to run twice.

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

// ---- RecommendationService: say what is wrong, in numbers ----
const RS = "app/Services/RecommendationService.php";

edit(RS, "forRequest(): attach the explanation", {
    done: "$out['detail'] = $this->explain(",
    find: "$out['reason'] = $this->noneReason($snapshot);",
    replace: (m) => m + "\n                            $out['detail'] = $this->explain($snapshot, $sets, $plan);",
});

edit(RS, "add explain()", {
    done: "private function explain(",
    find: "private function noneReason(array $snapshot): string",
    replace: (m) => P.explain_method + "\n\n    " + m,
});

// ---- frontend ----
edit("resources/js/Hooks/useLotMatch.jsx", "pass detail to the store", {
    done: "detail: rec.detail",
    find: "reason: rec.reason ?? null,",
    replace: "reason: rec.reason ?? null,\n                    detail: rec.detail ?? null,",
});

const RL = "resources/js/Components/RecommendationLine.jsx";

edit(RL, "texts for not_found / source_error", {
    done: "not_found:",
    find: 'error: "The recommendation was not available.",',
    replace:
        'not_found: "This lot was not found in the source, so its box sizes are unknown.",\n' +
        '    source_error: "The source could not be read, so its box sizes are unknown.",\n' +
        '    error: "The recommendation was not available.",',
});

edit(RL, "read detail", {
    done: "const { status, slots, reason, prefilled, detail } = recommendation;",
    find: "const { status, slots, reason, prefilled } = recommendation;",
    replace: "const { status, slots, reason, prefilled, detail } = recommendation;",
});

edit(RL, "show detail under the reason", {
    done: '{detail ? ` ${detail}` : ""}',
    find: /\{REASON_TEXT\[reason\] \?\? REASON_TEXT\.error\}/,
    replace: '{REASON_TEXT[reason] ?? REASON_TEXT.error}{detail ? ` ${detail}` : ""}',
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
console.log(`\nDone. ${written} file(s) written. Scan the lot again and click "why?" under "No recommendation".`);

/*__PAYLOAD__
@@ explain_method
// Plain-language reason for "no recommendation", shown under "why?". Never throws.
    private function explain(array $snapshot, array $sets, array $plan): ?string
    {
        try {
            $s       = $this->settings();
            $tracked = array_filter($snapshot, fn($st) => $st['tracked']);
            $noBox   = count(array_filter($snapshot, fn($st) => !$st['tracked'] && $st['untracked_reason'] === 'unknown_box_info'));
            $noGeo   = count(array_filter($snapshot, fn($st) => !$st['tracked'] && $st['untracked_reason'] === 'no_geometry'));

            $lines = [sprintf(
                '%d slots on this page: %d can be recommended, %d skipped because a lot in them has no box info, %d skipped because they are tub or unmeasured.',
                count($snapshot),
                count($tracked),
                $noBox,
                $noGeo,
            )];

            foreach ($sets as $set) {
                if (!empty($plan[$set['key']])) {
                    continue;
                }

                $dim  = $set['dim'];
                $best = null;

                foreach ($tracked as $st) {
                    $free = $this->freeLength($st, $dim, 'lanes_confirmed', $s);
                    $best = $best === null ? $free : max($best, $free);
                }

                $lines[] = sprintf(
                    '%s has no place: one column needs %.0f of free length, the freest recommendable slot has %.0f.',
                    $dim->name,
                    $dim->length + $s['column_gap'],
                    $best ?? 0,
                );
            }

            return implode(' ', $lines);
        } catch (\Throwable $e) {
            return null;
        }
    }
__END_PAYLOAD__*/
