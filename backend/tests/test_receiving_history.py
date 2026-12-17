"""Receipt corrections must preserve posted inventory and audit every revision."""
import os
import sys
from datetime import date
from pathlib import Path

import pytest
from fastapi import HTTPException
from mongomock_motor import AsyncMongoMockClient
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("MONGO_URL", "mongodb://localhost:27017")
os.environ.setdefault("DB_NAME", "kdplus_test")
os.environ.setdefault("JWT_SECRET", "test-secret")
import core
import receiving_history as history

OWNER = {"id": "owner1", "name": "Owner", "role": "owner"}
MANUAL = {"id": "m1", "org_id": core.ORG_ID, "store_id": "store_main",
          "product_id": "p1", "type": "PURCHASE_RECEIPT", "qty_change": 100,
          "unit_cost": 12, "receipt_number": "GRN-1", "supplier_id": "s1",
          "lot_number": "B1", "expiry_date": "2028-01-01", "invoice_reference": ""}


def correction(**changes):
    fields = {**history.original_fields("manual", MANUAL),
              "reason": "Verified supplier invoice", "expected_revision": 0}
    return history.ReceiptCorrection(**{**fields, **changes})


def test_permissions():
    assert history.require_owner(OWNER) == OWNER
    with pytest.raises(HTTPException) as exc:
        history.require_owner({"role": "cashier"})
    assert exc.value.status_code == 403


def test_invoice_only_and_stock_affecting_changes():
    invoice = history.make_correction("manual", MANUAL, correction(invoice_reference="INV-1"), OWNER)
    assert not invoice["pending_reconciliation"]
    assert invoice["before"]["invoice_reference"] == ""
    assert invoice["after"]["invoice_reference"] == "INV-1"
    assert invoice["user_id"] == OWNER["id"]
    stock = history.make_correction("manual", MANUAL, correction(quantity=90, unit_cost=10), OWNER)
    assert stock["pending_reconciliation"]
    assert stock["after"]["quantity"] == 90
    assert stock["before"]["quantity"] == 100
    void = history.make_correction("manual", MANUAL, correction(quantity=0), OWNER)
    assert void["void_requested"] and void["pending_reconciliation"]


def test_validation_and_revision():
    for changes in ({"quantity": -1}, {"unit_cost": -1}, {"reason": "  "}, {"expiry_date": "2028-02-30"}):
        with pytest.raises(ValidationError):
            correction(**changes)
    with pytest.raises(HTTPException) as exc:
        history.make_correction("manual", MANUAL, correction(), OWNER)
    assert exc.value.status_code == 422
    with pytest.raises(HTTPException) as exc:
        history.make_correction("manual", MANUAL, correction(expected_revision=1), OWNER)
    assert exc.value.status_code == 409


def test_manila_date_filter():
    bounds = history.date_bounds(date(2026, 12, 17), date(2026, 12, 17))
    assert bounds["$gte"] == "2026-12-16T16:00:00+00:00"
    assert bounds["$lt"] == "2026-12-17T16:00:00+00:00"


@pytest.mark.asyncio
async def test_posted_correction_preserves_inventory_and_po(monkeypatch):
    db = AsyncMongoMockClient()["test"]
    monkeypatch.setattr(history, "db", db)
    await db.inventory_movements.insert_one(dict(MANUAL))
    await db.suppliers.insert_one({"id": "s1", "org_id": core.ORG_ID})
    await db.inventory_levels.insert_one({"id": "l1", "quantity": 100})
    await db.inventory_lots.insert_one({"id": "b1", "quantity": 100, "unit_cost": 12})
    await db.products.insert_one({"id": "p1", "average_cost": 12})
    await db.purchase_orders.insert_one({"id": "po1", "status": "RECEIVED"})
    first = await history.correct_receipt("manual", "m1", correction(quantity=90, unit_cost=10), OWNER)
    assert first["pending_reconciliation"]
    with pytest.raises(HTTPException) as exc:
        await history.correct_receipt("manual", "m1", correction(quantity=80), OWNER)
    assert exc.value.status_code == 409
    second = await history.correct_receipt("manual", "m1", correction(quantity=90, unit_cost=10,
                                            invoice_reference="INV-2", expected_revision=1), OWNER)
    assert second["pending_reconciliation"]
    stored = await db.inventory_movements.find_one({"id": "m1"})
    assert stored["qty_change"] == 100 and stored["unit_cost"] == 12
    assert len(stored["receipt_corrections"]) == 2
    assert (await db.inventory_levels.find_one({"id": "l1"}))["quantity"] == 100
    assert (await db.inventory_lots.find_one({"id": "b1"}))["unit_cost"] == 12
    assert (await db.products.find_one({"id": "p1"}))["average_cost"] == 12
    assert (await db.purchase_orders.find_one({"id": "po1"}))["status"] == "RECEIVED"
    assert await db.inventory_movements.count_documents({}) == 1


