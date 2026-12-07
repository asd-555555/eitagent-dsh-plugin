"""Keep one private campus browser per account on the machine that performs the work."""

import asyncio
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from . import browser, queries
from .errors import CampusError


class SchoolSession:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.launch = self.context = self.idle_timer = None
        self.closed = True
        self.visible = False
        self.users = 0


_sessions = {}
IDLE_SECONDS = 1800
HANDOFF_POLL_SECONDS = 1


def watch_idle(loop, path, session):
    deadline = loop.time() + IDLE_SECONDS

    def check():
        if session.users or _sessions.get((loop, path)) is not session:
            return
        remaining = deadline - loop.time()
        if session.closed or remaining <= 0 or (not session.visible and browser.handoff_path(path).exists()):
            loop.create_task(release(path))
        else:
            delay = remaining if session.visible else min(remaining, HANDOFF_POLL_SECONDS)
            session.idle_timer = loop.call_later(delay, check)

    check()


async def release(path=None):
    loop = asyncio.get_running_loop()
    for key, session in list(_sessions.items()):
        if key[0] != loop or (path is not None and key[1] != path):
            continue
        async with session.lock:
            if _sessions.get(key) is not session or session.users:
                continue
            _sessions.pop(key)
            if session.idle_timer:
                session.idle_timer.cancel()
            if session.launch:
                await session.launch.__aexit__(None, None, None)


@asynccontextmanager
async def for_account(uid, root, local_vault, *, visible=False):
    binding = browser.bound_owner.set((uid, root, local_vault))
    try:
        path = browser.profile()
        loop = asyncio.get_running_loop()
        key = (loop, path)
        session = _sessions.setdefault(key, SchoolSession())
        if not session.users and not session.closed and not session.visible and browser.handoff_path(path).exists():
            # Consecutive requests on one connector must give a waiting connector time to acquire the profile.
            await release(path)
            await asyncio.sleep(0.35)
            session = _sessions.setdefault(key, SchoolSession())
        session.users += 1
        if session.idle_timer:
            session.idle_timer.cancel()
        try:
            async with session.lock:
                if session.closed or (visible and not session.visible):
                    if session.launch:
                        await session.launch.__aexit__(None, None, None)
                        session.context = session.launch = None
                    launch = browser.launch_browser(path, visible=visible)
                    session.context = await launch.__aenter__()
                    session.launch = launch
                    session.closed = False
                    session.visible = visible
                    def closed(_):
                        session.closed = True
                        if not session.users and _sessions.get(key) is session:
                            loop.create_task(release(path))

                    session.context.on("close", closed)
                binding_browser = browser.bound_browser.set(session.context)
                try:
                    yield
                finally:
                    browser.bound_browser.reset(binding_browser)
        finally:
            session.users -= 1
            if not session.users:
                watch_idle(loop, path, session)
    finally:
        browser.bound_owner.reset(binding)


async def verification_window(uid, root, service="courses"):
    async with for_account(uid, root, True, visible=True):
        ctx = browser.bound_browser.get()
        if service == "learning":
            page = getattr(ctx, "eit_learning_verification", None)
            if page and not page.is_closed() and not browser.learning_challenge(page):
                # A completed challenge may have navigated this tab to the old course.
                hosts = {
                    urlsplit(f.url).netloc
                    for f in page.frames
                    if (urlsplit(f.url).hostname or "").endswith(".chaoxing.com")
                }
                try:
                    await browser.check_learning_access(page, hosts)
                except CampusError as error:
                    if error.code != "learning_verification":
                        raise
                else:
                    page = None
            if not page or page.is_closed():
                page = next(
                    (p for p in reversed(ctx.pages) if not p.is_closed() and browser.learning_challenge(p)),
                    None,
                )
            if not page:
                marker = browser.profile() / "learning-verification-course.txt"
                try:
                    page, hosts = await browser.open_service(ctx, "learning")
                    page, _ = await browser.learning_courses(page, hosts)
                    if marker.is_file():
                        target = page.frame_locator("iframe#frame_content").locator(
                            ".learnCourse .course-name:visible"
                        )
                        try:
                            dest = await queries.linked_target(
                                target, "learning", marker.read_text(encoding="utf-8")
                            )
                        except CampusError as error:
                            if error.code != "item_ambiguous":
                                raise
                        else:
                            page = await browser.open_named(page, dest, hosts)
                except CampusError as error:
                    if error.code != "learning_verification":
                        raise
                    page = getattr(ctx, "eit_learning_verification", None)
            if page:
                await page.bring_to_front()
                return
            raise CampusError("learning_window", "学习通验证窗口已关闭，请重新打开。")
        page = getattr(ctx, "eit_verification", None)
        if not page or page.is_closed():
            page = await ctx.new_page()
            ctx.eit_verification = page
            ctx.eit_auth_blocks = {}
            await page.goto(browser.entry("courses"), wait_until="domcontentloaded", timeout=25000)
        await page.bring_to_front()
