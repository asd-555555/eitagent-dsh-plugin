import asyncio
import re
from datetime import date, datetime, timedelta, timezone

from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout
from .browser import browser_context, open_named, open_service, public_origin
from .errors import CampusError
from .schedule import time_ranges
from .sports import sport_name

from .venue_calendar import CALENDAR_PATH, HOST, TIME_PATH, grid_updates


async def open_grid(page, venue, day, ground=""):
    async with grid_updates(page) as (ready, receipts):
        return await select_grid(page, venue, day, ground, ready, receipts)


async def find_venue_card(page, venue):
    cards = page.locator(".venueCard:visible")
    await cards.first.wait_for(timeout=10000)
    seen = set()
    while True:
        labels = await cards.all_inner_texts()
        matched = await cards.evaluate_all(
            r"""(cards,term)=>cards.flatMap((card,i)=>{
            const direct=card.innerText.split(/\n/).some(t=>t.trim()===term);
            const element=[...card.querySelectorAll('h2,h3,h4,p,span,div')].some(e=>e.getClientRects().length && e.innerText.trim()===term);
            return direct||element ? [i] : [];
        })""",
            venue.strip(),
        )
        if len(matched) > 1:
            raise CampusError("venue_ambiguous", "多个场馆匹配此名称，请从列表中选择完整场馆名。")
        if matched:
            return cards.nth(matched[0])
        signature = tuple(labels)
        next_page = page.get_by_role("button", name="下一页", exact=True)
        if signature in seen or not await next_page.count() or not await next_page.is_enabled():
            raise CampusError("venue_missing", "开放场馆列表中没有这个名称或场馆地址。")
        seen.add(signature)
        await next_page.click()
        await page.wait_for_function(
            "old=>[...document.querySelectorAll('.venueCard')].map(e=>e.innerText).join('|')!==old",
            arg="|".join(labels),
            timeout=6500,
        )
        await cards.first.wait_for(timeout=6500)


async def select_ground(page, ground, ready, receipts):
    field = page.locator(".ground-row .ground-item").filter(
        has_text=re.compile(r"^\s*" + re.escape(ground) + r"\s*$")
    )
    if await field.count() != 1:
        raise CampusError("ground_missing", "当前场馆没有这个球场，请按返回的球场名称选择。")
    if not await field.evaluate("e=>e.classList.contains('active')"):
        previous = receipts.get(page, 0)
        await field.click()
        await ready(page, previous, expected_ground=ground)
    await page.wait_for_function(
        "name=>document.querySelector('.ground-item.active')?.innerText.trim()===name", arg=ground, timeout=6500
    )


async def select_day(page, day, ready, receipts):
    if day:
        date.fromisoformat(day)
        dates = page.locator(".date-nav .date-item")
        for idx, label in enumerate(await dates.locator(".day-date").all_inner_texts()):
            if label.strip() in (day, day[5:], day[5:].replace("-", "/"), day.replace("-", "/")):
                if not await dates.nth(idx).evaluate("e=>e.classList.contains('active')"):
                    previous = receipts.get(page, 0)
                    await dates.nth(idx).click()
                    await ready(page, previous, day)
                await page.wait_for_function(
                    "wanted=>document.querySelector('.date-item.active .day-date')?.innerText.trim()===wanted",
                    arg=label.strip(),
                    timeout=6500,
                )
                break
        else:
            raise CampusError("date_not_open", "该日期不在校园平台开放预约的日期内。")


async def venue_page(page, venue):
    card = await find_venue_card(page, venue)
    page = await open_named(page, card.get_by_role("button", name="立即预约", exact=True), {HOST})
    await page.locator(".date-nav .date-item").first.wait_for(timeout=10000)
    if not public_origin(page.url, HOST):
        raise ValueError("校园会话已失效。")
    return page


async def select_grid(page, venue, day, ground, ready, receipts):
    page = await venue_page(page, venue)
    await select_view(page, day, ground, ready, receipts)
    return page


async def select_view(page, day, ground, ready, receipts):
    if ground:
        await select_ground(page, ground, ready, receipts)
    await select_day(page, day, ready, receipts)
    await ready(page, 0, day, ground)
    if getattr(page, 'eit_grid_cells', None) is not None:
        return
    try:
        await page.locator(".time-row .time-cell:not(.status--1)").first.wait_for(timeout=10000)
        await page.wait_for_load_state("networkidle", timeout=4000)
    except BrowserTimeout:
        if not await page.locator(".time-row .time-cell:not(.status--1)").count():
            raise CampusError(
                "grid_unpublished", "学校日历已打开，所选日期的时段状态尚未发布。", True
            ) from None
    if not public_origin(page.url, HOST):
        raise ValueError("校园会话已失效。")


