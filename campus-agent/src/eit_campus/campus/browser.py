import asyncio
import json
import os
import re
from datetime import datetime, timedelta, timezone
from contextlib import asynccontextmanager
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlsplit

from filelock import FileLock, Timeout
from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout, async_playwright

from .catalog import SECTIONS, SERVICES, entry
from . import credentials, schedule
from .errors import CampusError

AUTH = credentials.CAS
bound_owner = ContextVar("campus_owner", default=None)
bound_browser = ContextVar("campus_browser", default=None)


def profile():
    owner = bound_owner.get()
    uid = owner[0] if owner else os.environ.get("EIT_CAMPUS_UID", "")
    if not re.fullmatch(r"[0-9a-f]{32}", uid):
        raise ValueError("当前操作需要已绑定的用户身份。")
    root = Path(owner[1] if owner else os.environ["EIT_PROFILE_ROOT"]).resolve()
    if grant := credentials.browser_grant(uid):
        root = root / "web" / grant.device
    path = root / uid
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return path


def public_origin(url, domain):
    parsed = urlsplit(url)
    return parsed.scheme == "https" and parsed.netloc == domain


def edge_path():
    if explicit := os.getenv("EIT_BROWSER_EXECUTABLE"):
        return explicit
    bundled = Path(__file__).resolve().parents[3] / "tools/edge/msedge.exe"
    if os.name == "nt" and bundled.is_file():
        return str(bundled)
    for base in [os.getenv("ProgramFiles(x86)"), os.getenv("ProgramFiles"), "/opt/microsoft/msedge"]:
        if base:
            for suffix in ("Microsoft/Edge/Application/msedge.exe", "msedge"):
                executable = Path(base) / suffix
                if executable.is_file():
                    return str(executable)
    return None


@asynccontextmanager
async def browser_context(visible=False):
    shared = bound_browser.get()
    if shared is not None and not visible:
        before = set(shared.pages)
        try:
            yield shared
        finally:
            try:
                for page in list(shared.pages):
                    if page not in before:
                        await page.close()
            finally:
                guard = getattr(shared, "eit_guard", None)
                if guard:
                    await shared.unroute("**/*", guard)
                    shared.eit_guard = None
        return
    async with launch_browser(profile(), visible) as ctx:
        yield ctx


PROFILE_WAIT_SECONDS = 65


def handoff_path(path):
    return path.with_name(path.name + ".handoff")


async def acquire_profile(path):
    lock = FileLock(str(path.parent / (path.name + ".lock")))
    marker = handoff_path(path)
    loop = asyncio.get_running_loop()
    deadline = loop.time() + PROFILE_WAIT_SECONDS
    signal_at = 0
    while True:
        try:
            lock.acquire(timeout=0)
        except Timeout:
            now = loop.time()
            if now >= deadline:
                raise CampusError(
                    "browser_busy", "本账户的另一校园窗口仍在办理业务或等待校方验证，请在该窗口完成后重试。"
                ) from None
            if now >= signal_at:
                marker.touch()
                signal_at = now + 1
            await asyncio.sleep(min(0.25, deadline - now))
        else:
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                lock.release()
                raise
            return lock


@asynccontextmanager
async def launch_browser(path, visible=False):
    if credentials.browser_grant(path.name):
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(executable_path=edge_path(), headless=True,
                                               args=["--disable-sync", "--no-first-run"])
            try:
                ctx = await browser.new_context(service_workers="block", accept_downloads=False,
                                                locale="zh-CN", timezone_id="Asia/Shanghai")
                yield ctx
            finally:
                await browser.close()
        return
    lock = await acquire_profile(path)
    try:
        async with async_playwright() as pw:
            ctx = await pw.chromium.launch_persistent_context(
                str(path),
                executable_path=edge_path(),
                headless=not visible,
                service_workers="block",
                accept_downloads=False,
                locale="zh-CN",
                timezone_id="Asia/Shanghai",
                args=["--disable-sync", "--no-first-run", "--restore-last-session"],
            )
            try:
                yield ctx
            finally:
                await ctx.close()
    finally:
        lock.release()


