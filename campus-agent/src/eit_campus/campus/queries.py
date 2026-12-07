"""Operate named search, pagination and detail controls in the active campus business frame."""

import hashlib
import json
import re

from playwright.async_api import Error as BrowserError
from .errors import CampusError


INPUTS = "input:not([type]),input[type=text],input[type=search],input[type=date],input[type=number],select"
# Bootstrap Select hides the backing SELECT even while the corresponding dropdown is enabled on screen.
DISPLAYED_PICKER = """e=>{const holder=e.nextElementSibling;
 const button=holder?.matches('.bootstrap-select') && holder.querySelector('button.dropdown-toggle');
 return !!(e.matches('select.selectpicker') && button && button.getClientRects().length &&
 !button.disabled && !button.closest('.disabled,[aria-disabled=true]') && !e.disabled);}
"""
LABEL = """e=>{
 const label=e.labels?.[0] || e.closest('.form-group,.el-form-item,.search-item,.control-group')?.querySelector('label,.control-label');
 const copy=label?.cloneNode(true);
 copy?.querySelectorAll('input,select,textarea,button').forEach(child=>child.remove());
 return (copy?.textContent || e.getAttribute('aria-label') || e.placeholder || '').trim().replace(/[:：*＊ ]+$/g,'');
}"""
FILTER_HINT = r"""e=>{
 const placeholder=(e.placeholder||'').trim();
 if(placeholder)return placeholder;
 const name=e.name||e.id||'';
 if(/(?:Gte|Min|Minimum|[_.-](?:gte|min))$/.test(name))return '最低';
 if(/(?:Lte|Max|Maximum|[_.-](?:lte|max))$/.test(name))return '最高';
 return '';
}"""
PRIVATE = re.compile("密码|验证码|学号|证件|银行|电话|邮箱|token|secret|password", re.I)
SEARCH = re.compile(r"^\s*(查询|搜索|检索|Search)\s*$", re.I)
DETAIL = re.compile(r"^\s*(详情|查看详情|查看|查看说明|查看课程|课程详情|项目详情|明细|查看明细)\s*$")
ROWS = "tbody tr:visible,.ag-center-cols-container [role=row]:visible"
NEXT = '[ref=btNext],.pagination .next,.el-pagination .btn-next,button[aria-label="Next page" i],a[aria-label="Next page" i],[title="下一页"],[aria-label="下一页"]'


def course_catalog_entries(tables):
    """Identify courses on the returned slice while retaining every teaching-class row in the table."""
    records = {}
    for table in tables:
        idx = next((i for i, label in enumerate(table["columns"]) if label in ("课程信息", "课程名称", "课程")), None)
        if idx is None:
            continue
        for row in table["rows"]:
            if len(row) <= idx or not row[idx]:
                continue
            first = row[idx].split("|", 1)[0].strip()
            match = re.fullmatch(r"(.+?)\s+([A-Za-z]{2,}\d[\w-]*)", first)
            if not match and table["columns"][idx] == "课程信息":
                continue
            title, code = match.groups() if match else (first, "")
            item = records.setdefault((title, code), {"title": title, "code": code, "visible_rows": 0})
            item["visible_rows"] += 1
    return list(records.values())


