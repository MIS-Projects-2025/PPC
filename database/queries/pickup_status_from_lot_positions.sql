SELECT
    l.lot_id                  AS lotid,
    l.partname,
    l.qty                     AS lot_qty,
    l.status                  AS lot_status,
    -- pickup info
    p.DATE_CREATED            AS pickup_date,
    lp.assigned_at,
    p.id_pickup,
    p.QTY                     AS pickup_qty,
    p.PACKAGE,
    p.LC,
    p.no_of_box,
    p.box_group_id,
    p.box_details,
    p.factory,
    p.ADDED_BY                AS pickup_added_by,
    -- current position / what's happening now
    lp.id                     AS position_id,
    lp.rack_slot_id,
    lp.rack_page_id,
    lp.production_line_id,
    lp.box_count,
    lp.assigned_by
FROM ppc.lot_positions lp
JOIN ppc.lots l
      ON l.id = lp.lot_id
JOIN ppc.ppc_pickupdb p
      ON p.LOTID = l.lot_id
WHERE lp.released_at IS NULL            -- still in the rack (current)
  AND lp.presumed_released_at IS NULL   -- not presumed released
ORDER BY lp.assigned_at DESC, p.DATE_CREATED DESC;