async def guard_context(ctx, service, *, other_services=()):
    destination = urlsplit(entry(service)).netloc
    allowed = {destination, AUTH, *(urlsplit(entry(item)).netloc for item in other_services)}
    if service == "library":
        allowed.add("eitech.alma.exlibrisgroup.com.cn")
    if service == "learning":
        allowed.update(("i.chaoxing.com", "mooc1.chaoxing.com", "mooc2-ans.chaoxing.com"))

    async def restrict(route):
        req = route.request
        if req.is_navigation_request():
            url = urlsplit(req.url)
            if url.scheme != "https" or url.netloc not in allowed:
                try:
                    main_document = req.frame.parent_frame is None
                except BrowserError:
                    main_document = True  # New tabs may not have a Frame yet.
                if main_document:
                    await route.abort()
                    return
        await route.fallback()

    # A calendar can reopen its directory several times in one account session.
    # Keep a single navigation guard, so an earlier service cannot block the next one.
    previous = getattr(ctx, "eit_guard", None)
    await ctx.route("**/*", restrict)
    ctx.eit_guard = restrict
    if previous:
        await ctx.unroute("**/*", previous)
    return allowed - {AUTH}


async def fill_school_login(page, *, explain=False):
    def failed(code, message):
        if explain:
            raise CampusError(code, message)
        return False

    owner = bound_owner.get()
    delegated = owner and credentials.browser_grant(owner[0])
    if not delegated and (not (owner[2] if owner else os.getenv("EIT_LOCAL_VAULT") == "1") or os.name != "nt"):
        return failed("school_session", "学校登录会话已过期，请在本机完成校方登录。")
    url = urlsplit(page.url)
    if public_origin(page.url, AUTH) and url.path == "/authserver/login":
        form = page.locator("form#pwdFromId:visible")
        username = "input#username[name=username]:visible"
        password = "input#password[name=passwordText][type=password]:visible"
        button = form.locator("#login_submit:visible").filter(
            has_text=re.compile(r"登\s*录|log\s*in|sign\s*in", re.I)
        )
    elif public_origin(page.url, credentials.PRINT) and url.path.split(";", 1)[0] == "/app":
        form = page.locator("form:visible").filter(
            has=page.locator("input#inputPassword[name=inputPassword]")
        )
        username = "input#inputUsername[name=inputUsername]:visible"
        password = "input#inputPassword[name=inputPassword][type=password]:visible"
        button = form.locator("input[type=submit]:visible")
    else:
        return False
    lock_notice = await school_lock_notice(page, url.netloc)
    if lock_notice:
        return failed("school_account_frozen", lock_notice)
    challenge = page.locator(
        "input[name*=captcha i]:visible,input[name=dynamicCode]:visible,"
        "input[autocomplete=one-time-code]:visible,iframe[title*=captcha i]:visible,"
        "#captchaDiv:visible input:visible,.sliderCaptcha:visible,[id*=sliderCaptcha]:visible"
    )
    if await challenge.count():
        return failed("school_challenge", "校方要求额外验证，请打开对应的学校服务页面完成本次操作。"
                      if delegated else "校方要求额外验证，请在账户设置的「校方额外验证」完成一次验证。")
    if await form.count() != 1 or await button.count() != 1:
        return failed("login_layout", "学校认证页尚未显示已知的密码表单。")
    check = """(f,host) => {
        const matches = url => url.origin === 'https://' + host && (host === 'authserver.eitech.edu.cn'
            ? url.pathname === '/authserver/login' : /^\\/app(?:;jsessionid=[a-z0-9._-]+)?$/i.test(url.pathname));
        return f.isConnected && window===window.top && f.ownerDocument===document && matches(location) &&
            f.method.toLowerCase()==='post' && (!f.target || f.target==='_self') &&
            matches(new URL(f.action, location.href)) && !f.querySelector('[formaction],[formtarget],[formmethod]') &&
            [...f.querySelectorAll('[form]')].every(el => el.form === f);
    }"""
    handle = await form.element_handle()
    if not handle or not await handle.evaluate(check, url.netloc):
        return False
    submit = await button.element_handle()
    account_input = await handle.query_selector(username)
    password_input = await handle.query_selector(password)
    if not submit or not account_input or not password_input:
        return False
    try:
        saved = credentials.credential_for(profile().name, url.netloc)
    except Exception:
        return failed("device_vault", "校园登录已失效，请重新登录工作台。" if delegated
                      else "校园工具无法打开当前 Windows 账户的凭据管理器。")
    if not saved:
        return failed(
            "school_key_missing", "请重新登录工作台，并在登录时启用校园自动填充。" if delegated
            else "此账户尚未为该校方登录页启用本机钥匙，请在账户设置中启用校园自动填充。"
        )
    await account_input.fill(saved[0])
    if await challenge.count() or not await handle.evaluate(check, url.netloc):
        return False
    await password_input.fill(saved[1])
    del saved
    if await challenge.count() or not await handle.evaluate(check, url.netloc):
        await password_input.fill("")
        return False
    await submit.click(timeout=5000)
    try:
        if url.netloc == AUTH:
            await page.wait_for_url(
                lambda target: not public_origin(target, AUTH), wait_until="domcontentloaded", timeout=14000
            )
        else:
            await form.wait_for(state="hidden", timeout=7500)
    except BrowserTimeout:
        lock_notice = await school_lock_notice(page, url.netloc)
        if lock_notice:
            return failed("school_account_frozen", lock_notice)
        if await challenge.count():
            return failed(
                "school_challenge", "校方要求额外验证，请打开对应的学校服务页面完成本次操作。"
                if delegated else "学校登录后要求额外验证，请在账户设置的「校方额外验证」完成验证。"
            )
        if (
            await page.get_by_text(re.compile("密码有误|密码错误|密码不正确|用户名或密码不正确|账号已锁定"))
            .filter(visible=True)
            .count()
        ):
            return failed(
                "school_credentials_rejected", "学校未接受这组学号和密码。请核对学校账号。如果已在学校改密，请同步更新工作台密码。"
                if delegated else "校方未接受当前登录凭据，请在账户设置更新本机钥匙。"
            )
        return failed("school_login_incomplete", "已进入校方登录页，校方尚未返回已登录的服务页面。")
    return True


