"""Read the account holder's venue orders and cancel a specific, reviewed order."""

import re
from urllib.parse import urlsplit

from playwright.async_api import Error as BrowserError

from .booking import HOST, find_venue_card
from .browser import browser_context, open_service, public_origin
from .errors import CampusError

PATH = "/sbms/web/venue/order/index"
URL = "https://" + HOST + PATH
LIST_PATH = "/api/h5/v1/venue/order/pageMyVenueOrder"
MINE = ".btnList1 > .act"
ORDER_NUMBER = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
FIELDS = {
    "order_number": "订单编号",
    "venue": "预约场馆",
    "ground": "预约场地",
    "day": "预约日期",
    "slots": "预约时段",
    "status": "状态",
}


async def loaded(page, action):
    async with page.expect_response(
        lambda r: public_origin(r.url, HOST) and urlsplit(r.url).path == LIST_PATH, timeout=12000
    ) as event:
        await action()
    response = await event.value
    if not response.ok:
        raise CampusError(
            "orders_unavailable", f"学校预约记录返回 HTTP {response.status}。", response.status >= 500
        )
    await response.finished()
    await page.evaluate("() => new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))")
    if await page.locator(".el-message--error:visible").count():
        raise CampusError("orders_unavailable", "学校预约平台加载记录时返回错误。", True)


async def owner_list(page):
    await loaded(page, lambda: page.goto(URL, wait_until="domcontentloaded", timeout=16000))
    if not public_origin(page.url, HOST) or urlsplit(page.url).path != PATH:
        raise CampusError("orders_redirect", "学校尚未打开当前账号的预约记录。")
    root = page.locator(".containerWrap").filter(has=page.locator(".btnList1"))
    await root.locator(MINE).filter(has_text=re.compile("^我预约的$")).wait_for(timeout=6000)
    all_orders = root.locator(".btnList2 > div").filter(has_text=re.compile("^全部$"))
    if await all_orders.count() == 1 and not await all_orders.evaluate("e=>e.classList.contains('act')"):
        await loaded(page, all_orders.click)
    return root


async def rows(root):
    table = root.locator(".el-table:visible")
    await table.locator("tr.el-table__row:visible,.el-table__empty-text:visible").first.wait_for(
        timeout=5500
    )
    data = await table.evaluate(
        r"""(t,fields)=>{
        if(location.origin!=='https://booking.eitech.edu.cn'||location.pathname!=='/sbms/web/venue/order/index'||
           t.closest('.containerWrap')?.querySelector('.btnList1 > .act')?.innerText.trim()!=='我预约的')return null;
        const headings=[...t.querySelectorAll('.el-table__header th')].map(e=>e.textContent.trim());
        const ix=Object.fromEntries(Object.entries(fields).map(([k,label])=>[k,headings.indexOf(label)]));
        if(Object.values(ix).some(i=>i<0)||!headings.includes('操作'))return null;
        return [...t.querySelectorAll('tr.el-table__row')].filter(e=>e.getClientRects().length).map(row=>{
            const cell=i=>row.cells[i]?.innerText.trim()||'';
            const item=Object.fromEntries(Object.entries(ix).map(([k,i])=>[k,cell(i)]));
            const controls=[...row.cells[headings.indexOf('操作')].querySelectorAll('button')];
            item.can_cancel=controls.some(b=>b.getClientRects().length && !b.disabled && b.innerText.trim()==='取消');
            return item;
        });
    }""",
        FIELDS,
    )
    if data is None or any(not ORDER_NUMBER.fullmatch(r["order_number"]) for r in data):
        raise CampusError("order_layout", "学校预约表的栏目或订单编号已变化，无法核对目标。")
    return data


async def pages(page, root):
    seen = set()
    while True:
        records = await rows(root)
        marker = tuple(r["order_number"] for r in records)
        if marker in seen:
            raise CampusError("order_pagination", "校方翻页后仍显示同一批预约，未能核对全部记录。", True)
        seen.add(marker)
        yield records
        nxt = root.get_by_role("button", name="下一页", exact=True)
        if not records or not await nxt.count() or not await nxt.is_enabled():
            return
        await loaded(page, nxt.click)


async def my_bookings(*, table_view=None):
    async with browser_context() as ctx:
        page, _ = await open_service(ctx, "booking")
        root = await owner_list(page)
        grid = await table_view({}, [page.main_frame]) if table_view else {}
        items = [r async for group in pages(page, root) for r in group]
    return {
        "source": URL,
        "section": "我预约的",
        "items": items,
        "status": "ok" if items else "empty",
        **grid,
    }


def summary(record):
    return " · ".join(
        (
            record["venue"],
            record["ground"],
            record["day"],
            record["slots"].strip("；; "),
            "订单 " + record["order_number"],
        )
    )


def matches(record, day, start, ground, court, venue_names):
    if (day and record["day"] != day) or (ground and record["ground"] != ground):
        return False
    if venue_names and record["venue"] not in venue_names:
        return False
    for slot in re.split(r"[；;\n]+", record["slots"]):
        m = re.fullmatch(r"(.*?)\s*(\d{1,2}:\d{2})\s*[-–—~至]\s*\d{1,2}:\d{2}", slot.strip())
        if m and (not start or m[2] == start) and (not court or m[1].strip() == court):
            return True
    return not (start or court)


