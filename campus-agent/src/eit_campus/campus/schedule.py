"""Read the dated, rendered calendar from EIT's student portal."""

import asyncio
import re
from datetime import date, timedelta
from urllib.parse import urlsplit

from .errors import CampusError

URL = "https://eis.eitech.edu.cn/home/#/schedule"
VIEW = ".z-schedule-view"
TITLE = ".z-schedule-header-title h4"
COLUMN = ".z-schedule-date_column"
HOST = "eis.eitech.edu.cn"
CLOCK = r"(?:[01]?\d|2[0-3])[:：][0-5]\d|24[:：]00"
CLOCK_RANGE = re.compile(rf"(?<![\d:：])({CLOCK})(?:[:：]00)?\s*(?:[-–—－~～]|至|到)\s*({CLOCK})(?:[:：]00)?(?![\d:：])")


def time_ranges(text):
    for left, right in CLOCK_RANGE.findall(text):
        start = left.replace("：", ":").zfill(5)
        end = right.replace("：", ":").zfill(5)
        if start < end:
            yield start, end


def day_events(calendar, day):
    days = calendar.get("days") or []
    events = next((d.get("events") for d in days if isinstance(d, dict) and d.get("date") == day), None)
    return events if isinstance(events, list) and not calendar.get("error") else None


def window_events(events, start, end):
    conflicts, occupied = [], []
    incomplete = False
    for event in events:
        if not isinstance(event, dict) or not event.get("title"):
            incomplete = True
            continue
        kind = event.get("type")
        if kind == "校历":
            continue
        hours = str(event.get("time") or "")
        ranges = [("00:00", "24:00")] if hours.strip() == "全天" else list(time_ranges(hours))
        if not ranges:
            incomplete = True
        for left, right in ranges:
            if right <= start or (left >= end if end else left > start):
                continue
            occupied.append((left, right))
            item = {"title": event["title"], "time": "全天" if hours.strip() == "全天" else f"{left}–{right}",
                    "type": kind if kind in ("上课", "考试") else "课表日程"}
            if item not in conflicts:
                conflicts.append(item)
    return conflicts, occupied, incomplete


def free_periods(calendar, day, start, end):
    """Subtract the union of dated commitments from the half-open requested window."""
    events = day_events(calendar, day)
    if events is None:
        return {"status": "unavailable", "message": calendar.get("error") or "教务日历未返回所选日期。"}
    conflicts, occupied, incomplete = window_events(events, start, end)
    free = []
    after = start
    for left, right in sorted(occupied):
        if left > after:
            free.append((after, left))
        after = max(after, right)
    if after < end:
        free.append((after, end))
    return {"status": "partial" if incomplete else "ok", "free": free, "conflicts": conflicts}


def booking_schedule(calendar, day, start, end, *, available_starts=None):
    """Compare only the selected day. A missing slot end permits a positive overlap at its start only."""
    check = {"day": day, "start": start, "end": end, "source": URL}
    events = day_events(calendar, day)
    if events is None:
        reason = calendar.get("error") or "教务日历未返回所选日期。"
        return {**check, "status": "unavailable", "message": f"未能核对 {day} 的课表。{reason}"}
    conflicts, occupied, incomplete = window_events(events, start, end)

    notes = []
    if conflicts:
        conflicts.sort(key=lambda item: (item["time"] != "全天", item["time"], item["title"]))
        summary = "；".join(f"{c['time']} {c['title']}" + ("（考试）" if c['type'] == '考试' else "") for c in conflicts)
        notes.append(f"与课表重叠的安排有 {summary}。")
    if not end:
        notes.append("场馆未给出结束时间，整个预约时段仍待核实。")
    if incomplete:
        notes.append("当天有课表条目未列出完整时间，仍可能与所选时段重叠。")
    if not notes:
        start_h, start_m = map(int, start.split(":"))
        end_h, end_m = map(int, end.split(":"))
        if available_starts is not None and (end_h - start_h) * 60 + end_m - start_m == 1:
            notes.append(f"{day} {start} 开场时没有课表安排，选定场地后会核对整段时间。")
        else:
            notes.append(f"已核对 {day} {start}–{end}，课表中没有重叠安排。")
    if conflicts and available_starts and not incomplete:
        candidates = sorted({at for at in available_starts if not any(left <= at < right for left, right in occupied)})
        check["suggested_starts"] = candidates
        if candidates:
            notes.append("开场时没有课表安排的免费选项有 " + "、".join(candidates) + "，选定后会核对整段时间。")
        else:
            notes.append("查到的免费开场时间均落在课表安排内。")
    status = "conflict" if conflicts else "partial" if incomplete or not end else "clear"
    return {**check, "status": status, "message": "".join(notes), "conflicts": conflicts}