async def school_lock_notice(page, host):
    if host != AUTH or not public_origin(page.url, AUTH):
        return None
    path = profile() / "eit-cas-freeze-until"
    tz = timezone(timedelta(hours=8))
    now = datetime.now(tz)
    error = page.locator(
        "#showErrorTip:visible,#formErrorTip:visible,.authError:visible,[role=alert]:visible"
    )
    messages = " ".join(await error.all_inner_texts())
    if re.search("账号已冻结|账户已冻结|账号已锁定|账户已锁定", messages):
        stamp = re.search(
            r"(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日\s]+(\d{1,2}):(\d{2}):(\d{2})", messages
        )
        try:
            until = datetime(*(int(v) for v in stamp.groups()), tzinfo=tz) if stamp else None
        except ValueError:
            until = None
        if until and until > now:
            path.write_text(str(int(until.timestamp())), encoding="ascii")
            return f"学校已暂时冻结该账户，校方显示预计 {until:%m月%d日 %H:%M:%S} 解冻。已停止自动登录。"
        return "学校已暂时冻结该账户。校方解除冻结后才能继续登录。"
    if path.exists():
        try:
            until = datetime.fromtimestamp(int(path.read_text(encoding="ascii")), tz)
            if until > now:
                return f"学校此前已通知冻结该账户，预计 {until:%m月%d日 %H:%M:%S} 解冻。已暂停自动登录。"
        except (ValueError, OSError, OverflowError):
            pass
        path.unlink(missing_ok=True)
    return None


def remember_learning_course(item):
    if bound_owner.get() or os.getenv("EIT_CAMPUS_UID"):
        profile().joinpath("learning-verification-course.txt").write_text(item[:240], encoding="utf-8")


LEARNING_VERIFICATION = "学习通要求图形验证。请在本机打开学习通验证窗口，完成后继续原查询。"


def learning_verification_url(address):
    url = urlsplit(address)
    return (
        url.scheme == "https"
        and (url.hostname or "").endswith(".chaoxing.com")
        and "antispider" in url.path.casefold()
    )


def learning_challenge(page):
    return any(learning_verification_url(frame.url) for frame in page.frames)


def learning_verification_required(page):
    page.context.eit_learning_verification = page
    raise CampusError("learning_verification", LEARNING_VERIFICATION)


def require_learning_access(page):
    if learning_challenge(page):
        learning_verification_required(page)


async def check_learning_access(page, hosts):
    require_learning_access(page)
    for frame in await service_frames(page, hosts):
        if not (urlsplit(frame.url).hostname or "").endswith(".chaoxing.com"):
            continue
        prompt = frame.get_by_text(re.compile(r"操作异常.{0,12}验证码|请输入(?:图片中|图中)的验证码")).filter(
            visible=True
        )
        if await prompt.count() and await frame.locator("input:not([type=hidden]):visible").count():
            learning_verification_required(page)