async def booking_slots(venue, day, ground=""):
    async with browser_context() as ctx:
        page, _ = await open_service(ctx, "booking")
        page = await open_grid(page, venue, day, ground)
        return await read_grid(page)


async def read_grid(page):
    data = await page.evaluate("""() => {
          const text=s=>Array.from(document.querySelectorAll(s), e=>e.innerText.trim());
          const areas=text('.area-header .area-title');
          const slots=[];
          for(const row of document.querySelectorAll('.time-row')){
            Array.from(row.querySelectorAll('.time-cell')).forEach((c,i)=>{
              if(c.matches('.status-01,.status-02,.status-03,.status-04') && !c.classList.contains('status-disabled'))
                slots.push({court:areas[i],start:row.querySelector('.timePoint').innerText.trim(),
                end:c.dataset.endTime || row.dataset.endTime || '',detail:[c.innerText.trim(),c.title,row.querySelector('.timePoint').innerText].filter(Boolean).join(' '),
                paid:c.matches('.status-03,.status-04')});
            });
          }
          return {source:'https://booking.eitech.edu.cn/sbms/web/venue/space/index',date:text('.date-item.active .day-date')[0],dates:text('.date-item .day-date'),ground:text('.ground-item.active')[0]||'',
                  slot_count:slots.length,first_time:slots[0]?.start||null,
                  grounds:text('.ground-row .ground-item'),areas,slots};
        }""")
    matched = getattr(page, "eit_grid_cells", None)
    if matched:
        ground, day, cells = matched
        if (ground, day) != (data["ground"], data["date"]):
            raise CampusError("calendar_changed", "读取时校方页面已切换场地或日期。", True)
        for slot in data["slots"]:
            cell = cells.get((slot["court"], slot["start"].zfill(5)))
            if not cell or cell["status"] not in ("01","02","03","04") or slot["paid"] != (cell["status"] in ("03","04")):
                raise CampusError("grid_mismatch", "当前页面的可预约状态和校方时段资料尚未一致。", True)
            slot["end"] = cell["end"]
            if slot["paid"] and cell["price"] is not None:
                slot["official_price"] = str(cell["price"])
    return data


