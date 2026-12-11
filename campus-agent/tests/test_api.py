"""Offline HTTP tests for the Campus Agent API.

Every test uses a fake backend and a temporary SQLite file.  No test launches a
browser, opens a network connection, prepares a real school draft, or confirms a
real reservation.
"""

from __future__ import annotations

import json
import re
import tempfile
import time
import unittest
import contextlib
import io
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from eit_campus.api import create_app
from eit_campus.backends.errors import BackendError
from eit_campus.drafts import SqliteActionStore
from eit_campus.schemas import (
    MAX_AREAS,
    MAX_DATES,
    MAX_GROUPS,
    MAX_GROUNDS,
    MAX_SLOTS,
    MAX_SOURCE,
    MAX_TEXT_ITEMS,
    MAX_VENUES,
)
from eit_campus.__main__ import (
    DEFAULT_HOST,
    DEFAULT_PORT,
    _is_loopback,
    _server_config,
    build_parser,
    main,
)

CLIENT_HEADER = {"X-EIT-Client": "eit-campus-agent"}
SCHOOL_SOURCE = "https://booking.eitech.edu.cn/sbms/web/venue/space/index"

ACTION_ID = re.compile(r"^[0-9a-f]{32}$")
BOOKING_PREVIEW = "体育馆 · 羽毛球 · 2026-12-08 · 1号场 18:00-19:00"
CANCEL_PREVIEW = "体育馆 · 1号场 · 2026-12-08 · 18:00-19:00 · 订单 A1"
BOOKING_BODY = {
    "venue": "体育馆",
    "day": "2026-12-08",
    "court": "1号场",
    "start": "18:00",
    "ground": "",
}