def validate_target(record, expected=""):
    if expected and summary(record) != expected:
        raise CampusError("order_changed", "校方订单明细已变化，请重新核对取消卡。")
    if not record["can_cancel"]:
        if record["status"] in ("已取消", "已撤销", "订单已取消"):
            return {"status": "done", "message": "学校记录显示这笔预约已取消。"}
        raise CampusError(
            "order_ineligible", f"学校显示订单状态为「{record['status']}」，当前没有提供取消操作。"
        )
    return None


async def prepare_cancellation(order_number="", day="", start="", venue="", ground="", court=""):
    if order_number and not ORDER_NUMBER.fullmatch(order_number):
        raise CampusError("order_number", "请使用学校「我预约的」显示的完整订单编号。")
    async with browser_context() as ctx:
        page, _ = await open_service(ctx, "booking")
        aliases = {venue} if venue else set()
        if venue:
            try:
                card = await find_venue_card(page, venue)
                aliases.update(t.strip() for t in (await card.inner_text()).splitlines())
            except CampusError as issue:
                if issue.code != "venue_missing":
                    raise
        home_cards = await page.locator(".venueCard:visible").all_inner_texts()
        root = await owner_list(page)
        found = []
        for_order = bool(order_number)
        async for group in pages(page, root):
            found.extend(
                r
                for r in group
                if (not for_order or r["order_number"] == order_number)
                and matches(r, day, start, ground, court, aliases)
            )
            if for_order and found:
                break
        if not found:
            raise CampusError("order_not_found", "在本账户「我预约的」中没有找到与这些明细一致的订单。")
        if len(found) > 1:
            return {
                "status": "choose",
                "items": found,
                "message": "有多笔订单符合条件，请选择订单编号。",
                "source": URL,
            }
        record = found[0]
        already = validate_target(record)
        aliases = {record["venue"]}
        for lines in home_cards:
            labels = {s.strip() for s in lines.splitlines()}
            if record["venue"] in labels:
                aliases.update(labels)
        if venue:
            aliases.add(venue)
        out = {"record": record, "venue_aliases": sorted(aliases), "source": URL}
        if already:
            return {**out, "status": "already_cancelled", "message": already["message"]}
        return {**out, "preview": summary(record)}


async def confirmation_button(page, root, order_number):
    row = root.locator("tr.el-table__row:visible").filter(has=page.get_by_text(order_number, exact=True))
    if await row.count() != 1:
        raise CampusError("order_changed", "学校预约表中的订单不唯一，请重新核对。")
    trigger = row.get_by_role("button", name="取消", exact=True)
    await trigger.click()
    prompt = page.locator(".el-popconfirm:visible").filter(
        has=page.get_by_text("确认取消该订单吗？", exact=True)
    )
    confirm = prompt.get_by_role("button", name=re.compile("^(确定|确认|是|Yes|OK|Confirm)$", re.I))
    await confirm.wait_for(timeout=5000)
    if (
        not public_origin(page.url, HOST)
        or urlsplit(page.url).path != PATH
        or (await root.locator(MINE).inner_text()).strip() != "我预约的"
    ):
        raise CampusError("order_changed", "提交前校方页面已变化，请重新核对订单。")
    pop_id = await trigger.get_attribute("aria-describedby") or await trigger.get_attribute("aria-controls")
    if pop_id and not await prompt.evaluate(
        r"(p,ids)=>ids.trim().split(/\s+/).some(id=>document.getElementById(id)?.contains(p))", pop_id
    ):
        raise CampusError("order_changed", "校方确认框与所选订单不符。")
    return confirm


async def reviewed_confirmation(ctx, order_number, expected):
    page, _ = await open_service(ctx, "booking")
    root = await owner_list(page)
    async for group in pages(page, root):
        record = next((r for r in group if r["order_number"] == order_number), None)
        if not record:
            continue
        if validate_target(record, expected):
            return None, None
        confirm = await confirmation_button(page, root, order_number)
        fresh = [r for r in await rows(root) if r["order_number"] == order_number]
        if len(fresh) != 1:
            raise CampusError("order_changed", "提交前校方订单已变化，请重新核对。")
        if validate_target(fresh[0], expected):
            return None, None
        messages = page.locator(".el-message--success:visible, .el-message--error:visible, .el-message--warning:visible")
        if await messages.count():
            raise CampusError("order_changed", "校方页面仍在更新上一笔回执，请重新核对。")
        return confirm, messages
    raise CampusError("order_not_found", "在「我预约的」中找不到这笔订单，未提交取消。")


async def cancel_order(order_number, expected):
    if not ORDER_NUMBER.fullmatch(order_number) or not expected:
        raise CampusError("order_number", "取消卡缺少已核对的订单。")
    async with browser_context() as ctx:
        # The page or frame can be replaced while the list/dialog is opening.
        # Only retry this read and review phase. The school's submit click runs once.
        try:
            confirm, messages = await reviewed_confirmation(ctx, order_number, expected)
        except BrowserError:
            confirm, messages = await reviewed_confirmation(ctx, order_number, expected)
        if confirm is None:
            return {"status": "done", "message": "学校记录显示这笔预约已取消。"}
        try:
            await confirm.click(timeout=5000)
            message = messages.first
            await message.wait_for(timeout=9000)
            notice = (await message.inner_text()).strip()
            style = (await message.get_attribute("class") or "").split()
            if "el-message--success" in style and notice == "订单已取消":
                return {"status": "done", "message": "学校已确认取消这笔预约。"}
            if "el-message--error" in style and notice:
                return {"status": "failed", "message": "学校未接受取消：" + notice[:160]}
        except BrowserError:
            pass
        return {"status": "unknown", "message": "已尝试提交取消，尚未取得学校回执。请查看「我的预约」核对。"}
