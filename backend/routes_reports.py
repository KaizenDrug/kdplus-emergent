from receiving_history import effective_po_receipt
from fastapi import APIRouter, Depends, Query, HTTPException
import csv
import io
from typing import Optional
from datetime import datetime, timedelta, time, timezone
from collections import defaultdict

from core import db, ORG_ID, m, D, MANILA, get_current_principal, require_perm
from reorder_context import match_key, outstanding_quantity

router = APIRouter(prefix="/api/reports", tags=["reports"])


@router.get("/sales-export/csv")
async def export_sales(start: str, end: str, store_id: Optional[str] = None,
                       principal=Depends(require_perm("reports.view"))):
    try:
        first = datetime.strptime(start, "%Y-%m-%d").date()
        last = datetime.strptime(end, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="Enter valid start and end dates")
    if first > last:
        raise HTTPException(status_code=400, detail="Start date must be on or before end date")
    lower = datetime.combine(first, time.min, tzinfo=MANILA).astimezone(timezone.utc).isoformat()
    upper = datetime.combine(last + timedelta(days=1), time.min, tzinfo=MANILA).astimezone(timezone.utc).isoformat()
    query = {"org_id": ORG_ID, "created_at": {"$gte": lower, "$lt": upper}}
    if store_id:
        query["store_id"] = store_id
    fields = ["type", "receipt", "original_receipt", "date_time_ph", "store", "cashier", "customer",
              "status", "item", "sku", "quantity", "unit_price", "line_total",
              "subtotal", "discount", "vat", "total", "payments"]
    rows = []
    for collection, is_refund in ((db.sales, False), (db.refunds, True)):
        async for record in collection.find(query, {"_id": 0}).sort("created_at", 1):
            sign = -1 if is_refund else 1
            items = record.get("items", [])
            # Receipt amounts appear once; repeated item rows must not inflate totals.
            for index, item in enumerate(items or [{}]):
                first_line = index == 0
                rows.append({
                    "type": record.get("type", "REFUND") if is_refund else "SALE",
                    "receipt": record.get("number", ""),
                    "original_receipt": record.get("sale_number", "") if is_refund else "",
                    "date_time_ph": datetime.fromisoformat(record["created_at"]).astimezone(MANILA).isoformat(),
                    "store": record.get("store_id", ""), "cashier": record.get("cashier_name", ""),
                    "customer": record.get("customer_name") or ("" if is_refund else "Walk-in"),
                    "status": record.get("status", ""),
                    "item": item.get("name", item.get("product_id", "")),
                    "sku": item.get("sku", ""),
                    "quantity": m(sign * D(item.get("qty", 0))),
                    "unit_price": item.get("unit_price", ""),
                    "line_total": (m(-D(item["amount"])) if is_refund and "amount" in item
                                   else item.get("line_net", item.get("line_gross", "")) if not is_refund else ""),
                    "subtotal": record.get("subtotal", 0) if first_line and not is_refund else "",
                    "discount": record.get("discount_total", 0) if first_line and not is_refund else "",
                    "vat": (m(-D(record.get("vat_refunded", 0))) if is_refund else record.get("vat_amount", 0)) if first_line else "",
                    "total": m(sign * D(record.get("total", 0))) if first_line else "",
                    "payments": "; ".join(f"{p.get('method', '')}: {p.get('amount', 0)}" for p in record.get("payments", [])) if first_line else "",
                })
    rows.sort(key=lambda row: (row["date_time_ph"], row["receipt"]))
    stream = io.StringIO()
    writer = csv.DictWriter(stream, fieldnames=fields, lineterminator="\n")
    writer.writeheader()
    for row in rows:
        writer.writerow({key: "'" + value if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")) else value
                         for key, value in row.items()})
    return {"filename": f"kdplus-sales-{first.isoformat()}-to-{last.isoformat()}.csv",
            "csv": stream.getvalue(), "count": len(rows)}


