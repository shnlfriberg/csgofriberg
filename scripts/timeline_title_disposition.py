"""Editorial decisions which can be made from the complete archived headline alone."""
import re
from html import unescape

MATCHUP_REASON = "标题仅列选手与对阵队伍，无比分、结果、具体操作或其他独立事件。"
_NAME = r"[\w.!@#$%+^*&?‘‘’'`´\[\]/-]+"
_MULTI = {"tow b", "gob b", "disco doplan", "el patron", "jony boy"}
_ACTION = re.compile(r"\b(?:last|final|winning|moment|moments|ace|clutch|clutches|kills?|frags?|record|round|rounds|stage|series|matchup|highlights?|map|playoffs?|in|at|on|best|thriller|battle|defeat|win|lose|group|qualification|opener)\b",re.I)


def bare_matchup(row,known):
    title=unescape(row["original_title"]).strip(" *")
    m=re.fullmatch(r"(Video:\s*)?(.+?)\s+vs\.?\s+(.+?)(?:\s+#\d+)?",title,re.I)
    if not m:
        return False
    video,players,opponent=m.groups()
    if not video and row.get("kind") not in {"video","highlights"}:
        return False
    named_team = opponent.casefold() in {"ace","eyes on u","diamonds no ace","e-frag.bg","e-frag.net","e-frag"}
    if (not named_team and _ACTION.search(opponent)) or not re.fullmatch(_NAME+r"(?: "+_NAME+r"){0,4}",opponent):
        return False
    for player in re.split(r"\s+(?:and|&)\s+",players,flags=re.I):
        name=player.casefold()
        if name not in _MULTI and not re.fullmatch(_NAME,player):
            return False
        if name in known["team"] and name not in known["player"] and name not in {"ave","savage","shouw","flash","xperience"}:
            return False
    return True