async def apply_filters(frame, filters):
    if not filters:
        return
    if len(filters) > 12 or any(not k or len(k) > 100 or PRIVATE.search(k) for k in filters):
        raise CampusError("page_filter", "请使用页面显示的查询字段和简短的筛选值。")
    for value in filters.values():
        values = value if isinstance(value, list) else [value]
        if not 1 <= len(values) <= 20 or any(not isinstance(v, str) or len(v) > 180 for v in values):
            raise CampusError("page_filter", "请填写简短的筛选值，每个多选框最多选 20 项。")
    submit = (
        frame.get_by_role("button", name=SEARCH)
        .or_(frame.locator("button,a.btn").filter(has_text=SEARCH))
        .filter(visible=True)
    )
    try:
        await submit.first.wait_for(timeout=4500)
    except BrowserError:
        raise CampusError("page_filter", "此页面未显示可提交查询的按钮。") from None
    if await submit.count() != 1:
        raise CampusError("page_filter", "此页面没有可唯一识别的查询按钮。")
    # Prefer the actual search form. A few pages place the search fields and button in sibling toolbar elements.
    region = submit.locator("xpath=ancestor::form[1]")
    if not await region.count():
        region = submit.locator(
            'xpath=ancestor::*[self::div or self::section][.//input[not(@type="hidden")] or .//select][1]'
        )
    if (
        not await region.count()
        or await region.locator(
            "input[type=password]:visible,textarea:visible,input[type=file]:visible"
        ).count()
    ):
        raise CampusError("page_filter", "无法在独立的查询区域核对这些字段。")
    inputs = {}
    for control in await region.locator(INPUTS).all():
        if not await control.is_visible() and not await control.evaluate(DISPLAYED_PICKER):
            continue
        label = await control.evaluate(LABEL)
        hint = await control.evaluate(FILTER_HINT)
        labels = {label, hint}
        if label and hint and label != hint:
            labels.add(f"{label} · {hint}")
        for name in labels:
            if name and not PRIVATE.search(name):
                inputs.setdefault(name, []).append(control)
    for name, value in filters.items():
        hits = inputs.get(name, [])
        if len(hits) != 1 or not await hits[0].is_enabled():
            raise CampusError("page_filter", f"查询区域中没有唯一可用的「{name}」字段。")
        field = hits[0]
        if await field.evaluate("e=>e.tagName==='SELECT'"):
            options = await field.locator("option:not(:disabled)").all_text_contents()
            wanted = value if isinstance(value, list) else [value]
            if len(set(wanted)) != len(wanted) or any(options.count(v) != 1 for v in wanted):
                raise CampusError("page_filter", f"「{name}」的选项已变化，请重新查看可选值。")
            if len(wanted) > 1 and not await field.evaluate("e=>e.multiple"):
                raise CampusError("page_filter", f"「{name}」是单选框，请提供一个选项。")
            await field.select_option(label=value, force=await field.evaluate(DISPLAYED_PICKER))
            selected = await field.evaluate("e=>Array.from(e.selectedOptions, o=>o.text.trim())")
            if sorted(selected) != sorted(wanted):
                raise CampusError("page_filter", f"「{name}」未选中指定的所有选项。")
        else:
            if isinstance(value, list):
                raise CampusError("page_filter", f"「{name}」需要单个文本值。")
            await field.fill(value)
    await submit.click()
    try:
        await frame.page.wait_for_load_state("networkidle", timeout=6000)
    except BrowserError:
        pass


async def paginate(frame, number):
    if not 1 <= number <= 50:
        raise CampusError("page_number", "页码应在 1 至 50 之间。")
    for _ in range(number - 1):
        named = frame.get_by_role("button", name=re.compile(r"^(下一页|下一頁|Next page|Next)$", re.I))
        next_button = frame.locator(NEXT).or_(named).filter(visible=True)
        if (
            await next_button.count() != 1
            or not await next_button.is_enabled()
            or await next_button.evaluate("e=>!!e.closest('.disabled,.ag-disabled,[aria-disabled=true]')")
        ):
            raise CampusError("page_end", "此结果没有可用的下一页。")
        indicator = "e=>[...document.querySelectorAll('tbody tr,.ag-center-cols-container [role=row],.el-pagination .is-active,.pagination .active,[ref=lbCurrent]')].filter(n=>n.getClientRects().length).map(n=>n.innerText).join('|')"
        previous = await next_button.evaluate(indicator)
        await next_button.click()
        try:
            await frame.wait_for_function(
                "prev=>(" + indicator + ")(null)!==prev", arg=previous, timeout=6500
            )
        except BrowserError:
            raise CampusError("page_unchanged", "学校没有显示下一页的页码或新的结果。", True) from None


async def library_page(frame, number):
    title_selector = "prm-brief-result-container h3 a"
    titles = frame.locator(title_selector).filter(visible=True)
    await titles.first.wait_for(timeout=9000)
    for target_number in range(2, number + 1):
        target = (
            frame.locator('a[aria-label*="paging"],prm-page-nav-menu a')
            .filter(has_text=re.compile(r"^\s*" + str(target_number) + r"\s*$"))
            .filter(visible=True)
        )
        if await target.count() != 1:
            raise CampusError("page_end", "馆藏检索没有列出这个结果页。")
        before = await titles.first.inner_text()
        await target.click()
        try:
            await frame.wait_for_function(
                "([s,prev])=>{const n=document.querySelector(s);return n&&n.innerText!==prev}",
                arg=[title_selector, before],
                timeout=7500,
            )
        except BrowserError:
            raise CampusError("page_unchanged", "图书馆暂未显示新一页记录。", True) from None
    return titles