async def availability(sport, day, start="", until="", venue="", location="", ground="", court=""):
    """Read matching venues and grounds in one account session. Never opens the booking confirmation."""
    date.fromisoformat(day)
    if (start and not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", start)
            or until and not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d|24:00", until)
            or start and until and until <= start):
        raise ValueError("请按 HH:MM 指定有效的开始时间和结束时间。")
    if not sport.strip() or len(sport) > 50 or location not in ("", "室内", "室外"):
        raise ValueError("请指定运动项目，场馆类型可选室内或室外。")
    term = sport_name(sport) or sport.strip()
    result = {"source": "https://booking.eitech.edu.cn/sbms/web/venue/space/index", "sport": term,
              "day": day, "venues": [], "availability": [], "unverified": []}
    nearby = []
    result["without_slots"] = []
    deadline = asyncio.get_running_loop().time() + 62
    async with browser_context() as ctx:
        page, _ = await open_service(ctx, "booking")
        cards = page.locator(".venueCard:visible")
        await cards.first.wait_for(timeout=10000)
        visited = set()
        while True:
            labels = await cards.all_inner_texts()
            signature = tuple(labels)
            if signature in visited:
                raise CampusError("venue_paging", "场馆目录翻页后没有更新，无法核全场馆。")
            visited.add(signature)
            entries = await cards.evaluate_all(r"""cards => cards.map(el => {
                  const text=el.innerText.trim();
                  return [el.querySelector('h2,h3,h4,.venueName,.venue-name')?.innerText.trim() || text.split('\n')[0].trim(),text];
                })""")
            for label, description in entries:
                if (term.casefold() in description.casefold() and (not location or location in description)
                        and (not venue or venue.strip() in description) and label not in result["venues"]):
                    result["venues"].append(label)
            nxt = page.get_by_role("button", name="下一页", exact=True)
            if not await nxt.count() or not await nxt.is_enabled():
                break
            await nxt.click()
            await page.wait_for_function("old=>[...document.querySelectorAll('.venueCard')].map(e=>e.innerText).join('|')!==old",
                                         arg="|".join(labels), timeout=6500)
        for name in result["venues"]:
            pending_grounds = []
            try:
                async with asyncio.timeout_at(deadline):
                    listing, _ = await open_service(ctx, "booking")
                    async with grid_updates(listing) as (ready, receipts):
                        calendar = await venue_page(listing, name)
                        labels = await calendar.locator(".ground-row .ground-item").all_inner_texts()
                        grounds = [label.strip() for label in labels] or [""]
                        if ground:
                            requested = [g.strip() for g in re.split(r"[、，,]", ground) if g.strip()]
                            selected = set()
                            for item in requested:
                                wanted = re.fullmatch(r"(\d+)号", item)
                                matches = [g for g in grounds if re.search(r"(?<!\d)" + wanted[1] + "号", g)] if wanted else [g for g in grounds if g == item]
                                if not matches:
                                    result["unverified"].append({"venue":name, "ground":item, "reason":"校方未列出该场地名称。"})
                                selected.update(matches)
                            grounds = [g for g in grounds if g in selected]
                        pending_grounds = list(grounds)
                        for field in grounds:
                            try:
                                await select_view(calendar, day, field, ready, receipts)
                                grid = await read_grid(calendar)
                                if grid["date"].replace("/", "-") not in (day, day[5:]) or grid["ground"] != field:
                                    raise CampusError("calendar_changed", "校方日历的场地或日期发生变化。")
                                collect_ground(result, nearby, grid, name, field, court, start, until)
                            except (CampusError, BrowserError, ValueError) as exc:
                                result["unverified"].append(grid_issue(name, field, exc))
                            pending_grounds.remove(field)
            except (CampusError, BrowserError, TimeoutError, ValueError) as exc:
                result["unverified"].extend(grid_issue(name, field, exc) for field in pending_grounds or [""])
    if start and not result["availability"] and nearby:
        nearest = nearest_starts(start, {s["start"] for group in nearby for s in group["slots"]})
        result["nearby_starts"] = nearest
        result["nearby_availability"] = []
        for group in nearby:
            slots = [s for s in group["slots"] if s["start"] in nearest]
            if slots:
                result["nearby_availability"].append({**group, "slots":slots})
        result["nearby_slots"] = [{"start": at, "end": end} for at, end in sorted({
            (s["start"], s["end"]) for g in result["nearby_availability"] for s in g["slots"]})]
    result["checked_at"] = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")
    return result


def grid_issue(venue, ground, error):
    if isinstance(error, (BrowserTimeout, TimeoutError)):
        reason = "校方日历加载超时。"
    elif isinstance(error, BrowserError):
        reason = "校方日历在读取时发生变化。"
    else:
        reason = str(error)
    return {"venue":venue, "ground":ground, "reason":reason, "code":getattr(error,"code","unavailable")}


def matching_areas(areas, court):
    if not court:
        return areas
    selected = set()
    for item in re.split(r"[、，,]", court):
        item = item.strip()
        if item in areas:
            selected.add(item)
        elif item in ("半场", "全场"):
            selected.update(a for a in areas if a.endswith(item))
    return [area for area in areas if area in selected]


def collect_ground(result, nearby, grid, venue, ground, court, start, until):
    areas = matching_areas(grid["areas"], court)
    if not areas:
        raise CampusError("area_missing", "校方未列出所选区域或区域名称。")
    for item in filter(None, (a.strip() for a in re.split(r"[、，,]", court))):
        if not matching_areas(grid["areas"], item):
            result["unverified"].append({"venue":venue, "ground":ground, "area":item, "reason":"校方未列出该区域。"})
    available = [slot_details(s) for s in grid["slots"] if s["court"] in areas]
    label = {"venue":venue, "grounds":[ground] if ground else []}
    slots = [s for s in available if s["start"] and (not start or s["start"] >= start) and (not until or s["start"] < until)]
    if slots:
        result["availability"].append({**label, "slots":slots,
            "starts":sorted({s["start"] for s in slots if not s["paid"]}),
            "paid_starts":sorted({s["start"] for s in slots if s["paid"]})})
    missing = [a for a in areas if not any(s["court"] == a for s in slots)]
    if missing:
        result["without_slots"].append({**label, "areas":missing})
    if start and available:
        nearby.append({**label, "slots":available})