def parse_range(period, start, end):
    now = datetime.now(MANILA)
    def utc_boundary(day_text, end_of_day=False):
        day = datetime.strptime(day_text, "%Y-%m-%d").date()
        local_time = time.max if end_of_day else time.min
        return datetime.combine(day, local_time, tzinfo=MANILA).astimezone(timezone.utc).isoformat()

    if start and end:
        return utc_boundary(start), utc_boundary(end, end_of_day=True)
    today = now.strftime("%Y-%m-%d")
    if period == "today":
        return utc_boundary(today), utc_boundary(today, end_of_day=True)
    if period == "yesterday":
        y = (now - timedelta(days=1)).strftime("%Y-%m-%d")
        return utc_boundary(y), utc_boundary(y, end_of_day=True)
    if period == "7d":
        first = (now - timedelta(days=6)).strftime("%Y-%m-%d")
        return utc_boundary(first), utc_boundary(today, end_of_day=True)
    if period == "30d":
        first = (now - timedelta(days=29)).strftime("%Y-%m-%d")
        return utc_boundary(first), utc_boundary(today, end_of_day=True)
    if period == "month":
        return utc_boundary(now.strftime("%Y-%m-01")), utc_boundary(today, end_of_day=True)
    first = (now - timedelta(days=29)).strftime("%Y-%m-%d")
    return utc_boundary(first), utc_boundary(today, end_of_day=True)


def local_day(iso_timestamp):
    """Return the Philippine calendar date for a stored UTC timestamp."""
    try:
        return datetime.fromisoformat(iso_timestamp).astimezone(MANILA).strftime("%Y-%m-%d")
    except (TypeError, ValueError):
        return str(iso_timestamp or "")[:10]


async def fetch_sales(period, start, end, store_id=None, projection=None):
    s, e = parse_range(period, start, end)
    q = {"org_id": ORG_ID, "created_at": {"$gte": s, "$lte": e}}
    if store_id:
        q["store_id"] = store_id
    return await db.sales.find(q, projection or {"_id": 0}).to_list(50000)


async def fetch_refunds(period, start, end, store_id=None, projection=None):
    s, e = parse_range(period, start, end)
    q = {"org_id": ORG_ID, "created_at": {"$gte": s, "$lte": e}}
    if store_id:
        q["store_id"] = store_id
    return await db.refunds.find(q, projection or {"_id": 0}).to_list(50000)


