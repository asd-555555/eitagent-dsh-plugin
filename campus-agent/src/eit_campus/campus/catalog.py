from urllib.parse import urlencode

PRINT_JOBS_URL = "https://papercut.eitech.edu.cn/app?service=page/UserWebPrint"
PRINT_CONFIRM_SECONDS = 180

SERVICES = {
    "courses": (
        "教务系统",
        "课程目录、个人课表、考试与成绩",
        "https://eis.eitech.edu.cn/home/#/home",
        "book-open",
    ),
    "booking": (
        "场馆预约",
        "查询场馆、选择时段与准备预约",
        "https://booking.eitech.edu.cn/sbms/web/venue/space/index",
        "calendar",
    ),
    "library": (
        "图书馆藏",
        "按书名、作者或主题检索馆藏",
        "https://eitech.primo.exlibrisgroup.com.cn/discovery/search?vid=86EIT_INST:EITECH&lang=zh",
        "library",
    ),
    "exchange": (
        "本科生交换",
        "浏览交换院校、目的地与项目类型",
        "https://global.eitech.edu.cn/bksjh/list.htm",
        "globe",
    ),
    "student": (
        "学工平台",
        "访问学生事务与个人办事入口",
        "https://sa.eitech.edu.cn/xsfw/sys/xggzptapp/*default/index.do",
        "briefcase",
    ),
    "learning": ("超星学习通", "课程学习与学习空间", "https://eitech.mh.chaoxing.com/", "layers"),
    "print": (
        "校园打印",
        "打开 PaperCut 个人打印服务",
        "https://papercut.eitech.edu.cn/app?service=page/Home",
        "printer",
    ),
}

# Read-only navigation labels. Each key names a specific screen, in its own service.
SECTIONS = {
    "schedule": ("courses", ("我的课表", "个人课表", "学生课表", "课表", "日程安排")),
    "exams": ("courses", ("考试信息", "考试安排", "我的考试")),
    "grades": ("courses", ("成绩查询", "我的成绩")),
    "course_list": ("learning", ("我的课程", "课程列表", "我学的课")),
    "student_services": ("student", ("办事大厅", "服务大厅", "学生服务", "应用")),
    "my_bookings": ("booking", ("我的预约",)),
    "print_history": ("print", ("近期打印任务", "最近打印任务", "Recent Print Jobs")),
}


CONFIRM_TOOLS = {
    "booking": "confirm_booking",
    "booking_cancel": "confirm_booking_cancellation",
    "application": "confirm_campus_application",
    "application_withdraw": "confirm_campus_withdrawal",
    "print_job": "confirm_print_job",
    "enrollment": "confirm_campus_enrollment",
    "student_favorite": "confirm_student_favorite",
}
ACTION_LABELS = {
    "booking": "场馆预约",
    "booking_cancel": "取消预约",
    "application": "教务申请",
    "application_withdraw": "撤回申请",
    "print_job": "校园打印",
    "enrollment": "选课与报名",
    "student_favorite": "学工应用收藏",
}
PREPARE_OPERATIONS = {
    "prepare_booking": "booking",
    "prepare_booking_cancellation": "booking_cancel",
    "campus_prepare_application": "application",
    "campus_prepare_withdrawal": "application_withdraw",
    "campus_prepare_print": "print_job",
    "campus_prepare_enrollment": "enrollment",
    "campus_prepare_student_favorite": "student_favorite",
}


_PRIVATE_TOOLS = {
    "eit_search_private_pages", "campus_service_pages", "campus_open_page", "campus_resource_files",
    "campus_print_printers", "venue_slots", "campus_venue_availability", "campus_study_spaces", "campus_section",
    *PREPARE_OPERATIONS, *CONFIRM_TOOLS.values(),
}


def public_catalogue_read(name, args):
    if args.get("service") != "library":
        return False
    if name == "campus_read":
        return bool(str(args.get("keyword", "")).strip())
    return (name == "campus_open_page" and args.get("page") == "馆藏检索" and bool(str(args.get("query", "")).strip())
            and not any(args.get(k) for k in ("tab", "read_control", "expand", "row_offset", "overview")))


def requires_campus_login(name, args):
    if public_catalogue_read(name, args):
        return False
    return name in _PRIVATE_TOOLS or (name == "campus_read" and args.get("service") not in ("exchange", "library"))


def catalog():
    return [dict(id=k, name=v[0], detail=v[1], url=v[2], icon=v[3]) for k, v in SERVICES.items()]


def entry(service, keyword=""):
    if service == "study_spaces":
        return "https://libroombooking.eitech.edu.cn/login"
    if service == "staff":
        return "https://ehall.eitech.edu.cn/login"
    if service == "library" and keyword:
        params = {
            "query": "any,contains," + keyword,
            "tab": "Everything",
            "search_scope": "MyInst_and_CI",
            "vid": "86EIT_INST:EITECH",
            "lang": "zh",
            "offset": 0,
        }
        return SERVICES[service][2].split("?")[0] + "?" + urlencode(params)
    return SERVICES[service][2]
