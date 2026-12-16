import os
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import mongomock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import receipt_reconciliation as rr

ORG = rr.ORG
STORE = "store_main"
STAMP = "2026-12-17T01:00:00+00:00"


def fixture(db, *, po=False, sold=15, qty=80, cost=12, replacement=False):
    after = {"product_id": "p2" if replacement else "p1", "supplier_id": "s1",
             "invoice_reference": "INV-1", "quantity": qty, "unit_cost": cost,
             "lot_number": "B1", "expiry_date": "2028-01-01"}
    correction = {"id": "c1", "after": after, "before": {**after, "product_id": "p1",
                  "quantity": 100, "unit_cost": 10}, "reason": "Invoice verified",
                  "user_id": "owner", "user_name": "Owner", "pending_reconciliation": True}
    db.products.insert_one({"org_id": ORG, "id": "p1", "name": "Original", "track_lots": True,
                            "average_cost": 10, "latest_cost": 10})
    db.suppliers.insert_one({"org_id": ORG, "id": "s1"})
    db.inventory_levels.insert_one({"org_id": ORG, "id": "level1", "store_id": STORE,
                                    "product_id": "p1", "quantity": 100-sold})
    db.inventory_lots.insert_one({"org_id": ORG, "id": "lot1", "store_id": STORE,
                                  "product_id": "p1", "quantity": 100-sold, "unit_cost": 10,
                                  "status": "ACTIVE", "lot_number": "B1",
                                  "expiry_date": "2028-01-01", "supplier_id": "s1"})
    movement = {"org_id": ORG, "id": "m1", "store_id": STORE, "product_id": "p1",
                "lot_id": "lot1", "type": "PURCHASE_RECEIPT", "qty_before": 0,
                "qty_change": 100, "qty_after": 100, "unit_cost": 10,
                "receipt_cost_before": 0, "receipt_latest_before": 0, "receipt_cost_after": 10,
                "created_at": STAMP}
    if po:
        movement.update(ref_id="po1", po_receipt_line_id="r1")
        db.po_receipts.insert_one({"org_id": ORG, "id": "r1", "store_id": STORE,
            "product_id": "p1", "product_name": "Original", "po_id": "po1", "po_line_id": "p1",
            "qty_received": 100, "actual_unit_cost": 10, "ordered_unit_cost": 10,
            "lot_id": "lot1", "lot_number": "B1", "expiry_date": "2028-01-01",
            "supplier_id": "s1", "receipt_no": "GRN-1", "received_at": STAMP,
            "receipt_corrections": [correction]})
        db.purchase_orders.insert_one({"org_id": ORG, "id": "po1", "store_id": STORE,
            "status": "RECEIVED", "items": [{"product_id": "p1", "qty_ordered": 100,
            "qty_received": 100, "qty_cancelled": 0, "qty_outstanding": 0}]})
    else:
        movement.update(receipt_number="GRN-1", receipt_corrections=[correction])
    db.inventory_movements.insert_one(movement)
    if sold:
        db.inventory_movements.insert_one({"org_id": ORG, "id": "sale1", "store_id": STORE,
            "product_id": "p1", "lot_id": "lot1", "type": "SALE", "qty_before": 100,
            "qty_change": -sold, "qty_after": 100-sold, "unit_cost": 10,
            "reference": "SALE-1", "created_at": "2026-12-17T02:00:00+00:00"})
        db.sales.insert_one({"id": "sale1", "cost": sold*10})
    if replacement:
        db.products.insert_one({"org_id": ORG, "id": "p2", "name": "Replacement",
            "track_lots": True, "average_cost": 5, "latest_cost": 5})
    return ("po", "r1") if po else ("manual", "m1")


def test_manual_quantity_cost_and_idempotent_steps():
    db = mongomock.MongoClient().db
    source, rid = fixture(db)
    prepared = rr.plan(db, source, rid, 1)
    assert db.inventory_levels.find_one()["quantity"] == 85  # preview is read-only
    for step in prepared["steps"]:
        rr.apply_step(db, step)
        rr.apply_step(db, step)  # retry each individual write
    assert db.inventory_levels.find_one()["quantity"] == 65
    assert db.inventory_lots.find_one()["quantity"] == 65
    assert db.inventory_lots.find_one()["supplier_id"] == "s1"
    assert db.products.find_one()["average_cost"] == 12
    assert db.inventory_movements.find_one({"id": "m1"})["qty_change"] == 100
    assert db.inventory_movements.count_documents({"type": "RECEIPT_CORRECTION"}) == 1
    assert db.sales.find_one()["cost"] == 150
    assert prepared["result"]["sales_cost_review_needed"]
    assert db.inventory_movements.find_one({"id": "m1"})["receipt_reconciliation"]["quantity_delta"] == -20


def test_po_reopens_outstanding_and_preserves_original():
    db = mongomock.MongoClient().db
    source, rid = fixture(db, po=True)
    for step in rr.plan(db, source, rid, 1)["steps"]:
        rr.apply_step(db, step)
    po = db.purchase_orders.find_one()
    assert po["status"] == "PARTIALLY_RECEIVED"
    assert po["items"][0]["qty_received"] == 80
    assert po["items"][0]["qty_outstanding"] == 20
    assert db.po_receipts.find_one()["qty_received"] == 100