def _merge_ranges(pairs):
    """Merge touching, sorted (start, end) pairs so a free window reads as one range."""
    merged = []
    for start, end in sorted(pairs):
        if merged and start == merged[-1][1]:
            merged[-1] = (merged[-1][0], end)
        else:
            merged.append((start, end))
    return merged


def available_schedule(calendar, day, groups):
    slots = set()
    for group in groups:
        if group.get("slots"):
            slots.update((s["start"],s.get("end",""),s["paid"]) for s in group["slots"])
        else:
            slots.update((at,"",paid) for key,paid in (("starts",False),("paid_starts",True)) for at in group.get(key,[]))
    if not slots:
        return {"day":day,"status":"unavailable","source":URL,"message":"场馆没有返回可核对的场次。"}
    results = [(at,end,paid,booking_schedule(calendar,day,at,end)) for at,end,paid in sorted(slots)]
    if len(results)==1:
        at,end,_,check = results[0]
        if not end and check["status"]=="partial" and not check["conflicts"] and "条目" not in check["message"]:
            check["message"]=f"{day} {at} 开场时没有课表安排。场馆未给出结束时间，整段仍待核实。"
        return check
    if results[0][3]["status"]=="unavailable":
        return results[0][3]
    conflicts = [(at,end,check) for at,end,_,check in results if check["conflicts"]]
    safe = sorted({at for at,_,paid,check in results if not paid and check["status"]=="clear"})
    partial = any(check["status"]=="partial" or not end for _,end,_,check in results)
    # Name each clashing commitment once, with its own times, so the message fits
    # the bounded field and never implies a class starts on the slot boundary.
    seen, clashing = set(), []
    for _, _, check in conflicts:
        for item in check["conflicts"]:
            entry = f"{item['title']}（{item['time']}）"
            if entry not in seen:
                seen.add(entry)
                clashing.append(entry)
    notes = [
        f"与课表冲突：{'、'.join(clashing)}。" if clashing else "已核对所列场次，已知时间内没有课表冲突。"
    ]
    if partial:
        notes.append("部分场次或课表条目缺少完整时间，选定后需核实整段。")
    if conflicts and safe:
        free = [(at, end) for at, end, paid, check in results if end and not paid and check["status"] == "clear"]
        merged = _merge_ranges(free)
        if merged:
            notes.append("已核实整段无课的免费时段有 " + "、".join(f"{at}–{end}" for at, end in merged) + "。")
    return {"day":day,"source":URL,"status":"conflict" if conflicts else "partial" if partial else "clear",
            "suggested_starts":safe,"message":"".join(dict.fromkeys(notes))}


class CalendarRequests:
    """Track the portal's data loading without reading response bodies or authentication data."""

    def __init__(self, page):
        self.pending = set()
        self.error = False
        self.last = asyncio.get_running_loop().time()
        page.on("request", self.started)
        page.on("response", self.response)
        page.on("requestfinished", self.finished)
        page.on("requestfailed", self.failed)

    def started(self, req):
        if req.resource_type in ("xhr", "fetch") and urlsplit(req.url).netloc == HOST:
            self.pending.add(req)
            self.last = asyncio.get_running_loop().time()

    def response(self, res):
        if res.request in self.pending and res.status >= 400:
            self.error = True

    def finished(self, req):
        if req in self.pending:
            self.pending.discard(req)
            self.last = asyncio.get_running_loop().time()

    def failed(self, req):
        if req in self.pending:
            self.error = True
            self.finished(req)

    async def settled(self):
        clock = asyncio.get_running_loop().time
        start = clock()
        while self.pending or clock() - max(start, self.last) < 0.5:
            if clock() - start > 10:
                raise CampusError("calendar_loading", "教务日历还在获取当周数据。", True)
            await asyncio.sleep(0.1)


def target_date(value):
    if not value:
        return None
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            raise ValueError
        return date.fromisoformat(value)
    except ValueError:
        raise CampusError("invalid_date", "课表日期请使用有效的 YYYY-MM-DD 校园日期。") from None


def week_start(label):
    match = re.search(r"(\d{4})年(\d{1,2})月(\d{1,2})日", label)
    if match:
        try:
            return date(*(int(v) for v in match.groups()))
        except ValueError:
            pass
    raise CampusError("calendar_format", "教务日历没有显示可核对的周起始日期。")