class FakeCampusError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class FakeBackend:
    """Records every call and returns reviewable canned data."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.failures: dict[str, BaseException] = {}
        self.closed = False
        self.availability_result: Any = {
            "source": "https://booking.example/venue",
            "status": "ok",
            "sport": "羽毛球",
            "day": "2026-12-08",
            "venues": ["体育馆"],
            "availability": [],
            "unverified": [],
        }
        self.slots_result: Any = {
            "source": "https://booking.example/venue",
            "ground": "1号场",
            "slots": [{"start": "18:00", "end": "19:00", "paid": False}],
        }
        self.booking_prepare_result: Any = {
            "preview": BOOKING_PREVIEW,
            "ground": "1号场",
            "end": "19:00",
            "schedule_check": {"status": "clear", "message": "已核对课表"},
        }
        self.cancellation_prepare_result: Any = {
            "preview": CANCEL_PREVIEW,
            "record": {
                "order_number": "A1",
                "venue": "体育馆",
                "ground": "1号场",
                "day": "2026-12-08",
                "slots": "18:00-19:00",
                "status": "已预约",
                "can_cancel": True,
            },
            "source": "https://booking.example/orders",
        }
        self.booking_confirm_result: Any = {
            "status": "done",
            "message": "学校页面已确认提交预约。",
        }
        self.cancellation_confirm_result: Any = {
            "status": "done",
            "message": "学校已确认取消这笔预约。",
        }

    def _record(self, name: str, payload: dict[str, Any]) -> None:
        self.calls.append((name, payload))
        failure = self.failures.get(name)
        if failure is not None:
            raise failure

    async def venue_availability(self, **kwargs: Any) -> Any:
        self._record("venue_availability", dict(kwargs))
        return self.availability_result

    async def venue_slots(self, **kwargs: Any) -> Any:
        self._record("venue_slots", dict(kwargs))
        return self.slots_result

    async def prepare_booking(self, **kwargs: Any) -> Any:
        self._record("prepare_booking", dict(kwargs))
        return self.booking_prepare_result

    async def prepare_cancellation(self, **kwargs: Any) -> Any:
        self._record("prepare_cancellation", dict(kwargs))
        return self.cancellation_prepare_result

    async def confirm_booking(self, args: Any) -> Any:
        self._record("confirm_booking", dict(args))
        return self.booking_confirm_result

    async def confirm_cancellation(self, args: Any) -> Any:
        self._record("confirm_cancellation", dict(args))
        return self.cancellation_confirm_result

    async def close(self) -> None:
        self.closed = True


class CampusApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = SqliteActionStore(Path(self.tmp.name) / "actions.sqlite3")
        self.backend = FakeBackend()
        self.app = create_app(self.backend, self.store)
        self.client = TestClient(self.app, headers=CLIENT_HEADER)

    def tearDown(self) -> None:
        self.client.close()
        self.store.close()
        self.tmp.cleanup()

    # -- helpers -----------------------------------------------------------
    def payloads(self, name: str) -> list[dict[str, Any]]:
        return [payload for called, payload in self.backend.calls if called == name]

    def prepare_booking(self) -> dict[str, Any]:
        response = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def prepare_cancellation(self, body: dict[str, Any] | None = None) -> Any:
        response = self.client.post(
            "/api/v1/cancellation/prepare",
            json=body if body is not None else {"order_number": "A1"},
        )
        return response

    def complete_booking(self) -> dict[str, Any]:
        """Prepare and confirm one booking so it is a withdrawable source."""

        prepared = self.prepare_booking()
        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "done")
        return prepared

    def prepare_withdrawal(self, action_id: str, body: Any = None) -> Any:
        path = f"/api/v1/actions/{action_id}/cancellation/prepare"
        if body is None:
            return self.client.post(path)
        return self.client.post(path, json=body)

    # -- health ------------------------------------------------------------
    def test_health_is_local_and_never_calls_the_backend(self) -> None:
        response = self.client.get("/api/v1/health")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "ok")
        self.assertIs(body["chat"], False)
        self.assertEqual(self.backend.calls, [])
        paths = {getattr(route, "path", "") for route in self.app.routes}
        self.assertFalse(any("chat" in path for path in paths), paths)

    # -- reads -------------------------------------------------------------
    def test_availability_passes_bounded_parameters(self) -> None:
        response = self.client.get(
            "/api/v1/venue/availability",
            params={
                "sport": "羽毛球",
                "day": "2026-12-08",
                "start": "9:00",
                "until": "19:00",
                "venue": "体育馆",
                "location": "室内",
                "ground": "1号",
                "court": "半场",
                "include_schedule": "false",
            },
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["venues"], ["体育馆"])
        self.assertEqual(
            self.payloads("venue_availability")[0],
            {
                "sport": "羽毛球",
                "day": "2026-12-08",
                "start": "09:00",
                "until": "19:00",
                "venue": "体育馆",
                "location": "室内",
                "ground": "1号",
                "court": "半场",
                "include_schedule": False,
            },
        )
        self.assertEqual(self.store.count(), 0)

    def test_invalid_query_is_bounded_and_does_not_echo_input(self) -> None:
        secret = "S" * 80
        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": secret, "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(response.json(), {"code": "invalid_request", "error": "请求参数无效。"})
        self.assertNotIn(secret, response.text)
        self.assertEqual(self.backend.calls, [])

    def test_reversed_window_is_rejected(self) -> None:
        response = self.client.get(
            "/api/v1/venue/availability",
            params={"sport": "羽毛球", "day": "2026-12-08", "start": "19:00", "until": "18:00"},
        )

        self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(response.json()["code"], "invalid_request")

    def test_query_domain_error_keeps_a_safe_code(self) -> None:
        self.backend.failures["venue_availability"] = BackendError(
            "school_network", "校园浏览器无法连到该学校站点。"
        )

        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(response.json()["code"], "school_network")
        self.assertIn("校园浏览器", response.json()["error"])
        self.assertEqual(set(response.json()), {"code", "error"})

    def test_query_generic_error_does_not_leak_exception_text(self) -> None:
        self.backend.failures["venue_availability"] = RuntimeError("C:\\secret\\profile")

        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(response.json(), {"code": "backend_error", "error": "校园后端查询失败。"})
        self.assertNotIn("secret", response.text)

    def test_slots_query_uses_the_same_bounded_path(self) -> None:
        response = self.client.get(
            "/api/v1/venue/slots",
            params={"venue": "体育馆", "day": "2026-12-08", "ground": "1号场"},
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            self.payloads("venue_slots")[0],
            {"venue": "体育馆", "day": "2026-12-08", "ground": "1号场"},
        )

    def test_availability_forwards_bounded_class_free_starts(self) -> None:
        self.backend.availability_result = {
            "source": SCHOOL_SOURCE,
            "day": "2026-12-08",
            "availability": [{"venue": "体育馆", "starts": ["18:00"]}],
            "schedule_check": {
                "status": "clear",
                "message": "已核对课表",
                "source": "https://eis.eitech.edu.cn/home/#/schedule",
                "suggested_starts": [f"{hour:02d}:00" for hour in range(30)] + ["x" * 40, 7],
            },
        }

        response = self.client.get(
            "/api/v1/venue/availability",
            params={"sport": "羽毛球", "day": "2026-12-08", "include_schedule": "true"},
        )

        self.assertEqual(response.status_code, 200, response.text)
        check = response.json()["schedule_check"]
        self.assertEqual(len(check["suggested_starts"]), 24)
        self.assertTrue(all(len(item) <= 5 for item in check["suggested_starts"]))

    def test_availability_response_is_whitelisted(self) -> None:
        self.backend.availability_result = {
            "source": SCHOOL_SOURCE,
            "status": "ok",
            "sport": "羽毛球",
            "day": "2026-12-08",
            "checked_at": "2026-12-08T20:00:00+08:00",
            "venues": ["体育馆"],
            "availability": [
                {
                    "venue": "体育馆",
                    "grounds": ["1号场"],
                    "slots": [
                        {
                            "court": "1号场",
                            "start": "18:00",
                            "end": "19:00",
                            "paid": False,
                            "price": "",
                            "detail": "COOKIE_VALUE",
                            "official_price": "9",
                        }
                    ],
                    "starts": ["18:00"],
                    "paid_starts": [],
                    "cookie": "COOKIE_VALUE",
                    "internal_path": "INTERNAL_VALUE",
                }
            ],
            "without_slots": [
                {"venue": "体育馆", "grounds": ["2号场"], "areas": ["A场"], "token": "COOKIE_VALUE"}
            ],
            "unverified": [
                {
                    "venue": "体育馆",
                    "ground": "3号场",
                    "area": "B场",
                    "reason": "校方未列出区域。",
                    "code": "area_missing",
                    "cookie": "COOKIE_VALUE",
                }
            ],
            "nearby_starts": ["17:00"],
            "nearby_availability": [
                {
                    "venue": "体育馆",
                    "grounds": ["1号场"],
                    "slots": [
                        {"court": "1号场", "start": "17:00", "end": "18:00", "paid": False, "price": ""}
                    ],
                    "cookie": "COOKIE_VALUE",
                }
            ],
            "nearby_slots": [{"start": "17:00", "end": "18:00", "cookie": "COOKIE_VALUE"}],
            "schedule_check": {
                "status": "clear",
                "message": "已核对课表",
                "source": "https://eis.eitech.edu.cn/home/#/schedule",
                "cookie": "COOKIE_VALUE",
            },
            "cookie": "COOKIE_VALUE",
            "internal_path": "INTERNAL_VALUE",
        }

        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["source"], SCHOOL_SOURCE)
        self.assertEqual(body["sport"], "羽毛球")
        self.assertEqual(body["day"], "2026-12-08")
        self.assertEqual(body["checked_at"], "2026-12-08T20:00:00+08:00")
        self.assertEqual(body["venues"], ["体育馆"])
        self.assertEqual(
            body["availability"][0]["slots"][0],
            {"court": "1号场", "start": "18:00", "end": "19:00", "paid": False, "price": ""},
        )
        self.assertEqual(
            set(body),
            {
                "source",
                "sport",
                "day",
                "checked_at",
                "venues",
                "availability",
                "without_slots",
                "unverified",
                "nearby_starts",
                "nearby_availability",
                "nearby_slots",
                "schedule_check",
            },
        )
        self.assertEqual(
            set(body["availability"][0]),
            {"venue", "grounds", "slots", "starts", "paid_starts"},
        )
        self.assertEqual(
            set(body["without_slots"][0]), {"venue", "grounds", "areas"}
        )
        self.assertEqual(
            set(body["unverified"][0]), {"venue", "ground", "area", "reason", "code"}
        )
        self.assertEqual(set(body["nearby_slots"][0]), {"start", "end"})
        self.assertEqual(
            set(body["schedule_check"]), {"status", "message", "source"}
        )
        self.assertEqual(body["without_slots"][0]["areas"], ["A场"])
        self.assertEqual(body["unverified"][0]["area"], "B场")
        self.assertEqual(body["unverified"][0]["code"], "area_missing")
        self.assertEqual(body["nearby_starts"], ["17:00"])
        self.assertEqual(body["nearby_slots"][0], {"start": "17:00", "end": "18:00"})
        self.assertEqual(body["schedule_check"]["message"], "已核对课表")
        self.assertEqual(
            body["schedule_check"]["source"], "https://eis.eitech.edu.cn/home/#/schedule"
        )
        self.assertNotIn("status", body)
        for forbidden in ("cookie", "internal_path", "token", "detail", "official_price"):
            self.assertNotIn(forbidden, response.text)
        self.assertNotIn("COOKIE_VALUE", response.text)
        self.assertNotIn("INTERNAL_VALUE", response.text)

    def test_availability_source_allows_only_school_https_urls(self) -> None:
        bad_sources = (
            "http://booking.eitech.edu.cn/sbms/web/venue/space/index",
            "https://evil.example/sbms/web/venue/space/index",
            "https://booking.eitech.edu.cn.evil/sbms/web/venue/space/index",
            "javascript:alert(1)",
            "https://user:pass@booking.eitech.edu.cn/sbms/web/venue/space/index",
            "x" * (MAX_SOURCE + 1),
            123,
        )
        for source in bad_sources:
            with self.subTest(source=source):
                self.backend.availability_result = {"source": source, "venues": ["体育馆"]}
                body = self.client.get(
                    "/api/v1/venue/availability",
                    params={"sport": "羽毛球", "day": "2026-12-08"},
                ).json()
                self.assertNotIn("source", body)

        self.backend.availability_result = {
            "source": "https://eis.eitech.edu.cn/home/#/schedule",
            "venues": [],
        }
        body = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        ).json()
        self.assertEqual(body["source"], "https://eis.eitech.edu.cn/home/#/schedule")

    def test_availability_response_has_hard_list_and_text_limits(self) -> None:
        big_slots = [
            {"court": f"c{i}", "start": "18:00", "end": "19:00", "paid": False, "price": ""}
            for i in range(5000)
        ]
        self.backend.availability_result = {
            "source": SCHOOL_SOURCE,
            "sport": "S" * 5000,
            "day": "D" * 5000,
            "checked_at": "T" * 5000,
            "venues": [f"v{i}" for i in range(5000)],
            "availability": [{"venue": "体育馆", "slots": big_slots}]
            + [{"venue": f"g{i}", "slots": []} for i in range(5000)],
            "without_slots": [{"venue": f"w{i}"} for i in range(5000)],
            "unverified": [{"venue": f"u{i}", "reason": "r" * 5000} for i in range(5000)],
            "nearby_starts": [f"{i:02d}:00" for i in range(5000)],
            "nearby_availability": [{"venue": f"n{i}"} for i in range(5000)],
            "nearby_slots": [{"start": "17:00", "end": "18:00"} for _ in range(5000)],
            "schedule_check": {
                "status": "c" * 5000,
                "message": "m" * 5000,
                "source": SCHOOL_SOURCE,
            },
        }

        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertLessEqual(len(body["sport"]), 50)
        self.assertLessEqual(len(body["day"]), 10)
        self.assertLessEqual(len(body["checked_at"]), 40)
        self.assertEqual(len(body["venues"]), MAX_VENUES)
        self.assertEqual(len(body["availability"]), MAX_GROUPS)
        self.assertEqual(len(body["availability"][0]["slots"]), MAX_SLOTS)
        self.assertEqual(len(body["without_slots"]), MAX_GROUPS)
        self.assertEqual(len(body["unverified"]), MAX_GROUPS)
        self.assertEqual(len(body["nearby_starts"]), MAX_TEXT_ITEMS)
        self.assertEqual(len(body["nearby_availability"]), MAX_GROUPS)
        self.assertEqual(len(body["nearby_slots"]), MAX_GROUPS)
        self.assertLessEqual(len(body["schedule_check"]["status"]), 40)
        self.assertLessEqual(len(body["schedule_check"]["message"]), 300)

    def test_slots_response_is_whitelisted_and_bounded(self) -> None:
        self.backend.slots_result = {
            "source": SCHOOL_SOURCE,
            "date": "2026-12-08",
            "dates": [f"12-{i:02d}" for i in range(1000)],
            "ground": "1号场",
            "grounds": [f"g{i}" for i in range(1000)],
            "areas": [f"a{i}" for i in range(1000)],
            "slot_count": 10**9,
            "first_time": "18:00",
            "slots": [
                {
                    "court": "1号场",
                    "start": "18:00",
                    "end": "19:00",
                    "paid": False,
                    "price": "",
                    "detail": "COOKIE_VALUE",
                    "official_price": "9",
                }
            ],
            "cookie": "COOKIE_VALUE",
            "internal_path": "INTERNAL_VALUE",
        }

        response = self.client.get(
            "/api/v1/venue/slots", params={"venue": "体育馆", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["source"], SCHOOL_SOURCE)
        self.assertEqual(body["date"], "2026-12-08")
        self.assertEqual(body["ground"], "1号场")
        self.assertEqual(body["first_time"], "18:00")
        self.assertEqual(body["slot_count"], 10000)
        self.assertEqual(len(body["dates"]), MAX_DATES)
        self.assertEqual(len(body["grounds"]), MAX_GROUNDS)
        self.assertEqual(len(body["areas"]), MAX_AREAS)
        self.assertEqual(
            body["slots"][0],
            {"court": "1号场", "start": "18:00", "end": "19:00", "paid": False, "price": ""},
        )
        self.assertEqual(
            set(body),
            {
                "source",
                "date",
                "dates",
                "ground",
                "grounds",
                "areas",
                "slots",
                "slot_count",
                "first_time",
            },
        )
        for forbidden in ("cookie", "internal_path", "detail", "official_price"):
            self.assertNotIn(forbidden, response.text)
        self.assertNotIn("COOKIE_VALUE", response.text)
        self.assertNotIn("INTERNAL_VALUE", response.text)

    def test_slots_source_rejects_non_school_urls(self) -> None:
        for source in (
            "http://booking.eitech.edu.cn/x",
            "https://evil.example/x",
            "x" * (MAX_SOURCE + 1),
        ):
            with self.subTest(source=source):
                self.backend.slots_result = {"source": source, "date": "2026-12-08"}
                body = self.client.get(
                    "/api/v1/venue/slots", params={"venue": "体育馆"}
                ).json()
                self.assertNotIn("source", body)

    def test_slots_negative_slot_count_is_clamped(self) -> None:
        self.backend.slots_result = {"slot_count": -5}

        body = self.client.get("/api/v1/venue/slots", params={"venue": "体育馆"}).json()

        self.assertEqual(body["slot_count"], 0)

    def test_query_error_object_is_bounded(self) -> None:
        self.backend.availability_result = {
            "code": "school_network",
            "error": "校园浏览器无法连到该学校站点。",
        }

        response = self.client.get(
            "/api/v1/venue/availability", params={"sport": "羽毛球", "day": "2026-12-08"}
        )

        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(response.json()["code"], "school_network")
        self.assertNotIn("cookie", response.text)

    # -- booking prepare ---------------------------------------------------
    def test_booking_prepare_persists_only_a_preview(self) -> None:
        body = self.prepare_booking()

        self.assertRegex(body["actionId"], ACTION_ID)
        self.assertEqual(body["kind"], "booking")
        self.assertEqual(body["status"], "pending")
        self.assertEqual(body["summary"], BOOKING_PREVIEW)
        self.assertEqual(body["expected"], BOOKING_PREVIEW)
        self.assertGreater(body["expires"], int(time.time()))
        self.assertEqual(body["schedule_check"]["status"], "clear")
        self.assertNotIn("args", body)
        self.assertEqual(self.store.count(), 1)

    def test_identical_booking_prepare_cannot_create_two_confirmable_drafts(self) -> None:
        first = self.prepare_booking()

        second = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)

        self.assertEqual(second.status_code, 409, second.text)
        self.assertEqual(second.json()["code"], "duplicate_pending")
        self.assertEqual(self.store.count(), 1)
        self.assertEqual(len(self.payloads("prepare_booking")), 1)
        self.assertEqual(self.store.get(first["actionId"]).status, "pending")

    def test_booking_prepare_without_preview_is_not_persisted(self) -> None:
        self.backend.booking_prepare_result = {
            "status": "schedule_condition_unmet",
            "message": "课表有冲突，这次没有生成预约卡。",
            "schedule_check": {"status": "conflict", "message": "有课"},
        }

        response = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "schedule_condition_unmet")
        self.assertEqual(self.store.count(), 0)

    def test_booking_prepare_generic_failure_is_bounded(self) -> None:
        self.backend.failures["prepare_booking"] = RuntimeError("secret stack C:\\profile")

        response = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)

        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(response.json(), {"code": "backend_error", "error": "校园后端准备失败。"})
        self.assertNotIn("secret", response.text)
        self.assertEqual(self.store.count(), 0)

    def test_booking_prepare_changed_selection_is_a_clear_409(self) -> None:
        self.backend.failures["prepare_booking"] = ValueError("场地列表已改变，请重新查询。")

        response = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(
            response.json(), {"code": "school_state", "error": "场地列表已改变，请重新查询。"}
        )
        self.assertEqual(self.store.count(), 0)

    def test_booking_prepare_value_error_never_leaks_credentials(self) -> None:
        self.backend.failures["prepare_booking"] = ValueError("cookie=secret-value")

        response = self.client.post("/api/v1/booking/prepare", json=BOOKING_BODY)

        self.assertEqual(response.status_code, 502, response.text)
        self.assertNotIn("secret-value", response.text)
        self.assertEqual(response.json()["code"], "backend_error")
        self.assertEqual(self.store.count(), 0)

    def test_read_action_never_exposes_stored_arguments(self) -> None:
        prepared = self.prepare_booking()

        response = self.client.get(f"/api/v1/actions/{prepared['actionId']}")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "pending")
        self.assertNotIn("args", body)
        self.assertNotIn("order_number", json.dumps(body, ensure_ascii=False))

    # -- booking confirm ---------------------------------------------------
    def test_confirm_uses_only_persisted_arguments(self) -> None:
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "done")
        self.assertEqual(body["result"], "学校页面已确认提交预约。")
        self.assertEqual(
            self.payloads("confirm_booking")[0],
            {
                "venue": "体育馆",
                "day": "2026-12-08",
                "court": "1号场",
                "start": "18:00",
                "ground": "",
                "expected": BOOKING_PREVIEW,
            },
        )
        # The fixed confirm contract rejects any extra prepare-only parameter.
        self.assertEqual(
            set(self.payloads("confirm_booking")[0]),
            {"venue", "day", "court", "start", "ground", "expected"},
        )

        repeated = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(repeated.json(), body)
        self.assertEqual(len(self.payloads("confirm_booking")), 1)

    def test_confirm_rejects_a_body_before_claiming(self) -> None:
        prepared = self.prepare_booking()

        forged = self.client.post(
            f"/api/v1/actions/{prepared['actionId']}/confirm",
            json={"expected": "伪造明细", "venue": "别的场馆"},
        )

        self.assertEqual(forged.status_code, 400, forged.text)
        self.assertEqual(forged.json()["code"], "body_not_allowed")
        self.assertEqual(self.payloads("confirm_booking"), [])
        self.assertEqual(self.store.get(prepared["actionId"]).status, "pending")

        confirmed = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertEqual(
            self.payloads("confirm_booking")[0]["expected"], BOOKING_PREVIEW
        )

    def test_unknown_result_blocks_resubmission(self) -> None:
        self.backend.booking_confirm_result = {
            "status": "unknown",
            "message": "已点击提交，尚未收到学校回执。",
        }
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "unknown")

        again = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(again.status_code, 409, again.text)
        self.assertEqual(again.json()["code"], "receipt_unknown")
        self.assertEqual(len(self.payloads("confirm_booking")), 1)

        read = self.client.get(f"/api/v1/actions/{prepared['actionId']}")
        self.assertEqual(read.status_code, 200, read.text)
        self.assertEqual(read.json()["status"], "unknown")

    def test_confirm_failed_returns_the_receipt_without_retrying(self) -> None:
        self.backend.booking_confirm_result = {
            "status": "failed",
            "message": "学校未接受预约：场地已满。",
        }
        prepared = self.prepare_booking()

        first = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()["status"], "failed")
        self.assertIn("场地已满", first.json()["result"])

        second = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(second.json()["status"], "failed")
        self.assertEqual(len(self.payloads("confirm_booking")), 1)

    def test_confirm_running_action_is_refused(self) -> None:
        prepared = self.prepare_booking()
        outcome, _ = self.store.claim(prepared["actionId"])
        self.assertEqual(outcome, "claimed")

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "action_running")
        self.assertEqual(self.payloads("confirm_booking"), [])

    def test_stale_running_action_is_unknown_and_never_resubmitted(self) -> None:
        started = time.time() - 1000
        action = self.store.create(
            kind="booking",
            args={"venue": "体育馆"},
            expected=BOOKING_PREVIEW,
            now=started,
        )
        outcome, _ = self.store.claim(action.id, now=started + 1)
        self.assertEqual(outcome, "claimed")

        response = self.client.post(f"/api/v1/actions/{action.id}/confirm")

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "receipt_unknown")
        self.assertEqual(self.store.get(action.id).status, "unknown")
        self.assertEqual(self.payloads("confirm_booking"), [])

    def test_expired_action_cannot_confirm_or_decline(self) -> None:
        confirm_action = self.store.create(
            kind="booking",
            args={"venue": "体育馆"},
            expected=BOOKING_PREVIEW,
            ttl_seconds=1,
            now=time.time() - 10,
        )
        decline_action = self.store.create(
            kind="booking",
            args={"venue": "体育馆"},
            expected=BOOKING_PREVIEW,
            ttl_seconds=1,
            now=time.time() - 10,
        )

        confirmed = self.client.post(f"/api/v1/actions/{confirm_action.id}/confirm")
        self.assertEqual(confirmed.status_code, 409, confirmed.text)
        self.assertEqual(confirmed.json()["code"], "action_expired")

        declined = self.client.post(f"/api/v1/actions/{decline_action.id}/decline")
        self.assertEqual(declined.status_code, 409, declined.text)
        self.assertEqual(declined.json()["code"], "action_expired")

        self.assertEqual(self.payloads("confirm_booking"), [])
        self.assertEqual(self.backend.calls, [])

    def test_confirm_exception_without_backend_code_becomes_unknown(self) -> None:
        self.backend.failures["confirm_booking"] = RuntimeError("secret transport detail")
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "unknown")
        self.assertNotIn("secret", response.text)
        self.assertEqual(len(self.payloads("confirm_booking")), 1)

    def test_pre_submit_school_refusal_is_failed_not_unknown(self) -> None:
        self.backend.failures["confirm_booking"] = FakeCampusError(
            "not_submitted", "学校返回的选择和请求不符。"
        )
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "failed")
        self.assertIn("选择和请求不符", body["result"])
        self.assertNotEqual(body["status"], "unknown")

    def test_confirm_backend_contract_error_is_a_safe_failure(self) -> None:
        self.backend.failures["confirm_booking"] = BackendError(
            "backend_closed", "本地校园后端已关闭。"
        )
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "failed")
        self.assertIn("已关闭", response.json()["result"])

    # -- decline -----------------------------------------------------------
    def test_decline_never_reads_the_backend(self) -> None:
        prepared = self.prepare_booking()
        calls_before = len(self.backend.calls)

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/decline")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "declined")
        self.assertEqual(len(self.backend.calls), calls_before)
        self.assertEqual(self.payloads("confirm_booking"), [])

        repeated = self.client.post(f"/api/v1/actions/{prepared['actionId']}/decline")
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(repeated.json()["status"], "declined")

    def test_confirm_after_decline_returns_the_current_card(self) -> None:
        prepared = self.prepare_booking()
        self.client.post(f"/api/v1/actions/{prepared['actionId']}/decline")

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "declined")
        self.assertEqual(self.payloads("confirm_booking"), [])

    def test_decline_after_done_is_refused(self) -> None:
        prepared = self.prepare_booking()
        self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/decline")

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "action_settled")
        self.assertEqual(len(self.payloads("confirm_booking")), 1)

    def test_post_requires_exact_client_header_before_any_state_change(self) -> None:
        calls_before = len(self.backend.calls)
        with TestClient(self.app) as bare:
            # Missing header wins over body validation, so even a malformed body
            # cannot reach the router, store or backend.
            missing = bare.post("/api/v1/booking/prepare", json={"unexpected": "value"})
            self.assertEqual(missing.status_code, 403, missing.text)
            self.assertEqual(missing.json()["code"], "client_header_required")
            cancellation = bare.post("/api/v1/cancellation/prepare", json={})
            self.assertEqual(cancellation.status_code, 403, cancellation.text)
            self.assertEqual(self.store.count(), 0)
            self.assertEqual(len(self.backend.calls), calls_before)
            # Only POST requires the header; a GET health check still works.
            self.assertEqual(bare.get("/api/v1/health").status_code, 200)

        with TestClient(self.app, headers={"X-EIT-Client": "eit-campus-agent2"}) as wrong:
            wrong_header = wrong.post("/api/v1/booking/prepare", json=BOOKING_BODY)
            self.assertEqual(wrong_header.status_code, 403, wrong_header.text)
            self.assertEqual(self.store.count(), 0)

        prepared = self.prepare_booking()
        calls_after_prepare = len(self.backend.calls)
        with TestClient(self.app) as bare:
            for suffix in ("confirm", "decline", "receipt/check", "cancellation/prepare"):
                refused = bare.post(f"/api/v1/actions/{prepared['actionId']}/{suffix}")
                self.assertEqual(refused.status_code, 403, (suffix, refused.text))
                self.assertEqual(refused.json()["code"], "client_header_required")
            # A confirm body must not turn a missing header into a 400 or a claim.
            with_body = bare.post(
                f"/api/v1/actions/{prepared['actionId']}/confirm",
                json={"expected": "伪造明细"},
            )
            self.assertEqual(with_body.status_code, 403, with_body.text)
            # The withdrawal body is refused before validation, the store or the
            # backend can observe it.
            withdrawal_body = bare.post(
                f"/api/v1/actions/{prepared['actionId']}/cancellation/prepare",
                json={"order_number": "A1", "venue": "别处"},
            )
            self.assertEqual(withdrawal_body.status_code, 403, withdrawal_body.text)
            self.assertEqual(
                withdrawal_body.json()["code"], "client_header_required"
            )

        self.assertEqual(len(self.backend.calls), calls_after_prepare)
        self.assertEqual(self.store.get(prepared["actionId"]).status, "pending")
        self.assertEqual(self.store.count(), 1)
        self.assertEqual(self.payloads("confirm_booking"), [])
        self.assertEqual(self.payloads("prepare_cancellation"), [])

    # -- cancellation prepare ---------------------------------------------
    def test_cancellation_choose_does_not_persist_a_single_card(self) -> None:
        self.backend.cancellation_prepare_result = {
            "status": "choose",
            "items": [
                {"order_number": "A1", "venue": "体育馆", "slots": "18:00-19:00"},
                {"order_number": "A2", "venue": "体育馆", "slots": "19:00-20:00"},
            ],
            "message": "有多笔订单符合条件，请选择订单编号。",
        }

        response = self.prepare_cancellation({"day": "2026-12-08"})

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "choose")
        self.assertEqual([item["order_number"] for item in body["items"]], ["A1", "A2"])
        self.assertNotIn("actionId", body)
        self.assertEqual(self.store.count(), 0)

    def test_cancellation_choose_drops_invalid_order_numbers(self) -> None:
        self.backend.cancellation_prepare_result = {
            "status": "choose",
            "items": [
                {"order_number": "A1"},
                {"order_number": "bad number"},
                {"order_number": "../etc"},
                {"order_number": ""},
                {"order_number": "A" * 81},
                {"order_number": "B_2-ok"},
            ],
            "message": "有多笔订单符合条件，请选择订单编号。",
        }

        response = self.prepare_cancellation()

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            [item["order_number"] for item in response.json()["items"]],
            ["A1", "B_2-ok"],
        )

    def test_cancellation_choose_with_no_valid_order_is_rejected(self) -> None:
        self.backend.cancellation_prepare_result = {
            "status": "choose",
            "items": [{"order_number": "bad number"}, {"order_number": ""}],
            "message": "有多笔订单符合条件，请选择订单编号。",
        }

        response = self.prepare_cancellation()

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "preview_unavailable")
        self.assertEqual(self.store.count(), 0)

    def test_cancellation_already_cancelled_is_not_pending(self) -> None:
        self.backend.cancellation_prepare_result = {
            "status": "already_cancelled",
            "message": "学校记录显示这笔预约已取消。",
        }

        response = self.prepare_cancellation()

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "already_cancelled")
        self.assertEqual(self.store.count(), 0)

    def test_cancellation_preview_persists_the_reviewed_order(self) -> None:
        response = self.prepare_cancellation()

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["kind"], "cancellation")
        self.assertEqual(body["status"], "pending")
        self.assertEqual(body["expected"], CANCEL_PREVIEW)
        self.assertNotIn("args", body)
        self.assertEqual(self.store.count(), 1)

    def test_cancellation_preview_without_record_is_rejected(self) -> None:
        self.backend.cancellation_prepare_result = {"preview": CANCEL_PREVIEW}

        response = self.prepare_cancellation()

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["code"], "preview_incomplete")
        self.assertEqual(self.store.count(), 0)

    def test_cancellation_preview_with_bad_order_number_is_rejected(self) -> None:
        for bad in ("A1 with spaces", "A" * 81, "../etc", ""):
            with self.subTest(order_number=bad):
                self.backend.cancellation_prepare_result = {
                    "preview": CANCEL_PREVIEW,
                    "record": {"order_number": bad},
                }

                response = self.prepare_cancellation()

                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(response.json()["code"], "preview_incomplete")
                self.assertEqual(self.store.count(), 0)

    def test_cancellation_prepare_cannot_duplicate_the_same_order(self) -> None:
        first = self.prepare_cancellation()
        self.assertEqual(first.status_code, 200, first.text)

        second = self.prepare_cancellation()

        self.assertEqual(second.status_code, 409, second.text)
        self.assertEqual(second.json()["code"], "duplicate_pending")
        self.assertEqual(self.store.count(), 1)

    def test_cancellation_confirm_uses_the_fixed_order(self) -> None:
        prepared = self.prepare_cancellation().json()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "done")
        self.assertEqual(
            self.payloads("confirm_cancellation")[0],
            {"order_number": "A1", "expected": CANCEL_PREVIEW},
        )

        repeated = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(len(self.payloads("confirm_cancellation")), 1)

    # -- withdrawal from a completed booking -------------------------------
    def test_withdrawal_prepare_reads_stored_fields_not_the_summary(self) -> None:
        source = self.store.create(
            kind="booking",
            args={
                "venue": "体育馆",
                "day": "2026-12-08",
                "court": "1号场",
                "start": "18:00",
                "ground": "",
                "expected": "存储明细",
            },
            expected="存储明细",
            summary="旧摘要：2号场 19:00-20:00",
        )
        outcome, _ = self.store.claim(source.id)
        self.assertEqual(outcome, "claimed")
        self.store.finish(source.id, "done", "学校页面已确认提交预约。")

        response = self.prepare_withdrawal(source.id)

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertNotIn("choices", body)
        self.assertEqual(
            self.payloads("prepare_cancellation")[0],
            {
                "order_number": "",
                "day": "2026-12-08",
                "start": "18:00",
                "venue": "体育馆",
                "ground": "",
                "court": "1号场",
            },
        )
        self.assertEqual(body["action"]["kind"], "cancellation")
        self.assertEqual(body["action"]["status"], "pending")
        self.assertEqual(body["action"]["expected"], CANCEL_PREVIEW)
        self.assertIn("message", body)
        self.assertEqual(self.store.count(), 2)
        # The new draft is linked to the booking it withdraws; the view is not.
        draft = self.store.get(body["action"]["actionId"])
        self.assertEqual(draft.source_id, source.id)
        self.assertNotIn("source_id", json.dumps(body, ensure_ascii=False))

    def test_withdrawal_prepare_passes_only_the_picked_order_number(self) -> None:
        first, second, third = (self.complete_booking() for _ in range(3))

        self.assertEqual(self.prepare_withdrawal(first["actionId"]).status_code, 200)
        self.assertEqual(
            self.prepare_withdrawal(second["actionId"], {}).status_code, 200
        )
        picked = self.prepare_withdrawal(
            third["actionId"], {"order_number": "A1"}
        )

        self.assertEqual(picked.status_code, 200, picked.text)
        self.assertEqual(
            [payload["order_number"] for payload in self.payloads("prepare_cancellation")],
            ["", "", "A1"],
        )

    def test_withdrawal_prepare_cannot_duplicate_a_pending_cancellation(self) -> None:
        source = self.complete_booking()
        first = self.prepare_withdrawal(source["actionId"])
        self.assertEqual(first.status_code, 200, first.text)

        second = self.prepare_withdrawal(source["actionId"])

        self.assertEqual(second.status_code, 409, second.text)
        self.assertEqual(second.json()["code"], "duplicate_pending")
        self.assertEqual(self.store.count(), 2)
        self.assertEqual(len(self.payloads("prepare_cancellation")), 1)

    def test_revoked_source_never_submits_a_stale_cancellation(self) -> None:
        source = self.complete_booking()
        prepared = self.prepare_withdrawal(source["actionId"]).json()["action"]
        self.store.revoke_booking(source["actionId"], "另一笔取消已完成。")

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "done")
        self.assertEqual(self.payloads("confirm_cancellation"), [])

    def test_withdrawal_prepare_rejects_body_fields_it_cannot_use(self) -> None:
        source = self.complete_booking()
        calls_before = len(self.backend.calls)

        for body in (
            {"venue": "别处"},
            {"order_number": "bad number"},
            {"order_number": 7},
            ["A1"],
        ):
            with self.subTest(body=body):
                response = self.prepare_withdrawal(source["actionId"], body)
                self.assertEqual(response.status_code, 422, response.text)
                self.assertEqual(
                    response.json(),
                    {"code": "invalid_request", "error": "请求参数无效。"},
                )
        self.assertEqual(len(self.backend.calls), calls_before)
        self.assertEqual(self.store.count(), 1)

    def test_withdrawal_prepare_offers_choices_without_a_draft(self) -> None:
        source = self.complete_booking()
        self.backend.cancellation_prepare_result = {
            "status": "choose",
            "items": [
                {"order_number": "A1", "venue": "体育馆", "slots": "18:00-19:00"},
                {"order_number": "bad number"},
                {"order_number": "A2", "venue": "体育馆", "slots": "19:00-20:00"},
            ],
            "message": "有多笔订单符合条件，请选择订单编号。",
        }

        response = self.prepare_withdrawal(source["actionId"], {"order_number": "A2"})

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(
            [choice["order_number"] for choice in body["choices"]], ["A1", "A2"]
        )
        self.assertNotIn("action", body)
        self.assertEqual(body["message"], "有多笔订单符合条件，请选择订单编号。")
        self.assertEqual(self.store.count(), 1)
        self.assertEqual(self.store.get(source["actionId"]).status, "done")

        self.backend.cancellation_prepare_result = {
            "status": "choose",
            "items": [{"order_number": "bad number"}, {"order_number": ""}],
            "message": "有多笔订单符合条件，请选择订单编号。",
        }
        rejected = self.prepare_withdrawal(source["actionId"])
        self.assertEqual(rejected.status_code, 409, rejected.text)
        self.assertEqual(rejected.json()["code"], "preview_unavailable")
        self.assertEqual(self.store.count(), 1)

    def test_withdrawal_prepare_already_cancelled_returns_a_null_action(self) -> None:
        source = self.complete_booking()
        self.backend.cancellation_prepare_result = {
            "status": "already_cancelled",
            "message": "学校记录显示这笔预约已取消。",
        }

        response = self.prepare_withdrawal(source["actionId"])

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertIsNone(body["action"])
        self.assertNotIn("choices", body)
        self.assertEqual(body["message"], "学校记录显示这笔预约已取消。")
        self.assertEqual(self.store.count(), 1)
        # The cancelled booking is recorded locally, so a refresh shows revoked.
        withdrawn = self.store.get(source["actionId"])
        self.assertEqual(withdrawn.status, "revoked")
        self.assertEqual(withdrawn.result, "学校记录显示这笔预约已取消。")
        listed = self.client.get("/api/v1/actions").json()["actions"]
        self.assertEqual(
            [card["status"] for card in listed if card["actionId"] == source["actionId"]],
            ["revoked"],
        )

        # The same source cannot be withdrawn a second time.
        repeated = self.prepare_withdrawal(source["actionId"])
        self.assertEqual(repeated.status_code, 409, repeated.text)
        self.assertEqual(repeated.json()["code"], "not_done")
        self.assertEqual(len(self.payloads("prepare_cancellation")), 1)

    def test_withdrawal_requires_a_completed_booking_source(self) -> None:
        pending = self.prepare_booking()
        pending_response = self.prepare_withdrawal(pending["actionId"])
        self.assertEqual(pending_response.status_code, 409, pending_response.text)
        self.assertEqual(pending_response.json()["code"], "not_done")

        unknown = self.store.create(kind="booking", args={}, expected="明细")
        self.store.claim(unknown.id)
        self.store.finish(unknown.id, "unknown", "结果未知。")
        unknown_response = self.prepare_withdrawal(unknown.id)
        self.assertEqual(unknown_response.status_code, 409, unknown_response.text)
        self.assertEqual(unknown_response.json()["code"], "not_done")

        cancellation = self.store.create(
            kind="cancellation",
            args={"order_number": "A1", "expected": "明细"},
            expected="明细",
        )
        wrong_kind = self.prepare_withdrawal(cancellation.id)
        self.assertEqual(wrong_kind.status_code, 409, wrong_kind.text)
        self.assertEqual(wrong_kind.json()["code"], "not_booking")

        missing = self.prepare_withdrawal("0" * 32)
        self.assertEqual(missing.status_code, 404, missing.text)
        self.assertEqual(missing.json()["code"], "action_not_found")
        self.assertEqual(self.payloads("prepare_cancellation"), [])

    def test_withdrawal_confirm_done_revokes_the_source_booking(self) -> None:
        source = self.complete_booking()
        prepared = self.prepare_withdrawal(source["actionId"]).json()["action"]

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/confirm")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "done")
        self.assertEqual(
            self.payloads("confirm_cancellation"),
            [{"order_number": "A1", "expected": CANCEL_PREVIEW}],
        )

        refreshed = self.client.get(f"/api/v1/actions/{source['actionId']}")
        self.assertEqual(refreshed.status_code, 200, refreshed.text)
        body = refreshed.json()
        self.assertEqual(body["status"], "revoked")
        self.assertEqual(body["result"], "学校页面已确认提交预约。")
        self.assertNotIn("args", body)

        repeated = self.client.post(f"/api/v1/actions/{source['actionId']}/confirm")
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(repeated.json()["status"], "revoked")
        self.assertEqual(len(self.payloads("confirm_booking")), 1)
        self.assertEqual(len(self.payloads("confirm_cancellation")), 1)

    def test_withdrawal_unknown_or_failed_does_not_revoke_the_source(self) -> None:
        for status in ("unknown", "failed"):
            with self.subTest(status=status):
                self.backend.cancellation_confirm_result = {
                    "status": status,
                    "message": f"取消{status}。",
                }
                source = self.complete_booking()
                prepared = self.prepare_withdrawal(source["actionId"]).json()["action"]

                response = self.client.post(
                    f"/api/v1/actions/{prepared['actionId']}/confirm"
                )

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["status"], status)
                source_after = self.client.get(
                    f"/api/v1/actions/{source['actionId']}"
                ).json()
                self.assertEqual(source_after["status"], "done")
                self.assertEqual(
                    source_after["result"], "学校页面已确认提交预约。"
                )

    # -- action list -------------------------------------------------------
    def test_actions_list_is_newest_first_and_never_exposes_arguments(self) -> None:
        source = self.complete_booking()
        prepared = self.prepare_withdrawal(source["actionId"]).json()["action"]

        response = self.client.get("/api/v1/actions")

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(set(body), {"actions"})
        self.assertEqual(
            [card["actionId"] for card in body["actions"]],
            [prepared["actionId"], source["actionId"]],
        )
        self.assertEqual(
            {card["status"] for card in body["actions"]}, {"pending", "done"}
        )
        for card in body["actions"]:
            self.assertEqual(
                set(card),
                {
                    "actionId",
                    "kind",
                    "status",
                    "summary",
                    "expected",
                    "expires",
                    "schedule_check",
                    "result",
                },
            )
        text = json.dumps(body, ensure_ascii=False)
        self.assertNotIn("args", text)
        self.assertNotIn("order_number", text)

    def test_actions_list_is_bounded_and_newest_first(self) -> None:
        base = time.time() - 300
        created = [
            self.store.create(
                kind="booking",
                args={"venue": "体育馆"},
                expected=f"明细 {index}",
                now=base + index,
            )
            for index in range(45)
        ]

        response = self.client.get("/api/v1/actions")

        self.assertEqual(response.status_code, 200, response.text)
        actions = response.json()["actions"]
        self.assertEqual(len(actions), 40)
        self.assertEqual(
            [card["actionId"] for card in actions],
            [created[index].id for index in range(44, 4, -1)],
        )
        self.assertEqual(len(self.store.recent(limit=1000)), 40)

    def test_actions_list_contains_every_local_status(self) -> None:
        base = time.time() - 200
        pending = self.store.create(kind="booking", args={}, expected="待办", now=base)
        running = self.store.create(
            kind="booking", args={}, expected="处理中", now=base + 1
        )
        self.store.claim(running.id, now=base + 2)
        done = self.store.create(kind="booking", args={}, expected="完成", now=base + 2)
        self.store.claim(done.id, now=base + 3)
        self.store.finish(done.id, "done", "已提交。")
        unknown = self.store.create(
            kind="booking", args={}, expected="未知", now=base + 3
        )
        self.store.claim(unknown.id, now=base + 4)
        self.store.finish(unknown.id, "unknown", "结果未知。")
        source = self.store.create(
            kind="booking", args={}, expected="被撤回", now=base + 4
        )
        self.store.claim(source.id, now=base + 5)
        self.store.finish(source.id, "done", "已提交。")
        cancelled = self.store.create(
            kind="cancellation",
            args={"order_number": "A1", "expected": "取消明细"},
            expected="取消明细",
            source_id=source.id,
            now=base + 5,
        )
        self.store.claim(cancelled.id, now=base + 6)
        self.store.finish(cancelled.id, "done", "已取消。")

        response = self.client.get("/api/v1/actions")

        self.assertEqual(response.status_code, 200, response.text)
        statuses = {
            card["actionId"]: card["status"]
            for card in response.json()["actions"]
        }
        self.assertEqual(statuses[pending.id], "pending")
        self.assertEqual(statuses[running.id], "running")
        self.assertEqual(statuses[done.id], "done")
        self.assertEqual(statuses[unknown.id], "unknown")
        self.assertEqual(statuses[source.id], "revoked")
        self.assertEqual(statuses[cancelled.id], "done")

    # -- receipt check and errors -----------------------------------------
    def test_receipt_check_is_explicitly_unsupported(self) -> None:
        prepared = self.prepare_booking()

        response = self.client.post(f"/api/v1/actions/{prepared['actionId']}/receipt/check")

        self.assertEqual(response.status_code, 501, response.text)
        self.assertEqual(response.json()["code"], "receipt_check_unsupported")
        self.assertEqual(self.payloads("confirm_booking"), [])

        with_body = self.client.post(
            f"/api/v1/actions/{prepared['actionId']}/receipt/check",
            json={"retry": True},
        )
        self.assertEqual(with_body.status_code, 400, with_body.text)

    def test_missing_action_is_a_bounded_404(self) -> None:
        missing = "0" * 32

        for method, path in (
            ("get", f"/api/v1/actions/{missing}"),
            ("post", f"/api/v1/actions/{missing}/confirm"),
            ("post", f"/api/v1/actions/{missing}/decline"),
            ("post", f"/api/v1/actions/{missing}/cancellation/prepare"),
        ):
            response = getattr(self.client, method)(path)
            self.assertEqual(response.status_code, 404, response.text)
            self.assertEqual(response.json(), {"code": "action_not_found", "error": "找不到该操作。"})
        self.assertEqual(self.backend.calls, [])

    def test_invalid_action_id_is_bounded_and_does_not_echo_input(self) -> None:
        secret = "Z" * 40

        response = self.client.get(f"/api/v1/actions/{secret}")

        self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(response.json(), {"code": "invalid_request", "error": "请求参数无效。"})
        self.assertNotIn(secret, response.text)

    def test_unknown_route_and_wrong_method_use_the_error_shape(self) -> None:
        missing = self.client.get("/api/v1/not-a-route")
        self.assertEqual(missing.status_code, 404, missing.text)
        self.assertEqual(missing.json()["code"], "not_found")

        prepared = self.prepare_booking()
        wrong = self.client.get(f"/api/v1/actions/{prepared['actionId']}/confirm")
        self.assertEqual(wrong.status_code, 405, wrong.text)
        self.assertEqual(wrong.json()["code"], "method_not_allowed")


class CommandLineTests(unittest.TestCase):
    def test_defaults_bind_loopback_only(self) -> None:
        args = build_parser().parse_args([])

        self.assertEqual(args.host, DEFAULT_HOST)
        self.assertEqual(args.port, DEFAULT_PORT)
        self.assertEqual(args.host, "127.0.0.1")
        self.assertEqual(args.port, 8790)
        self.assertTrue(_is_loopback("127.0.0.1"))
        self.assertTrue(_is_loopback("::1"))
        self.assertTrue(_is_loopback("localhost"))
        self.assertFalse(_is_loopback("0.0.0.0"))
        self.assertFalse(_is_loopback("127.0.0.1.evil"))

    def test_port_is_configurable_but_bounded(self) -> None:
        args = build_parser().parse_args(["--port", "9001"])
        self.assertEqual(args.port, 9001)
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                build_parser().parse_args(["--port", "0"])

    def test_non_loopback_host_is_refused(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                main(["--host", "0.0.0.0"])
        self.assertNotEqual(caught.exception.code, 0)

    def test_allow_remote_switch_is_gone(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                build_parser().parse_args(["--allow-remote"])

    def test_access_log_is_disabled(self) -> None:
        config = _server_config(object(), "127.0.0.1", 8790, "info")

        self.assertIs(config.access_log, False)
        self.assertEqual(config.host, "127.0.0.1")
        self.assertEqual(config.port, 8790)

    def test_server_config_refuses_non_loopback_bind(self) -> None:
        with self.assertRaises(ValueError):
            _server_config(object(), "0.0.0.0", 8790, "info")


if __name__ == "__main__":
    unittest.main()