async def resume_service(page, allowed, *, wait_idle=True):
    if wait_idle:
        try:
            await page.wait_for_load_state("networkidle", timeout=2500)
        except BrowserTimeout:
            pass
    if any(host.endswith(".chaoxing.com") for host in allowed):
        await check_learning_access(page,allowed)
    if public_origin(page.url, AUTH):
        # A CAS ticket exchange can pass through this origin without displaying a login form.
        try:
            await page.wait_for_function(
                """host => location.hostname!==host ||
               !!document.querySelector('form#pwdFromId #login_submit')?.getClientRects().length""",
                arg=AUTH,
                timeout=10000,
            )
        except BrowserTimeout:
            if public_origin(page.url, AUTH):
                raise CampusError(
                    "school_challenge", "校方身份认证仍在等待验证，请打开对应的学校服务页面完成本次操作。"
                ) from None
    if public_origin(page.url, AUTH) or (
        public_origin(page.url, credentials.PRINT)
        and await page.locator("input#inputPassword:visible").count()
    ):
        manual = getattr(page.context, "eit_verification", None)
        if manual and manual != page and not manual.is_closed() and public_origin(manual.url, AUTH):
            raise CampusError("verification_open", "请在已打开的校方验证窗口完成验证，然后继续查询。")
        host = urlsplit(page.url).netloc
        blocked = getattr(page.context, "eit_auth_blocks", {})
        clock = asyncio.get_running_loop().time
        until, problem = blocked.get(host, (0, None))
        if clock() < until:
            raise problem
        try:
            if not await fill_school_login(page, explain=True):
                raise CampusError("school_login_page", "学校登录表单或跳转已变化，未能安全进入该服务。")
        except CampusError as issue:
            if issue.code in {"school_challenge", "school_credentials_rejected", "school_login_incomplete"}:
                blocked[host] = (clock() + 300, CampusError(issue.code, str(issue)))
                page.context.eit_auth_blocks = blocked
            raise
    if not any(public_origin(page.url, host) for host in allowed):
        raise CampusError("unexpected_origin", "该入口已跳转至未经核实的其他站点。")


async def open_service(ctx, service, keyword="", *, guarded_hosts=None):
    allowed = await guard_context(ctx, service) if guarded_hosts is None else guarded_hosts
    page = await ctx.new_page()
    # Searcher waits for the authenticated portal's rendered content, including embedded documents.
    # A shell can keep loading resources after its main navigation has already succeeded.
    response = await page.goto(entry(service, keyword), wait_until="commit" if guarded_hosts is not None else "domcontentloaded",
                               timeout=25000)
    if response and response.status >= 400:
        raise CampusError(
            "school_http_error", f"学校入口返回 HTTP {response.status}。", response.status >= 500
        )
    await resume_service(page, allowed, wait_idle=guarded_hosts is None)
    return page, allowed


