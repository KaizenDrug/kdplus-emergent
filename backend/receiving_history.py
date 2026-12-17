"""Unified posted receipt history. Corrections are append-only, not stock movements.

Standalone MongoDB cannot atomically update receipts, levels, lots, PO balances and
costs together. Keep inventory-affecting corrections pending reconciliation.
"""
import re
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from core import ORG_ID, MANILA, db, get_current_principal, now_iso, uid, D, m

router = APIRouter(prefix="/inventory/receiving-history")
FIELDS = ("product_id", "supplier_id", "invoice_reference", "quantity", "unit_cost",
          "lot_number", "expiry_date")
STOCK_FIELDS = set(FIELDS) - {"invoice_reference"}


def require_owner(principal=Depends(get_current_principal)):
    if principal.get("role") not in ("owner", "admin"):
        raise HTTPException(403, "Only Owner/Admin can access receiving corrections")
    return principal


def source_query(source):
    if source == "manual":
        return {"org_id": ORG_ID, "type": "PURCHASE_RECEIPT", "qty_change": {"$gt": 0},
                "$or": [{"ref_id": None}, {"receipt_number": {"$exists": True}}],
                "po_receipt_line_id": {"$exists": False}}
    return {"org_id": ORG_ID, "qty_received": {"$gt": 0},
            "substitution_status": {"$ne": "REJECTED"}}


def collection_for(source):
    return db.inventory_movements if source == "manual" else db.po_receipts


def original_fields(source, row):
    return {
        "product_id": row["product_id"], "supplier_id": row.get("supplier_id"),
        "invoice_reference": row.get("invoice_reference") or "",
        "quantity": row.get("qty_change" if source == "manual" else "qty_received"),
        "unit_cost": row.get("unit_cost" if source == "manual" else "actual_unit_cost"),
        "lot_number": row.get("lot_number") or "", "expiry_date": row.get("expiry_date"),
    }


def effective_fields(source, row):
    history = row.get("receipt_corrections", [])
    return history[-1]["after"] if history else original_fields(source, row)


def date_bounds(start, end):
    if start and end and start > end:
        raise HTTPException(422, "Start date must not be after end date")
    result = {}
    if start:
        result["$gte"] = datetime.combine(start, time.min, MANILA).astimezone(timezone.utc).isoformat()
    if end and end != date.max:
        result["$lt"] = datetime.combine(end + timedelta(days=1), time.min, MANILA).astimezone(timezone.utc).isoformat()
    return result


def source_pipeline(source, store_id, bounds):
    manual = source == "manual"
    date_field = "created_at" if manual else "received_at"
    query = {**source_query(source), "store_id": store_id}
    if bounds:
        query[date_field] = bounds
    return [
        {"$match": query},
        {"$project": {
            "_id": 0, "id": 1, "org_id": 1, "store_id": 1, "product_id": 1,
            "supplier_id": 1, "lot_id": 1, "lot_number": 1, "expiry_date": 1,
            "invoice_reference": 1, "receipt_corrections": 1, "receipt_reconciliation": 1,
            "cost_corrections": 1,
            "source": {"$literal": source},
            "received_at": "$" + date_field,
            "receipt_no": {"$ifNull": ["$receipt_number", "$reference"]} if manual else "$receipt_no",
            "legacy_reference": "$reference" if manual else "$po_number",
            "po_number": "$po_number" if not manual else {"$literal": None},
            "quantity": "$qty_change" if manual else "$qty_received",
            "unit_cost": "$unit_cost" if manual else "$actual_unit_cost",
            "received_by": "$user_name" if manual else "$received_by_name",
        }},
    ]


