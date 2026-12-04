#!/usr/bin/env node
/**
 * apply-pickup-fix.mjs
 *
 * One-shot patch for the F1/F2 PickUp paste page ("button enabled, but nothing
 * is saved and no error is shown").
 *
 * Run from the project root (the folder that contains `artisan`):
 *
 *     node apply-pickup-fix.mjs --dry     # report only, writes nothing
 *     node apply-pickup-fix.mjs           # apply
 *
 * - Matching ignores indentation and CRLF/LF differences.
 * - All-or-nothing: if any edit can't be located, NOTHING is written.
 * - Safe to run twice (already-applied edits are skipped).
 * - Originals are saved next to each file as <file>.bak-pickupfix
 */
import fs from "node:fs";
import path from "node:path";

const DRY = process.argv.includes("--dry");
const ROOT = process.cwd();

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const loose = (s) => s.trim().split(/\s+/).map(esc).join("\\s+");
const lf = (s) => s.replace(/\r\n/g, "\n");

const F_UTIL = "resources/js/Utils/pickupPaste.js";
const F_PAGE = "resources/js/Pages/Import/F1F2PickUpImportPage.jsx";
const F_CTRL = "app/Http/Controllers/AutoImportController.php";
const F_SVC = "app/Services/ImportService.php";

// NOTE: replacement bodies below are String.raw templates, so they must not
// contain backticks or the two-character sequence dollar+brace.
const edits = [
  // =====================================================================
  // pickupPaste.js
  // =====================================================================
  {
    file: F_UTIL,
    name: "constants + helpers mirroring the server rules",
    check: "function isValidQty",
    find: String.raw`export const API_FILLABLE_FIELDS = ["package"];`,
    replace: String.raw`export const API_FILLABLE_FIELDS = ["package"];

// [pickup-fix] Mirrors the server rules in AutoImportController::storePastedPickUp.
// If the grid accepts a row the server rejects, the WHOLE submit fails, so the
// grid has to flag those rows itself instead of showing a green "Valid".
export const MAX_SUBMIT_ROWS = 500;
const MAX_TEXT_LENGTH = 45;
const MAX_INT = 2147483647;
const TEXT_LABELS = { partname: "Partname", lotId: "LotId", package: "Package" };

function isValidQty(raw) {
    const s = String(raw ?? "").replace(/[,\s]/g, "");
    if (!/^\d+$/.test(s)) return false;
    const n = Number(s);
    return n >= 1 && n <= MAX_INT;
}

function firstTooLongField(row, colFor) {
    for (const key of Object.keys(TEXT_LABELS)) {
        if (colFor[key] && clean(row[colFor[key]]).length > MAX_TEXT_LENGTH) {
            return TEXT_LABELS[key];
        }
    }
    return null;
}`,
  },
  {
    file: F_UTIL,
    name: "qty must be >= 1",
    check: "!isValidQty(row[colFor.qty])",
    find: String.raw`} else if (colFor.qty && !/^\d+$/.test(clean(row[colFor.qty]).replace(/[,\s]/g, ""))) {
            info.reason = "Qty must be a whole number";`,
    replace: String.raw`} else if (colFor.qty && !isValidQty(row[colFor.qty])) {
            info.reason = "Qty must be a whole number of at least 1";`,
  },
  {
    file: F_UTIL,
    name: "flag text longer than 45 chars",
    check: "firstTooLongField(row, colFor)) {",
    find: String.raw`info.reason = "LC must be a whole number";
        } else if (colFor.boxes && !current) {`,
    replace: String.raw`info.reason = "LC must be a whole number";
        } else if (firstTooLongField(row, colFor)) {
            info.reason = firstTooLongField(row, colFor) + " is longer than 45 characters";
        } else if (colFor.boxes && !current) {`,
  },
  {
    file: F_UTIL,
    name: "row-count limit in validateForSubmit",
    check: "Too many rows:",
    find: String.raw`if (analysis.validRows === 0) return "There are no complete rows to submit.";`,
    replace: String.raw`if (analysis.validRows === 0) return "There are no complete rows to submit.";
    if (analysis.validRows > MAX_SUBMIT_ROWS) {
        return (
            "Too many rows: " + analysis.validRows + " (the limit is " + MAX_SUBMIT_ROWS +
            " per submit). Split the paste into smaller batches."
        );
    }`,
  },
  {
    file: F_UTIL,
    name: "send qty as a number",
    check: 'else if (f.key === "qty") record[f.key] = Number(raw);',
    find: String.raw`record[f.key] = f.key === "lc" ? (raw === "" ? null : Number(raw)) : raw;`,
    replace: String.raw`if (f.key === "lc") record[f.key] = raw === "" ? null : Number(raw);
            else if (f.key === "qty") record[f.key] = Number(raw);
            else record[f.key] = raw;`,
  },

  // =====================================================================
  // F1F2PickUpImportPage.jsx
  // =====================================================================
  {
    file: F_PAGE,
    name: "describeSubmitError helper",
    check: "function describeSubmitError",
    find: String.raw`const F1F2PickUpImportPage = () => {`,
    replace: String.raw`// [pickup-fix] Turns an axios failure into one readable sentence so a rejected
// submit is always explained on the page, not only in a short-lived toast.
function describeSubmitError(err) {
    const res = err && err.response;
    const data = res && res.data;
    if (data && data.errors && typeof data.errors === "object") {
        const msgs = Object.values(data.errors)
            .flat()
            .slice(0, 5)
            .map((m) =>
                String(m).replace(/rows\.(\d+)\./g, (_, n) => "row " + (Number(n) + 1) + " "),
            );
        if (msgs.length) return msgs.join(" ");
    }
    if (data && typeof data.message === "string" && data.message) return data.message;
    if (res && res.status === 419) return "Your session expired. Reload the page and try again.";
    if (res && res.status === 401) return "You are signed out. Reload the page and sign in again.";
    if (res && res.status === 413) return "The paste is too large for the server.";
    if (res && res.status >= 500) {
        return "Server error (" + res.status + "). Check storage/logs/laravel.log.";
    }
    return (err && err.message) || "Failed to add pickups.";
}

const F1F2PickUpImportPage = () => {`,
  },
  {
    file: F_PAGE,
    name: "submitFailure state + double-click guard",
    check: "const submittingRef = useRef(false);",
    find: String.raw`const [result, setResult] = useState(null);`,
    replace: String.raw`const [submitFailure, setSubmitFailure] = useState(null); // [pickup-fix] last failed submit, shown inline until the next attempt
    const submittingRef = useRef(false); // [pickup-fix] synchronous guard against a double click
    const [result, setResult] = useState(null);`,
  },
  {
    file: F_PAGE,
    name: "clear banner on resetGrid",
    check: "setSubmitFailure(null); // [pickup-fix] clear banner",
    find: String.raw`const resetGrid = useCallback(() => {`,
    replace: String.raw`const resetGrid = useCallback(() => {
        setSubmitFailure(null); // [pickup-fix] clear banner`,
  },
  {
    file: F_PAGE,
    name: "requestSubmit: never fail silently",
    check: 'typeof modal.open === "function"',
    find: String.raw`const requestSubmit = () => {
        if (isSubmitting) return;
        if (validateForSubmit(mapping, analysis)) return;
        submitConfirmRef.current?.open();
    };`,
    replace: String.raw`const requestSubmit = () => {
        if (isSubmitting || submittingRef.current) return;
        const problem = validateForSubmit(mapping, analysis);
        if (problem) {
            setSubmitFailure(problem);
            return;
        }
        setSubmitFailure(null);

        // If the confirm modal can't open for any reason, fall back to a plain
        // browser confirm instead of silently doing nothing.
        const modal = submitConfirmRef.current;
        if (modal && typeof modal.open === "function") {
            modal.open();
        } else if (
            window.confirm(
                "Add " + analysis.validRows + " lots in " + analysis.groupCount +
                    " box groups (" + analysis.boxTotal + " boxes total)?",
            )
        ) {
            handleSubmit();
        }
    };`,
  },
  {
    file: F_PAGE,
    name: "handleSubmit rewrite",
    check: "submittingRef.current = true;",
    find: String.raw`const handleSubmit = async () => {`,
    end: String.raw`// ---- unknown partnames`,
    replace:
      String.raw`const handleSubmit = async () => {
        if (submittingRef.current) return;
        submitConfirmRef.current?.close?.();

        // Re-check at the moment of submit and say so out loud. These used to
        // return silently, which looked like "nothing happened".
        const problem = validateForSubmit(mapping, analysis);
        if (problem) {
            setSubmitFailure(problem);
            return;
        }

        const payload = buildPayload(rows, analysis);
        if (payload.length === 0) {
            setSubmitFailure(
                "No valid rows were found to send. Check the red 'Ignored' badges on the left of the grid.",
            );
            return;
        }

        submittingRef.current = true;
        setIsSubmitting(true);
        setSubmitFailure(null);
        let succeeded = false;

        try {
            await runAsyncToast({
                action: async () => {
                    try {
                        let data;
                        try {
                            const response = await axios.post(route("api.pickup.paste"), {
                                rows: payload,
                            });
                            data = response.data;
                        } catch (err) {
                            throw new Error(describeSubmitError(err));
                        }

                        // HTTP 200 is not proof of success: an expired session can
                        // answer with a login page, and 0 saved rows is a failure.
                        if (!data || typeof data !== "object" || data.status !== "success") {
                            throw new Error(
                                (data && data.message) ||
                                    "The server sent an unexpected reply (your session may have expired). Reload the page and try again.",
                            );
                        }
                        if (Number(data?.data?.total ?? 0) < 1) {
                            throw new Error(data.message || "The server saved 0 rows.");
                        }

                        succeeded = true;
                        setResult(data);
                        return data;
                    } catch (err) {
                        setSubmitFailure(err?.message || "Failed to add pickups.");
                        throw err;
                    }
                },
                loadingMessage: "Adding PickUp data...",
                renderSuccess: (res) => (
                    <>
                        <div className="mb-2 font-bold text-success">
                            <span>PickUps: </span> {res?.message || "Successfully added!"}
                        </div>

                        <div className="flex justify-between">
                            <span className="font-light">new PickUp entries:</span>
                            <span className="font-bold">
                                {Number(res?.data?.total ?? 0).toLocaleString()}
                            </span>
                        </div>
                        <div className="flex justify-between">
                            <span className="font-light">box groups:</span>
                            <span className="font-bold">
                                {Number(res?.data?.box_groups ?? 0).toLocaleString()}
                            </span>
                        </div>
                    </>
                ),
                errorMessage: "Failed to add pickups.",
            });
        } catch {
            // Already shown in the toast and in the red banner; the grid stays
            // as-is so nothing typed is lost.
        } finally {
            submittingRef.current = false;
            setIsSubmitting(false);
        }

        if (succeeded) {
            resetGrid();
            try {
                await fetchAllImports(); // refreshes the "last import" label
            } catch {
                /* label will refresh on next load */
            }
        }
    };` + "\n\n    ",
  },
  {
    file: F_PAGE,
    name: "inline error banner",
    check: "{submitFailure && (",
    find: String.raw`<ImportLabel`,
    replace: String.raw`{submitFailure && (
                            <div role="alert" className="alert alert-error alert-soft">
                                <MdWarning className="w-5 h-5 shrink-0" />
                                <span className="break-words">
                                    <b>Nothing was saved.</b> {submitFailure}
                                </span>
                                <button
                                    type="button"
                                    className="btn btn-xs btn-ghost"
                                    onClick={() => setSubmitFailure(null)}
                                >
                                    Dismiss
                                </button>
                            </div>
                        )}

                        <ImportLabel`,
  },

  // =====================================================================
  // AutoImportController.php
  // =====================================================================
  {
    file: F_CTRL,
    name: "log pasted submit start/finish",
    check: "Pasted pick-up submit received",
    find: String.raw`$result = $this->importService->importPastedPickUp($empId, $validated['rows']);`,
    replace: String.raw`Log::info('Pasted pick-up submit received', ['emp_id' => $empId, 'rows' => count($validated['rows'])]);

            $result = $this->importService->importPastedPickUp($empId, $validated['rows']);

            Log::info('Pasted pick-up submit finished', [
                'emp_id' => $empId,
                'status' => $result['status'] ?? null,
                'total'  => $result['data']['total'] ?? null,
            ]);`,
  },

  // =====================================================================
  // ImportService.php
  // =====================================================================
  {
    file: F_SVC,
    name: "verify inserted count",
    check: "Expected to insert",
    find: String.raw`$inserted = $this->pickUpRepository->insertNew($records, self::CHUNK_SIZE);`,
    replace: String.raw`$inserted = $this->pickUpRepository->insertNew($records, self::CHUNK_SIZE);

        if ($inserted !== count($records)) {
          throw new \RuntimeException('Expected to insert ' . count($records) . ' pickup rows but inserted ' . $inserted . '.');
        }`,
  },
  {
    file: F_SVC,
    name: "log service-level failure",
    check: "Pasted pick-up insert failed (service)",
    find: String.raw`} catch (Throwable $e) {
      return ['status' => 'error', 'message' => $e->getMessage()];`,
    replace: String.raw`} catch (Throwable $e) {
      Log::error('Pasted pick-up insert failed (service)', [
        'emp_id'  => $importedBy,
        'message' => $e->getMessage(),
        'file'    => $e->getFile(),
        'line'    => $e->getLine(),
      ]);
      return ['status' => 'error', 'message' => $e->getMessage()];`,
  },
];

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------
const byFile = new Map();
for (const e of edits) {
  if (!byFile.has(e.file)) byFile.set(e.file, []);
  byFile.get(e.file).push(e);
}