def check_origin(page):
    url = urlsplit(page.url)
    if (url.scheme, url.netloc, url.fragment) != ("https", HOST, "/schedule"):
        raise CampusError("calendar_redirect", "教务系统尚未进入当前账号的日程安排页。", True)


async def read_calendar(page, day, traffic=None, *, whole_week=False):
    requested = target_date(day)
    check_origin(page)
    view = page.locator(VIEW)
    traffic = traffic or CalendarRequests(page)
    title = view.locator(TITLE)
    await title.wait_for(timeout=12000)
    while True:
        label = (await title.inner_text()).strip()
        first = week_start(label)
        if requested is None or first <= requested <= first + timedelta(days=6):
            break
        forward = requested > first
        check_origin(page)
        direction = view.locator(
            ".z-schedule-header-title + button" if forward else "button:has(+ .z-schedule-header-title)"
        )
        if await direction.count() != 1 or not await direction.is_enabled():
            raise CampusError("calendar_range", "教务日历没有开放所选日期。")
        await direction.click(timeout=4000)
        await page.wait_for_function(
            "(p) => document.querySelector(p.selector)?.innerText.trim() !== p.old",
            arg={"selector": VIEW + " " + TITLE, "old": label},
            timeout=5500,
        )
        new_label = (await title.inner_text()).strip()
        next_week = first + timedelta(days=7 if forward else -7)
        if week_start(new_label) != next_week:
            raise CampusError("calendar_changed", "教务日历切换后显示的周与请求不符，请重新查询。")
    # The column headings change before the asynchronous event list is painted.
    await page.wait_for_function(
        """({view, first}) => {
        const root=document.querySelector(view), cols=root?.querySelectorAll('.z-schedule-date_column-title');
        return cols?.length===7 && cols[0].innerText.includes(first) &&
           ![...root.querySelectorAll('.el-loading-mask')].some(e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden');
    }""",
        arg={"view": VIEW, "first": first.strftime("%m-%d")},
        timeout=10000,
    )
    await traffic.settled()
    check_origin(page)
    columns = await view.locator(COLUMN).evaluate_all(r"""cols=>location.origin!=='https://eis.eitech.edu.cn' || location.hash!=='#/schedule' ? [] : cols.map(col=>({
        heading:col.querySelector('.z-schedule-date_column-title')?.innerText.trim(),
        events:[...col.querySelectorAll('.z-schedule-event')].filter(e=>e.getClientRects().length).map(e=>{
            const detail=e.closest('.el-popover__reference-wrapper')?.parentElement?.querySelector('.el-popover');
            const type=(detail?.textContent||'').match(/(?:类型|类别)\s*[：:]?\s*(上课|考试|校历)/)?.[1]||'';
            return {title:e.querySelector('.z-schedule-event-name')?.innerText.trim()||'',
              time:e.querySelector('.z-schedule-event-time')?.innerText.trim()||'',
              location:e.querySelector('.z-schedule-event-location')?.innerText.trim()||'',type};
        })
    }))""")
    days = []
    if len(columns) != 7:
        raise CampusError("calendar_incomplete", "教务日历尚未返回完整的七个日期列。", True)
    if traffic.error:
        raise CampusError(
            "calendar_data_error", "教务日历已打开，但校方的数据请求失败，无法核实所选日期。", True
        )
    if not any(col["events"] for col in columns):
        empty = view.get_by_text(re.compile("暂无日程|本周无日程|本周暂无课程|暂无课程")).filter(
            visible=True
        )
        if not await empty.count():
            raise CampusError(
                "calendar_unverified", "周日历已打开，校方未显示课程或明确的空课表提示。", True
            )
    for i, col in enumerate(columns):
        stamp = first + timedelta(days=i)
        if stamp.strftime("%m-%d") not in (col["heading"] or ""):
            raise CampusError("calendar_changed", "课表日期列仍在切换，无法核对所选日期。", True)
        if requested is not None and stamp != requested and not whole_week:
            continue
        if any(not e["title"] for e in col["events"]):
            raise CampusError("calendar_incomplete", "教务日历尚未返回完整的课程名称。", True)
        days.append(
            {
                "date": stamp.isoformat(),
                "weekday": "周" + "一二三四五六日"[stamp.weekday()],
                "events": col["events"],
            }
        )
    if not days:
        raise CampusError("calendar_incomplete", "教务日历尚未返回可核对的日期列。", True)
    return {"section": "我的课表", "source": URL, "week_start": first.isoformat(), "days": days}