@router.get("/dashboard")
async def dashboard(period: str = "today", store_id: Optional[str] = None,
                    start: Optional[str] = None, end: Optional[str] = None,
                    principal=Depends(get_current_principal)):
    dashboard_sales_fields = {"_id": 0, "id": 1, "number": 1, "cashier_name": 1, "customer_name": 1,
                              "created_at": 1, "status": 1, "subtotal": 1, "total": 1, "cost_total": 1,
                              "gross_profit": 1, "discount_total": 1, "vat_amount": 1,
                              "items.product_id": 1, "items.name": 1, "items.qty": 1, "items.line_net": 1,
                              "payments.method": 1, "payments.amount": 1}
    dashboard_refund_fields = {"_id": 0, "total": 1, "cost_restored": 1,
                               "vat_refunded": 1, "created_at": 1,
                               "items.product_id": 1, "items.name": 1, "items.qty": 1, "items.amount": 1,
                               "payments.method": 1, "payments.amount": 1}
    sales = await fetch_sales(period, start, end, store_id, dashboard_sales_fields)
    refunds = await fetch_refunds(period, start, end, store_id, dashboard_refund_fields)
    refund_total = sum(D(r.get("total", 0)) for r in refunds)
    restored_cost = sum(D(r.get("cost_restored", 0)) for r in refunds)
    gross = sum(D(s["subtotal"]) for s in sales)
    net = sum(D(s["total"]) for s in sales) - refund_total
    cogs = sum(D(s["cost_total"]) for s in sales) - restored_cost
    profit = sum(D(s["gross_profit"]) for s in sales) - refund_total + restored_cost
    txns = len(sales)
    items_sold = (sum(D(i["qty"]) for s in sales for i in s["items"])
                  - sum(D(i.get("qty", 0)) for r in refunds for i in r.get("items", [])))
    discounts = sum(D(s["discount_total"]) for s in sales)
    vat = (sum(D(s["vat_amount"]) for s in sales)
           - sum(D(r.get("vat_refunded", 0)) for r in refunds))

    # payment mix
    pay = defaultdict(lambda: D(0))
    for s in sales:
        remaining = D(s.get("total", 0))
        for p in s.get("payments", []):
            applied = min(D(p["amount"]), remaining)
            pay[p["method"]] += applied
            remaining -= applied
    for r in refunds:
        for p in r.get("payments", []):
            pay[p["method"]] -= D(p["amount"])

    # trend (by day)
    trend = defaultdict(lambda: {"sales": D(0), "profit": D(0)})
    for s in sales:
        day = local_day(s["created_at"])
        trend[day]["sales"] += D(s["total"])
        trend[day]["profit"] += D(s["gross_profit"])
    for r in refunds:
        day = local_day(r["created_at"])
        trend[day]["sales"] -= D(r.get("total", 0))
        trend[day]["profit"] -= D(r.get("total", 0)) - D(r.get("cost_restored", 0))
    trend_rows = [{"date": k, "sales": m(v["sales"]), "profit": m(v["profit"])} for k, v in sorted(trend.items())]

    # hourly
    hourly = defaultdict(lambda: D(0))
    for s in sales:
        try:
            h = datetime.fromisoformat(s["created_at"]).astimezone(MANILA).hour
            hourly[h] += D(s["total"])
        except Exception:
            pass
    hourly_rows = [{"hour": f"{h:02d}:00", "sales": m(hourly.get(h, 0))} for h in range(6, 22)]

    # category mix + top products
    cat = defaultdict(lambda: D(0))
    prod = defaultdict(lambda: {"qty": D(0), "sales": D(0), "name": ""})
    pmap = {p["id"]: p for p in await db.products.find(
        {"org_id": ORG_ID}, {"_id": 0, "id": 1, "category_id": 1, "active": 1,
                           "track_inventory": 1, "reorder_level": 1}).to_list(10000)}
    catmap = {c["id"]: c["name"] for c in await db.categories.find(
        {"org_id": ORG_ID}, {"_id": 0, "id": 1, "name": 1}).to_list(500)}
    for s in sales:
        for i in s["items"]:
            p = pmap.get(i["product_id"], {})
            cname = catmap.get(p.get("category_id"), "Uncategorized")
            cat[cname] += D(i["line_net"])
            prod[i["product_id"]]["qty"] += D(i["qty"])
            prod[i["product_id"]]["sales"] += D(i["line_net"])
            prod[i["product_id"]]["name"] = i["name"]
    for r in refunds:
        for i in r.get("items", []):
            p = pmap.get(i["product_id"], {})
            cname = catmap.get(p.get("category_id"), "Uncategorized")
            cat[cname] -= D(i.get("amount", 0))
            prod[i["product_id"]]["qty"] -= D(i.get("qty", 0))
            prod[i["product_id"]]["sales"] -= D(i.get("amount", 0))
            prod[i["product_id"]]["name"] = i.get("name", prod[i["product_id"]]["name"])
    cat_rows = [{"name": k, "value": m(v)} for k, v in sorted(cat.items(), key=lambda x: -x[1])]
    top = sorted(prod.values(), key=lambda x: -x["sales"])[:10]
    top_rows = [{"name": t["name"], "qty": m(t["qty"]), "sales": m(t["sales"])} for t in top]

    # inventory alerts
    inventory_query = {"org_id": ORG_ID, "store_id": store_id if store_id else {"$ne": "store_annex"}}
    levels = await db.inventory_levels.find(inventory_query,
        {"_id": 0, "product_id": 1, "store_id": 1, "quantity": 1}).to_list(20000)
    lmap = defaultdict(float)
    for l in levels:
        lmap[l["product_id"]] += float(l["quantity"])
    low = out = 0
    for p in pmap.values():
        if not p.get("active", True) or not p.get("track_inventory", True):
            continue
        q = lmap.get(p["id"], 0)
        if q <= 0:
            out += 1
        elif q <= float(p.get("reorder_level", 0)):
            low += 1

    # expiring lots within 90 days
    today = datetime.now(MANILA).date()
    lots = await db.inventory_lots.find({"org_id": ORG_ID, "status": "ACTIVE", "quantity": {"$gt": 0},
                                         "expiry_date": {"$ne": None}},
        {"_id": 0, "product_id": 1, "store_id": 1, "expiry_date": 1}).to_list(10000)
    expiring = expired = 0
    positive_levels = {(l["store_id"], l["product_id"]) for l in levels if float(l.get("quantity", 0)) > 0}
    for l in lots:
        product = pmap.get(l["product_id"], {})
        if not product.get("active", False) or (l["store_id"], l["product_id"]) not in positive_levels:
            continue
        try:
            d = (datetime.strptime(l["expiry_date"], "%Y-%m-%d").date() - today).days
        except Exception:
            continue
        if d < 0:
            expired += 1
        elif d <= 90:
            expiring += 1

    return {
        "kpi": {"gross_sales": m(gross), "net_sales": m(net), "transactions": txns,
                "avg_sale": m(net / D(txns) if txns else 0), "items_sold": m(items_sold),
                "cogs": m(cogs), "gross_profit": m(profit),
                "gross_margin": m(profit / net * 100 if net > 0 else 0),
                "discounts": m(discounts), "refunds": m(refund_total), "refund_count": len(refunds), "vat": m(vat),
                "low_stock": low, "out_stock": out, "expiring": expiring, "expired": expired},
        "payment_mix": [{"name": k, "value": m(v)} for k, v in pay.items()],
        "trend": trend_rows, "hourly": hourly_rows, "category_mix": cat_rows,
        "top_products": top_rows,
        "recent": sorted(sales, key=lambda s: s["created_at"], reverse=True)[:8],
    }


