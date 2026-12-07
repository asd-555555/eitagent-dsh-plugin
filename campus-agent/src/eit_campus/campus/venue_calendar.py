"""Match the booking page's timetable and occupancy replies to the selected ground and day."""

import asyncio
from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout

from .browser import public_origin
from .errors import CampusError
from .schedule import time_ranges

HOST = "booking.eitech.edu.cn"
BASE = "/api/h5/v1/venue/info/"
TIME_PATH = BASE + "getVenueFieldTime"
CALENDAR_PATH = BASE + "getVenueFieldCalendar"
FIELDS = BASE + "listVenueField"
FIELD = BASE + "getVenueField"
DAYS = BASE + "getVenueFieldCalenderDate"
PATHS = {TIME_PATH, CALENDAR_PATH, FIELDS, FIELD, DAYS}
FAILED = object()


def pair_key(request):
    params = {k: v[-1] for k, v in parse_qs(urlsplit(request.url).query).items()}
    if request.post_data:
        try:
            body = request.post_data_json
        except (ValueError, BrowserError):
            body = None
        if isinstance(body, dict):
            params.update(body)
    return str(params.get("fieldId") or ""), str(params.get("dateId") or "")


def calendar_cells(headers, occupancy, key):
    """Map by official IDs. Display order and equal start times do not identify a court."""
    if not isinstance(headers, dict) or not isinstance(occupancy, list):
        raise ValueError("missing calendar")
    areas = {str(r["id"]): r["fieldAreaName"] for r in headers["dateList"]}
    times = {str(r["id"]): next(time_ranges(f"{r['startTime']}-{r['endTime']}"), None) for r in headers["timeList"]}
    if (not areas or not times or not all(areas.values()) or not all(times.values())
            or len(areas) != len(headers["dateList"]) or len(times) != len(headers["timeList"])
            or len(set(areas.values())) != len(areas) or len({start for start, _ in times.values()}) != len(times)):
        raise ValueError("incomplete calendar axes")
    cells = {}
    for row in occupancy:
        if not isinstance(row, dict) or (str(row.get("fieldId")), str(row.get("dateId"))) != key:
            raise ValueError("occupancy belongs to a different ground or date")
        court = areas[str(row["fieldAreaId"])]
        start, end = times[str(row["timetableId"])]
        if (court, start) in cells or row.get("fieldTimeStatus") is None:
            raise ValueError("ambiguous occupancy")
        cells[court, start] = {"court":court, "start":start, "end":end, "status":str(row["fieldTimeStatus"]),
                               "price":row.get("price")}
    if len(cells) != len(areas) * len(times):
        raise ValueError("occupancy is incomplete")
    return cells


class CalendarResponses:
    def __init__(self):
        self.fields = {}
        self.dates = {}
        self.latest = {}
        self.finished = {}

    def record(self, path, key, serial, data):
        if path == FIELDS and isinstance(data, list):
            self.fields.update({str(r["id"]): r["name"] for r in data if isinstance(r,dict) and "id" in r and r.get("name")})
        elif path == FIELD and isinstance(data, dict) and data.get("fieldName"):
            self.fields[str(data.get("id"))] = data["fieldName"]
        elif path == DAYS and isinstance(data, list):
            self.dates.update({str(r["id"]): str(r["date"])[:10] for r in data if isinstance(r,dict) and "id" in r and r.get("date")})
        elif path in (TIME_PATH, CALENDAR_PATH) and self.latest.get((path,key)) == serial:
            self.finished[path,key] = serial, data

    def selection(self, ground, date_label, after):
        date_label = date_label.replace("/", "-")
        for (path, key), serial in self.latest.items():
            if (path != TIME_PATH or serial <= after or not all(key) or self.fields.get(key[0]) != ground
                    or date_label not in (self.dates.get(key[1]), self.dates.get(key[1], "")[5:])):
                continue
            occupancy = self.finished.get((TIME_PATH,key))
            headers = self.finished.get((CALENDAR_PATH,key))
            if not occupancy or occupancy[0] != serial or not headers or headers[0] != self.latest.get((CALENDAR_PATH,key)):
                continue
            try:
                return calendar_cells(headers[1], occupancy[1], key)
            except (ValueError, TypeError, KeyError):
                raise CampusError("grid_mismatch", "校方回传的场地、日期或时段资料不完整。", True) from None
        return None


