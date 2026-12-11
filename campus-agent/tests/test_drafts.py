"""Offline tests for the SQLite draft and receipt store."""

from __future__ import annotations

import re
import sqlite3
import tempfile
import unittest
from pathlib import Path

from eit_campus.drafts import (
    ACTION_TTL_SECONDS,
    MAX_RECENT_ACTIONS,
    SqliteActionStore,
)

ACTION_ID = re.compile(r"^[0-9a-f]{32}$")
EXPECTED = "体育馆 · 羽毛球 · 2026-12-08 · 1号场 18:00-19:00"


def booking_args() -> dict[str, object]:
    return {
        "venue": "体育馆",
        "day": "2026-12-08",
        "court": "1号场",
        "start": "18:00",
        "ground": "",
        "expected": EXPECTED,
    }


class SqliteActionStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "actions.sqlite3"
        self.store = SqliteActionStore(self.path)

    def tearDown(self) -> None:
        self.store.close()
        self.tmp.cleanup()

    def make(self, **overrides: object):
        values = {
            "kind": "booking",
            "args": booking_args(),
            "expected": EXPECTED,
            "summary": EXPECTED,
            "schedule_check": {"status": "clear", "message": "已核对课表"},
            "now": 1000.0,
        }
        values.update(overrides)
        return self.store.create(**values)

    def test_create_persists_a_bounded_pending_draft(self) -> None:
        action = self.make()

        self.assertRegex(action.id, ACTION_ID)
        self.assertEqual(action.status, "pending")
        self.assertEqual(action.expected, EXPECTED)
        self.assertEqual(action.args, booking_args())
        self.assertEqual(action.schedule_check, {"status": "clear", "message": "已核对课表"})
        self.assertEqual(action.created_at, 1000.0)
        self.assertEqual(action.expires_at, 1000.0 + ACTION_TTL_SECONDS)
        self.assertEqual(self.store.count(), 1)

    def test_action_ids_are_random(self) -> None:
        first = self.make()
        second = self.make()

        self.assertNotEqual(first.id, second.id)
        self.assertEqual(self.store.count(), 2)

    def test_claim_has_exactly_one_winner(self) -> None:
        action = self.make()

        outcome, claimed = self.store.claim(action.id, now=1001.0)
        self.assertEqual(outcome, "claimed")
        self.assertIsNotNone(claimed)
        self.assertEqual(claimed.status, "running")
        self.assertEqual(claimed.args, booking_args())

        again, current = self.store.claim(action.id, now=1002.0)
        self.assertEqual(again, "exists")
        self.assertIsNotNone(current)
        self.assertEqual(current.status, "running")

    def test_pending_draft_expires_at_ttl_without_backend(self) -> None:
        action = self.make()

        outcome, expired = self.store.claim(action.id, now=1000.0 + ACTION_TTL_SECONDS)
        self.assertEqual(outcome, "expired")
        self.assertIsNotNone(expired)
        self.assertEqual(expired.status, "expired")

        # A second attempt cannot resurrect it.
        again, current = self.store.claim(action.id, now=1001.0)
        self.assertEqual(again, "exists")
        self.assertEqual(current.status, "expired")

    def test_get_marks_overdue_pending_as_expired(self) -> None:
        action = self.make()

        loaded = self.store.get(action.id, now=1000.0 + ACTION_TTL_SECONDS + 1)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded.status, "expired")

    def test_finish_settles_running_once(self) -> None:
        action = self.make()
        self.store.claim(action.id, now=1001.0)

        done = self.store.finish(action.id, "done", "学校页面已确认提交预约。")
        self.assertEqual(done.status, "done")
        self.assertEqual(done.result, "学校页面已确认提交预约。")

        # A late duplicate may report the existing receipt, never overwrite it.
        again = self.store.finish(action.id, "failed", "不应覆盖")
        self.assertEqual(again.status, "done")
        self.assertEqual(again.result, "学校页面已确认提交预约。")

    def test_decline_is_local_and_idempotent(self) -> None:
        action = self.make()

        outcome, declined = self.store.decline(action.id, now=1001.0)
        self.assertEqual(outcome, "declined")
        self.assertIsNotNone(declined)
        self.assertEqual(declined.status, "declined")

        again, current = self.store.decline(action.id, now=1002.0)
        self.assertEqual(again, "exists")
        self.assertEqual(current.status, "declined")

    def test_interrupted_running_becomes_unknown_instead_of_stuck(self) -> None:
        action = self.make()
        outcome, claimed = self.store.claim(action.id, now=1001.0)
        self.assertEqual(outcome, "claimed")
        self.assertEqual(claimed.expires_at, 1001.0 + ACTION_TTL_SECONDS)

        # Simulate a process kill: no finish() ever arrives. Reads recover to a
        # conservative receipt, never back to a confirmable pending draft.
        self.store.close()
        reopened = SqliteActionStore(self.path)
        try:
            recovered = reopened.get(action.id, now=1001.0 + ACTION_TTL_SECONDS)
            self.assertEqual(recovered.status, "unknown")
            self.assertIn("结果未知", recovered.result)
            again, current = reopened.claim(action.id, now=1002.0 + ACTION_TTL_SECONDS)
            self.assertEqual(again, "exists")
            self.assertEqual(current.status, "unknown")
            self.assertEqual(len(reopened.recent(now=1002.0 + ACTION_TTL_SECONDS)), 1)
        finally:
            reopened.close()

    def test_running_draft_cannot_be_declined(self) -> None:
        action = self.make()
        self.store.claim(action.id, now=1001.0)

        outcome, current = self.store.decline(action.id, now=1002.0)
        self.assertEqual(outcome, "exists")
        self.assertIsNotNone(current)
        self.assertEqual(current.status, "running")

    def test_expired_draft_cannot_be_declined_as_a_draft(self) -> None:
        action = self.make()

        outcome, expired = self.store.decline(action.id, now=1000.0 + ACTION_TTL_SECONDS)
        self.assertEqual(outcome, "expired")
        self.assertEqual(expired.status, "expired")

    def test_draft_survives_reopening_the_database(self) -> None:
        action = self.make()
        self.store.close()

        reopened = SqliteActionStore(self.path)
        try:
            loaded = reopened.get(action.id, now=1001.0)
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded.status, "pending")
            self.assertEqual(loaded.args, booking_args())
        finally:
            reopened.close()
        # Keep tearDown's close harmless.
        self.store = reopened

    # -- source link -------------------------------------------------------
    def test_cancellation_done_revokes_its_source_booking(self) -> None:
        source = self.make()
        self.store.claim(source.id, now=1001.0)
        self.store.finish(source.id, "done", "学校页面已确认提交预约。")
        cancellation = self.make(
            kind="cancellation",
            args={"order_number": "A1", "expected": "取消明细"},
            expected="取消明细",
            source_id=source.id,
            now=1002.0,
        )
        self.store.claim(cancellation.id, now=1003.0)

        settled = self.store.finish(cancellation.id, "done", "学校已确认取消。")

        self.assertEqual(settled.status, "done")
        self.assertEqual(settled.source_id, source.id)
        revoked = self.store.get(source.id, now=1004.0)
        self.assertIsNotNone(revoked)
        self.assertEqual(revoked.status, "revoked")
        # The original receipt is kept for the withdrawn booking.
        self.assertEqual(revoked.result, "学校页面已确认提交预约。")

    def test_unknown_or_failed_cancellation_keeps_the_source_done(self) -> None:
        for status in ("unknown", "failed"):
            with self.subTest(status=status):
                source = self.make()
                self.store.claim(source.id, now=1001.0)
                self.store.finish(source.id, "done", "原始回执。")
                cancellation = self.make(
                    kind="cancellation",
                    args={"order_number": "A1", "expected": "取消明细"},
                    expected="取消明细",
                    source_id=source.id,
                    now=1002.0,
                )
                self.store.claim(cancellation.id, now=1003.0)

                self.store.finish(cancellation.id, status, "结果未定。")

                current = self.store.get(source.id, now=1004.0)
                self.assertEqual(current.status, "done")
                self.assertEqual(current.result, "原始回执。")

    def test_a_booking_finish_never_revokes_anything(self) -> None:
        first = self.make()
        second = self.make(source_id=None, now=1001.0)
        self.store.claim(second.id, now=1002.0)

        self.store.finish(second.id, "done", "回执")

        self.assertEqual(self.store.get(first.id, now=1000.5).status, "pending")

    def test_revoke_booking_is_idempotent_and_only_touches_done_bookings(self) -> None:
        done = self.make()
        self.store.claim(done.id, now=1001.0)
        self.store.finish(done.id, "done", "原始回执。")
        pending = self.make(now=1001.0)
        failed = self.make(now=1002.0)
        self.store.claim(failed.id, now=1003.0)
        self.store.finish(failed.id, "failed", "未成功。")
        cancellation = self.make(
            kind="cancellation",
            args={"order_number": "A1", "expected": "取消明细"},
            expected="取消明细",
            now=1004.0,
        )
        self.store.claim(cancellation.id, now=1005.0)
        self.store.finish(cancellation.id, "done", "已取消。")

        revoked = self.store.revoke_booking(done.id, "校方记录已取消。")

        self.assertEqual(revoked.status, "revoked")
        self.assertEqual(revoked.result, "校方记录已取消。")
        # A repeated call is a no-op and never overwrites the stored receipt.
        again = self.store.revoke_booking(done.id, "不应覆盖。")
        self.assertEqual(again.status, "revoked")
        self.assertEqual(again.result, "校方记录已取消。")
        # Only done bookings are eligible.
        self.assertEqual(self.store.revoke_booking(pending.id, "x").status, "pending")
        self.assertEqual(self.store.revoke_booking(failed.id, "x").status, "failed")
        self.assertEqual(
            self.store.revoke_booking(cancellation.id, "x").status, "done"
        )
        self.assertIsNone(self.store.revoke_booking("0" * 32, "x"))

    def test_revoke_booking_without_a_result_keeps_the_existing_receipt(self) -> None:
        source = self.make()
        self.store.claim(source.id, now=1001.0)
        self.store.finish(source.id, "done", "原始回执。")

        revoked = self.store.revoke_booking(source.id)

        self.assertEqual(revoked.status, "revoked")
        self.assertEqual(revoked.result, "原始回执。")

    def test_invalid_source_id_is_refused(self) -> None:
        for bad in ("not-an-action-id", "A" * 32, 7):
            with self.subTest(source_id=bad):
                with self.assertRaises(ValueError):
                    self.make(source_id=bad)

    def test_old_database_is_migrated_with_a_source_link(self) -> None:
        path = Path(self.tmp.name) / "legacy.sqlite3"
        legacy_id = "1" * 32
        connection = sqlite3.connect(path)
        connection.executescript(
            """
            CREATE TABLE action_drafts (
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
                error TEXT
            );
            """
        )
        connection.execute(
            "INSERT INTO action_drafts VALUES (?, 'booking', 'done', '摘要', '明细', "
            "'{}', 'null', 1000.0, 1600.0, '回执', NULL)",
            (legacy_id,),
        )
        connection.commit()
        connection.close()

        store = SqliteActionStore(path)
        try:
            loaded = store.get(legacy_id, now=1001.0)
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded.status, "done")
            self.assertIsNone(loaded.source_id)
            cancellation = store.create(
                kind="cancellation",
                args={"order_number": "A1", "expected": "取消明细"},
                expected="取消明细",
                source_id=legacy_id,
                now=1002.0,
            )
            self.assertEqual(cancellation.source_id, legacy_id)
        finally:
            store.close()

    # -- newest-first list -------------------------------------------------
    def test_recent_is_bounded_and_newest_first(self) -> None:
        created = [
            self.make(now=1000.0 + index) for index in range(MAX_RECENT_ACTIONS + 5)
        ]

        actions = self.store.recent(now=1000.0 + MAX_RECENT_ACTIONS + 4)

        self.assertEqual(len(actions), MAX_RECENT_ACTIONS)
        self.assertEqual(
            [action.id for action in actions],
            [created[index].id for index in range(len(created) - 1, 4, -1)],
        )
        # The bound is enforced by the store itself, not only by the caller.
        self.assertEqual(len(self.store.recent(limit=1000, now=1001.0)), MAX_RECENT_ACTIONS)

    def test_recent_expires_overdue_pending_actions(self) -> None:
        action = self.make()

        actions = self.store.recent(now=1000.0 + ACTION_TTL_SECONDS)

        self.assertEqual([loaded.id for loaded in actions], [action.id])
        self.assertEqual(actions[0].status, "expired")
        self.assertEqual(self.store.get(action.id, now=1001.0).status, "expired")


if __name__ == "__main__":
    unittest.main()