@router.get("/sales-summary")
async def sales_summary(period: str = "30d", store_id: Optional[str] = None,
                        start: Optional[str] = None, end: Optional[str] = None, group: str = "item",
                        principal=Depends(get_current_principal)):
    sales = await fetch_sales(period, start, end, store_id)
    pmap = {p["id"]: p for p in await db.products.find({"org_id": ORG_ID}, {"_id": 0}).to_list(10000)}
    catmap = {c["id"]: c["name"] for c in await db.categories.find({"org_id": ORG_ID}, {"_id": 0}).to_list(500)}
    agg = defaultdict(lambda: {"qty": D(0), "gross": D(0), "net": D(0), "cogs": D(0)})

    def keyfn(s, i):
        if group == "item":
            return i["name"]
        if group == "category":
            return catmap.get(pmap.get(i["product_id"], {}).get("category_id"), "Uncategorized")
        if group == "employee":
            return s.get("cashier_name", "?")
        if group == "payment":
            return None
        if group == "store":
            return s.get("store_id")
        return i["name"]

    if group == "payment":
        pay = defaultdict(lambda: {"qty": D(0), "gross": D(0), "net": D(0), "cogs": D(0)})
        for s in sales:
            for p in s.get("payments", []):
                pay[p["method"]]["net"] += D(p["amount"])
                pay[p["method"]]["qty"] += D(1)
        rows = [{"key": k, "qty": m(v["qty"]), "net": m(v["net"]), "gross": m(v["net"]),
                 "cogs": 0, "profit": m(v["net"]), "margin": 0} for k, v in pay.items()]
        return sorted(rows, key=lambda r: -r["net"])

    for s in sales:
        for i in s["items"]:
            k = keyfn(s, i)
            agg[k]["qty"] += D(i["qty"])
            agg[k]["gross"] += D(i["line_gross"])
            agg[k]["net"] += D(i["line_net"])
            agg[k]["cogs"] += D(i["line_cost"])
    rows = []
    for k, v in agg.items():
        profit = v["net"] - v["cogs"]
        rows.append({"key": k, "qty": m(v["qty"]), "gross": m(v["gross"]), "net": m(v["net"]),
                     "cogs": m(v["cogs"]), "profit": m(profit),
                     "margin": m(profit / v["net"] * 100 if v["net"] > 0 else 0)})
    return sorted(rows, key=lambda r: -r["net"])


