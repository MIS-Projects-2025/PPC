import { blockKey, layoutFromBlocks } from "@/Constants/rackLayout";
import { useMutation } from "@/Hooks/useMutation";
import { useToast } from "@/Hooks/useToast";
import formatLocalTime from "@/Utils/formatLocalTime";
import { Head, Link, router } from "@inertiajs/react";
import clsx from "clsx";
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { Toaster } from "react-hot-toast";
import { FiLayout } from "react-icons/fi";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const RELOAD_ONLY = ["slots", "racks", "recommendations"];
const reload = () => router.reload({ only: RELOAD_ONLY, preserveState: true, preserveScroll: true });

const Dash = createContext(null);
const useDash = () => useContext(Dash);

const num = (v, d = 0) =>
    v == null || v === "" || Number.isNaN(Number(v))
        ? "—"
        : Number(v).toLocaleString(undefined, { maximumFractionDigits: d });

// One hue per box size, so a slot full of mixed boxes reads at a glance.
const dimColor = (id, a = 1) => `hsl(${(Number(id) * 47) % 360} 60% 48% / ${a})`;

const maxLane = (slot) => Math.max(...slot.lanes_all);

const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content;

const STATUS = {
    ok: { label: "OK", seg: "bg-emerald-500/15", fill: "bg-emerald-500/70", chip: "bg-emerald-500/30" },
    overcap: { label: "Over cap", seg: "bg-orange-500/15", fill: "bg-orange-500/70", chip: "bg-orange-500/30" },
    overflow: { label: "Exceeds slot", seg: "bg-rose-500/20", fill: "bg-rose-600/80", chip: "bg-rose-500/30" },
    unknown: { label: "Unknown box info", seg: "bg-amber-400/20", fill: "bg-amber-500/70", chip: "bg-amber-400/40" },
    nogeo: { label: "Not tracked", seg: "bg-base-300", fill: "bg-base-content/30", chip: "bg-base-300" },
    empty: { label: "Empty", seg: "bg-base-100", fill: "bg-base-100", chip: "bg-base-100 border border-base-300" },
    disabled: { label: "Disabled", seg: "bg-black", fill: "bg-black", chip: "bg-black text-white" },
};
const STATUS_ORDER = ["ok", "overcap", "overflow", "unknown", "nogeo", "empty", "disabled"];

const slotStatus = (s) => {
    if (!s.is_active) return "disabled";
    if (!s.has_geometry) return "nogeo";
    if (s.issues.includes("overflow") || s.issues.includes("too_tall")) return "overflow";
    if (s.issues.includes("unknown_box_info")) return "unknown";
    if (s.issues.includes("over_cap")) return "overcap";
    return s.lot_count === 0 ? "empty" : "ok";
};

const ISSUE_TEXT = {
    no_geometry: "Not tracked, or length/height missing. The model never recommends this slot.",
    unknown_box_info: "A lot here has no usable box info, so the model skips this slot.",
    overflow: "The boxes need more length than the slot has.",
    over_cap: "Past the utilization cap. The model sees it as full, but the boxes still fit physically.",
    too_tall: "A box is taller than the slot height minus clearance.",
};

const matchesFilter = (slot, r, filter) => {
    if (!filter) return true;
    if (filter === "didnt_fit") return (r?.didnt_fit ?? 0) > 0;
    if (filter === "contradicted") return (r?.contradicted ?? 0) > 0;
    return slotStatus(slot) === filter;
};

const itemTip = (e, it) =>
    [
        e.lots.map((l) => l.id).join(", "),
        `${it.name} · ${num(it.length)}×${num(it.height)} · ${it.boxes} boxes`,
        `${it.columns} columns × ${it.per_column} high · takes ${num(it.footprint)} of length`,
        it.depth_units >= 2 ? "full depth (both lanes)" : "mini (one lane)",
        e.presumed ? "presumed released: counted only in the first tier" : null,
        it.too_tall ? "TALLER THAN THE SLOT" : null,
    ]
        .filter(Boolean)
        .join("\n");

// ---------------------------------------------------------------------------
// the bar: one slot drawn along its length, two lanes deep
// ---------------------------------------------------------------------------