def nearest_starts(target, available):
    earlier = sorted(at for at in set(available) if at < target)
    later = sorted(at for at in set(available) if at > target)
    return earlier[-1:] + later[:1]


def slot_details(slot):
    clock = r"(?:[01]?\d|2[0-3]):[0-5]\d|24:00"
    start = re.match(clock,slot.get("start","").replace("：",":").strip())
    at = start[0].zfill(5) if start else ""
    detail = slot.get("detail","")
    end = str(slot.get("end") or "").strip()
    sources = (f"{at}-{end}", slot.get("start", ""), detail)
    end = next((b for source in sources for a,b in time_ranges(source) if a == at), "")
    fee = re.search(r"(?:[¥￥]\s*\d+(?:\.\d+)?(?:\s*元)?|\d+(?:\.\d+)?\s*元)(?:\s*(?:[/／每]\s*(?:人次|场次|时段|人|次|场|小时)))?",detail)
    price = fee[0].strip() if fee and slot["paid"] else ""
    official = slot.get("official_price")
    if official and re.fullmatch(r"\d+(?:\.\d+)?", official):
        amount = re.search(r"\d+(?:\.\d+)?", price)
        if not amount or float(amount[0]) != float(official):
            price = "￥" + official
    return {"court":slot.get("court") or "", "start":at, "end":end, "paid":slot["paid"],
            "price":price}


async def booking_action(venue, day, court, start, commit=False, expected="", ground=""):
    if not re.fullmatch(r"(?:[01]?\d|2[0-3]):[0-5]\d", start):
        raise CampusError("not_submitted", "请输入校方显示的开始时间。")
    start = start.zfill(5)
    clock_label = "0?" + start[1:] if start.startswith("0") else start
    date.fromisoformat(day)
    async with browser_context() as ctx:
        page, _ = await open_service(ctx, "booking")
        page = await open_grid(page, venue, day, ground)
        selected_ground = await page.locator(".ground-item.active").all_inner_texts()
        ground = selected_ground[0].strip() if selected_ground else ""
        areas = [v.strip() for v in await page.locator(".area-title").all_inner_texts()]
        if areas.count(court) != 1:
            raise CampusError("not_submitted", "场地列表已改变，请重新查询。")
        row = page.locator(".time-row").filter(
            has=page.locator(".timePoint").filter(has_text=re.compile("^" + clock_label + "$"))
        )
        if await row.count() != 1:
            raise CampusError("not_submitted", "时段已改变，请重新查询。")
        cell = row.locator(".time-cell").nth(areas.index(court))
        if not await cell.evaluate("e=>e.matches('.status-01,.status-02')"):
            raise CampusError("not_submitted", "此时段已不可用或需要付款，请在学校平台处理。")
        await cell.click()
        selected = page.locator(".slot-item")
        await selected.wait_for(timeout=3500)
        detail = " ".join((await selected.inner_text()).replace("×", "").split())
        selected_day = (await selected.locator(".slot-date").inner_text(timeout=3000)).split()[0]
        if selected_day not in (day, day[5:], day[5:].replace("-", "/"), day.replace("-", "/")):
            raise CampusError("not_submitted", "学校确认页的日期与请求不符。")
        if court not in detail or not re.search(r"(?<!\d)" + clock_label + r"(?!\d)", detail.replace("：", ":")) or (ground and ground not in detail):
            raise CampusError("not_submitted", "学校返回的选择和请求不符。")
        await page.get_by_role("button", name="下一步", exact=True).click()
        final = page.get_by_role("button", name="确认预约", exact=True)
        await final.wait_for(timeout=7000)
        preview = f"{venue} · {day} · {detail}"
        if not commit:
            ends = {right for left, right in time_ranges(detail) if left == start}
            return {"preview": preview, "ground": ground, "end": ends.pop() if len(ends) == 1 else ""}
        if expected != preview or not public_origin(page.url, HOST):
            raise CampusError("not_submitted", "预约明细已有变化，请重新核对。")
        try:
            await final.click()
            await page.get_by_text(re.compile("提交预约成功|预约成功|申请已提交")).first.wait_for(
                timeout=9000
            )
            return {"status": "done", "message": "学校页面已确认提交预约。"}
        except Exception:
            return {"status": "unknown", "message": "已点击提交，尚未收到学校回执。请在「我的预约」核对。"}