@pytest.mark.asyncio
async def test_po_receipt_correction_and_rejected_substitute(monkeypatch):
    db = AsyncMongoMockClient()["test"]
    monkeypatch.setattr(history, "db", db)
    po = {"id": "r1", "org_id": core.ORG_ID, "product_id": "p1",
          "qty_received": 10, "actual_unit_cost": 12, "supplier_id": "s1"}
    await db.po_receipts.insert_many([po, {**po, "id": "r2", "substitution_status": "REJECTED"}])
    await db.suppliers.insert_one({"id": "s1", "org_id": core.ORG_ID})
    body = history.ReceiptCorrection(**(history.original_fields("po", po) | {
        "invoice_reference": "INV-PO", "reason": "Invoice number omitted", "expected_revision": 0}))
    result = await history.correct_receipt("po", "r1", body, OWNER)
    assert not result["pending_reconciliation"]
    with pytest.raises(HTTPException) as exc:
        await history.correct_receipt("po", "r2", body, OWNER)
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_real_mongo_history_filters(monkeypatch):
    # Explicit test-only URL; use a unique database, never the live POS database.
    url = os.getenv("KDPLUS_TEST_MONGO_URL")
    if not url:
        pytest.skip("Set KDPLUS_TEST_MONGO_URL to an isolated MongoDB 7 instance")
    from motor.motor_asyncio import AsyncIOMotorClient
    from uuid import uuid4
    client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
    db = client["kdplus_receipt_history_test_" + uuid4().hex]
    monkeypatch.setattr(history, "db", db)
    try:
        await db.inventory_movements.insert_many([
            {**MANUAL, "created_at": "2026-12-17T00:00:00+00:00"},
            {**MANUAL, "id": "other", "store_id": "other_store", "created_at": "2026-12-17T00:00:00+00:00"},
            {**MANUAL, "id": "sale", "type": "SALE", "created_at": "2026-12-17T00:00:00+00:00"},
        ])
        await db.po_receipts.insert_one({"id": "po1", "org_id": core.ORG_ID,
            "store_id": "store_main", "product_id": "p1", "qty_received": 3,
            "actual_unit_cost": 12, "receipt_no": "GRN-2", "po_number": "PO-1",
            "supplier_id": "s1", "received_at": "2026-12-17T01:00:00+00:00"})
        await db.products.insert_one({"id": "p1", "org_id": core.ORG_ID, "name": "Test medicine"})
        await db.suppliers.insert_one({"id": "s1", "org_id": core.ORG_ID, "company": "Test supplier"})
        result = await history.receiving_history("store_main", q="Test supplier",
            start=date(2026, 12, 17), end=date(2026, 12, 17), source="all", page=1, principal=OWNER)
        assert [r["id"] for r in result["rows"]] == ["po1", "m1"]
        assert result["rows"][1]["original"]["quantity"] == 100
        assert not result["has_more"]
        await history.correct_receipt("manual", "m1", correction(invoice_reference="INV-99"), OWNER)
        result = await history.receiving_history("store_main", q="INV-99", start=None, end=None,
            source="manual", page=1, principal=OWNER)
        assert [r["id"] for r in result["rows"]] == ["m1"]
        assert result["rows"][0]["effective"]["invoice_reference"] == "INV-99"
        assert result["rows"][0]["original"]["invoice_reference"] == ""
    finally:
        await client.drop_database(db.name)
        client.close()


def test_po_report_uses_only_applied_values():
    row = {"product_id": "p1", "product_name": "Original", "qty_received": 100,
           "actual_unit_cost": 10, "ordered_unit_cost": 10, "qty_outstanding_before": 100,
           "invoice_reference": "", "lot_id": "old-lot"}
    after = {"product_id": "p2", "quantity": 80, "unit_cost": 12, "invoice_reference": "INV-2",
             "supplier_id": "s1", "lot_number": "B2", "expiry_date": None}
    row["receipt_corrections"] = [{"after": after, "pending_reconciliation": True}]
    assert history.effective_po_receipt(row)["qty_received"] == 100
    row["receipt_corrections"][0]["pending_reconciliation"] = False
    assert history.effective_po_receipt(row)["invoice_reference"] == "INV-2"
    assert history.effective_po_receipt(row)["qty_received"] == 100
    row["receipt_reconciliation"] = {"corrected_product_name": "Replacement", "corrected_lot_id": "new-lot",
                                     "applied_lot_metadata": {"lot_number": "B2"}}
    result = history.effective_po_receipt(row)
    assert result["qty_received"] == 80 and result["actual_unit_cost"] == 12
    assert result["product_name"] == "Replacement" and result["lot_id"] == "new-lot"
    assert result["variance_amount"] == 2 and result["variance_percent"] == 20
    assert result["original_receipt"]["qty_received"] == 100
    assert row["qty_received"] == 100
