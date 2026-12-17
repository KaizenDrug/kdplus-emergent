"""One local backend or reconciliation process at a time."""
import os
from pathlib import Path

LOCK_PATH = Path(__file__).resolve().parent / ".receipt-maintenance.lock"


def acquire_pos_lock():
    handle = open(LOCK_PATH, "a+b")
    try:
        if os.fstat(handle.fileno()).st_size == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        handle.close()
        raise RuntimeError("POS backend or receipt maintenance is already running. Stop it before continuing.") from exc
    return handle


def release_pos_lock(handle):
    if handle is not None:
        handle.close()
