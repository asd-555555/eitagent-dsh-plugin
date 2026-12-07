"""Open the official school login/booking page for the local account holder.

Run manually in a real terminal. Passwords and verification codes are entered only
into the school's own visible browser page; this script never reads those fields.
No booking is selected or submitted.
"""

from __future__ import annotations

import asyncio

from eit_campus.backends.local import DEFAULT_UID, default_profile_root
from eit_campus.campus import booking, browser
from eit_campus.campus.catalog import entry


async def run() -> int:
    # Deliberately bypass resume_service/fill_school_login: this explicit helper
    # never reads the OS vault and never fills a password. The account holder
    # interacts only with the official visible page.
    profile = default_profile_root() / DEFAULT_UID
    profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    async with browser.launch_browser(profile, visible=True) as context:
        await browser.guard_context(context, "booking")
        page = await context.new_page()
        await page.goto(entry("booking"), wait_until="domcontentloaded", timeout=25000)
        print("已打开学校官方场馆页面。请仅在地址栏显示学校官方域名的页面中登录。")
        print("不要向终端、DSH 对话或日志输入密码/验证码。完成后回到这里按 Enter。")
        await asyncio.to_thread(input, "")
        if not browser.public_origin(page.url, booking.HOST):
            print("尚未回到学校场馆页面；请重新运行并在官方页面完成登录。")
            return 1
        print("学校场馆页面已恢复。会话保存在本机被 Git 排除的浏览器 profile 中。")
        print("未选择场地，未生成预约，未点击提交。")
        return 0


def main() -> None:
    raise SystemExit(asyncio.run(run()))


if __name__ == "__main__":
    main()
