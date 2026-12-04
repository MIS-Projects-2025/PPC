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