@asynccontextmanager
async def grid_updates(page):
    ctx = page.context
    seq, pending, observations = {}, {}, {}
    changed = asyncio.Event()

    def started(req):
        path = urlsplit(req.url).path
        if path not in PATHS or not public_origin(req.url, HOST):
            return
        target = req.frame.page
        serial = seq[target] = seq.get(target, 0) + 1
        state = observations.setdefault(target, CalendarResponses())
        key = pair_key(req) if path in (TIME_PATH, CALENDAR_PATH) else ("","")
        state.latest[path,key] = serial
        pending[req] = target, path, key, serial
        changed.set()

    async def finished(req):
        entry = pending.pop(req, None)
        if not entry:
            return
        target, path, key, serial = entry
        try:
            response = await req.response()
            data = (await response.json()).get("data") if response and response.ok else FAILED
        except (ValueError, BrowserError, AttributeError):
            data = FAILED
        observations[target].record(path, key, serial, data)
        changed.set()

    async def ready(target, previous, expected_day="", expected_ground=""):
        target.eit_grid_cells = None
        if target not in observations and urlsplit(target.url).path != "/sbms/web/venue/space/edit":
            return
        try:
            async with asyncio.timeout(9):
                while True:
                    changed.clear()
                    ground, day, count = await target.evaluate("""() => [
                        document.querySelector('.ground-item.active')?.innerText.trim() || '',
                        document.querySelector('.date-item.active .day-date')?.innerText.trim() || '',
                        document.querySelectorAll('.ground-row .ground-item').length]""")
                    state = observations.get(target)
                    if (state and day and (not expected_ground or expected_ground == ground)
                            and (not expected_day or day.replace("/", "-") in (expected_day, expected_day[5:]))):
                        cells = state.selection(ground, expected_day or day, previous)
                        if cells is not None:
                            # The SPA can retain the preceding field's cells after highlighting a new tab.
                            await target.wait_for_function("""items => {
                                const areas = [...document.querySelectorAll('.area-header .area-title')].map(e=>e.innerText.trim());
                                const rows = new Map([...document.querySelectorAll('.time-row')].map(e=>[
                                    (e.querySelector('.timePoint')?.innerText.trim() || '').padStart(5,'0'), e.querySelectorAll('.time-cell')]));
                                return items.every(({court,start,status}) => {
                                    const cell = rows.get(start)?.[areas.indexOf(court)];
                                    if (!cell) return false;
                                    if (cell.classList.contains('status-disabled')) return !['01','02','03','04'].includes(status);
                                    return cell.classList.contains('status-'+status);
                                });
                            }""", arg=list(cells.values()), timeout=4000)
                            target.eit_grid_cells = ground, day, cells
                            return
                        # Older single-grid pages publish an unkeyed refresh followed by a DOM update.
                        legacy = state.finished.get((TIME_PATH,("","")))
                        if (count <= 1 and legacy and legacy[0] == state.latest[TIME_PATH, ("","")]
                                and legacy[0] > previous and not any(all(k) for p,k in state.latest if p == TIME_PATH)):
                            if legacy[1] is FAILED:
                                raise CampusError("grid_data_error", "校方没有成功返回所选日期的场次。", True)
                            await target.evaluate("() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
                            return
                    # Frameworks may update the selected tab just after the last network event.
                    try:
                        await asyncio.wait_for(changed.wait(), timeout=0.25)
                    except TimeoutError:
                        pass
        except (TimeoutError, BrowserTimeout):
            raise CampusError("grid_data_missing", "未能核对这块场地在所选日期的校方日历。", True) from None

    ctx.on("request", started)
    ctx.on("requestfinished", finished)
    ctx.on("requestfailed", finished)
    try:
        yield ready, seq
    finally:
        ctx.remove_listener("request", started)
        ctx.remove_listener("requestfinished", finished)
        ctx.remove_listener("requestfailed", finished)