# Only rendered text from the official campus page crosses the tool boundary.
# Exclude form values, links with service tickets, account menus, and password pages.
READ_PAGE = r"""({hosts,selector,term,full,exclude,preview}) => {
    if (location.protocol!=='https:' || !hosts.includes(location.host)) return {login:true};
    const visible=e=>!!e.getClientRects().length && getComputedStyle(e).visibility!=='hidden';
    if ([...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code]')].some(visible)) return {login:true};
    const roots=[...document.querySelectorAll(selector)].filter(visible);
    const contentRoots=roots.length ? roots : [document.querySelector('main')||document.body].filter(Boolean);
    const headingSelector='.arti_title,.article-title,h1,[role=heading][aria-level="1"]';
    const heading=exclude && contentRoots.flatMap(root =>
        [...root.querySelectorAll(headingSelector)]).find(el=>visible(el) && !el.closest(exclude));
    const lines=[], seen=new Set();
    for(const root of contentRoots){
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
        let node;
        while((node=walker.nextNode())){
            const el=node.parentElement;
            if(!el || !visible(el) || (exclude && el.closest(exclude)) || el.closest('script,style,noscript,form,input,textarea,select,[contenteditable=true],[aria-hidden=true],.el-popper[aria-hidden=true]')) continue;
            const line=node.textContent.trim();
            if(!line || (!full && line.length>1600) || seen.has(line) || /ticket=|sessionid|Bearer\s|ST-\d+-|密码|验证码|个人账户|退出登录|^\p{Co}+$/iu.test(line)) continue;
            if(term && !line.toLowerCase().includes(term.toLowerCase())) continue;
            lines.push(line); seen.add(line);
            if(!full && lines.length>=180) break;
        }
    }
    const text=lines.join('\n');
    const result={title:document.title, heading:heading?.innerText?.trim() || '', text:full ? text : text.slice(0,10000)};
    if (preview && text) {
        for (const img of new Set(contentRoots.flatMap(root=>[...root.querySelectorAll('img')]))) {
            if (!visible(img) ||
                img.closest('header,nav,aside,footer,form,button,[role=navigation]') || (exclude && img.closest(exclude))) continue;
            try {
                const raw=img.dataset.original || img.dataset.src || img.currentSrc || img.getAttribute('src');
                if (!raw) continue;
                const src=new URL(raw, location.href);
                if (src.origin!==location.origin || /logo|icon|qr.?code|二维码|头像|公众号|banner/i.test(src.pathname+' '+img.alt)) continue;
                if (src.protocol !== 'https:' || src.username || src.password) continue;
                const label=img.closest('figure')?.querySelector('figcaption')?.textContent ||
                    img.parentElement?.previousElementSibling?.textContent || '';
                const poster=/海报|poster|flyer|活动单页/i.test([src.pathname,img.alt,img.title,label.length<=80 ? label : ''].join(' '));
                if (poster) {
                    result.preview=src.href;
                    break;
                }
                if (!result.preview && img.complete && img.naturalWidth>=90 && img.naturalHeight>=60) result.preview=src.href;
            } catch { /* Ignore an image that does not resolve to this source. */ }
        }
    }
    return result;
}"""


EXCHANGE_CARDS = """() => location.origin !== 'https://global.eitech.edu.cn' ? [] :
    Array.from(document.querySelectorAll('li.news > a'), a=>{
        const url=new URL(a.href,location.href);
        return {title:a.innerText.trim(),url:url.origin===location.origin ? url.origin+url.pathname : ''};
    }).filter(c=>c.title && c.url).slice(0,100)"""


def exchange_results(cards, keyword):
    items = [card for card in cards if keyword.casefold() in card["title"].casefold()]
    return {
        "source": entry("exchange"),
        "items": items,
        "text": "\n\n".join(card["title"] for card in items)[:12000],
    }


async def service_frames(page, hosts):
    frames = []
    for frame in page.frames:
        lineage = frame
        while lineage and any(public_origin(lineage.url, host) for host in hosts):
            lineage = lineage.parent_frame
        if lineage is not None:
            continue
        if frame != page.main_frame:
            try:
                if not await (await frame.frame_element()).is_visible():
                    continue
            except BrowserError:
                continue
        frames.append(frame)
    return frames


async def page_text(page, hosts, selector="main", keyword="", *, full=False, exclude="", preview=False):
    results, frame_headings = [], set()
    title = image = ""
    for frame in await service_frames(page, hosts):
        try:
            block = await frame.evaluate(
                READ_PAGE, {"hosts": sorted(hosts), "selector": selector, "term": keyword, "full": full,
                            "exclude": exclude, "preview": preview}
            )
        except BrowserError:
            if frame.is_detached():
                continue
            raise
        if block.get("login"):
            if frame == page.main_frame:
                raise CampusError("school_session", "校方页面仍显示登录表单。")
            continue
        if block.get("text"):
            results.append(block["text"])
            image = image or block.get("preview", "")
            if block.get("heading"):
                if frame == page.main_frame:
                    title = block["heading"]
                else:
                    frame_headings.add(block["heading"])
    text = "\n".join(dict.fromkeys(results))
    if not title and len(frame_headings) == 1:
        title = frame_headings.pop()
    return {"title": title or await page.title(), "text": text if full else text[:12000],
            **({"preview": image} if preview and image else {})}