@router.get("/inventory-valuation")
async def inventory_valuation(store_id: Optional[str] = None, principal=Depends(get_current_principal)):
    products = await db.products.find({"org_id": ORG_ID, "active": True}, {"_id": 0}).to_list(5000)
    catmap = {c["id"]: c["name"] for c in await db.categories.find({"org_id": ORG_ID}, {"_id": 0}).to_list(500)}
    lq = {"org_id": ORG_ID}
    if store_id:
        lq["store_id"] = store_id
    levels = await db.inventory_levels.find(lq, {"_id": 0}).to_list(20000)
    lmap = defaultdict(float)
    for l in levels:
        lmap[l["product_id"]] += float(l["quantity"])
    rows = []
    total_val = D(0)
    for p in products:
        qty = lmap.get(p["id"], 0)
        val = D(qty) * D(p.get("average_cost", 0))
        total_val += val
        if qty <= 0:
            continue
        rows.append({"product_id": p["id"], "name": p["name"], "sku": p.get("sku"),
                     "category": catmap.get(p.get("category_id"), "Uncategorized"),
                     "quantity": m(qty), "average_cost": p.get("average_cost", 0),
                     "value": m(val), "price": p.get("price", 0),
                     "retail_value": m(D(qty) * D(p.get("price", 0)))})
    rows.sort(key=lambda r: -r["value"])
    return {"total_value": m(total_val), "rows": rows}


@router.get("/product-consumption")
async def product_consumption(store_id: Optional[str] = None,
                              principal=Depends(get_current_principal)):
    return await calculate_product_consumption(store_id)


async def calculate_product_consumption(store_id: Optional[str] = None):
    today = datetime.now(MANILA).date()
    start = datetime.combine(today - timedelta(days=30), time.min, tzinfo=MANILA).astimezone(timezone.utc).isoformat()
    end = datetime.combine(today, time.min, tzinfo=MANILA).astimezone(timezone.utc).isoformat()
    query = {"org_id": ORG_ID, "created_at": {"$gte": start, "$lt": end},
             "status": {"$nin": ["CANCELLED", "DRAFT", "PENDING"]}}
    if store_id:
        query["store_id"] = store_id
    quantities = defaultdict(lambda: D(0))
    async for sale in db.sales.find(query, {"_id": 0, "items": 1}):
        for item in sale.get("items", []):
            net = max(D(0), D(item.get("qty", 0)) - D(item.get("refunded_qty", 0)))
            pid = item.get("product_id")
            if not pid:
                continue
            quantities[pid] += net
            # Historical component quantities remain correct after a promotion is edited.
            for component in item.get("inventory_components", []):
                component_id = component.get("product_id")
                if component_id and component_id != pid:
                    quantities[component_id] += net * D(component.get("qty_per_sale", 0))
    return {"days": 30, "start_date": (today - timedelta(days=30)).isoformat(),
            "end_date": (today - timedelta(days=1)).isoformat(),
            "rows": [{"product_id": pid, "net_quantity": m(qty),
                      "daily": m(qty / 30), "weekly": m(qty * 7 / 30), "monthly": m(qty)}
                     for pid, qty in quantities.items()]}


