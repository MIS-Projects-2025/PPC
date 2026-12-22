import clsx from "clsx";
import { useCallback, useEffect, useState } from "react";

const MAX_SHOWN = 50;

// Searchable machine_num dropdown. data-no-scanner keeps scans in this input, away from the page scanner.
export default function MachineSelect({ value, onChange, onSubmit, inputRef }) {
    const [machines, setMachines] = useState(null); // null = loading
    const [query, setQuery] = useState("");
    const [open, setOpen] = useState(false);
    const [index, setIndex] = useState(-1);

    const load = useCallback(() => {
        fetch(route("lot-upstream.machines"), { headers: { Accept: "application/json" } })
            .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
            .then((json) => setMachines(json.data ?? []))
            .catch(() => setMachines([]));
    }, []);

    useEffect(() => {
        load();
    }, [load]);

    // No list (source DB down): accept a typed number so releases are not blocked.
    const manual = machines?.length === 0;

    const q = query.trim().toLowerCase();
    const matches = (machines ?? [])
        .filter((m) => m.toLowerCase().includes(q))
        // Exact match first, so scanning "M-1" never picks "M-10".
        .sort((a, b) => (b.toLowerCase() === q) - (a.toLowerCase() === q))
        .slice(0, MAX_SHOWN);

    const pick = (machine) => {
        onChange(machine);
        setQuery("");
        setOpen(false);
    };

    const onKeyDown = (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
            const step = e.key === "ArrowDown" ? 1 : -1;
            setIndex((i) => Math.max(0, Math.min(matches.length - 1, i + step)));
        } else if (e.key === "Enter") {
            e.preventDefault();
            if (open && matches[index]) pick(matches[index]);
            else if (value) {
                setOpen(false);
                onSubmit?.();
            }
        } else if (e.key === "Escape" && open) {
            // Close only the list, not the dialog around it.
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
        }
    };

    return (
        <div className="relative w-full">
            <input
                type="text"
                ref={inputRef}
                data-no-scanner
                autoComplete="off"
                className="input w-full"
                placeholder={machines === null ? "Loading machines…" : "Search machine no."}
                value={manual ? value : open ? query : value}
                onFocus={(e) => {
                    if (manual) load();
                    setQuery("");
                    setIndex(-1);
                    setOpen(true);
                    e.target.select();
                }}
                onBlur={() => {
                    const exact = (machines ?? []).find((m) => m.toLowerCase() === q);
                    if (open && exact) onChange(exact);
                    setOpen(false);
                }}
                onChange={(e) => {
                    if (manual) return onChange(e.target.value);
                    setQuery(e.target.value);
                    setIndex(0);
                    setOpen(true);
                    onChange(""); // a half-typed search must not submit the old pick
                }}
                onKeyDown={onKeyDown}
            />

            {open && !manual && machines && (
                <ul
                    className="absolute left-0 right-0 top-full z-10 mt-1 max-h-48 overflow-y-auto rounded-box border border-base-300 bg-base-100 p-1 shadow-xl"
                    onMouseDown={(e) => e.preventDefault()} // keep focus in the input
                >
                    {matches.length === 0 && <li className="px-2 py-1 text-xs opacity-60">No machine found</li>}
                    {matches.map((m, i) => (
                        <li key={m} ref={i === index ? (el) => el?.scrollIntoView({ block: "nearest" }) : null}>
                            <button
                                type="button"
                                tabIndex={-1}
                                className={clsx(
                                    "w-full rounded px-2 py-1 text-left text-sm hover:bg-base-200",
                                    (i === index || m === value) && "bg-base-200 font-bold",
                                )}
                                onClick={() => pick(m)}
                            >
                                {m}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