# Match the whole headline. A report of a result followed by a gallery or interview
# is still a report of that result. Invitations, an actual prize and event cancellations
# likewise have to survive editorial-format filtering.
_COVERAGE = [
    (r"(?:VODs? (?:from|for)|Video:.* venue tour|(?:Video: )?Counter-Quiz:|(?:Year|Season) in photos:|CS:GO Pro tips with|(?:[\w.-]+ )?Fans Come Here ft\.|HLTV Prospects (?:Season \d+:|spotlight:)).*", "回放、人物栏目或教学内容，标题未陈述独立赛事事实"),
    (r"(?:\d+|Five|Four|Six|Seven|Three|Ten) (?:key )?(?:storylines|stories|things|players) (?:of|from|to watch|we learned|heading into|to follow) [^;!?]+|What we learned (?:at|from) [^;!?]+", "赛前看点或赛后分析，标题没有列出具体事件"),
    (r"[^;!?]+ (?:[Dd]ay [\w-]+ |group [A-H] |[Ww]eek \d+ |qualifier |season |month )?recap(?: \(\d/\d\))?|(?:Transfer Recap|Recap|Mid-season recap): [^;!?]+|.+ in photographs|.+ (?:as it happened|as they happened)|[^:;!?]+: as it happened", "按比赛日或赛季整理的回顾，题名没有给出比赛结果"),
    (r"[^;!?]+ (?:preview|Preview): (?:the favorites|the favourites|current legends|the underdogs|['’]?legends['’]?|groups? [A-H](?: (?:and|&) [A-H])?|no slow starters allowed)(?: \(\d/\d\))?|(?:Video: )?Playoffs preview with [\w .’-]+", "赛前预测与分组导读，题名未给出实际结果"),
    (r"(?:More |Fresh |Final |Opening |First |New |Latest )?(?:photos|photographs|shots) (?:from|of) [^:;!?]+|(?:[\w\s'-]+ )?(?:day [\w]+|first day|second day) (?:photos|photographs)(?: from [^;!?]+)?|[^;!?]+ (?:after.?movie|promotional video|trailer|teaser)(?: released)?", "赛事图片或宣传片，标题未记载具体竞技事件"),
    (r"[^:;!?]+ (?:contest winners?|giveaway winners?|jersey giveaway|skin giveaway|giveaway|Dreamteam (?:prizes|winners))(?: (?:announced|selected|for .+|from .+))?|Win [^;!?]+ (?:with|from) [\w.-]+|\d+% off [^;!?]+", "促销、竞猜或奖品发放，没有可排序的竞技事件"),
    (r"[^;!?]*Fantasy games? (?:is |are )?(?:set to (?:start|go live)|(?:now )?(?:live|open to play|available)|about to start|goes live)(?: (?:for|with|on) [^;!?]+)?|\$[\d,]+ Fantasy [^;!?]+ season (?:begins|comes to an end|continues)[^;!?]*", "Fantasy 竞猜游戏的常规开赛、结算或活动说明"),
    (r"(?:HLTV(?:\.org)? live from|Live (?:updates|coverage) from) [^:;!?]+", "现场报道入口，仅标明赛事、地点或比赛日"),
    (r"[^:;!?]+(?: live updates(?: day \d+| and highlights)?| as it happened(?: in live updates)?| coverage (?:hub|overview)|: Day [\w-]+ as it happened)", "直播更新或报道索引，标题未给出单项赛果"),
    (r"(?:more|first day|first|the best|best|opening|final|new|last) photos (?:from|of|at) [^:;!?]+|photos (?:of|from) [^:;!?]+", "照片集，标题只标注拍摄地点或赛事"),
    (r"(?:The best |Best |Top \d+ )?highlights (?:from|of) [^:;!?]+|Video: (?:Top \d+ (?:plays|players|highlights)(?: of [^:;!?]+)?|[\w\s.:#&’'-]+ (?:highlights|through the lens))", "高光或榜单视频，标题未指出单个获奖者或具体回合"),
    (r"[^:;!?]+(?: (?:statistical |playoffs? |group stage )?preview(?: in numbers)?|: Group [A-H] preview| playoff predictions| power rankings| viewers?['’]s? guide| viewer guide)", "观赛指南、预测或赛前分析，未交代事件结果"),
    (r"(?:Short news|News in brief|Quick news):? (?:Week|weekend) [\d/-]+", "周报索引，标题未列出其中的事件"),
    (r"[^:;!?]+ (?:teams, format, schedule, (?:talent, prizes|prizes, talent|talent|prizes), fantasy|teams, format, schedule, talent)", "赛事资料导航，标题只列目录"),
    (r"(?:Video: )?(?:[^:;!?]+: )?(?:Top players(?: - Part \d+)?|[\w' -]+ (?:players|teams) to watch(?: out for)?|Top \d+ players of \d{4}: Introduction)", "榜单导读或看点，未列明确获选者"),
    (r"(?:Bet real money with HLTV\.org|Play Dreamteam for [^:;!?]+|(?:build|pick) your Fantasy team for [^:;!?]+)", "竞猜或游戏推广"),
    (r"(?:[\w\s.,$:#&’'-]+ )?Fantasy (?:games? )?(?:about to start|(?:set to )?go live|go(?:es)? live|now open(?: to play)?|live|available|opens?|kicks? off)(?: (?:for|with|at|in|on) [^:;!?]+)?|Fantasy: [^:;!?]+ game live", "常规 Fantasy 游戏开放或推广，标题未给出电竞比赛事件"),
    (r"(?:\[POD\]Cast|\[POD\]cast|(?:\[VOD\] )?HLTV Confirmed|The Hype|The show|VOD for The Hype) (?:episode |Ep\.? |#)?\d+[^;!?]*|(?:\[VOD\] )?HLTV Confirmed with [\w .'-]+|.+? (?:guest stars|guests|joins|to appear|returns) on HLTV Confirmed(?: [^:;!?]+)?", "固定栏目预告或回放，标题仅说明期数、嘉宾或议题"),
    (r"(?:What did we learn (?:from|in) .+|What (?:is|has gone) wrong (?:with|for) .+|Who (?:will|can|should) .+|Should .+|Could .+|Can .+|Which (?:team|player|teams|players) .+|Is it time (?:to|for) .+)\?", "提问或推演，标题没有断言独立事件"),
]
_COVERAGE=[(re.compile(p,re.I),reason) for p,reason in _COVERAGE]
_COMPOUND = re.compile(r"\b(?:after (?:winning|securing|clinching)|achieve[sd]?|signed|qualif(?:ied|ies)|becomes? (?:first|the first)|eliminat(?:es?|ed)|breaks? .{0,18}record|crown(?:ed)?|beat(?:s)? [A-Z]|retire(?:s|d)?|win(?:s)? (?:the|a)|withdraw(?:s)?|sets? .{0,12}record)\b")


def format_only(row):
    title=unescape(row["original_title"]).strip(" *")
    if _COMPOUND.search(title) or ";" in title or row.get("body_evidence"):
        return None
    return next((reason for p,reason in _COVERAGE if p.fullmatch(title)),None)
