"""SQLite persistence for short-lived campus action drafts and receipts.

A draft is created only after a backend has produced a preview.  It fixes the
exact backend arguments, the preview text used for the final safety check, and
a ten-minute expiry.  The confirm endpoint atomically moves one draft from
``pending`` to ``running``; only that winner may call the school backend.  Every
later confirm reads the stored receipt instead of submitting again.

The store is deliberately small and synchronous.  SQLite writes are local and
fast, and a process-wide lock keeps the single connection safe when FastAPI runs
sync dependencies in worker threads.  Tests open a temporary file; production
points the path at the ignored ``state/`` directory.
"""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

ACTION_TTL_SECONDS = 600
ACTION_ID_BYTES = 16  # token_hex(16) is the required 32 lowercase hex characters.
MAX_RECENT_ACTIONS = 40
TERMINAL_STATUSES = frozenset({"done", "failed", "unknown", "declined", "revoked"})
_CONFIRM_STATUSES = frozenset({"done", "failed", "unknown"})
_ACTION_ID = re.compile(r"^[0-9a-f]{32}$")


@dataclass(frozen=True, slots=True)
class DraftAction:
    """One persisted draft or receipt, including its private confirm arguments."""

    id: str
    kind: str
    status: str
    summary: str
    expected: str
    args: Mapping[str, Any]
    schedule_check: Mapping[str, Any] | None
    created_at: float
    expires_at: float
    result: str | None = None
    error: str | None = None
    # Only a cancellation draft uses this: the booking it was prepared from.
    source_id: str | None = None


def new_action_id() -> str:
    """Return a fresh, unguessable 32-hex action id."""

    return secrets.token_hex(ACTION_ID_BYTES)