def test_void_and_wrong_product():
    db = mongomock.MongoClient().db
    source, rid = fixture(db, sold=0, qty=0)
    for step in rr.plan(db, source, rid, 1)["steps"]:
        rr.apply_step(db, step)
    assert db.inventory_levels.find_one()["quantity"] == 0
    assert db.inventory_lots.find_one()["status"] == "DEPLETED"
    db = mongomock.MongoClient().db
    source, rid = fixture(db, sold=0, qty=80, replacement=True)
    for step in rr.plan(db, source, rid, 1)["steps"]:
        rr.apply_step(db, step)
    assert db.inventory_levels.find_one({"product_id": "p1"})["quantity"] == 0
    assert db.inventory_levels.find_one({"product_id": "p2"})["quantity"] == 80
    assert db.inventory_lots.find_one({"product_id": "p2"})["unit_cost"] == 12


@pytest.mark.parametrize("case", ["saved_ticket", "sold_too_many", "later_receipt", "cost_override", "stale", "wrong_product_sold", "lot_mismatch"])
def test_unsafe_cases_block_without_writes(case):
    db = mongomock.MongoClient().db
    source, rid = fixture(db, qty=10 if case == "sold_too_many" else 80,
                          replacement=case == "wrong_product_sold")
    if case == "saved_ticket":
        db.parked_tickets.insert_one({"org_id": ORG, "store_id": STORE})
    elif case == "later_receipt":
        db.inventory_movements.update_one({"id": "sale1"}, {"$set": {"type": "PURCHASE_RECEIPT"}})
    elif case == "cost_override":
        db.products.update_one({"id": "p1"}, {"$set": {"average_cost": 11}})
    elif case == "lot_mismatch":
        db.inventory_lots.update_one({"id": "lot1"}, {"$set": {"quantity": 84}})
    with pytest.raises(rr.Blocked):
        rr.plan(db, source, rid, 2 if case == "stale" else 1)
    assert db.inventory_levels.find_one()["quantity"] == 85
    assert db.inventory_movements.count_documents({"type": "RECEIPT_CORRECTION"}) == 0


def test_conflicting_write_is_not_overwritten():
    db = mongomock.MongoClient().db
    source, rid = fixture(db)
    prepared = rr.plan(db, source, rid, 1)
    db.inventory_levels.update_one({}, {"$set": {"quantity": 84}})
    with pytest.raises(rr.Blocked):
        rr.apply_step(db, prepared["steps"][0])
    assert db.inventory_levels.find_one()["quantity"] == 84


def test_real_mongo_interrupted_journal(monkeypatch):
    url = os.getenv("KDPLUS_TEST_MONGO_URL")
    if not url:
        pytest.skip("Set KDPLUS_TEST_MONGO_URL to an isolated MongoDB 7 instance")
    from pymongo import MongoClient
    client = MongoClient(url, serverSelectionTimeoutMS=5000)
    db = client["kdplus_receipt_reconcile_test_" + uuid4().hex]
    try:
        source, rid = fixture(db, po=True)
        real_apply = rr.apply_step
        calls = 0
        def interrupt(db, step):
            nonlocal calls
            calls += 1
            real_apply(db, step)
            if calls == 2:
                raise RuntimeError("Simulated crash after write before checkpoint")
        monkeypatch.setattr(rr, "apply_step", interrupt)
        with pytest.raises(RuntimeError):
            rr.begin(db, source, rid, 1)
        assert db[rr.JOURNAL].find_one({"active": True})
        monkeypatch.setattr(rr, "apply_step", real_apply)
        result = rr.resume(db, "c1")
        assert result["quantity_delta"] == -20
        assert rr.resume(db, "c1") == result
        assert not db[rr.JOURNAL].find_one({"active": True})
        assert db.inventory_levels.find_one()["quantity"] == 65
        assert db.inventory_movements.count_documents({"type": "RECEIPT_CORRECTION"}) == 1
        assert db.purchase_orders.find_one()["items"][0]["qty_received"] == 80
    finally:
        client.drop_database(db.name)
        client.close()


def test_local_maintenance_lock(tmp_path, monkeypatch):
    import receipt_maintenance_lock as lock
    monkeypatch.setattr(lock, "LOCK_PATH", tmp_path / "maintenance.lock")
    first = lock.acquire_pos_lock()
    try:
        with pytest.raises(RuntimeError):
            lock.acquire_pos_lock()
    finally:
        lock.release_pos_lock(first)
    second = lock.acquire_pos_lock()
    lock.release_pos_lock(second)


def test_ambiguous_manual_po_reference_is_blocked():
    db = mongomock.MongoClient().db
    source, rid = fixture(db)
    db.inventory_movements.update_one({"id": rid}, {"$set": {"ref_id": "po-ambiguous"}})
    with pytest.raises(rr.Blocked):
        rr.plan(db, source, rid, 1)
    assert db.inventory_levels.find_one()["quantity"] == 85
