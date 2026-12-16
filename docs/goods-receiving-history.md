# Goods Receiving History — offline reconciliation release candidate

## Workflow

Owner/Admin: Inventory & Expiry → Goods Receiving History. Search posted manual and PO receipt lines by product, GRN, PO, supplier, invoice, lot and date. New manual receipts retain actual GRN and invoice reference even for untracked products; new PO receipts retain invoice reference and exact movement link. Legacy missing metadata is not guessed. Current lot details are separate from original receipt details.

Edit / Correct Receipt records reason, actor, timestamp, before/after values and revision in an append-only correction array. Invoice-only changes update the effective history immediately. Stock-affecting changes remain pending until offline maintenance. The history screen exposes the receipt source, internal ID and revision. Reconciled lines show the applied quantity delta, cost-review flag and completion time.

## Supported reconciliation

The standalone MongoDB installation cannot provide multi-document transactions. The operator CLI therefore requires all POS writers stopped, shifts closed, saved tickets resolved and a verified backup. It computes a read-only plan, then journals exact before/after documents with acknowledged journaled writes before mutating business records. Each step is idempotent and checkpointed; a retry rolls forward and verifies completed writes. An exclusive local lock prevents the updated backend and maintenance tool running together. Backend startup refuses an unfinished journal. This assumes one backend worker, one local installation and no other writers; it is not a distributed lock.

Eligible cases:
- Correct quantity, cost, lot, expiry or supplier with a verified receipt-to-movement link and consistent stock/lot ledger. For quantity/cost changes, the corrected receipt must be the most recent inventory-changing receipt; subsequent linked sales/refunds/voids may be allowed. A correction cannot remove units already consumed.
- Recalculate moving-average and latest cost using the recorded exact prior cost and quantity. Legacy records without prior cost are supported only when pre-receipt quantity was zero and current cost agrees. Do not infer exact prior cost from rounded values.
- Correct wrong product only if the original receipt is untouched and exact previous cost is available. Reverse the original and add replacement stock/lot at corrected cost.
- Void an untouched receipt with exact prior cost and latest cost; post a reversal rather than deleting the original.
- Reconcile PO received/outstanding/over-received quantities and status, and use applied values in PO receipt history and cost variance reports. PO supplier is not silently changed; flag for review.
- Preserve original receipt, sales/refunds, and historical COGS. Flag historical cost differences for accounting review, not automatic financial postings.

Blocked cases include later receipts, adjustments or transfers, unallocated or ambiguous lot usage, ambiguous legacy PO links, mismatched stock or lot balances, conflicting PO cancellations, missing exact cost basis, cost overrides, cross-store stock, open shifts, saved tickets, and a second stock correction to a reconciled receipt. These require supervised manual review or a future full cost replay engine. Existing cost-only correction histories from PR #8 also require review. No online stock mutation is provided from the browser.

## Maintenance procedure (after deployment and staging validation)

1. Save the correction in Goods Receiving History. Record its source, ID and revision. Close all shifts and resolve saved tickets.
2. After closing the store, disable the Windows backend auto-restart supervisor and stop all backend processes. Keep MongoDB running. Verify the actual backend port(s) are no longer listening. Take and verify a fresh mongodump of the exact configured database. Keep the backup until reconciliation is confirmed.
3. Open PowerShell in the actual deployed backend directory. Use its existing Python virtual environment. The following placeholders must be replaced with actual values; never use a production database for tests.

```powershell
$python = ".\.venv312\Scripts\python.exe" # adjust to actual environment
& $python .\reconcile_receipt.py preview --db-name "<DB_NAME>" --source manual --receipt-id "<ID>" --revision 1 --offline-confirmed
```

Review the before/after stock, lot, cost and PO changes. If blocked, do not force a write. If correct, run:

```powershell
& $python .\reconcile_receipt.py apply --db-name "<DB_NAME>" --source manual --receipt-id "<ID>" --revision 1 --offline-confirmed --backup "<verified-backup-path>"
```

Use `--source po` for a PO receipt. Use `--backend-port <port>` for any nonstandard backend port. The backup argument checks existence only; the operator must verify backup integrity separately. The CLI recomputes the plan before applying.

4. If interrupted, keep the POS offline. Run status and resume the same journal; never create a second correction or manually edit a partially applied record.

```powershell
& $python .\reconcile_receipt.py status --db-name "<DB_NAME>"
& $python .\reconcile_receipt.py resume --db-name "<DB_NAME>" --run-id "<run-id>" --offline-confirmed --backup "<verified-backup-path>"
```

If a conflict prevents resume, keep the backend offline and reconcile the journal against the verified backup with a qualified operator. Do not delete the active journal to bypass startup protection.

5. Verify the journal is COMPLETED and no active run exists. Restart the backend and supervisor, then check the history, stock levels, expiry lots, product costs, margin, PO balance, sales history, and printer/drawer functionality.

## Release gates

Run focused backend tests including the real MongoDB 7 interrupted-write recovery and receiving-history integration tests. The GitHub workflow uses isolated test databases. Compile frontend with production-equivalent dependencies and validate on an isolated copy of the actual Windows POS database, including older receipts, saved-ticket reservations, cost overrides, and crash recovery. Verify single-worker startup and Windows lock behavior. Review differences against the actual deployed source and other draft PRs. Back up source, compiled frontend and MongoDB before any deployment. Do not blindly pull or replace local customizations. No production deployment or production data mutation has been performed.
