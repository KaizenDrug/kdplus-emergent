# Goods Receiving History — staged release

## Implemented

Owner/Admin: Inventory & Expiry → Goods Receiving History. Search posted manual and PO receipt lines by product, GRN, PO, supplier, invoice, lot and date. New manual receipts retain their actual GRN and invoice reference even for untracked products; new PO receipts retain the invoice reference. Legacy records are not assigned invented GRNs, supplier or invoice details. Current lot details are displayed separately from original receipt details.

Edit / Correct Receipt records a reason, actor, timestamp, before/after values and revision in an append-only correction array on the original receipt. Invoice-only corrections update the effective history. Quantity, unit cost, product, batch, expiry and supplier changes are explicitly marked pending reconciliation. Quantity zero is a void request, not a stock reversal. Prior cost-only corrections from the separate draft PR must be reconciled before editing those lines. Original receipt fields and stock remain unchanged.

## Release blocker: actual reconciliation

The Windows production installation uses standalone MongoDB. A multi-document correction involving stock levels, lots, weighted average costs, latest cost, PO balances, ledger and sales costs cannot safely be treated as an atomic update with that topology. Existing sales/receiving routes do not share a global correction lock. Do not deploy an automatic reversal that can partially update these records or race with a sale.

Next phase must implement an atomic or recoverable reconciliation mechanism, including:
- verified receipt-to-lot/movement/PO links; block ambiguous historical receipts;
- calculate net received quantity delta and remaining batch quantity after sales, refunds, adjustments and transfers;
- detect reservations and prevent negative available or physical stock;
- preserve historical sale/refund costs and flag accounting adjustments rather than silently rewriting history;
- recompute weighted average/latest cost from validated movements, with review for subsequent receipts or manual cost overrides;
- reconcile PO received, outstanding, over-delivered and cancelled quantities;
- idempotent posting, concurrent edit detection, durable reversal ledger, and a completed reconciliation state linked to the correction;
- validate interrupted writes and rollback/recovery on an isolated copy of production.

## Verification before deployment

Run backend tests on a staging environment, not the production database:
```
python -m pytest backend/tests/test_receiving_history.py backend/tests/test_receive_drafts.py backend/tests/test_purchase_over_receipt.py backend/tests/test_purchase_substitutions.py
```
Set KDPLUS_TEST_MONGO_URL to an isolated MongoDB 7 instance to exercise the real aggregation test. The test creates and drops only a uniquely named test database. Run the frontend test/build with the installed Node dependencies. Verify Owner/Admin access, legacy history, search/pagination, draft resume, both receiving flows, correction revisions and that stock/PO/sales records are unchanged.

Do not blindly pull or overwrite locally modified Windows POS files. Review the targeted changes against the actual source and existing draft PRs, back up MongoDB and source/build, stage with a separate database, and deploy only after validation and when the pharmacy is closed. The current production frontend is served from build-remote-usb-drawer; backend changes require a coordinated backend restart. No live deployment has been performed.