class SqliteActionStore:
    """A thread-safe SQLite store for pending drafts and terminal receipts."""

    def __init__(self, path: str | Path, *, timeout: float = 5.0):
        if str(path) == ":memory:":
            self.path = ":memory:"
        else:
            self.path = Path(path)
            if self.path.parent and str(self.path.parent) not in ("", "."):
                self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = sqlite3.connect(
            str(self.path), timeout=timeout, check_same_thread=False, isolation_level=None
        )
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA busy_timeout = 5000")
            self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.execute("PRAGMA synchronous = NORMAL")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS action_drafts (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    expected TEXT NOT NULL,
                    args_json TEXT NOT NULL,
                    schedule_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    expires_at REAL NOT NULL,
                    result TEXT,
                    error TEXT,
                    source_id TEXT
                )
                """
            )
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS action_drafts_status_expires "
                "ON action_drafts (status, expires_at)"
            )
            # A database written before cancellation drafts existed has no
            # source link; add it in place so older state/ files keep working.
            columns = {
                row[1] for row in self._conn.execute("PRAGMA table_info(action_drafts)")
            }
            if "source_id" not in columns:
                self._conn.execute("ALTER TABLE action_drafts ADD COLUMN source_id TEXT")

    # -- lifecycle ---------------------------------------------------------
    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def __enter__(self) -> "SqliteActionStore":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _connection(self) -> sqlite3.Connection:
        if self._conn is None:
            raise RuntimeError("action store is closed")
        return self._conn

    # -- writes ------------------------------------------------------------
    def create(
        self,
        *,
        kind: str,
        args: Mapping[str, Any],
        expected: str,
        summary: str | None = None,
        schedule_check: Mapping[str, Any] | None = None,
        source_id: str | None = None,
        ttl_seconds: int = ACTION_TTL_SECONDS,
        now: float | None = None,
    ) -> DraftAction:
        if not isinstance(kind, str) or not kind:
            raise ValueError("kind is required")
        if not isinstance(args, Mapping):
            raise ValueError("args must be a mapping")
        if not isinstance(expected, str) or not expected.strip():
            raise ValueError("expected preview is required")
        if not isinstance(ttl_seconds, (int, float)) or ttl_seconds <= 0:
            raise ValueError("ttl_seconds must be positive")
        if source_id is not None and (
            not isinstance(source_id, str) or not _ACTION_ID.fullmatch(source_id)
        ):
            raise ValueError("source_id must be an action id")
        created = time.time() if now is None else float(now)
        expires = created + float(ttl_seconds)
        summary_text = (summary if isinstance(summary, str) and summary.strip() else expected)[:2000]
        args_json = json.dumps(dict(args), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        schedule_json = json.dumps(
            dict(schedule_check) if isinstance(schedule_check, Mapping) else None,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        with self._lock:
            conn = self._connection()
            for _ in range(5):
                action_id = new_action_id()
                try:
                    conn.execute(
                        "INSERT INTO action_drafts (id, kind, status, summary, expected, "
                        "args_json, schedule_json, created_at, expires_at, result, error, source_id) "
                        "VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, NULL, ?)",
                        (
                            action_id,
                            kind,
                            summary_text,
                            expected,
                            args_json,
                            schedule_json,
                            created,
                            expires,
                            source_id,
                        ),
                    )
                    return DraftAction(
                        id=action_id,
                        kind=kind,
                        status="pending",
                        summary=summary_text,
                        expected=expected,
                        args=dict(args),
                        schedule_check=dict(schedule_check) if isinstance(schedule_check, Mapping) else None,
                        created_at=created,
                        expires_at=expires,
                        source_id=source_id,
                    )
                except sqlite3.IntegrityError:
                    continue
            raise RuntimeError("could not allocate an action id")

    def claim(self, action_id: str, *, now: float | None = None) -> tuple[str, DraftAction | None]:
        """Atomically move one pending draft to running.

        Returns ``(outcome, action)`` where outcome is ``missing``, ``expired``,
        ``claimed`` or ``exists``.  Only ``claimed`` permits a backend call.
        """

        moment = time.time() if now is None else float(now)
        with self._lock:
            conn = self._connection()
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT * FROM action_drafts WHERE id = ?", (action_id,)
                ).fetchone()
                if row is None:
                    conn.rollback()
                    return "missing", None
                action = self._row(row)
                was_pending = action.status == "pending"
                self._expire_overdue_unlocked(moment)
                action = self._get_unlocked(action_id)
                if action.status == "expired":
                    conn.commit()
                    return ("expired" if was_pending else "exists"), action
                if action.status == "pending":
                    changed = conn.execute(
                        # Confirmation gets its own processing lease. A killed or
                        # reloaded service must never leave `running` forever.
                        "UPDATE action_drafts SET status = 'running', expires_at = ? "
                        "WHERE id = ? AND status = 'pending'",
                        (moment + ACTION_TTL_SECONDS, action_id),
                    ).rowcount
                    if changed != 1:
                        conn.rollback()
                        return "exists", self._get_unlocked(action_id)
                    conn.commit()
                    return "claimed", self._get_unlocked(action_id)
                conn.commit()
                return "exists", action
            except Exception:
                conn.rollback()
                raise

    def finish(
        self,
        action_id: str,
        status: str,
        result: str | None = None,
        *,
        error: str | None = None,
    ) -> DraftAction:
        """Settle a running action exactly once with a terminal receipt.

        A cancellation that really went through (``done``) also marks the booking
        draft it was prepared from as ``revoked``.  The booking keeps its own
        receipt text; ``unknown`` and ``failed`` never touch the source, because
        the school may still hold the original reservation.
        """

        if status not in _CONFIRM_STATUSES:
            raise ValueError("invalid terminal status")
        with self._lock:
            conn = self._connection()
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute(
                    "UPDATE action_drafts SET status = ?, result = ?, error = ? "
                    "WHERE id = ? AND status = 'running'",
                    (status, result, error, action_id),
                )
                action = self._get_unlocked(action_id)
                if action is None:
                    raise KeyError(action_id)
                if (
                    action.status == "done"
                    and action.kind == "cancellation"
                    and action.source_id
                ):
                    self.revoke_booking(action.source_id)
                conn.commit()
                return action
            except Exception:
                conn.rollback()
                raise

    def revoke_booking(
        self, source_id: str, result: str | None = None
    ) -> DraftAction | None:
        """Mark one still-done booking as revoked, keeping a receipt.

        Only ``kind = 'booking'`` with status ``done`` is rewritten, so a repeated
        call is a no-op and an expired, pending, unknown or failed action can
        never be flipped.  ``result = None`` keeps the receipt already stored;
        a supplied text replaces it with the school's cancellation reason.
        """

        with self._lock:
            self._connection().execute(
                "UPDATE action_drafts SET status = 'revoked', "
                "result = COALESCE(?, result) "
                "WHERE id = ? AND kind = 'booking' AND status = 'done'",
                (result, source_id),
            )
            return self._get_unlocked(source_id)

    def decline(self, action_id: str, *, now: float | None = None) -> tuple[str, DraftAction | None]:
        """Abandon a pending draft without reading any backend state."""

        moment = time.time() if now is None else float(now)
        with self._lock:
            conn = self._connection()
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT * FROM action_drafts WHERE id = ?", (action_id,)
                ).fetchone()
                if row is None:
                    conn.rollback()
                    return "missing", None
                action = self._row(row)
                was_pending = action.status == "pending"
                self._expire_overdue_unlocked(moment)
                action = self._get_unlocked(action_id)
                if action.status == "expired":
                    conn.commit()
                    return ("expired" if was_pending else "exists"), action
                if action.status == "pending":
                    conn.execute(
                        "UPDATE action_drafts SET status = 'declined' "
                        "WHERE id = ? AND status = 'pending'",
                        (action_id,),
                    )
                    conn.commit()
                    return "declined", self._get_unlocked(action_id)
                conn.commit()
                return "exists", action
            except Exception:
                conn.rollback()
                raise

    # -- reads -------------------------------------------------------------
    def get(self, action_id: str, *, now: float | None = None) -> DraftAction | None:
        """Read one action, expiring stale pending and interrupted running states."""

        moment = time.time() if now is None else float(now)
        with self._lock:
            self._expire_overdue_unlocked(moment)
            return self._get_unlocked(action_id)

    def find_pending(
        self,
        *,
        kind: str,
        args: Mapping[str, Any] | None = None,
        source_id: str | None = None,
        now: float | None = None,
    ) -> DraftAction | None:
        """Return an existing live draft for the same operation, if any.

        This is the service-side duplicate guard: tool wording alone cannot stop
        two identical prepare calls from producing two independently confirmable
        bookings or cancellations.
        """
        moment = time.time() if now is None else float(now)
        with self._lock:
            self._expire_overdue_unlocked(moment)
            if args is not None:
                rows = self._connection().execute(
                    "SELECT * FROM action_drafts WHERE kind = ? AND status = 'pending' "
                    "ORDER BY created_at DESC, rowid DESC LIMIT 100",
                    (kind,),
                ).fetchall()
                for candidate in rows:
                    action = self._row(candidate)
                    if all(action.args.get(key) == value for key, value in args.items()):
                        return action
                return None
            elif source_id is not None:
                row = self._connection().execute(
                    "SELECT * FROM action_drafts WHERE kind = ? AND status = 'pending' "
                    "AND source_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
                    (kind, source_id),
                ).fetchone()
            else:
                raise ValueError("args or source_id is required")
            return self._row(row) if row is not None else None

    def count(self) -> int:
        with self._lock:
            row = self._connection().execute("SELECT COUNT(*) FROM action_drafts").fetchone()
            return int(row[0])

    def recent(
        self, limit: int = MAX_RECENT_ACTIONS, *, now: float | None = None
    ) -> list[DraftAction]:
        """Return the newest actions, newest first, with a hard output bound.

        Overdue pending drafts are expired first, exactly as ``get`` does, so a
        refreshed card never shows a stale pending action forever.
        """

        if isinstance(limit, bool) or not isinstance(limit, int):
            limit = MAX_RECENT_ACTIONS
        bound = max(1, min(limit, MAX_RECENT_ACTIONS))
        moment = time.time() if now is None else float(now)
        with self._lock:
            conn = self._connection()
            self._expire_overdue_unlocked(moment)
            rows = conn.execute(
                "SELECT * FROM action_drafts "
                "ORDER BY created_at DESC, rowid DESC LIMIT ?",
                (bound,),
            ).fetchall()
            return [self._row(row) for row in rows]

    # -- internals ---------------------------------------------------------
    def _expire_overdue_unlocked(self, moment: float) -> None:
        """Expire drafts and turn interrupted confirmations into `unknown`.

        `running` is never reset to pending and is never confirmed again: the
        school may have accepted the request before the local process stopped.
        """
        conn = self._connection()
        conn.execute(
            "UPDATE action_drafts SET status = 'expired' "
            "WHERE status = 'pending' AND expires_at <= ?",
            (moment,),
        )
        conn.execute(
            "UPDATE action_drafts SET status = 'unknown', "
            "result = COALESCE(result, ?) "
            "WHERE status = 'running' AND expires_at <= ?",
            ("上次操作在处理期间中断，结果未知，请到校方记录中核对。", moment),
        )

    def _get_unlocked(self, action_id: str) -> DraftAction | None:
        row = self._connection().execute(
            "SELECT * FROM action_drafts WHERE id = ?", (action_id,)
        ).fetchone()
        return self._row(row) if row is not None else None

    @staticmethod
    def _row(row: sqlite3.Row) -> DraftAction:
        try:
            args = json.loads(row["args_json"])
        except (TypeError, json.JSONDecodeError):
            args = {}
        try:
            schedule = json.loads(row["schedule_json"])
        except (TypeError, json.JSONDecodeError):
            schedule = None
        return DraftAction(
            id=row["id"],
            kind=row["kind"],
            status=row["status"],
            summary=row["summary"],
            expected=row["expected"],
            args=args if isinstance(args, dict) else {},
            schedule_check=schedule if isinstance(schedule, dict) else None,
            created_at=float(row["created_at"]),
            expires_at=float(row["expires_at"]),
            result=row["result"],
            error=row["error"],
            source_id=row["source_id"],
        )