function SlotBar({ slot, tall = false }) {
    const { settings } = useDash();
    const margin = settings.end_margin;
    const gapLen = settings.column_gap;

    const contentEnd = margin + maxLane(slot);
    const extent = Math.max(slot.has_geometry ? slot.length : 0, contentEnd, 1);
    const pct = (v) => `${(v / extent) * 100}%`;

    const laneH = tall ? 44 : 9;
    const pad = tall ? 5 : 2;
    const gap = tall ? 4 : 2;
    const laneTop = (l) => pad + l * (laneH + gap);
    const hatch = {
        backgroundImage: "repeating-linear-gradient(45deg, rgba(120,120,120,.35) 0 3px, transparent 3px 6px)",
    };

    return (
        <div className="relative w-full" style={{ height: pad * 2 + laneH * 2 + gap }}>
            {slot.has_geometry ? (
                <>
                    <div
                        className="absolute inset-y-0 left-0 rounded-sm border border-base-content/40 bg-base-100"
                        style={{ width: pct(slot.length) }}
                    />
                    <div className="absolute inset-y-0" style={{ left: 0, width: pct(margin), ...hatch }} />
                    <div
                        className="absolute inset-y-0"
                        style={{ left: pct(slot.length - margin), width: pct(margin), ...hatch }}
                    />
                    <div
                        className="absolute inset-y-0 border-l border-dashed border-warning"
                        style={{ left: pct(margin + slot.cap) }}
                        title="Utilization cap"
                    />
                    {extent > slot.length && (
                        <div
                            className="absolute inset-y-0 right-0 border-l-2 border-rose-600 bg-rose-500/25"
                            style={{ left: pct(slot.length) }}
                            title="Beyond the end of the slot"
                        />
                    )}
                </>
            ) : (
                <div className="absolute inset-0 rounded-sm border border-dashed border-base-content/30" />
            )}

            {slot.entries.flatMap((e) =>
                e.items.flatMap((it) =>
                    it.placements.map((pl, k) => (
                        <div
                            key={`${e.key}-${it.dimension_id}-${pl.lane}`}
                            title={itemTip(e, it)}
                            className={clsx("absolute flex overflow-hidden", e.presumed && "opacity-60")}
                            style={{
                                left: pct(margin + pl.start),
                                width: pct(pl.len),
                                top: laneTop(pl.lane),
                                height: laneH,
                                outline: `1px ${e.presumed ? "dashed" : "solid"} ${
                                    it.too_tall ? "#e11d48" : dimColor(it.dimension_id)
                                }`,
                                outlineOffset: -1,
                                background: dimColor(it.dimension_id, 0.22),
                            }}
                        >
                            {tall &&
                                Array.from({ length: it.columns }, (_, i) => (
                                    <div
                                        key={i}
                                        className="h-full shrink-0"
                                        style={{
                                            width: `${(it.length / pl.len) * 100}%`,
                                            marginRight: `${(gapLen / pl.len) * 100}%`,
                                            background: dimColor(it.dimension_id, 0.5),
                                        }}
                                    />
                                ))}
                            {tall && k === 0 && (
                                <span className="pointer-events-none absolute inset-0 flex items-center truncate px-1 text-[10px] font-bold">
                                    {it.name} ×{it.boxes}
                                </span>
                            )}
                        </div>
                    )),
                ),
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// lots of a slot (hover panel + detail modal)
// ---------------------------------------------------------------------------

function ItemLine({ slot, it }) {
    const { settings } = useDash();
    const stack = Math.min(it.boxes, it.per_column) * it.height;
    const limit = slot.has_geometry ? slot.height - settings.height_clearance : null;

    return (
        <div className={clsx("text-[11px]", it.too_tall && "text-error")}>
            <b>{it.name}</b> {num(it.length)}×{num(it.height)} · {it.boxes} {it.boxes === 1 ? "box" : "boxes"} ·{" "}
            {it.columns} col × {it.per_column} high ({num(stack)}/{num(limit)} tall) · takes {num(it.footprint)} ·{" "}
            {it.depth_units >= 2 ? "full depth" : "mini"}
        </div>
    );
}

function EntryList({ slot }) {
    const { askRelease } = useDash();

    return (
        <div className="flex flex-col gap-1.5">
            {slot.entries.map((e) => (
                <div
                    key={e.key}
                    className={clsx(
                        "rounded border p-1.5",
                        e.presumed ? "border-dashed border-base-content/40" : "border-base-300",
                    )}
                >
                    <div className="flex flex-wrap items-center gap-1">
                        {e.lots.map((l) => (
                            <span
                                key={l.pk}
                                title={`${l.partname ?? "no partname"} · qty ${num(l.qty)}`}
                                className="inline-flex items-center gap-1 rounded bg-base-200 px-1 text-xs font-bold"
                            >
                                {l.id}
                                {l.aged && <span className="text-warning">aged</span>}
                                <button
                                    type="button"
                                    className="btn btn-error btn-xs h-4 min-h-0 px-1 text-[10px]"
                                    onClick={() => askRelease(l)}
                                >
                                    release
                                </button>
                            </span>
                        ))}
                        {e.presumed && <span className="badge badge-ghost badge-xs">presumed released</span>}
                    </div>
                    {e.items.map((it) => (
                        <ItemLine key={it.dimension_id} slot={slot} it={it} />
                    ))}
                </div>
            ))}

            {slot.unknown_lots.map((l) => (
                <div
                    key={l.pk}
                    className="flex items-center gap-1 rounded border border-warning/60 p-1.5 text-[11px]"
                >
                    <b>{l.id}</b>
                    <span className="text-warning">no usable box info, not counted</span>
                    <button
                        type="button"
                        className="btn btn-error btn-xs ml-auto h-4 min-h-0 px-1 text-[10px]"
                        onClick={() => askRelease(l)}
                    >
                        release
                    </button>
                </div>
            ))}

            {slot.entries.length === 0 && slot.unknown_lots.length === 0 && (
                <div className="py-2 text-center text-xs opacity-60">No lots in this slot.</div>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------
// the floor: shelves placed by the layout editor
// ---------------------------------------------------------------------------

function SlotRow({ index, slot, isHovered, onHover }) {
    const { openDetail, rec } = useDash();
    const st = STATUS[slotStatus(slot)];
    const r = rec[slot.id];
    const lanes = slot.lanes_all.map((l) => slot.cap - l);

    return (
        <button
            type="button"
            onMouseEnter={() => onHover(slot.id)}
            onFocus={() => onHover(slot.id)}
            onClick={() => {
                onHover(slot.id);
                openDetail(slot.id);
            }}
            className={clsx(
                "flex w-full shrink-0 flex-col gap-1 rounded border px-2 py-1 text-left transition-colors",
                isHovered ? "border-primary" : "border-base-300",
            )}
        >
            <span className="flex items-center gap-2 text-sm">
                <span className="w-3 text-center font-black">{index}</span>
                <span className="font-semibold">{slot.label}</span>
                <span className={clsx("rounded px-1 text-[10px] font-bold", st.chip)}>{st.label}</span>
                <span className="ml-auto text-[11px] opacity-80">
                    {slot.has_geometry ? `${num(maxLane(slot))} / ${num(slot.usable)}` : "no geometry"}
                </span>
            </span>
            <SlotBar slot={slot} />
            <span className="flex flex-wrap gap-x-2 text-[10px] opacity-75">
                <span>
                    {num(slot.length)}×{num(slot.height)}
                </span>
                <span>
                    {slot.lot_count} {slot.lot_count === 1 ? "lot" : "lots"}
                </span>
                <span>{slot.boxes_total} boxes</span>
                {slot.has_geometry && (
                    <span className={clsx(Math.min(...lanes) < 0 && "text-error")}>
                        free {num(Math.min(...lanes))} / mini {num(Math.max(...lanes))}
                    </span>
                )}
                {(r?.didnt_fit ?? 0) > 0 && <span className="font-bold text-error">✗ {r.didnt_fit} didn't fit</span>}
            </span>
        </button>
    );
}

function ShelfBlock({ block, box, canvas, isOpen, setOpenId }) {
    const { slotsById, rec, filter } = useDash();
    const slots = block.slotIds.map((id) => slotsById[id]).filter(Boolean);

    // Open toward the side with more room, and cap the lists to that room (same approach as the stock dialog).
    const wrapRef = useRef(null);
    const [room, setRoom] = useState(null);
    const [hoverId, setHoverId] = useState(null);

    useLayoutEffect(() => {
        if (!isOpen || !wrapRef.current) return;

        const r = wrapRef.current.getBoundingClientRect();
        let top = 0;
        let bottom = window.innerHeight;
        let left = 0;
        let right = window.innerWidth;

        for (let el = wrapRef.current.parentElement; el; el = el.parentElement) {
            const cs = getComputedStyle(el);
            const clipsY = /(auto|scroll|hidden|clip)/.test(cs.overflowY);
            const clipsX = /(auto|scroll|hidden|clip)/.test(cs.overflowX);
            if (!clipsX && !clipsY) continue;

            const p = el.getBoundingClientRect();
            if (clipsY) {
                top = Math.max(top, p.top);
                bottom = Math.min(bottom, p.bottom);
            }
            if (clipsX) {
                left = Math.max(left, p.left);
                right = Math.min(right, p.right);
            }
        }

        setRoom({ above: r.top - top, below: bottom - r.bottom, left: r.right - left, right: right - r.left });
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) setHoverId(null);
    }, [isOpen]);

    const openBelow = room ? room.below >= room.above : box.y < canvas.h / 2;
    const maxListHeight = room ? Math.max(200, (openBelow ? room.below : room.above) - 56) : undefined;
    const alignRight = room ? room.left > room.right : box.x > canvas.w / 2;

    const hoverSlot = hoverId != null ? slots.find((s) => s.id === hoverId) : null;
    const showLots = hoverSlot && hoverSlot.entries.length + hoverSlot.unknown_lots.length > 0;
    const vertical = box.h > box.w;
    const flagged = slots.some((s) => (rec[s.id]?.didnt_fit ?? 0) > 0);

    return (
        <div
            className="absolute"
            data-shelf-id={block.id}
            ref={wrapRef}
            style={{
                left: `${(box.x / canvas.w) * 100}%`,
                top: `${(box.y / canvas.h) * 100}%`,
                width: `${(box.w / canvas.w) * 100}%`,
                height: `${(box.h / canvas.h) * 100}%`,
                zIndex: isOpen ? 40 : 10,
                containerType: "size",
            }}
            onMouseEnter={() => setOpenId(block.id)}
            onMouseLeave={() => setOpenId(null)}
            onFocus={() => setOpenId(block.id)}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) setOpenId(null);
            }}
        >
            <button
                type="button"
                onClick={() => setOpenId(block.id)}
                aria-label={`Shelf ${block.label}`}
                aria-expanded={isOpen}
                title={`${block.rackLabel} · Shelf ${block.label}`}
                className={clsx(
                    "relative flex h-full w-full overflow-hidden rounded-md border transition-colors",
                    vertical && "flex-col",
                    isOpen ? "border-primary shadow-lg" : flagged ? "border-error" : "border-base-content/40",
                )}
            >
                {slots.map((slot) => {
                    const m = STATUS[slotStatus(slot)];
                    const used = slot.usable > 0 ? Math.min(1, maxLane(slot) / slot.usable) : 0;
                    const hit = matchesFilter(slot, rec[slot.id], filter);

                    return (
                        <span
                            key={slot.id}
                            className={clsx(
                                "relative flex-1 overflow-hidden border-base-content/20",
                                vertical ? "border-b last:border-b-0" : "border-r last:border-r-0",
                                m.seg,
                                !hit && "opacity-20",
                            )}
                        >
                            {used > 0 && (
                                <span
                                    className={clsx(
                                        "absolute",
                                        m.fill,
                                        vertical ? "inset-y-0 left-0" : "inset-x-0 bottom-0",
                                    )}
                                    style={vertical ? { width: `${used * 100}%` } : { height: `${used * 100}%` }}
                                />
                            )}
                            {(rec[slot.id]?.didnt_fit ?? 0) > 0 && (
                                <span className="absolute right-0.5 top-0 text-[9px] font-black text-error">✗</span>
                            )}
                        </span>
                    );
                })}
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span
                        className="rounded bg-base-100/90 px-1 font-black leading-tight"
                        style={{ fontSize: "clamp(8px, 40cqmin, 28px)" }}
                    >
                        {block.label}
                    </span>
                </span>
            </button>

            {isOpen && (
                <div
                    className={clsx(
                        "absolute",
                        openBelow ? "top-full pt-1" : "bottom-full pb-1",
                        alignRight ? "right-0" : "left-0",
                    )}
                >
                    {/* The slot list stays on the block's side. The lots panel touches it (padding, not margin),
                        so the cursor can cross from a slot row into the lots. */}
                    <div className={clsx("flex", alignRight && "flex-row-reverse")}>
                        <div
                            className={clsx(
                                "w-80 shrink-0 rounded-lg border border-base-300 bg-base-100 p-1.5 shadow-2xl",
                                openBelow ? "self-start" : "self-end",
                            )}
                        >
                            <div className="px-1 pb-1 text-sm font-bold">
                                {block.rackLabel} · Shelf {block.label}
                            </div>
                            <div className="flex flex-col gap-1 overflow-y-auto" style={{ maxHeight: maxListHeight }}>
                                {slots.map((slot, i) => (
                                    <SlotRow
                                        key={slot.id}
                                        index={i + 1}
                                        slot={slot}
                                        isHovered={hoverId === slot.id}
                                        onHover={setHoverId}
                                    />
                                ))}
                            </div>
                        </div>

                        {showLots && (
                            <div className={clsx("flex", alignRight ? "pr-1" : "pl-1")}>
                                <div className="w-96 rounded-lg border border-base-300 bg-base-100 p-1.5 shadow-2xl">
                                    <div className="flex items-baseline gap-2 px-1 pb-1">
                                        <span className="text-sm font-bold">Slot {hoverSlot.label}</span>
                                        <span className="text-[11px] opacity-70">
                                            {hoverSlot.lot_count} {hoverSlot.lot_count === 1 ? "lot" : "lots"} ·{" "}
                                            {hoverSlot.boxes_total} boxes
                                        </span>
                                        <span className="ml-auto text-[10px] opacity-50">click the slot for detail</span>
                                    </div>
                                    <div className="overflow-y-auto" style={{ maxHeight: maxListHeight }}>
                                        <EntryList slot={hoverSlot} />
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

function FloorSection({ map, racks, pageKey }) {
    const [openId, setOpenId] = useState(null);

    const floor = useMemo(() => ({ width: map?.width ?? 0, height: map?.height ?? 0 }), [map]);
    const layout = useMemo(() => layoutFromBlocks(map?.blocks ?? []) ?? {}, [map]);

    // Every key in rack.shelves ("A", "B", ...) is one block on the map holding that shelf's slots.
    const placed = useMemo(() => {
        const blocks = racks.flatMap((rack) =>
            Object.entries(rack.shelves ?? {}).map(([label, slotIds]) => ({
                id: blockKey(rack.id, label),
                label,
                rackLabel: rack.label,
                slotIds,
            })),
        );

        // Shelves without a saved position go in a strip below the floor.
        const cols = Math.max(1, Math.floor(floor.width / 2));
        let unmapped = 0;
        return blocks.map((block) => {
            const spot = layout[block.id];
            if (spot) return { block, box: spot, mapped: true };
            const i = unmapped++;
            return {
                block,
                mapped: false,
                box: { x: (i % cols) * 2, y: floor.height + 1 + Math.floor(i / cols), w: 2, h: 1 },
            };
        });
    }, [racks, layout, floor]);

    useEffect(() => {
        if (openId == null) return undefined;
        const onDown = (e) => {
            if (!e.target.closest?.("[data-shelf-id]")) setOpenId(null);
        };
        const onKey = (e) => e.key === "Escape" && setOpenId(null);
        document.addEventListener("pointerdown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("pointerdown", onDown);
            document.removeEventListener("keydown", onKey);
        };
    }, [openId]);

    const canvas = {
        w: Math.max(1, floor.width, ...placed.map((p) => p.box.x + p.box.w)),
        h: Math.max(1, floor.height, ...placed.map((p) => p.box.y + p.box.h)),
    };
    const hasUnmapped = placed.some((p) => !p.mapped);

    return (
        <section>
            <h3 className="mb-1 text-sm font-bold uppercase tracking-tight">
                <Link
                    href={route("rack.layout-editor", pageKey)}
                    className="group inline-flex items-center gap-1.5 hover:text-blue-600"
                    title="Open layout editor"
                >
                    {pageKey}
                    <FiLayout className="text-xs" />
                    <span className="text-xs font-thin opacity-50 transition-opacity group-hover:opacity-100">
                        EDIT
                    </span>
                </Link>
            </h3>

            {!map || map.id == null ? (
                <div className="rounded-lg border border-dashed border-base-300 p-4 text-xs text-base-content/70">
                    No floor map saved for this page yet. Open the layout editor to place its shelves.
                </div>
            ) : (
                <div className="rounded-lg border border-base-300 bg-base-200/40 p-4">
                    <div
                        className="relative mx-auto w-full"
                        style={{
                            aspectRatio: `${canvas.w} / ${canvas.h}`,
                            maxWidth: `calc((100vh - 14rem) * ${canvas.w / canvas.h})`,
                        }}
                    >
                        {hasUnmapped && (
                            <div
                                className="absolute text-[10px] text-warning"
                                style={{ left: 0, top: `${((floor.height + 0.4) / canvas.h) * 100}%` }}
                            >
                                Not placed yet (use the layout editor)
                            </div>
                        )}
                        {placed.map(({ block, box }) => (
                            <ShelfBlock
                                key={block.id}
                                block={block}
                                box={box}
                                canvas={canvas}
                                isOpen={openId === block.id}
                                setOpenId={setOpenId}
                            />
                        ))}
                    </div>
                </div>
            )}
        </section>
    );
}

// ---------------------------------------------------------------------------
// slot detail: full-size bar, numbers, edit, contents, recommendation history
// ---------------------------------------------------------------------------

function Stat({ label, value, bad = false }) {
    return (
        <div className="rounded border border-base-300 p-2">
            <div className="text-[10px] opacity-60">{label}</div>
            <div className={clsx("text-sm font-bold", bad && "text-error")}>{value}</div>
        </div>
    );
}

function SlotDetail({ slot, onClose }) {
    const { settings, rec, rackLabelById } = useDash();
    const toast = useToast();
    const r = rec[slot.id];
    const st = STATUS[slotStatus(slot)];

    const [form, setForm] = useState({ length: "", height: "", tracked: false });
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        setForm({ length: slot.length ?? "", height: slot.height ?? "", tracked: !!slot.tracked });
    }, [slot.id, slot.length, slot.height, slot.tracked]);

    const dirty =
        String(form.length) !== String(slot.length ?? "") ||
        String(form.height) !== String(slot.height ?? "") ||
        form.tracked !== !!slot.tracked;

    const save = async () => {
        setSaving(true);
        try {
            const res = await fetch(route("rack.rack-slot.geometry", { id: slot.id }), {
                method: "PATCH",
                headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-TOKEN": csrf() },
                body: JSON.stringify({
                    length: form.length === "" ? null : Number(form.length),
                    height: form.height === "" ? null : Number(form.height),
                    tracked: form.tracked,
                }),
            });
            const data = await res.json().catch(() => ({}));

            if (!res.ok) {
                toast.error(Object.values(data?.errors ?? {}).flat()[0] ?? data?.message ?? "Could not save the slot.");
                return;
            }

            toast.success(`Saved slot ${slot.label}`);
            reload();
        } catch (error) {
            console.error(error);
            toast.error("Network error. The slot was not saved.");
        } finally {
            setSaving(false);
        }
    };

    const freeCap = slot.lanes_all.map((l) => slot.cap - l);
    const freeUse = slot.lanes_all.map((l) => slot.usable - l);
    const confirmedDiffers = slot.lanes_confirmed.some((v, i) => v !== slot.lanes_all[i]);

    return (
        <div className="modal modal-open z-50" onClick={onClose}>
            <div
                className="modal-box max-h-[calc(100vh-3rem)] w-11/12 max-w-5xl overflow-y-auto"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="mb-3 flex items-center gap-2">
                    <h3 className="text-lg font-bold">
                        {rackLabelById[slot.rack_id] ?? "Rack"} · Slot {slot.label}
                    </h3>
                    <span className={clsx("rounded px-1.5 text-xs font-bold", st.chip)}>{st.label}</span>
                    {slot.is_manually_full && <span className="badge badge-error badge-sm">marked full</span>}
                    <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={onClose}>
                        Close
                    </button>
                </div>

                <SlotBar slot={slot} tall />
                <div className="mt-1 flex flex-wrap gap-x-4 text-[10px] opacity-70">
                    <span>Top lane is lane 1, bottom is lane 2. Full-depth boxes use both.</span>
                    <span>Hatched = end margin</span>
                    <span>Dashed line = utilization cap</span>
                    <span>Red zone = past the slot end</span>
                    <span>Faded, dashed outline = presumed released</span>
                    <span>Drawn in the model's counting order, not the physical order.</span>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                    <Stat label="Slot length × height" value={`${num(slot.length)} × ${num(slot.height)}`} />
                    <Stat
                        label={`Usable (length − 2×${num(settings.end_margin)} margin)`}
                        value={num(slot.usable)}
                    />
                    <Stat label={`Cap (${num(settings.utilization_cap * 100)}% of usable)`} value={num(slot.cap, 1)} />
                    <Stat label="Lots · boxes" value={`${slot.lot_count} · ${slot.boxes_total}`} />
                    <Stat
                        label="Used, lane 1 / lane 2"
                        value={`${num(slot.lanes_all[0])} / ${num(slot.lanes_all[1])}`}
                        bad={slot.has_geometry && maxLane(slot) > slot.usable}
                    />
                    <Stat
                        label="Used without presumed-released"
                        value={
                            confirmedDiffers
                                ? `${num(slot.lanes_confirmed[0])} / ${num(slot.lanes_confirmed[1])}`
                                : "same"
                        }
                    />
                    <Stat
                        label="Free to cap: full depth / mini"
                        value={slot.has_geometry ? `${num(Math.min(...freeCap))} / ${num(Math.max(...freeCap))}` : "—"}
                        bad={slot.has_geometry && Math.min(...freeCap) < 0}
                    />
                    <Stat
                        label="Free physically: full depth / mini"
                        value={slot.has_geometry ? `${num(Math.min(...freeUse))} / ${num(Math.max(...freeUse))}` : "—"}
                        bad={slot.has_geometry && Math.min(...freeUse) < 0}
                    />
                </div>

                {slot.issues.length > 0 && (
                    <ul className="mt-3 list-inside list-disc text-xs text-warning">
                        {slot.issues.map((i) => (
                            <li key={i}>{ISSUE_TEXT[i] ?? i}</li>
                        ))}
                    </ul>
                )}

                <div className="mt-4 rounded border border-base-300 p-2">
                    <div className="mb-1 text-xs font-bold">Slot dimensions</div>
                    <div className="flex flex-wrap items-end gap-3">
                        <label className="flex flex-col text-[11px]">
                            Length
                            <input
                                type="number"
                                min="0"
                                step="any"
                                className="input input-sm w-28"
                                value={form.length}
                                onChange={(e) => setForm((f) => ({ ...f, length: e.target.value }))}
                            />
                        </label>
                        <label className="flex flex-col text-[11px]">
                            Height
                            <input
                                type="number"
                                min="0"
                                step="any"
                                className="input input-sm w-28"
                                value={form.height}
                                onChange={(e) => setForm((f) => ({ ...f, height: e.target.value }))}
                            />
                        </label>
                        <label className="flex cursor-pointer items-center gap-2 pb-1 text-xs">
                            <input
                                type="checkbox"
                                className="checkbox checkbox-sm checkbox-primary"
                                checked={form.tracked}
                                onChange={(e) => setForm((f) => ({ ...f, tracked: e.target.checked }))}
                            />
                            Tracked by the recommendation model
                        </label>
                        <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!dirty || saving}
                            onClick={save}
                        >
                            {saving ? "Saving…" : "Save slot"}
                        </button>
                    </div>
                    <div className="mt-1 text-[10px] opacity-60">
                        Height also decides how many boxes stack per column, so changing it changes the length the boxes
                        take.
                    </div>
                </div>

                <div className="mt-4 grid gap-4 md:grid-cols-2">
                    <div>
                        <div className="mb-1 text-xs font-bold">Boxes in this slot</div>
                        <EntryList slot={slot} />
                    </div>

                    <div>
                        <div className="mb-1 text-xs font-bold">Recommendation history</div>
                        {!r ? (
                            <div className="text-xs opacity-60">Nothing recommended or placed here in this period.</div>
                        ) : (
                            <>
                                <div className="mb-2 grid grid-cols-4 gap-1">
                                    <Stat label="Recommended" value={r.recommended} />
                                    <Stat label="Followed" value={r.followed} />
                                    <Stat label="Didn't fit" value={r.didnt_fit} bad={r.didnt_fit > 0} />
                                    <Stat label="Model said no" value={r.contradicted} bad={r.contradicted > 0} />
                                </div>
                                <div className="flex flex-col gap-1">
                                    {r.recent.map((x, i) => (
                                        <div key={i} className="rounded border border-base-300 px-2 py-1 text-[11px]">
                                            <b>{x.lot ?? "?"}</b>{" "}
                                            {x.kind === "recommended"
                                                ? `was recommended here${
                                                      x.adherence ? `, placement ${x.adherence}` : ", not committed"
                                                  }`
                                                : "was placed here without a recommendation for this slot"}
                                            {x.didnt_fit && <span className="font-bold text-error"> · didn't fit</span>}
                                            {x.contradicted && (
                                                <span className="font-bold text-warning">
                                                    {" "}
                                                    · model said it would not fit
                                                </span>
                                            )}
                                            <span className="ml-1 opacity-60">{formatLocalTime(x.at)}</span>
                                        </div>
                                    ))}
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// release (same endpoint and withdrawer rule as the lot-upstream page)
// ---------------------------------------------------------------------------

function ReleaseDialog({ target, onClose }) {
    const toast = useToast();
    const { mutate, isLoading } = useMutation();
    const [emp, setEmp] = useState("");
    const [machine, setMachine] = useState("");
    const machineRef = useRef(null);

    const submit = async () => {
        const withdrawer_id = emp.trim().replace(/^0+/, "");
        if (!withdrawer_id) {
            toast.error("Scan or enter the withdrawer ID first.");
            return;
        }

        if (!machine) {
            machineRef.current?.focus();
            toast.error("Pick the machine first.");
            return;
        }
        if (isLoading) return;

        try {
            const res = await mutate(route("lot-upstream.release"), {
                cancelPrevious: false,
                method: "POST",
                body: { lot_id: target.lot_id, withdrawer_id, machine_num: machine, partname: target.partname || null },
            });
            const others = (res?.data?.also_released ?? []).map((l) => l.lot_id);
            toast.success(
                others.length ? `Released ${target.lot_id} + ${others.join(" + ")}` : `Released ${target.lot_id}`,
            );
            reload();
            onClose();
        } catch (error) {
            toast.error(error?.message || "Release failed");
        }
    };

    return (
        <div className="modal modal-open z-[60]" onClick={onClose}>
            <div className="overflow-visible modal-box w-96 max-w-[calc(100vw-2rem)]" onClick={(e) => e.stopPropagation()}>
                <h3 className="mb-3 text-center text-lg font-bold">Scan or enter withdrawer ID</h3>

                {target.group.length > 1 && (
                    <div className="mb-1 text-[11px] opacity-70">
                        These lots share the same external group, so they are released together.
                    </div>
                )}
                <div className="mb-3 text-sm">
                    Releasing{" "}
                    <span className="badge badge-primary badge-sm h-auto whitespace-normal py-0.5">
                        {target.group.join(" + ")}
                    </span>
                </div>

                <div className="flex flex-col gap-2">
                    <input
                        type="text"
                        autoFocus
                        placeholder="Employee ID"
                        className="input w-full"
                        value={emp}
                        onChange={(e) => setEmp(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") {
                                e.preventDefault();
                                if (machine) submit();
                                else machineRef.current?.focus();
                            }
                        }}
                    />
                    
                    <MachineSelect inputRef={machineRef} value={machine} onChange={setMachine} onSubmit={submit} />

                    <button type="button" className="btn btn-primary" disabled={isLoading} onClick={submit}>
                        {isLoading ? "Releasing…" : "Release"}
                    </button>
                </div>
                <button type="button" className="btn btn-ghost btn-sm mt-3 w-full" onClick={onClose}>
                    Cancel
                </button>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// header strip
// ---------------------------------------------------------------------------

function Summary({ slots, recommendations, filter, setFilter, days }) {
    const t = recommendations.totals;

    const counts = useMemo(() => {
        const c = {};
        slots.forEach((s) => {
            const k = slotStatus(s);
            c[k] = (c[k] ?? 0) + 1;
        });
        return c;
    }, [slots]);

    const chips = [
        ...STATUS_ORDER.map((k) => [k, STATUS[k].label, counts[k] ?? 0]),
        ["didnt_fit", "Reported didn't fit", recommendations.slots.filter((r) => r.didnt_fit > 0).length],
        ["contradicted", "Model said no, used anyway", recommendations.slots.filter((r) => r.contradicted > 0).length],
    ];

    return (
        <div className="mb-3 flex flex-col gap-2 rounded-lg border border-base-300 bg-base-100 p-2">
            <div className="flex flex-wrap items-center gap-1">
                <span className="mr-1 text-xs opacity-60">Highlight slots:</span>
                {chips.map(([k, label, n]) => (
                    <button
                        key={k}
                        type="button"
                        className={clsx("btn btn-xs", filter === k ? "btn-primary" : "btn-outline")}
                        onClick={() => setFilter(filter === k ? null : k)}
                    >
                        {label} <b>{n}</b>
                    </button>
                ))}
            </div>
            <div className="text-[11px] opacity-80">
                Last {days} days: {t.requests} recommendation requests · {t.committed} stocked · followed fully{" "}
                {t.followed} · partly {t.partial} · ignored {t.ignored} · none offered {t.no_recommendation} · didn't
                fit {t.didnt_fit} · model said no {t.contradicted}
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// page
// ---------------------------------------------------------------------------

export default function SlotDashboard({
    rackPage,
    pages = [],
    racks = [],
    slots = [],
    settings,
    floorMap = null,
    recommendations = { totals: {}, slots: [] },
    recommendationsVisible = false,
    days = 30,
}) {
    const [filter, setFilter] = useState(null);
    const [detailId, setDetailId] = useState(null);
    const [releaseTarget, setReleaseTarget] = useState(null);

    const slotsById = useMemo(() => Object.fromEntries(slots.map((s) => [s.id, s])), [slots]);
    const rec = useMemo(
        () => Object.fromEntries((recommendations.slots ?? []).map((r) => [r.slot_id, r])),
        [recommendations],
    );
    const rackLabelById = useMemo(() => Object.fromEntries(racks.map((r) => [r.id, r.label])), [racks]);

    // Lots of one external group leave together, so the release dialog names all of them.
    const groupIndex = useMemo(() => {
        const m = {};
        const add = (l) => {
            if (l.release_group) (m[l.release_group] ??= new Set()).add(l.id);
        };
        slots.forEach((s) => {
            s.entries.forEach((e) => e.lots.forEach(add));
            s.unknown_lots.forEach(add);
        });
        return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, [...v]]));
    }, [slots]);

    const askRelease = useCallback(
        (lot) =>
            setReleaseTarget({
                lot_id: lot.id,
                partname: lot.partname,
                group: groupIndex[lot.release_group] ?? [lot.id],
            }),
        [groupIndex],
    );

    const openDetail = useCallback((id) => setDetailId(id), []);

    useEffect(() => {
        const onKey = (e) => {
            if (e.key !== "Escape") return;
            if (releaseTarget) setReleaseTarget(null);
            else if (detailId) setDetailId(null);
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [releaseTarget, detailId]);

    const ctx = useMemo(
        () => ({ settings, slotsById, rec, rackLabelById, filter, askRelease, openDetail }),
        [settings, slotsById, rec, rackLabelById, filter, askRelease, openDetail],
    );

    const detailSlot = detailId != null ? slotsById[detailId] : null;

    return (
        <Dash.Provider value={ctx}>
            <div className="min-h-screen w-full bg-base-200 p-3 font-mono">
                <Head title={`${rackPage.key} slot dashboard`} />
                <Toaster position="top-left" />

                <div className="mb-3 flex flex-wrap items-center gap-3">
                    <h1 className="text-xl font-extrabold">Slot dashboard</h1>

                    <div className="join">
                        {pages.map((p) => (
                            <Link
                                key={p.id}
                                href={route("slot-dashboard.index", { page: p.key, days })}
                                className={clsx("btn btn-sm join-item", p.key === rackPage.key && "btn-secondary")}
                            >
                                {p.key}
                            </Link>
                        ))}
                    </div>

                    <label className="flex items-center gap-1 text-xs">
                        Recommendation history
                        <select
                            className="select select-sm"
                            value={days}
                            onChange={(e) =>
                                router.get(
                                    route("slot-dashboard.index", { page: rackPage.key }),
                                    { days: e.target.value },
                                    { preserveState: true, preserveScroll: true },
                                )
                            }
                        >
                            {[7, 30, 90, 365].map((d) => (
                                <option key={d} value={d}>
                                    {d} days
                                </option>
                            ))}
                        </select>
                    </label>

                    <span className={clsx("badge badge-sm", recommendationsVisible ? "badge-success" : "badge-ghost")}>
                        Recommendations {recommendationsVisible ? "on" : "off"} for this page
                    </span>

                    <span className="ml-auto text-[11px] opacity-70">
                        end margin {num(settings.end_margin)} · column gap {num(settings.column_gap)} · clearance{" "}
                        {num(settings.height_clearance)} · cap {num(settings.utilization_cap * 100)}%
                    </span>
                </div>

                <Summary
                    slots={slots}
                    recommendations={recommendations}
                    filter={filter}
                    setFilter={setFilter}
                    days={days}
                />

                <FloorSection map={floorMap} racks={racks} pageKey={rackPage.key} />

                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/70">
                    {STATUS_ORDER.map((k) => (
                        <span key={k} className="flex items-center gap-1.5">
                            <span className={clsx("inline-block h-3 w-4 border border-base-content/30", STATUS[k].fill)} />
                            {STATUS[k].label}
                        </span>
                    ))}
                    <span>Fill height = longest lane used ÷ usable length. ✗ = operator reported "didn't fit".</span>
                </div>

                {detailSlot && <SlotDetail slot={detailSlot} onClose={() => setDetailId(null)} />}
                {releaseTarget && <ReleaseDialog target={releaseTarget} onClose={() => setReleaseTarget(null)} />}
            </div>
        </Dash.Provider>
    );
}