const log = [];
const problems = [];
const pending = []; // { abs, original, output }

for (const [file, list] of byFile) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) {
    problems.push(`${file}: file not found. Run this from the project root (where artisan is).`);
    continue;
  }

  const raw = fs.readFileSync(abs, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let text = lf(raw);
  let touched = false;

  for (const e of list) {
    if (text.includes(e.check)) {
      log.push(`  skip   ${file} :: ${e.name} (already applied)`);
      continue;
    }

    const source = e.end
      ? loose(e.find) + "[\\s\\S]*?(?=" + esc(e.end) + ")"
      : loose(e.find);
    const re = new RegExp(source, "g");
    const count = [...text.matchAll(re)].length;

    if (count !== 1) {
      problems.push(
        `${file} :: ${e.name}: expected exactly 1 match, found ${count}. ` +
          `The file differs from the version this patch was written against.`,
      );
      continue;
    }

    const replacement = lf(e.end ? e.replace : e.replace.trimEnd());
    text = text.replace(re, () => replacement);
    touched = true;
    log.push(`  patch  ${file} :: ${e.name}`);
  }

  if (touched) {
    pending.push({ abs, file, original: raw, output: text.replace(/\n/g, eol) });
  }
}

console.log(log.join("\n"));

if (problems.length) {
  console.error("\nNOTHING WAS WRITTEN. Problems:\n - " + problems.join("\n - "));
  process.exit(1);
}

if (DRY) {
  console.log(`\nDry run OK: ${pending.length} file(s) would be changed. Run without --dry to apply.`);
  process.exit(0);
}

for (const p of pending) {
  const bak = p.abs + ".bak-pickupfix";
  if (!fs.existsSync(bak)) fs.writeFileSync(bak, p.original, "utf8");
  fs.writeFileSync(p.abs, p.output, "utf8");
}

console.log(
  `\nDone: ${pending.length} file(s) patched. Backups: *.bak-pickupfix (delete them when happy).\n` +
    "Next: let Vite rebuild / run npm run dev, then paste a table and submit.\n" +
    "If a submit still fails, the red banner on the page now says why, and\n" +
    "storage/logs/laravel.log has 'Pasted pick-up submit received' / 'finished' lines.",
);
