"""Map conversational sports names to the vocabulary used on the school calendar."""

import re

NAMES = {
    "匹克球": ("匹克球", "皮克球", "pickleball", "pickle ball"),
    "羽毛球": ("羽毛球", "badminton"), "乒乓球": ("乒乓球", "乒乓", "table tennis", "ping pong"),
    "篮球": ("篮球", "basketball"), "排球": ("排球", "volleyball"), "网球": ("网球", "tennis"),
    "足球": ("足球", "soccer", "football"), "游泳": ("游泳", "swimming"),
    **{name: (name,) for name in ("攀岩", "健身", "壁球", "田径", "棒球", "台球", "门球", "橄榄球", "保龄球", "体育馆", "运动场")},
}
CANONICAL = {alias: name for name, aliases in NAMES.items() for alias in aliases}
SPORT = re.compile("|".join(re.escape(alias) for alias in sorted(CANONICAL, key=len, reverse=True)), re.I)
PERSONAL_PLAN = re.compile(r"(?:想|要|打算|准备|一起|我们去|我去|我能|我可以).{0,8}(?:打|踢|游泳|健身|攀岩|锻炼|运动)|帮我.{0,10}(?:安排|找个|挑个|约|订)|没课|无课|有课|课表|上课|下课|考试|撞课|课余|空课|我.{0,4}有空")
CLASS_VETO = re.compile(r"(?:如果|要是|若)?(?:有课|撞课|有(?:考试|冲突)|课表.{0,3}冲突)(?:的话)?(?:那|就|则|请|先){0,2}(?:别|不要|不用|不必|不)(?:再|帮我|替我)?(?:预约|预订|约|订|定)(?:场|了)?(?=$|[，,。；;！!？?\s])")
SKIP_SCHEDULE = re.compile(r"(?:不用|不必|无需|不要|别)(?:再|帮我)?(?:查(?:看|询)?|看|读(?:取)?|核对|考虑|参考|管)(?:一下)?(?:我的?|本人(?:的)?)?(?:课程表|课表)")


def requires_free_time(text, previous=False):
    if re.search(r"(?:有课|撞课|时间冲突).{0,4}(?:也|照样|仍然)(?:要|帮我)?(?:预?[约订]|定)", text):
        return False
    return bool(previous or CLASS_VETO.search(text) or re.search(
        r"(?:没(?:有)?课|无课|不撞课|不冲突|没有冲突).{0,6}(?:才|再帮我)(?:能|可以|帮我)?(?:预?[约订]|定)|"
        r"只(?:在|选|要|约|订|找|挑).{0,8}(?:没(?:有)?课|无课|不撞课|不冲突)", text))


def sport_name(text):
    match = SPORT.search(text)
    if match:
        return CANONICAL[match[0].casefold()]
    other = re.search(r"(?:想打|去打|打个|打一下|有没有|想订)([\u4e00-\u9fff]{1,5}?球)(?:场|馆|的|\s|[，。！？?]|$)", text)
    return other[1] if other else ""


def selected_sports(text):
    selected = []
    for part in re.split(r"[,，。;；]|(?:而是|改查|改成|换成)", text):
        for match in SPORT.finditer(part):
            if re.search(r"(?:不是|不要|不想|不去|不打|不查|别查|放弃|不再|不)\s*(?:去|打|查)?$",part[:match.start()]) or re.match(r"(?:馆|场)?(?:算了|不去了|不要了)",part[match.end():]):
                continue
            sport = CANONICAL[match[0].casefold()]
            if sport not in selected:
                selected.append(sport)
    specific = [name for name in selected if name not in ("体育馆","运动场")]
    return specific or selected


def time_window(text):
    for pattern, span in (
        ("凌晨", ("00:00", "06:00")), (r"早上|清晨|上午|明早|早场|早(?=[零一二两三四五六七八九十\d]+点)", ("06:00", "12:00")),
        ("中午|午间", ("11:00", "14:00")), ("下午|午后", ("12:00", "18:00")),
        (r"晚上|傍晚|晚间|今晚|明晚|晚场|晚(?=[零一二两三四五六七八九十\d]+点)", ("18:00", "24:00")),
    ):
        if re.search(pattern, text):
            return span
    return "", ""
