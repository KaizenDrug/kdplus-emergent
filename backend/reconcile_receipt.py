"""Operator CLI. Run from the actual POS backend directory while the store is closed."""
import argparse
import json
import os
import socket
from pathlib import Path

from dotenv import load_dotenv
from pymongo import MongoClient
from pymongo.uri_parser import parse_uri

from receipt_maintenance_lock import acquire_pos_lock, release_pos_lock
from receipt_reconciliation import Blocked, JOURNAL, ORG, begin, plan, require, resume


def main():
    parser = argparse.ArgumentParser(description="Offline Goods Receiving reconciliation")
    parser.add_argument("action", choices=("preview", "apply", "resume", "status"))
    parser.add_argument("--source", choices=("manual", "po"))
    parser.add_argument("--receipt-id")
    parser.add_argument("--revision", type=int)
    parser.add_argument("--run-id")
    parser.add_argument("--db-name", required=True, help="Must exactly match backend DB_NAME")
    parser.add_argument("--backup", type=Path, help="Existing verified pre-maintenance MongoDB backup")
    parser.add_argument("--offline-confirmed", action="store_true",
                        help="All backend writers and auto-restart supervisors are stopped")
    parser.add_argument("--backend-port", type=int, action="append", default=[])
    args = parser.parse_args()
    load_dotenv(Path(__file__).resolve().parent / ".env")
    require(args.db_name == os.environ.get("DB_NAME"), "DB_NAME does not match the selected database")
    uri = os.environ["MONGO_URL"]
    require(not uri.startswith("mongodb+srv:"), "Use the local standalone MongoDB URI")
    nodes = parse_uri(uri)["nodelist"]
    require(all(host in ("127.0.0.1", "localhost", "::1") for host, _ in nodes),
            "This maintenance tool is restricted to local MongoDB")
    if args.action != "status":
        require(args.offline_confirmed, "Stop all POS writers and supervisors, then pass --offline-confirmed")
    if args.action in ("apply", "resume"):
        require(args.backup is not None and args.backup.exists() and
                (args.backup.is_file() and args.backup.stat().st_size > 0 or
                 args.backup.is_dir() and any(args.backup.iterdir())),
                "Provide the existing verified pre-maintenance backup with --backup")
    handle = None
    client = None
    try:
        if args.action != "status":
            handle = acquire_pos_lock()
            for port in {8000, 8001, *args.backend_port}:
                for host in ("127.0.0.1", "::1"):
                    try:
                        connection = socket.create_connection((host, port), timeout=0.5)
                    except OSError:
                        continue
                    connection.close()
                    raise Blocked(f"Backend port {port} is still accepting connections")
        client = MongoClient(uri, serverSelectionTimeoutMS=5000)
        client.admin.command("ping")
        db = client[args.db_name]
        if args.action == "status":
            result = list(db[JOURNAL].find({}, {"steps": 0}).sort("created_at", -1).limit(20))
        else:
            require(not db.shifts.find_one({"org_id": ORG, "status": "OPEN"}), "Close all POS shifts before maintenance")
            if args.action == "resume":
                require(args.run_id, "Provide --run-id from status")
                result = resume(db, args.run_id)
            else:
                require(args.source and args.receipt_id and args.revision and args.revision > 0,
                        "Provide --source, --receipt-id and positive --revision from the history screen")
                require(not db[JOURNAL].find_one({"active": True}), "Resume the unfinished journal before starting another")
                if args.action == "preview":
                    visible = {"quantity", "average_cost", "latest_cost", "unit_cost", "lot_number", "expiry_date",
                               "supplier_id", "status", "items", "qty_before", "qty_after", "qty_change", "product_id"}
                    prepared = plan(db, args.source, args.receipt_id, args.revision)
                    result = {**prepared["result"], "preview_only": True, "writes_planned": len(prepared["steps"]),
                              "changes": [{"collection": step["collection"],
                                           "id": step["after"].get("id"),
                                           "values": {k: {"before": (step["before"] or {}).get(k), "after": v}
                                                      for k, v in step["after"].items() if k in visible
                                                      and (step["before"] or {}).get(k) != v}}
                                          for step in prepared["steps"]]}
                else:
                    result = begin(db, args.source, args.receipt_id, args.revision)
        print(json.dumps(result, indent=2, default=str))
    finally:
        if client:
            client.close()
        release_pos_lock(handle)


if __name__ == "__main__":
    try:
        main()
    except (Blocked, RuntimeError) as exc:
        raise SystemExit("STOP: " + str(exc))
