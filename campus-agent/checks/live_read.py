"""Opt-in read-only smoke test against an already running local Campus Agent.

This script never calls chat, prepares a booking, or confirms a school action.
It only asks the local HTTP service for public health and account-bound venue
availability. The service itself must already have an authenticated school
browser profile supplied interactively by the account holder.
"""

from __future__ import annotations

import argparse
import asyncio
from datetime import date, datetime, timedelta, timezone
import json
import re
from urllib.parse import urlsplit

import httpx

DAY = re.compile(r"\d{4}-\d{2}-\d{2}\Z")


def default_day() -> str:
    """Tomorrow in the school's timezone, not the host's implicit timezone."""
    return (datetime.now(timezone(timedelta(hours=8))).date() + timedelta(days=1)).isoformat()


def local_base_url(value: str) -> str:
    """Allow only an unauthenticated loopback HTTP origin for this smoke test."""
    text = value.strip().rstrip("/")
    parsed = urlsplit(text)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("base URL must be a plain http:// loopback origin")
    return text


async def run(base_url: str, sport: str, day: str, *, transport=None) -> int:
    if not DAY.fullmatch(day):
        raise ValueError("day must be YYYY-MM-DD")
    date.fromisoformat(day)
    origin = local_base_url(base_url)
    async with httpx.AsyncClient(
        base_url=origin, timeout=100, follow_redirects=False, transport=transport
    ) as client:
        health = await client.get("/api/v1/health")
        health.raise_for_status()
        response = await client.get(
            "/api/v1/venue/availability",
            params={"sport": sport, "day": day, "include_schedule": "false"},
        )
        response.raise_for_status()
        result = response.json()
    output = {
        "chat_requests": 0,
        "health": health.json(),
        "query": {"sport": sport, "day": day},
        "status": result.get("status", "ok"),
        "source": result.get("source", ""),
        "venues": len(result.get("venues", [])),
        "availability_groups": len(result.get("availability", [])),
        "unverified_groups": len(result.get("unverified", [])),
        "error": result.get("error", ""),
    }
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if result.get("source") and not result.get("error") else 1


def main() -> None:
    parser = argparse.ArgumentParser(description="Explicit read-only Campus Agent smoke test")
    parser.add_argument("--base-url", default="http://127.0.0.1:8790")
    parser.add_argument("--sport", default="羽毛球")
    parser.add_argument("--day", default=default_day())
    args = parser.parse_args()
    raise SystemExit(asyncio.run(run(args.base_url, args.sport, args.day)))


if __name__ == "__main__":
    main()
