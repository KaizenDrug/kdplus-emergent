"""Offline, restartable reconciliation for standalone MongoDB.

Run only with every POS writer and startup supervisor stopped. The durable journal
is written before the first business-record mutation. A retry rolls forward using
exact before/after document comparisons; unexpected changes stop recovery.
"""
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP
from datetime import datetime, timezone
from uuid import uuid4

from pymongo import WriteConcern
from pymongo.errors import DuplicateKeyError

ORG = "org_kdplus"
JOURNAL = "receipt_reconciliation_runs"
CENT = Decimal("0.01")
USAGE = {"SALE", "REFUND", "VOID"}
FIELDS = ("product_id", "supplier_id", "invoice_reference", "quantity", "unit_cost", "lot_number", "expiry_date")


class Blocked(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise Blocked(message)


def d(value):
    require(value is not None, "Missing numeric cost or quantity; review source records")
    result = Decimal(str(value))
    require(result.is_finite(), "Invalid numeric value")
    return result


def money(value):
    return float(d(value).quantize(CENT, rounding=ROUND_HALF_UP))


def now():
    return datetime.now(timezone.utc).isoformat()


def uid():
    return str(uuid4())


def one(db, collection, query):
    rows = list(db[collection].find({"org_id": ORG, **query}).limit(2))
    require(len(rows) == 1, f"Expected exactly one {collection} record: {query}")
    return rows[0]


def patch(steps, collection, before, changes):
    after = {**deepcopy(before), **deepcopy(changes)}
    if before != after:
        steps.append({"collection": collection, "before": before, "after": after})


def insert(steps, collection, document):
    doc = {"_id": uid(), **document}
    steps.append({"collection": collection, "before": None, "after": doc})


def receipt(db, source, receipt_id):
    require(source in ("manual", "po"), "Invalid receipt source")
    coll = "inventory_movements" if source == "manual" else "po_receipts"
    row = one(db, coll, {"id": receipt_id})
    if source == "manual":
        require(row.get("type") == "PURCHASE_RECEIPT" and
                row.get("ref_id") is None and
                not row.get("po_receipt_line_id"), "Not a manual purchase receipt")
        movement = row
    else:
        require(row.get("substitution_status") != "REJECTED", "Rejected delivery cannot be corrected")
        query = {"type": "PURCHASE_RECEIPT", "ref_id": row["po_id"], "store_id": row["store_id"],
                 "product_id": row["product_id"], "qty_change": row["qty_received"],
                 "unit_cost": row["actual_unit_cost"], "lot_id": row.get("lot_id")}
        exact = list(db.inventory_movements.find({"org_id": ORG, "po_receipt_line_id": receipt_id}).limit(2))
        if exact:
            require(len(exact) == 1 and all(exact[0].get(k) == v for k, v in query.items()),
                    "PO movement link disagrees with receipt")
            movement = exact[0]
        else:
            # Old receipts have no explicit movement ID. Require a unique match
            # and timestamps within one minute; never guess among repeated deliveries.
            movement = one(db, "inventory_movements", query)
            require(not movement.get("po_receipt_line_id"), "Movement belongs to another receipt")
            require(abs((datetime.fromisoformat(row["received_at"]) -
                         datetime.fromisoformat(movement["created_at"])).total_seconds()) <= 60,
                    "Legacy PO movement timestamp is ambiguous")
    return coll, row, movement


def level_and_product(db, store, pid):
    product = one(db, "products", {"id": pid})
    require(product.get("product_type", "REGULAR") == "REGULAR" and product.get("track_inventory") is not False,
            "Only regular inventory products are supported")
    levels = list(db.inventory_levels.find({"org_id": ORG, "product_id": pid}))
    require(all(d(l["quantity"]) == 0 for l in levels if l["store_id"] != store),
            "Product has stock at another store; moving-average cost needs manual review")
    local = [l for l in levels if l["store_id"] == store]
    require(len(local) <= 1, "Duplicate inventory levels")
    return (local[0] if local else None), product


def lot_total(db, store, pid):
    lots = list(db.inventory_lots.find({"org_id": ORG, "store_id": store, "product_id": pid}))
    require(all(d(l["quantity"]) >= 0 for l in lots), "Negative lot balance")
    return sum((d(l["quantity"]) for l in lots), Decimal(0))


def cost_basis(movement, product, old_qty, old_cost, pre_qty):
    current_avg = d(product.get("average_cost"))
    require(d(product.get("latest_cost")) == old_cost, "Latest cost differs from posted receipt; possible manual override")
    if "receipt_cost_after" in movement:
        require(current_avg == d(movement["receipt_cost_after"]), "Average cost changed after receipt")
    if "receipt_cost_before" in movement:
        prior = d(movement["receipt_cost_before"])
        expected = d(money((pre_qty * prior + old_qty * old_cost) / (pre_qty + old_qty)))
        require(expected == current_avg, "Recorded cost basis disagrees with current average")
    elif pre_qty == 0:
        require(current_avg == old_cost, "Legacy receipt cost disagrees with current average")
        prior = Decimal(0)
    else:
        raise Blocked("Legacy receipt lacks exact pre-receipt average cost; do not infer from rounded values")
    return prior


def plan(db, source, receipt_id, expected_revision):
    coll, row, movement = receipt(db, source, receipt_id)
    history = row.get("receipt_corrections", [])
    require(len(history) == expected_revision and history, "Receipt revision changed or no correction exists")
    correction = history[-1]
    require(correction.get("pending_reconciliation"), "No pending inventory correction")
    require(not row.get("receipt_reconciliation") and not row.get("cost_corrections"),
            "Previously reconciled or cost-corrected receipt requires manual review")
    after = correction["after"]
    require(set(FIELDS) <= set(after), "Incomplete correction")
    if after.get("supplier_id"):
        one(db, "suppliers", {"id": after["supplier_id"]})
    old_pid, new_pid = row["product_id"], after["product_id"]
    store = row["store_id"]
    require(not db.parked_tickets.find_one({"org_id": ORG, "store_id": store}),
            "Resolve all saved tickets at this store before reconciliation")
    old_qty, old_cost = d(movement["qty_change"]), d(movement["unit_cost"])
    new_qty, new_cost = d(after["quantity"]), d(after["unit_cost"])
    require(old_qty > 0 and new_qty >= 0 and new_cost >= 0, "Invalid receipt quantity or cost")
    require(d(movement["qty_after"]) - d(movement["qty_before"]) == old_qty,
            "Original movement quantity is inconsistent")
    pre_qty = d(movement["qty_before"])
    require(pre_qty >= 0, "Original receipt followed negative stock")
    level, product = level_and_product(db, store, old_pid)
    require(level is not None, "Missing original stock level")
    on_hand = d(level["quantity"])
    require(on_hand >= 0, "Negative stock")
    # Only sales/refunds/voids may follow the corrected receipt. Later purchases,
    # transfers, adjustments, imports and other corrections need full cost replay.
    later = list(db.inventory_movements.find({"org_id": ORG, "product_id": old_pid,
        "id": {"$ne": movement["id"]}, "created_at": {"$gte": movement["created_at"]}}).sort("created_at", 1))
    require(all(x.get("created_at") > movement["created_at"] and x.get("store_id") == store
                and x.get("type") in USAGE for x in later),
            "Later receipt/adjustment/transfer or ambiguous movement order; manual replay required")
    running = d(movement["qty_after"])
    for entry in later:
        require(d(entry["qty_before"]) == running, "Movement chain has a gap")
        running += d(entry["qty_change"])
        require(d(entry["qty_after"]) == running and running >= 0, "Movement chain is inconsistent")
    require(running == on_hand, "Ledger does not reconcile to stock on hand")
    lot = None
    tracked = bool(product.get("track_lots") or product.get("track_expiry"))
    if movement.get("lot_id"):
        lot = one(db, "inventory_lots", {"id": movement["lot_id"], "store_id": store, "product_id": old_pid})
        require(tracked and lot_total(db, store, old_pid) == on_hand, "Lot totals disagree with stock level")
        require(lot.get("status") in ("ACTIVE", "DEPLETED"), "Lot has a restricted status; manual review required")
        require(d(lot["unit_cost"]) == old_cost, "Lot cost was edited independently")
        require(not any(x.get("lot_id") is None for x in later), "Unallocated sales/refunds make receipt usage ambiguous")
        remaining = d(lot["quantity"])
        require(remaining == old_qty + sum((d(x["qty_change"]) for x in later
                if x.get("lot_id") == lot["id"]), Decimal(0)), "Lot movement chain does not reconcile")
        for key in ("lot_number", "expiry_date", "supplier_id"):
            if key in row:
                require((row.get(key) or None) == (lot.get(key) or None), f"Lot {key} was edited independently")
    else:
        require(not tracked and lot_total(db, store, old_pid) == 0, "Missing receipt lot or tracking configuration changed")
        require(not later or pre_qty == 0, "Untracked receipt usage is ambiguous with older stock")
        remaining = old_qty + sum((d(x["qty_change"]) for x in later), Decimal(0))
        require(remaining <= on_hand, "Untracked receipt remaining quantity is inconsistent")
        # Legacy PO receipts may have a reference in lot_number even when no lot exists.
        require(all(not after.get(k) or after.get(k) == row.get(k) for k in ("lot_number", "expiry_date")),
                "Untracked product cannot receive new batch or expiry metadata")
    require(0 <= remaining <= old_qty, "Receipt remaining quantity is invalid")
    used = old_qty - remaining
    require(new_qty >= used, "Corrected quantity is less than units already consumed")
    # Legacy manual receipts may lack original metadata. An omitted value must
    # not erase known current lot metadata during an unrelated correction.
    lot_fields = {key: after.get(key) for key in ("lot_number", "expiry_date", "supplier_id")}
    if lot:
        for key in lot_fields:
            if key not in row and not lot_fields[key]:
                lot_fields[key] = lot.get(key)
    changed_product = new_pid != old_pid
    require(not changed_product or (not later and used == 0 and new_qty > 0),
            "Wrong-product correction requires an untouched receipt and positive replacement quantity")
    delta = new_qty - old_qty
    stock_change = changed_product or delta != 0 or new_cost != old_cost
    prior = cost_basis(movement, product, old_qty, old_cost, pre_qty) if stock_change else None
    stamp, run_id = now(), correction["id"]
    steps = []
    common = {"org_id": ORG, "store_id": store, "created_at": stamp, "ref_id": run_id,
              "reference": row.get("receipt_number") or row.get("receipt_no") or row.get("reference"),
              "user_id": correction.get("user_id"), "user_name": correction.get("user_name"),
              "note": correction["reason"], "receipt_correction_id": run_id}

    def ledger(pid, before, change, cost, lot_id):
        if change:
            insert(steps, "inventory_movements", {**common, "id": uid(), "product_id": pid,
                   "type": "RECEIPT_CORRECTION", "qty_before": money(before),
                   "qty_change": money(change), "qty_after": money(before + change),
                   "unit_cost": money(cost), "lot_id": lot_id})

    if changed_product:
        require("receipt_latest_before" in movement and movement["receipt_latest_before"] is not None,
                "Wrong-product reversal needs exact previous latest cost")
        new_level, new_product = level_and_product(db, store, new_pid)
        require(new_product.get("active", True), "Replacement product is inactive")
        new_on_hand = d(new_level["quantity"]) if new_level else Decimal(0)
        require(new_on_hand >= 0, "Replacement stock is negative")
        new_tracked = bool(new_product.get("track_lots") or new_product.get("track_expiry"))
        require(lot_total(db, store, new_pid) == (new_on_hand if new_tracked else 0), "Replacement lot totals disagree")
        require(new_tracked or not (after.get("lot_number") or after.get("expiry_date")),
                "Replacement does not track lots or expiry")
        patch(steps, "inventory_levels", level, {"quantity": money(on_hand-old_qty), "updated_at": stamp})
        patch(steps, "products", product, {"average_cost": money(prior),
              "latest_cost": movement["receipt_latest_before"], "updated_at": stamp})
        if lot:
            patch(steps, "inventory_lots", lot, {"quantity": 0, "status": "DEPLETED", "updated_at": stamp})
        ledger(old_pid, on_hand, -old_qty, old_cost, movement.get("lot_id"))
        new_lot_id = uid() if new_tracked else None
        if new_lot_id:
            insert(steps, "inventory_lots", {"id": new_lot_id, "org_id": ORG, "store_id": store,
                   "product_id": new_pid, "quantity": money(new_qty), "unit_cost": money(new_cost),
                   "lot_number": lot_fields["lot_number"] or common["reference"] or run_id,
                   "expiry_date": lot_fields["expiry_date"], "supplier_id": lot_fields["supplier_id"],
                   "status": "ACTIVE", "received_date": stamp, "created_at": stamp, "updated_at": stamp})
        if new_level:
            patch(steps, "inventory_levels", new_level, {"quantity": money(new_on_hand+new_qty), "updated_at": stamp})
        else:
            insert(steps, "inventory_levels", {"id": uid(), "org_id": ORG, "store_id": store,
                   "product_id": new_pid, "quantity": money(new_qty), "updated_at": stamp})
        new_avg = (new_on_hand*d(new_product.get("average_cost", 0)) + new_qty*new_cost)/(new_on_hand+new_qty)
        patch(steps, "products", new_product, {"average_cost": money(new_avg), "latest_cost": money(new_cost), "updated_at": stamp})
        ledger(new_pid, new_on_hand, new_qty, new_cost, new_lot_id)
    else:
        require(on_hand + delta >= 0 and remaining + delta >= 0, "Correction would create negative stock")
        if delta:
            patch(steps, "inventory_levels", level, {"quantity": money(on_hand+delta), "updated_at": stamp})
        if stock_change:
            if new_qty == 0:
                require("receipt_latest_before" in movement and movement["receipt_latest_before"] is not None,
                        "Void requires exact previous latest cost")
                avg, latest = prior, movement["receipt_latest_before"]
            else:
                avg = (pre_qty*prior + new_qty*new_cost)/(pre_qty+new_qty)
                latest = money(new_cost)
            patch(steps, "products", product, {"average_cost": money(avg), "latest_cost": latest, "updated_at": stamp})
        if lot:
            qty = money(remaining+delta)
            patch(steps, "inventory_lots", lot, {"quantity": qty, "status": "ACTIVE" if qty > 0 else "DEPLETED",
                  "unit_cost": money(new_cost), "lot_number": lot_fields["lot_number"] or lot.get("lot_number"),
                  "expiry_date": lot_fields["expiry_date"], "supplier_id": lot_fields["supplier_id"], "updated_at": stamp})
        ledger(old_pid, on_hand, delta, new_cost if delta > 0 else old_cost, movement.get("lot_id"))

    if source == "po" and delta:
        po = one(db, "purchase_orders", {"id": row["po_id"], "store_id": store})
        require(po.get("status") in ("SENT", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED_PARTIAL"),
                "PO status needs manual review")
        items = deepcopy(po["items"])
        matching = [i for i in items if i["product_id"] == row.get("po_line_id")]
        require(len(matching) == 1, "PO line is ambiguous")
        item = matching[0]
        ordered = d(item["qty_ordered"])
        cancelled = d(item.get("qty_cancelled", 0))
        posted = list(db.po_receipts.find({"org_id": ORG, "po_id": row["po_id"], "po_line_id": row["po_line_id"],
                                            "substitution_status": {"$ne": "REJECTED"}}))
        posted_total = sum((d(r["receipt_corrections"][-1]["after"]["quantity"]) if r.get("receipt_reconciliation")
                            else d(r.get("qty_received", 0)) for r in posted), Decimal(0))
        require(posted_total == d(item["qty_received"]), "PO received quantity disagrees with receipt history")
        received = d(item["qty_received"]) + delta
        require(received >= 0 and (cancelled == 0 or received + cancelled <= ordered),
                "Correction conflicts with cancelled PO quantities")
        item.update(qty_received=money(received), qty_outstanding=money(max(Decimal(0), ordered-received-cancelled)),
                    qty_over_received=money(max(Decimal(0), received-ordered)))
        full = all(d(i["qty_received"]) >= d(i["qty_ordered"]) for i in items)
        settled = all(d(i["qty_received"])+d(i.get("qty_cancelled",0)) >= d(i["qty_ordered"]) for i in items)
        any_received = any(d(i["qty_received"]) > 0 for i in items)
        status = "RECEIVED" if full else ("CLOSED_PARTIAL" if any_received else "CANCELLED") if settled else ("PARTIALLY_RECEIVED" if any_received else "SENT")
        patch(steps, "purchase_orders", po, {"items": items, "status": status, "updated_at": stamp})

    # Historical sales/refunds are not rewritten. The audit records the cost
    # difference for the accountant, not a fabricated financial posting.
    review = bool(later and (new_cost != old_cost or delta or changed_product))
    result = {"id": run_id, "completed_at": stamp, "source": source, "receipt_id": receipt_id,
              "revision": expected_revision, "quantity_delta": money(delta),
              "original_product_id": old_pid, "corrected_product_id": new_pid,
              "corrected_product_name": (new_product if changed_product else product).get("name"),
              "corrected_lot_id": new_lot_id if changed_product else movement.get("lot_id"),
              "net_consumed_quantity": money(used), "sales_cost_review_needed": review,
              "historical_cost_difference_estimate": money(used*(new_cost-old_cost)) if review else 0,
              "related_transaction_references": sorted({x["reference"] for x in later if x.get("reference")}),
              "applied_lot_metadata": lot_fields,
              "po_supplier_review_needed": source == "po" and after.get("supplier_id") != row.get("supplier_id")}
    corrected_history = deepcopy(history)
    corrected_history[-1]["pending_reconciliation"] = False
    corrected_history[-1]["reconciliation"] = result
    patch(steps, coll, row, {"receipt_corrections": corrected_history, "receipt_reconciliation": result})
    insert(steps, "audit_logs", {**common, "id": uid(), "event": "receipt.reconciled", "record_type": "receipt",
           "record_id": receipt_id, "before": correction["before"], "after": {**after, "reconciliation": result}})
    return {"result": result, "steps": steps}


def durable(db):
    return db.with_options(write_concern=WriteConcern(w=1, j=True))


def apply_step(db, step):
    collection = db[step["collection"]]
    before, after = step["before"], step["after"]
    current = collection.find_one({"_id": after["_id"]})
    if current == after:
        return  # retry after successful write, including after crash before progress
    require(current == before, f"Unexpected change in {step['collection']} {after['_id']}; keep POS offline")
    if before is None:
        collection.insert_one(after)
    else:
        result = collection.replace_one(before, after)
        require(result.matched_count == 1, "Record changed during reconciliation")


def resume(db, run_id):
    db = durable(db)
    journal = db[JOURNAL]
    run = journal.find_one({"_id": run_id})
    require(run is not None, "Reconciliation journal not found")
    if run["state"] == "COMPLETED":
        return run["result"]
    require(run.get("active") and run["state"] == "APPLYING", "Journal is not ready to apply")
    for index, step in enumerate(run["steps"]):
        # Completed steps are skipped because later steps may update related records.
        if index < run.get("next_step", 0):
            require(db[step["collection"]].find_one({"_id": step["after"]["_id"]}) == step["after"],
                    "Previously applied record changed; keep POS offline")
            continue
        apply_step(db, step)
        checkpoint = journal.update_one({"_id": run_id, "active": True}, {"$set": {"next_step": index+1}})
        require(checkpoint.matched_count == 1, "Journal checkpoint failed; keep POS offline")
    for step in run["steps"]:
        require(db[step["collection"]].find_one({"_id": step["after"]["_id"]}) == step["after"],
                "Final verification failed; keep POS offline")
    journal.update_one({"_id": run_id, "active": True},
                       {"$set": {"active": False, "state": "COMPLETED", "completed_at": now()}})
    return run["result"]


def begin(db, source, receipt_id, revision):
    db = durable(db)
    journal = db[JOURNAL]
    journal.create_index("active", unique=True, partialFilterExpression={"active": True})
    require(not journal.find_one({"active": True}), "An unfinished reconciliation exists; resume it first")
    prepared = plan(db, source, receipt_id, revision)
    run_id = prepared["result"]["id"]
    try:
        journal.insert_one({"_id": run_id, "active": True, "state": "APPLYING",
                            "next_step": 0, "created_at": now(), **prepared})
    except DuplicateKeyError as exc:
        raise Blocked("Another reconciliation exists; do not start a second run") from exc
    return resume(db, run_id)