@router.get("/reorder-suggestions")
async def reorder_suggestions(days_window: int = 30, lead_time_days: int = 7,
                              supplier_id: Optional[str] = None, store_id: Optional[str] = None,
                              principal=Depends(get_current_principal)):
    from math import ceil
    start = (datetime.now(MANILA) - timedelta(days=days_window)).strftime("%Y-%m-%d")
    sq = {"org_id": ORG_ID, "created_at": {"$gte": start}}
    if store_id:
        sq["store_id"] = store_id
    sales = await db.sales.find(sq, {"_id": 0, "items": 1}).to_list(50000)
    sold = defaultdict(lambda: D(0))
    for s in sales:
        for i in s["items"]:
            net_qty = D(i["qty"]) - D(i.get("refunded_qty", 0))
            sold[i["product_id"]] += net_qty

    # Draft POs are planned orders, not guaranteed incoming stock.
    po_query = {"org_id": ORG_ID, "status": {"$in": ["DRAFT", "SENT", "PARTIALLY_RECEIVED"]}}
    if store_id:
        po_query["store_id"] = store_id
    open_pos = await db.purchase_orders.find(po_query, {"_id": 0}).to_list(2000)
    incoming = defaultdict(lambda: D(0))
    open_po_lines = defaultdict(list)
    for po in open_pos:
        for it in po.get("items", []):
            pid = it.get("product_id")
            if not pid:
                continue
            outstanding = outstanding_quantity(it)
            if outstanding <= 0:
                continue
            open_po_lines[pid].append({
                "id": po.get("id"), "number": po.get("number"),
                "status": po.get("status"), "supplier_id": po.get("supplier_id"),
                "store_id": po.get("store_id"), "expected_date": po.get("expected_date"),
                "qty_ordered": m(D(it.get("qty_ordered", 0))),
                "qty_received": m(D(it.get("qty_received", 0))),
                "qty_outstanding": m(outstanding),
            })
            if po.get("status") in ("SENT", "PARTIALLY_RECEIVED"):
                incoming[pid] += outstanding

    # current stock (company-wide or per store)
    lq = {"org_id": ORG_ID}
    if store_id:
        lq["store_id"] = store_id
    levels = await db.inventory_levels.find(lq, {"_id": 0}).to_list(20000)
    stock = defaultdict(float)
    for l in levels:
        stock[l["product_id"]] += float(l["quantity"])

    products = await db.products.find({"org_id": ORG_ID, "active": True, "track_inventory": True}, {"_id": 0}).to_list(5000)
    sup_map = {s["id"]: s["company"] for s in await db.suppliers.find({"org_id": ORG_ID}, {"_id": 0}).to_list(500)}
    # Other catalog SKUs with the same generic, strength and form are advisory.
    # Do not merge their stock or silently treat them as substitutes.
    stock_by_generic = defaultdict(list)
    for product in products:
        key = match_key(product)
        available = float(stock.get(product["id"], 0))
        if key and available > 0:
            stock_by_generic[key].append({
                "product_id": product["id"], "name": product["name"],
                "sku": product.get("sku"), "brand": product.get("brand"),
                "quantity": m(D(available)), "uom": product.get("uom", "piece"),
            })
    for alternatives in stock_by_generic.values():
        alternatives.sort(key=lambda item: (-float(item["quantity"]), item["name"]))

    rows = []
    for p in products:
        sid = p.get("preferred_supplier_id") or p.get("supplier_id")
        if supplier_id and sid != supplier_id:
            continue
        cur = D(stock.get(p["id"], 0))
        inc = incoming.get(p["id"], D(0))
        avg_daily = sold.get(p["id"], D(0)) / D(days_window)
        safety = D(p.get("reorder_level", 0))
        expected_demand = avg_daily * D(lead_time_days)
        suggested = expected_demand + safety - cur - inc
        po_lines = open_po_lines.get(p["id"], [])
        needs = suggested > 0 or cur <= safety or bool(po_lines)
        if not needs:
            continue
        if suggested > 0:
            qty = ceil(float(suggested))
        elif inc > 0 or cur > safety:
            # Already covered by sent POs, or shown only to flag an open PO.
            qty = 0
        else:
            qty = int(p.get("reorder_qty", 0) or 0)
        key = match_key(p)
        alternatives = [item for item in stock_by_generic.get(key, [])
                        if item["product_id"] != p["id"]] if key else []
        days_of_stock = float(cur / avg_daily) if avg_daily > 0 else None
        rows.append({"product_id": p["id"], "name": p["name"], "sku": p.get("sku"),
                     "supplier_id": sid, "supplier_name": sup_map.get(sid, "— No supplier —"),
                     "preferred_supplier_id": p.get("preferred_supplier_id"),
                     "catalog_supplier_id": p.get("supplier_id"),
                     "current_stock": m(cur), "incoming": m(inc), "reorder_level": p.get("reorder_level", 0),
                     "avg_daily_sales": round(float(avg_daily), 2),
                     "days_of_stock": (round(days_of_stock, 1) if days_of_stock is not None else None),
                     "suggested_qty": qty, "unit_cost": p.get("average_cost", 0),
                     "latest_cost": p.get("latest_cost", 0), "price": p.get("price", 0),
                     "uom": p.get("uom", "piece"),
                     "existing_pos": [{**line, "supplier_name": sup_map.get(line["supplier_id"], "—")}
                                      for line in po_lines],
                     "alternative_stock": alternatives,
                     "alternative_stock_count": len(alternatives),
                     "est_cost": m(D(qty) * D(p.get("average_cost", 0)))})
    rows.sort(key=lambda r: (r["supplier_name"], -(r["suggested_qty"] or 0)))
    return {"rows": rows, "params": {"days_window": days_window, "lead_time_days": lead_time_days}}