def linked_ref(service, label, identity):
    return hashlib.sha256(json.dumps([service, label, identity], ensure_ascii=False).encode()).hexdigest()[:24]


async def linked_items(targets, service):
    records = await targets.evaluate_all(
        """(nodes,service)=>nodes.map(e=>{
      const card=e.closest('prm-brief-result-container,.learnCourse')||e;
      const link=e.closest('a[href]')||e.querySelector('a[href]')||card.querySelector('a[href]');
      const u=link?new URL(link.href,location.href):null;
      const course=u&&(u.searchParams.get('courseid')||u.searchParams.get('courseId'));
      const key=u&&(u.searchParams.get('docid')||(course&&course+'|'+(u.searchParams.get('clazzid')||card.id)));
      const title=e.innerText.trim().replace(/\\s+/g,' ');
      const meta={};
      if(service==='learning'){
        const read=selector=>{const n=card.querySelector(selector);return n?.getClientRects().length?(n.title||n.innerText||'').trim():''};
        meta.name=(e.title||title).replace(/\\s+置顶$/,'').trim();
        meta.class_name=read('p.overHidden1').replace(/^班级[：:]\\s*/,'');
        meta.school=read('p.color2');
        meta.teacher=read('p.color3');
        const term=[...card.querySelectorAll('p')].filter(n=>n.getClientRects().length)
          .map(n=>(n.title||n.innerText||'').trim()).find(t=>/^开课时间[：:]/.test(t));
        if(term)meta.period=term.replace(/^开课时间[：:]\\s*/,'');
      }
      return {label:title,meta,identity:key||card.getAttribute('courseid')||card.innerText.trim().replace(/\\s+/g,' ')};})""",
        service,
    )
    return [
        {
            "label": r["meta"].get("name") or r["label"],
            **{k: v for k, v in r["meta"].items() if k != "name" and v},
            "ref": linked_ref(service, r["label"], r["identity"]),
        }
        for r in records
    ]


async def linked_target(targets, service, item):
    records = await linked_items(targets, service)
    key = " ".join(item.split())
    hits = [
        i
        for i, r in enumerate(records)
        if key in (r["ref"], r["label"])
        or (service == "learning" and key.removesuffix(" 置顶") == r["label"])
    ]
    if len(hits) != 1:
        raise CampusError("item_ambiguous", "条目已变化或当前结果中有同名条目，请使用 records 中的唯一 ref。")
    return targets.nth(hits[0])


async def row_details(frame, page):
    available = []
    for button in (
        await frame.locator(ROWS).locator("button:visible,a:visible").filter(has_text=DETAIL).all()
    ):
        if not await button.is_enabled():
            continue
        # Display only values from non-identifying columns. The internal digest differentiates records.
        raw = await button.evaluate("""b=>{const row=b.closest('tr,[role=row]'),t=row.closest('table,[role=grid],.ag-root');
          const h=t?.tHead ? [...(t.tHead.rows[t.tHead.rows.length-1]?.cells||[])].map(e=>e.textContent.trim()) : [...(t?.querySelectorAll('[role=columnheader]')||[])].map(e=>e.innerText.trim());
          const cells=[...row.querySelectorAll(':scope>td,:scope>[role=gridcell]')].map(e=>e.innerText.trim());
          const labels=cells.filter((v,i)=>h[i]&&!/操作|序号|学号|姓名|电话|邮箱|账号|证件|密码|银行|证号|联系/.test(h[i])&&v&&v.length<=120);
          return {cells,labels,action:b.innerText.trim()};}""")
        if not raw["labels"]:
            continue
        ref = hashlib.sha256(
            json.dumps([page, raw["cells"], raw["action"]], ensure_ascii=False).encode()
        ).hexdigest()[:24]
        available.append(
            ({"ref": ref, "label": " · ".join(raw["labels"][:5])[:220], "action": raw["action"]}, button)
        )
    return available