async def open_named(page, target, hosts, *, wait_idle=True):
    initial_url = page.url
    expects_popup = await target.evaluate("e=>(e.closest('a')||e.querySelector('a'))?.target==='_blank'")
    popup = asyncio.get_running_loop().create_future()

    def opened(child):
        if not popup.done():
            popup.set_result(child)

    page.on("popup", opened)
    try:
        await target.click(timeout=5500)
        try:
            if not wait_idle and not expects_popup and page.url != initial_url and not popup.done():
                active = page
            else:
                active = await asyncio.wait_for(popup, 8 if expects_popup else 0.65)
        except TimeoutError:
            if expects_popup:
                raise CampusError("popup_missing", "学校栏目尚未打开对应的新标签页。", True) from None
            active = page
    finally:
        page.remove_listener("popup", opened)
    if active is not page:
        await active.wait_for_url(
            lambda url: url != "about:blank", wait_until="domcontentloaded", timeout=10000
        )
    await resume_service(active, hosts, wait_idle=wait_idle)
    return active


async def learning_courses(page, hosts):
    login = page.get_by_text("登录", exact=True).filter(visible=True)
    direct = page.get_by_text(re.compile("^(我的课程|课程列表)$")).filter(visible=True)
    account = page.locator("ul.el-menu--horizontal > li.el-submenu.nav_menu_item:only-child:visible")
    try:
        await login.or_(direct).or_(account).first.wait_for(timeout=6500)
    except BrowserTimeout:
        pass
    if await login.count() == 1 and not await direct.count():
        page = await open_named(page, login, hosts)
    if public_origin(page.url, "eitech.mh.chaoxing.com"):
        if await page.get_by_text(re.compile("^(我的课程|课程列表)$")).filter(visible=True).count():
            return page, None
        space = page.get_by_text("进入空间", exact=True).filter(visible=True)
        if not await space.count():
            account = page.locator(
                "ul.el-menu--horizontal > li.el-submenu.nav_menu_item:only-child:visible"
            )
            await account.first.wait_for(timeout=6500)
            await account.first.hover()
            try:
                await space.first.wait_for(timeout=800)
            except BrowserTimeout:
                await account.first.locator(".el-submenu__title").click()
        await space.first.wait_for(timeout=5500)
        href = await space.first.get_attribute("href") or ""
        if public_origin(href, "i.chaoxing.com"):
            page = await open_named(page, space.first, hosts)
        else:
            # The institutional menu's scripted link uses the legacy HTTP root.
            await page.goto("https://i.chaoxing.com/base", wait_until="domcontentloaded", timeout=15000)
            await resume_service(page, hosts)
    if not public_origin(page.url, "i.chaoxing.com"):
        raise CampusError("learning_space", "学习通尚未进入当前账号的教学空间。")
    await page.get_by_role("heading", name="课程", exact=True).click(timeout=6500)
    content = page.frame_locator("iframe#frame_content")
    mine = content.get_by_text("我学的课", exact=True)
    await mine.wait_for(timeout=11000)
    if not await mine.evaluate("e=>location.origin==='https://mooc2-ans.chaoxing.com'"):
        raise CampusError("learning_frame", "学习通课程列表的来源已变化。")
    if not await mine.evaluate("e=>e.classList.contains('current')"):
        await mine.click()
    titles = content.locator(".course-list .learnCourse .course-name:visible")
    empty = content.get_by_text(re.compile("^(暂无课程|暂无数据|还没有课程|没有课程)$")).filter(
        visible=True
    )
    await titles.or_(empty).first.wait_for(timeout=9000)
    if not public_origin(page.url, "i.chaoxing.com") or not await mine.evaluate(
        "e=>location.origin==='https://mooc2-ans.chaoxing.com' && e.classList.contains('current')"
    ):
        raise CampusError("learning_frame", "学习通尚未显示「我学的课」。")
    items = await titles.evaluate_all(
        "nodes=>location.origin==='https://mooc2-ans.chaoxing.com' ? nodes.map(n=>n.innerText.trim()).filter(Boolean) : []"
    )
    return page, {
        "section": "我学的课",
        "source": "https://i.chaoxing.com/base",
        "items": items,
        "text": "\n".join(items) or "我学的课中暂无课程。",
    }