@router.get("/senior-pwd")
async def senior_pwd_report(period: str = "30d", start: Optional[str] = None, end: Optional[str] = None,
                            principal=Depends(get_current_principal)):
    s, e = parse_range(period, start, end)
    rows = await db.senior_pwd_transactions.find(
        {"org_id": ORG_ID, "created_at": {"$gte": s, "$lte": e}}, {"_id": 0}).sort("created_at", -1).to_list(5000)
    total_disc = m(sum(D(r["discount"]) for r in rows))
    total_exempt = m(sum(D(r["vat_exempt"]) for r in rows))
    return {"rows": rows, "total_discount": total_disc, "total_vat_exempt": total_exempt, "count": len(rows)}


@router.get("/unavailable-items")
async def unavailable_items_report(period: str = "30d", store_id: Optional[str] = None,
                                   start: Optional[str] = None, end: Optional[str] = None,
                                   principal=Depends(get_current_principal)):
    s, e = parse_range(period, start, end)
    query = {"org_id": ORG_ID, "created_at": {"$gte": s, "$lte": e}}
    if store_id:
        query["store_id"] = store_id
    rows = await db.unavailable_item_requests.find(
        query, {"_id": 0}
    ).sort("created_at", -1).to_list(10000)
    return {
        "rows": rows,
        "count": len(rows),
        "total_quantity": m(sum(D(row.get("quantity", 0)) for row in rows)),
        "unique_items": len({row.get("normalized_name") or row.get("item_name", "").casefold()
                             for row in rows}),
    }



@router.get("/cost-variance")
async def cost_variance_report(period: str = "30d", start: Optional[str] = None, end: Optional[str] = None,
                               variance_only: bool = False, principal=Depends(get_current_principal)):
    """PO receipt cost variance: actual received cost vs ordered PO cost, by supplier/product."""
    s, e = parse_range(period, start, end)
    rows = await db.po_receipts.find(
        {"org_id": ORG_ID, "received_at": {"$gte": s, "$lte": e}}, {"_id": 0}).sort("received_at", -1).to_list(10000)
    suppliers = {x["id"]: x for x in await db.suppliers.find({"org_id": ORG_ID}, {"_id": 0, "id": 1, "company": 1}).to_list(1000)}
    out, sup_totals = [], defaultdict(lambda: {"variance_total": D(0), "qty": D(0), "receipts": 0})
    for original in rows:
        r = effective_po_receipt(original)
        qty = D(r.get("qty_received", 0))
        var_amt = D(r.get("variance_amount", 0))
        total_diff = m(var_amt * qty)
        if variance_only and var_amt == 0:
            continue
        sup_id = r.get("supplier_id")
        out.append({**r, "supplier_name": suppliers.get(sup_id, {}).get("company", "—"),
                    "total_cost_difference": total_diff})
        st = sup_totals[sup_id]
        st["variance_total"] += var_amt * qty
        st["qty"] += qty
        st["receipts"] += 1
    supplier_summary = [{"supplier_id": k, "supplier_name": suppliers.get(k, {}).get("company", "—"),
                         "total_cost_difference": m(v["variance_total"]), "qty_received": m(v["qty"]),
                         "receipts": v["receipts"]} for k, v in sup_totals.items()]
    supplier_summary.sort(key=lambda x: abs(x["total_cost_difference"]), reverse=True)
    return {"rows": out, "supplier_summary": supplier_summary,
            "total_cost_difference": m(sum(D(r["total_cost_difference"]) for r in out)), "count": len(out)}