@router.get("")
async def receiving_history(store_id: str, q: str = Query("", max_length=120),
                            start: date | None = None, end: date | None = None,
                            source: Literal["all", "manual", "po"] = "all",
                            page: int = Query(1, ge=1, le=10000),
                            principal=Depends(require_owner)):
    bounds = date_bounds(start, end)
    primary = "po" if source == "po" else "manual"
    pipeline = source_pipeline(primary, store_id, bounds)
    if source == "all":
        pipeline.append({"$unionWith": {"coll": "po_receipts", "pipeline": source_pipeline("po", store_id, bounds)}})
    pipeline += [
        {"$set": {"latest": {"$arrayElemAt": [{"$ifNull": ["$receipt_corrections", []]}, -1]},
                  "current_lot_id": {"$ifNull": ["$receipt_reconciliation.corrected_lot_id", "$lot_id"]}}},
        {"$lookup": {"from": "products", "localField": "product_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"name": 1, "sku": 1, "barcode": 1, "_id": 0}}], "as": "product"}},
        {"$lookup": {"from": "products", "localField": "latest.after.product_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"name": 1, "_id": 0}}], "as": "corrected_product"}},
        {"$lookup": {"from": "inventory_lots", "localField": "current_lot_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"lot_number": 1, "expiry_date": 1, "quantity": 1, "supplier_id": 1, "_id": 0}}], "as": "lot"}},
        {"$set": {"lot": {"$arrayElemAt": ["$lot", 0]}}},
        {"$lookup": {"from": "suppliers", "localField": "supplier_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"company": 1, "_id": 0}}], "as": "supplier"}},
        {"$lookup": {"from": "suppliers", "localField": "lot.supplier_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"company": 1, "_id": 0}}], "as": "lot_supplier"}},
        {"$lookup": {"from": "suppliers", "localField": "latest.after.supplier_id", "foreignField": "id", "pipeline": [{"$match": {"org_id": ORG_ID}}, {"$project": {"company": 1, "_id": 0}}], "as": "corrected_supplier"}},
    ]
    if q.strip():
        regex = {"$regex": re.escape(q.strip()), "$options": "i"}
        pipeline.append({"$match": {"$or": [{field: regex} for field in (
            "receipt_no", "legacy_reference", "po_number", "invoice_reference",
            "product.name", "product.sku", "product.barcode", "supplier.company",
            "lot_supplier.company", "lot.lot_number", "lot_number",
            "latest.after.invoice_reference", "latest.after.lot_number",
            "corrected_product.name", "corrected_supplier.company",
        )]}})
    pipeline += [
        {"$sort": {"received_at": -1, "source": 1, "id": 1}},
        {"$skip": (page - 1) * 50}, {"$limit": 51},
        {"$project": {"org_id": 0, "product": 0, "corrected_product": 0,
                      "supplier": 0, "lot_supplier": 0, "corrected_supplier": 0,
                      "lot._id": 0, "latest": 0}},
    ]
    # Do not expose full product/supplier documents. Names are resolved below
    # from catalog IDs; legacy lot data is labelled as current, not original.
    rows = await collection_for(primary).aggregate(pipeline, allowDiskUse=True).to_list(51)
    result = []
    for row in rows[:50]:
        lot = row.pop("lot", None)
        row["current_lot"] = ({k: lot.get(k) for k in ("lot_number", "expiry_date", "quantity", "supplier_id")}
                              if lot else None)
        row["original"] = {k: row.get(k) for k in FIELDS}
        row["original"]["invoice_reference"] = row.get("invoice_reference") or ""
        row["original"]["lot_number"] = row.get("lot_number") or ""
        history = row.get("receipt_corrections", [])
        row["effective"] = dict(history[-1]["after"]) if history else row["original"]
        if row.get("receipt_reconciliation"):
            row["effective"].update(row["receipt_reconciliation"].get("applied_lot_metadata", {}))
        row["revision"] = len(history)
        row["pending_reconciliation"] = bool(history and history[-1]["pending_reconciliation"])
        result.append(row)
    return {"rows": result, "has_more": len(rows) > 50, "page": page}


class ReceiptCorrection(BaseModel):
    product_id: str = Field(min_length=1, max_length=120)
    supplier_id: str | None = Field(default=None, max_length=120)
    invoice_reference: str = Field(default="", max_length=120)
    quantity: Decimal = Field(ge=0, max_digits=12, decimal_places=2, allow_inf_nan=False)
    unit_cost: Decimal = Field(ge=0, max_digits=12, decimal_places=2, allow_inf_nan=False)
    lot_number: str = Field(default="", max_length=120)
    expiry_date: date | None = None
    reason: str = Field(min_length=1, max_length=500)
    expected_revision: int = Field(ge=0)

    @field_validator("reason", "invoice_reference", "lot_number", "product_id", "supplier_id", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value


def make_correction(source, row, body, principal):
    if row.get("receipt_reconciliation"):
        raise HTTPException(409, "Receipt already reconciled; further inventory changes require manual review.")
    if row.get("cost_corrections"):
        raise HTTPException(409, "Prior cost-only correction exists; reconcile that history before editing this receipt.")
    history = row.get("receipt_corrections", [])
    if len(history) != body.expected_revision:
        raise HTTPException(409, "Receipt changed. Reload history before correcting.")
    before = effective_fields(source, row)
    after = body.model_dump(include=set(FIELDS), mode="json")
    after["quantity"] = float(body.quantity)
    after["unit_cost"] = float(body.unit_cost)
    after["supplier_id"] = body.supplier_id or None
    changed = [k for k in FIELDS if before.get(k) != after.get(k)]
    if not changed:
        raise HTTPException(422, "No receipt fields changed")
    pending = bool(set(changed) & STOCK_FIELDS or (history and history[-1]["pending_reconciliation"]))
    return {"id": uid(), "created_at": now_iso(), "user_id": principal.get("id"),
            "user_name": principal.get("name"), "reason": body.reason,
            "before": before, "after": after, "changed_fields": changed,
            "pending_reconciliation": pending, "void_requested": after["quantity"] == 0}


@router.post("/{source}/{receipt_id}/corrections", status_code=201)
async def correct_receipt(source: Literal["manual", "po"], receipt_id: str,
                          body: ReceiptCorrection, principal=Depends(require_owner)):
    collection = collection_for(source)
    query = {**source_query(source), "id": receipt_id}
    row = await collection.find_one(query, {"_id": 0})
    if not row:
        raise HTTPException(404, "Posted receipt line not found")
    correction = make_correction(source, row, body, principal)
    if body.product_id != row["product_id"]:
        product = await db.products.find_one({"org_id": ORG_ID, "id": body.product_id, "active": {"$ne": False}})
        if not product or product.get("product_type") == "PROMO" or product.get("track_inventory") is False:
            raise HTTPException(422, "Select an active regular stock product")
    if body.supplier_id and not await db.suppliers.find_one({"org_id": ORG_ID, "id": body.supplier_id}):
        raise HTTPException(422, "Supplier not found")
    result = await collection.update_one(
        {**query, f"receipt_corrections.{body.expected_revision}": {"$exists": False}},
        {"$push": {"receipt_corrections": correction}},
    )
    if not result.modified_count:
        raise HTTPException(409, "Receipt changed. Reload history before correcting.")
    return correction


def effective_po_receipt(row):
    """Report applied corrections, retaining posted values for audit."""
    history = row.get("receipt_corrections", [])
    if not history or history[-1].get("pending_reconciliation"):
        return row
    after = history[-1]["after"]
    if not row.get("receipt_reconciliation"):
        return {**row, "original_invoice_reference": row.get("invoice_reference"),
                "invoice_reference": after["invoice_reference"]}
    after = {**after, **row["receipt_reconciliation"].get("applied_lot_metadata", {})}
    keys = ("product_id", "product_name", "supplier_id", "qty_received", "actual_unit_cost",
            "invoice_reference", "lot_number", "expiry_date", "variance_amount", "variance_percent")
    original = {key: row.get(key) for key in keys}
    ordered = D(row.get("ordered_unit_cost", 0))
    actual = D(after["unit_cost"])
    return {**row, "original_receipt": original, "product_id": after["product_id"],
            "product_name": row.get("receipt_reconciliation", {}).get("corrected_product_name") or row.get("product_name"),
            "supplier_id": after["supplier_id"], "qty_received": after["quantity"],
            "actual_unit_cost": after["unit_cost"], "invoice_reference": after["invoice_reference"],
            "lot_number": after["lot_number"], "expiry_date": after["expiry_date"],
            "lot_id": row["receipt_reconciliation"].get("corrected_lot_id", row.get("lot_id")),
            "variance_amount": m(actual - ordered),
            "variance_percent": m((actual-ordered)*100/ordered) if ordered else 0,
            "qty_over_received": m(max(D(0), D(after["quantity"])-D(row.get("qty_outstanding_before", 0)))),
            "reconciled": True}