async def read_page(service, keyword="", *, table_view=None):
    for section, (owner, labels) in SECTIONS.items():
        if owner == service and keyword.strip() in labels:
            return await read_section(section, table_view=table_view)
    async with browser_context() as ctx:
        page, hosts = await open_service(ctx, service, keyword)
        if service == "booking":
            finder = page.get_by_placeholder("搜索体育馆")
            if keyword and await finder.count():
                await finder.fill(keyword)
                await page.get_by_role("button", name="搜索", exact=True).click()
        selectors = {
            "exchange": "li.news > a",
            "booking": "button:has-text('查看详情')",
            "library": "prm-brief-result-container",
        }
        if service in selectors:
            try:
                await page.locator(selectors[service]).first.wait_for(timeout=6500)
            except Exception:
                pass
        else:
            try:
                await page.wait_for_load_state("networkidle", timeout=3500)
            except Exception:
                pass
        await resume_service(page, hosts)
        if service == "exchange":
            cards = await page.evaluate(EXCHANGE_CARDS)
            if not cards:
                raise CampusError("list_incomplete", "交换项目列表尚未加载。", True)
            return exchange_results(cards, keyword)
        scoped = {"library": "prm-brief-result-container", "booking": ".venueCard"}
        if (service == "booking" or (service == "library" and keyword)) and not await page.locator(
            scoped[service]
        ).filter(visible=True).count():
            empty = page.get_by_text(
                re.compile(
                    "没有找到|未找到|无检索结果|没有检索结果|暂无场馆|暂无数据|no results|no records", re.I
                )
            ).filter(visible=True)
            if await empty.count():
                out = {
                    "source": entry(service, keyword),
                    "status": "empty",
                    "text": "校方显示没有符合条件的结果。",
                }
                return await table_view(out, [page.main_frame]) if table_view else out
            raise CampusError("list_incomplete", "校方尚未显示查询结果或明确的无结果提示。", True)
        out = await page_text(
            page, hosts, scoped.get(service, "main"), "" if service in ("booking", "library") else keyword
        )
        out["source"] = entry(service, keyword)
        if service == "booking":
            out["venues"] = await page.locator(".venueCard:visible").evaluate_all(
                """cards => cards.map(card => {
                    const lines = card.innerText.split(/\\n/).map(s => s.trim()).filter(Boolean);
                    const name = card.querySelector('h2,h3,h4,.venueName,.venue-name')?.innerText.trim() || lines[0];
                    return {name, description: lines.filter(s => s !== name && s !== '立即预约').join(' ')};
                }).filter(card => card.name)"""
            )
        if not out.get("text"):
            out["status"] = "没有找到可读的匹配内容，请打开来源核对。"
        return await table_view(out, await service_frames(page, hosts)) if table_view else out


async def read_section(section, day="", term="", *, table_view=None, whole_week=False):
    service, labels = SECTIONS[section]
    if day and section != "schedule":
        raise CampusError("invalid_date", "只有课表栏目支持按日期读取。")
    if section == "grades" or term:
        # Only the calendar and the account holder's own bookings were ported; grades stay out of scope.
        raise CampusError("section_unsupported", "本次移植只包含课表与我的预约栏目，不读取成绩。")
    if section == "my_bookings":
        from .orders import my_bookings

        return await my_bookings()
    if section == "schedule":
        schedule.target_date(day)
    async with browser_context() as ctx:
        page, hosts = await open_service(ctx, service)
        if section == "schedule":
            traffic = schedule.CalendarRequests(page)
            for _ in range(2):
                if (
                    public_origin(page.url, "eis.eitech.edu.cn")
                    and urlsplit(page.url).fragment == "/schedule"
                ):
                    break
                await page.goto(schedule.URL, wait_until="domcontentloaded", timeout=18000)
                await resume_service(page, hosts)
            result = await schedule.read_calendar(page, day, traffic, whole_week=whole_week)
            return await table_view(result, [page.main_frame]) if table_view else result
        if service == "learning":
            page, result = await learning_courses(page, hosts)
            if result is not None:
                return result
        if await page.locator("input[type=password]:visible").count():
            raise ValueError("学校网站仍要求身份验证，请打开对应的学校服务页面确认登录状态。")
        deadline = asyncio.get_running_loop().time() + 8
        while True:
            for frame in await service_frames(page, hosts):
                for label in labels:
                    candidate = frame.get_by_text(label, exact=True).filter(visible=True).first
                    if not await candidate.count():
                        continue
                    active = await open_named(page, candidate, hosts)
                    result = await page_text(active, hosts)
                    if not result["text"]:
                        raise CampusError("section_empty", "已打开所选栏目，页面尚无可读取的正文。", True)
                    return {**result, "section": label, "source": entry(service)}
            if asyncio.get_running_loop().time() >= deadline:
                raise CampusError(
                    "section_missing",
                    f"已进入{SERVICES[service][0]}，当前页面没有显示「{labels[0]}」栏目。",
                )
            await asyncio.sleep(0.25)
