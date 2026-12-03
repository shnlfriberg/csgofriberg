"""Person and club actions that can be read directly from a dated HLTV headline."""
import html
import re

ROSTER = "转会与阵容"
COACH = "教练与指挥"
LOAN = "租借与召回"
TRIAL = "试训与考察"
SUB = "临时参赛与替补"
DEAL = "合同与自由身"
RETIRE = "退役与复出"
ORG = "俱乐部与阵容"
ROLES = {"coach":"教练", "head coach":"主教练", "assistant coach":"助理教练", "performance coach":"表现教练",
         "strategic coach":"战术教练", "analyst":"分析师", "interim coach":"临时教练", "interim head coach":"临时主教练",
         "head analyst":"首席分析师", "team manager":"领队", "manager and coach":"领队兼教练",
         "igl":"场上指挥", "in-game leader":"场上指挥"}
GROUPS = {x: f"(?P<{x}>.+?)" for x in ("n", "other", "team", "club", "event")}
GROUPS["role"] = "(?P<role>" + "|".join(sorted(ROLES, key=len, reverse=True)) + ")"
GROUPS["term"] = r"(?: until (?P<term>20\d\d))?"
RULES = []


def register(topic, *patterns):
    for pattern, chinese in patterns:
        RULES.append((topic, re.compile(pattern.format(**GROUPS), re.I), chinese))


# Keep the two sides of a loan, its term and the distinction between a trial and signing.
register(LOAN,
    (r"{team} (?:signs?|adds?|secures?|acquires?|brings? in) {n} on loan from {club}", "{team} 从 {club} 租借 {n}"),
    (r"{team} loans? {n} (?:out )?to {club}", "{team} 将 {n} 租借给 {club}"),
    (r"{team} loans? {n} from {club}", "{team} 从 {club} 租借 {n}"),
    (r"{team} recalls? {n} from {club} loan", "{team} 从 {club} 召回外租的 {n}"),
    (r"{team} (?:signs?|adds?|secures?|acquires?|brings? in) {n} on (?:a )?short-term loan", "{team} 短期租借 {n}"),
    (r"{team} (?:signs?|adds?|secures?|acquires?|brings? in) {n} on (?:a )?loan", "{team} 以租借形式引进 {n}"),
    (r"{n} (?:joins?|signs? (?:for|with)) {team} on loan", "{n} 以租借形式加盟 {team}"),
    (r"{n} rejoins? {team} on loan", "{n} 以租借形式回归 {team}"),
    (r"{n} goes on loan to {team}", "{n} 以租借形式加盟 {team}"),
    (r"{team} makes? {n}'s loan permanent", "{team} 正式签下此前租借效力的 {n}"),
    (r"{n}'s loan to {team} (?:ends|expires)", "{n} 在 {team} 的租借期结束"))
register(TRIAL,
    (r"{team} (?:adds?|signs?|brings? in) {n} on (?:a )?trial", "{team} 安排 {n} 试训"),
    (r"{n} joins? {team} on (?:a )?trial", "{n} 加入 {team} 试训"),
    (r"{team} trials? {n}", "{team} 对 {n} 进行试训"),
    (r"{n} to (?:trial|go on trial) (?:for|with|at) {team}", "{n} 将参加 {team} 的试训"))
# Announcements are phrased prospectively; they do not prove the player took the field.
register(SUB,
    (r"{n} to (?:stand[ -]in|sub(?:stitute)?) for {other} (?:at|in|during) {event}", "{n} 将在 {event} 临时替补 {other}"),
    (r"{n} to (?:stand[ -]in|sub(?:stitute)?) for {team} (?:at|in|during) {event}", "{n} 将在 {event} 为 {team} 临时出战"),
    (r"{n} to (?:stand[ -]in|sub(?:stitute)?) for {team}", "{n} 将为 {team} 临时出战"),
    (r"{n} (?:joins?|signs? (?:for|with)) {team} as (?:a )?stand-in", "{n} 以临时替补身份加入 {team}"),
    (r"{n} to join {team} as (?:a )?stand-in", "{n} 将以临时替补身份加入 {team}"),
    (r"{team} (?:confirms?|adds?|names?|signs?) {n} as (?:a )?stand-in for {event}", "{team} 公布 {event} 的临时替补 {n}"),
    (r"{team} (?:confirms?|adds?|names?|signs?) {n} as (?:a )?stand-in", "{team} 公布临时替补 {n}"),
    (r"{n} to continue stand-in stint with {team}", "{n} 将继续为 {team} 担任临时替补"),
    (r"{n}'s stand-in stint with {team} (?:concludes|ends)", "{n} 在 {team} 的临时替补任期结束"))
register(COACH,
    (r"{n} joins? {team} as (?:new |a |an )?{role}", "{n} 加入 {team} 担任{role}"),
    (r"{n} (?:rejoins?|returns? to) {team} as (?:new |a |an )?{role}", "{n} 回归 {team} 担任{role}"),
    (r"{team} (?:adds?|signs?|names?|appoints?|announc(?:e|es)|confirms?|installs?) {n} (?:as )?(?:new |a |an )?{role}", "{team} 任命 {n} 担任{role}"),
    (r"{n} takes? over as {team} {role}", "{n} 接任 {team} 的{role}"),
    (r"{n} (?:named|appointed) (?:new )?{team} {role}", "{n} 获任 {team} 的{role}"),
    (r"{n} (?:steps?|stands?) down as {team} {role}", "{n} 卸任 {team} 的{role}"),
    (r"{n} leaves? {team} {role} position", "{n} 卸任 {team} 的{role}"),
    (r"{team} (?:parts? ways with|releases?) {role} {n}", "{team} 与{role} {n} 结束合作"))
register(ROSTER,
    (r"{team} signs? {n} from {club}", "{team} 从 {club} 签下 {n}"),
    (r"{n} joins? {team} from {club}", "{n} 从 {club} 加盟 {team}"),
    (r"{n} (?:returns?|moves? back) to {team}'s (?:active|starting) (?:line-?up|roster|five)", "{n} 回到 {team} 的参赛阵容"),
    (r"{n} to join {team}", "{n} 将加盟 {team}"),
    (r"{n} to leave {team}", "{n} 将离开 {team}"),
    (r"{team} (?:announce|announces|reveal|reveals|unveil|unveils) (?:a )?(?:new )?(?:roster|line-?up) (?:featuring|with) {n}", "{team} 公布阵容，成员包括 {n}"),
    (r"{n} replaces? {other} (?:in|on) {team}", "{n} 在 {team} 阵中接替 {other}"),
    (r"{team} replaces? {other} with {n}", "{team} 以 {n} 接替 {other}"),
    (r"{team} (?:puts?|places?|moves?) {n} on (?:the )?transfer list", "{team} 将 {n} 挂牌转会"),
    (r"{team} transfer[ -]lists? {n}", "{team} 将 {n} 挂牌转会"),
    (r"{team} moves? {n} to (?:the |their )?inactive roster", "{team} 将 {n} 移入非活跃阵容"),
    (r"{team} makes? {n} inactive", "{team} 将 {n} 移入非活跃阵容"),
    (r"{team} (?:promotes?|calls? up) {n} from (?:the |its |their )?academy", "{team} 从青训队提拔 {n}"),
    (r"{team} (?:promotes?|calls? up) {n} to (?:the )?(?:main|first) (?:team|roster)", "{team} 将 {n} 提拔至一线队"))
register(DEAL,
    (r"{n} (?:renews?|extends?) (?:his |her )?contract with {team}{term}", "{n} 与 {team} 续约{term}"),
    (r"{n} (?:signs?|pens?) (?:a )?new contract with {team}{term}", "{n} 与 {team} 签订新合同{term}"),
    (r"{n} (?:signs?|pens?) (?:a )?contract extension with {team}{term}", "{n} 与 {team} 续约{term}"),
    (r"{n} (?:renews?|extends?) {team} contract{term}", "{n} 与 {team} 续约{term}"),
    (r"{n}'s contract with {team} (?:ends|expires)", "{n} 与 {team} 的合同到期"),
    (r"{n} becomes? (?:a )?free agent", "{n} 成为自由选手"))
register(RETIRE,
    (r"{n} retires? from coaching", "{n} 宣布结束执教生涯"),
    (r"{n} (?:retires? from|announces? (?:his |her )?retirement from) (?:professional |competitive )?(?:competition|play|playing)", "{n} 宣布退役"),
    (r"{n} (?:retires? from|announces? (?:his |her )?retirement from) (?:professional |competitive )?(?P<game>Counter-Strike|CS:?GO|CS2|CS 1\.6)", "{n} 宣布结束 {game} 赛场生涯"),
    (r"{n} (?:retires?|announces? (?:his |her )?retirement)", "{n} 宣布退役"),
    (r"{n} (?:comes?|steps?) out of retirement", "{n} 宣布退役后复出"))
register(ORG,
    (r"{team} (?:disbands?|announc(?:e|es) disbandment)", "{team} 阵容解散"),
    (r"{team} disbands? (?:its |their )?(?:CS:?GO |CS2 |Counter-Strike )?(?:team|roster|line-?up)", "{team} 解散原有阵容"),
    (r"{team} (?:drops?|releases?) (?:its |their )?(?:CS:?GO |CS2 |Counter-Strike )?(?:team|roster|line-?up)", "{team} 与原有阵容结束合作"),
    (r"{team} (?:unveils?|announc(?:e|es)|reveals?) (?:its |their )?(?:new )?academy (?:team|roster|line-?up)", "{team} 公布青训阵容"),
    (r"{team} signs? (?:the )?{club} (?:roster|lineup|line-up)", "{team} 签下 {club} 的阵容"))
register(ROSTER,
    (r"{team} (?:confirms?|announc(?:e|es)) {n} signing", "{team} 确认签下 {n}"),
    (r"{team} completes? (?:its |their )?roster with {n} signing", "{team} 签下 {n}，补齐阵容"),
    (r"{team} (?:confirms?|announc(?:e|es)) {n} benching", "{team} 确认将 {n} 调入替补席"),
    (r"{n} benched by {team}", "{n} 被 {team} 调入替补席"),
    (r"{n} transfer-listed by {team}", "{n} 被 {team} 挂牌转会"),
    (r"{team} remove[s]? {n} from (?:the |its |their )?(?:active )?(?:roster|line-?up)", "{team} 将 {n} 移出阵容"),
    (r"{team} sign[s]? {n} (?:permanently|on permanent deal)", "{team} 正式签下 {n}"),
    (r"{team} (?:signs?|recruits?) {n}", "{team} 签下 {n}"),
    (r"{team} (?:adds?|picks? up|brings? in) {n}", "{team} 引入 {n}"),
    (r"{team} brings? back {n}", "{team} 迎回 {n}"),
    (r"{team} re-signs? {n}", "{team} 再次签下 {n}"),
    (r"{team} (?:benches|bench) {n}", "{team} 将 {n} 调入替补席"),
    (r"{team} (?:parts? ways with|releases?) {n}", "{team} 与 {n} 分道扬镳"),
    (r"{n} (?:joins?|signs? (?:with|for)) {team}", "{n} 加盟 {team}"),
    (r"{n} (?:rejoins?|returns? to) {team}", "{n} 回归 {team}"),
    (r"{n} (?:leaves?|left|departs?(?: from)?) {team}", "{n} 离开 {team}"),
    (r"{n} (?:steps?|stands?) down from {team}", "{n} 卸下在 {team} 的职务"))

# Additional announcement formats. Keep the event or destination whenever the headline states one.
register(LOAN,
    (r"{team} (?:adds?|signs?) {n} from {club} on loan", "{team} 从 {club} 租借 {n}"),
    (r"{team} (?:adds?|signs?) {n} on loan to replace {other}", "{team} 租借 {n} 接替 {other}"),
    (r"{n} joins? {team} on (?P<duration>one|two|three|six)-month loan", "{n} 以{duration}个月的租期加盟 {team}"),
    (r"{n} joins? {team} on loan for {event}", "{n} 以租借形式加盟 {team}，备战 {event}"))
register(TRIAL,
    (r"{team} annou(?:nce|nces) {n} trial", "{team} 公布 {n} 的试训安排"),
    (r"{team} ends? {n} trial", "{team} 结束对 {n} 的试训"),
    (r"{n} joins? {team} on (?P<duration>one|two|three|six)-month trial", "{n} 加入 {team} 进行为期{duration}个月的试训"),
    (r"{team} signs? {n} after (?:a )?successful trial(?: period)?", "{n} 通过试训后与 {team} 签约"),
    (r"{n} joins? {team} following (?:a )?successful trial", "{n} 通过试训后加盟 {team}"))
register(SUB,
    (r"{team} confirms? {n} will stand[ -]in for {other} at {event}", "{team} 确认将由 {n} 在 {event} 临时替补 {other}"),
    (r"{team} confirms? {n} as {event} stand-in", "{team} 公布 {event} 的临时替补 {n}"),
    (r"{team} to start {event} with {n} as stand-in", "{team} 将由 {n} 担任 {event} 开赛阶段的临时替补"))
register(COACH,
    (r"{n} (?:steps?|stands?) down as {team}(?:'s|') {role}", "{n} 卸任 {team} 的{role}"),
    (r"{n} (?:re-joins?|signs? with) {team} as {role}", "{n} 加入 {team} 担任{role}"),
    (r"{n} replaces? {other} as {team}(?:'s|')? {role}", "{n} 接替 {other} 担任 {team} 的{role}"))
register(DEAL,
    (r"{n} (?:pens?|signs?) (?:a )?new {team} contract{term}", "{n} 与 {team} 签订新合同{term}"))
register(RETIRE,
    (r"{n} (?:announces?|confirms?) return to competition", "{n} 宣布重返赛场"),
    (r"{n} retires? and transitions? to coaching", "{n} 宣布结束选手生涯并转型教练"),
    (r"{n} retires?, turns? to coaching", "{n} 宣布结束选手生涯并转型教练"),
    (r"{n} to retire after {event}", "{n} 公布在 {event} 后退役的计划"))
register(ORG,
    (r"{team} parts? ways with (?:the |their )?(?:CS:GO |CS2 |Counter-Strike )?(?:team|roster|squad)", "{team} 与原有阵容结束合作"),
    (r"{team} signs? (?:a )?(?:women's|female) (?:roster|team)", "{team} 签下女子阵容"),
    (r"{team} bench(?:es)? (?:the |its |their )?(?:entire |whole )?roster", "{team} 将整套阵容转入替补席"),
    (r"{team} transfer[ -]lists? (?:the |its |their )?(?:entire |whole )?roster", "{team} 将整套阵容挂牌转会"),
    (r"{team} (?:cease|ceases) operations", "{team} 停止运营"),
    (r"{team} makes? (?:the )?switch to CS:GO", "{team} 转战 CS:GO"))
register(ROSTER,
    (r"{n} and {team} part ways", "{n} 与 {team} 分道扬镳"),
    (r"{team} and {n} part ways", "{team} 与 {n} 分道扬镳"),
    (r"{team} (?:makes?|make) {n} signing official", "{team} 正式公布签下 {n}"),
    (r"{team} (?:complete|completes) {n} signing", "{team} 完成 {n} 的签约"),
    (r"{team} completes? (?:lineup|line-up) with {n} signing", "{team} 签下 {n}，补齐阵容"),
    (r"{team} signs? {n} to replace {other}", "{team} 签下 {n} 接替 {other}"),
    (r"{n} joins? {team} permanently", "{n} 正式加盟 {team}"),
    (r"{n} returns? to {team}(?:'s|')? (?:starting|active) (?:roster|lineup|line-up|five)", "{n} 回到 {team} 的参赛阵容"),
    (r"{n} (?:steps?|stands?) down from {team}(?:'s|')? (?:active |starting )?(?:roster|lineup|line-up|five)", "{n} 退出 {team} 的参赛阵容"),
    (r"{n} (?:transfer[ -]listed|placed on (?:the )?transfer list) (?:by|in) {team}", "{team} 将 {n} 挂牌转会"),
    (r"{team} (?:bench|benches) {n} after Major failure", "{team} 在 Major 失利后将 {n} 转入替补席"),
    (r"{team} (?:acquire|acquires) {n} from {club}", "{team} 从 {club} 引进 {n}"))

register(ROSTER,
    (r"{n} parts? ways with {team}", "{n} 与 {team} 分道扬镳"),
    (r"{team} signs? {n} as {other} takes over as {role}", "{team} 签下 {n}，{other} 接任{role}"),
    (r"{team} signs? {n} as {other} is benched", "{team} 签下 {n}，{other} 被调入替补席"),
    (r"{team} signs? {n} as {other} departs the team", "{team} 签下 {n}，{other} 离队"),
    (r"{n} joins? {team} as {other} takes (?:a |medical )?leave(?: of absence)?", "{other} 请假期间，{n} 加入 {team}"),
    (r"{team} (?:creates?|forms?) (?:a )?six-man roster with {n} signing", "{team} 签下 {n}，组成六人阵容"),
    (r"{n} joins? {team} for {event}", "{n} 加入 {team}，备战 {event}"),
    (r"{n} joins? {team} ahead of {event}", "{n} 在 {event} 开赛前加入 {team}"),
    (r"{n} (?:officially joins?|joins? up with) {team}", "{n} 加盟 {team}"),
    (r"{n} (?:returns?|re-joins?) (?:in|to) {team} (?:line-?up|roster)", "{n} 回到 {team} 的参赛阵容"),
    (r"{n} returns? in {team}", "{n} 重返赛场，效力于 {team}"),
    (r"{n} joins? {team}(?:'s|')? (?:active|starting) (?:line-?up|five|roster)", "{n} 加入 {team} 的参赛阵容"),
    (r"{n} (?:benched|sidelined) (?:in|on|at) {team}", "{n} 在 {team} 被调入替补席"),
    (r"{team} moves? {n} to (?:the |its |their )?bench", "{team} 将 {n} 调入替补席"),
    (r"{n} exits? {team}", "{n} 离开 {team}"),
    (r"{team} confirms? {n} (?:exit|departure)", "{team} 确认 {n} 离队"),
    (r"{n} leaves? {team} for {club}", "{n} 离开 {team} 转投 {club}"),
    (r"{team} (?:finishes?|completes?) (?:shock |surprise )?{n} signing", "{team} 签下 {n}"),
    (r"{n} joins? {team} in place of {other}", "{n} 加入 {team} 接替 {other}"),
    (r"{team} to part ways with {n}", "{team} 将与 {n} 分道扬镳"),
    (r"{n} to step down from {team}(?:'s|')? (?:active |starting )?(?:roster|lineup)", "{n} 将退出 {team} 的参赛阵容"),
    (r"{n} to leave {team} after {event}", "{n} 将在 {event} 后离开 {team}"),
    (r"{n} to return to {team}(?:'s|')? (?:active |starting )?(?:roster|lineup|five) for {event}", "{n} 将回到 {team} 的参赛阵容，出战 {event}"),
    (r"{n} returns? to {team}(?:'s|')? (?:active |starting )?(?:roster|lineup|five) for {event}", "{n} 回到 {team} 的参赛阵容，备战 {event}"),
    (r"{n} to return to {team} for {event}", "{n} 将回归 {team} 出战 {event}"),
    (r"{team} (?:lose|loses) (?:its |their )?{n}", "{n} 离开 {team}"))
register(ORG,
    (r"{team} (?:acquires?|signs?|picks? up) (?:the )?{club} (?:core|quartet|trio)", "{team} 引进 {club} 的阵容班底"),
    (r"{team} (?:acquires?|signs?|picks? up) {club}", "{team} 引进 {club} 阵容"),
    (r"{club}(?:'s|')? (?:lineup|roster) signs? with {team}", "{club} 阵容签约 {team}"),
    (r"{team} (?:signs?|picks? up) (?:a |new )?(?:CS:GO |CS2 |Counter-Strike )(?:roster|team|squad)", "{team} 签下新的 CS 阵容"),
    (r"{team} (?:signs?|acquires?) (?:a |new )?academy (?:team|roster)", "{team} 签下青训阵容"),
    (r"{team} (?:unveils?|announces?) (?:a |its |their )?(?:new )?junior (?:roster|team|line-?up)", "{team} 公布青训阵容"),
    (r"{team} (?:lose|loses) (?:its |their )?(?:team|roster|squad)", "{team} 与原有阵容结束合作"),
    (r"{team} (?:exits?|leaves?) (?:CS|CS:GO|Counter-Strike)", "{team} 退出 CS 项目"))
register(DEAL,
    (r"{n} (?:signs?|pens?) (?:a |new )?(?P<years>one|two|three|four|five)-year extensions? with {team}", "{n} 与 {team} 续约{years}年"),
    (r"{n} (?:signs?|pens?) (?:a |new )?(?P<years>one|two|three|four|five)-year (?:contracts?|deals?) with {team}", "{n} 与 {team} 签订{years}年合同"),
    (r"{n} re-signs? with {team} (?:in|on) (?:a )?multi-year deal", "{n} 与 {team} 续签多年合同"),
    (r"{n} becomes? (?:a )?free agent for (?:the )?first time in (?:CS:GO|Counter-Strike)", "{n} 在 CS 职业生涯中首次成为自由选手"))
register(LOAN,
    (r"{n} joins? {team} on loan ahead of {event}", "{n} 以租借形式加盟 {team}，备战 {event}"),
    (r"{n} returns? to {team} as {club} loan expires", "{n} 在 {club} 的租期结束后回归 {team}"))
register(COACH,
    (r"{n} joins? {team} as {role} for {event}", "{n} 加入 {team}，在 {event} 期间担任{role}"),
    (r"{n} to coach {team}", "{n} 将执教 {team}"))
register(RETIRE,
    (r"{n} (?:leaves?|exits?) (?:CS|CS:GO|Counter-Strike)", "{n} 离开 CS 项目"),
    (r"{n} returns? to (?:CS|CS:GO|Counter-Strike) with {team}", "{n} 回归 CS 赛场并加入 {team}"),
    (r"{n} announces? return to activity", "{n} 宣布复出"),
    (r"{n} hangs? up (?:his|her) mouse to take up coaching", "{n} 结束选手生涯，转任教练"))
DENY = re.compile(r"(?i)\b(?:sources?|reports?|rumou?rs?|reportedly|allegedly|denies|denied|"
                  r"suggests?|could|might|possibly|expected to|set to|close to|linked (?:to|with)|"
                  r"consider(?:ing)?|aims? to|plans? to|eyes?|eyeing|looking to|in talks|in negotiations|"
                  r"not|never|denying|falls? through|called off)\b")
BAD_NAMES = set(("a an the my his her their first new former ex whole entire full cs cs2 csgo counter-strike"
                 " squad squads roster rosters team teams lineup lineups players player member members coach coaches"
                 " staff bench contracts contract deal extension named signing signings free agent core duo trio"
                 " quartet quintet pair five two three four academy stand-in trial role tournament invite invites"
                 " final finals group qualifier major winners wins win titles spot place veteran captain igl"
                 " awper project gaming esports organisation organization in out with and as for by"
                 " national community international spanish danish british bulgarian finnish swedish french polish"
                 " russian talent youngster youngsters unknown unnamed another changes replacement replacements"
                 " them him her himself herself it i you they we us me last second one fourth fifth sixth player"
                 " junior-team changes swedes norwegians finalists legend fourth fifth sixth substitute more"
                 " footage return roster organization talks retirement entry brazil brazilian norwegians offer"
                 " womens female male academy contract extension sponsor sponsors match map new-comer").split())
# Extra literal team spellings seen in historical headlines and absent from the current player database.
# This is a type check. It never substitutes a modern organization for a historical name.
HISTORICAL_CLUBS = frozenset(s.strip().casefold() for s in """
Morior Invictus|Fisher College|Monte academy|FURIA Inagame|questionmark|mousesports|ex-nEophyte|
Singularity|Hard Legion|TheMongolz|OverGaming|CPH Wolves|Anonymous5|Winstrike|Planetkey|Nostalgie|
LDLC.com|Immunity|Heretics|A-Gaming|9 Pandas|c0ntact|Squared|Quantic|Orgless|Nihilum|Misfits|LunatiK|
Lazarus|Infused|Gamers2|Furious|Betclic|eNergy|cowana|Virtue|Secret|Reason|OFFSET|Giants|Empire|Denial|
Chiefs|Anexis|logiX|iGame|gBots|Syman|Recca|Na'Vi|Gen.G|Curse|BLINK|Yeah|CSGL|BOOM|iBP|dig|dAT|
coL|aAa|NTC|NKT|MYM|ESC|EPG|VP|HR|GA|EG|AD|ex-Epsilon|ex-Finest|ex-Mythic|\nB.O.O.T-d[S]|FATE|MayaM Gaming|ENCE eSports|GORILLAZ|High Coast|Space Soldiers|PAPERPLANES|\nBeyond Possible|Brussels Guardians|ECO Warriors|MK|LondonC|Slovakia|CSGO.one|BX3|PACT|EYES ON U
""".replace("\n","").split("|") if s.strip())
HISTORICAL_CLUBS |= frozenset(name.casefold() for name in (
    "ASES", "fm TOXiC", "k1ck", "AlienTech", "777", "Nouns", "No Tenemos Nada", "Finest",
    "Trident", "Druidz", "x-kom", "Gorilla Core", "Selfless", "Nordavind", "KOVA", "NG",
    "Rush", "Ground Zero", "Athletico", "NetcodeGuides", "Orbit", "KILLERFISH", "WebOne",
    "myKPV.de", "myKPV", "E-Frag", "FollowEsports", "FolloweSports.com", "Conquest",
    "SPLYCE", "AGG", "Crowns", "NeXtPlease!", "Prophecy", "Hyper", "Winterfox", "eFuture",
    "iBUYPOWER", "Torqued", "Team123", "Gucci Squad", "Party Daddlers", "BGDonLINE",
    "Sponsorless", "Awsomniac", "WRTT", "myDGB.net", "Denial", "mTw", "Tricked Esport",
))
HISTORICAL_PEOPLE = {"tow b", "disco doplan", "lars robl", "jame^s", "ow^", "kraueterhumpen"}


def club_name(value, known):
    value = value.casefold()
    if value.startswith("ex-"):
        value = value[3:]
    return value in known["team"] or value in HISTORICAL_CLUBS
EVENT = re.compile(r"(?i)\b(?:IEM|ESL|DreamHack|DH|BLAST|PGL|EPICENTER|WESG|LAN|MLG|ESEA|ECS|ELEAGUE|"
                   r"StarLadder|StarSeries|Flashpoint|Copenhagen Games|CCT|RMR|DFRAG|DraculaN|"
                   r"Clutch Con|Gfinity|EPL|Major|Minor|Cup|Championship|Open|Masters|Invitational|"
                   r"League|Season|Finals|Showdown|qualifier|Katowice|Cologne)\b")
VAGUE_EVENT = re.compile(r"(?i)^(?:the )?(?:major(?: cycle)?|minor|qualifier|LAN|finals|closed qualifier|EPL|RMR)$")
NICK = re.compile(r"[\w][\w.'’-]{0,28}", re.UNICODE)
CLUB_VERB = r"(?:sign|add|recruit|bring back|bench|trial|transfer-list|part ways|promote|release|acquire|loan)"
CONTINUATION = re.compile(r"^" + CLUB_VERB + r"\b", re.I)
COMMA_CHANGE = re.compile(r"(?:,\s*(?:and\s+)?|\s+and\s+)(?=" + CLUB_VERB + r"\s)", re.I)
# Split two clauses only if both already contain a predicate. Commas between player names stay together.
INDEPENDENT = re.compile(r",\s*(?=.{1,45}?\s(?:joins?|leaves?|steps? down|re-?joins?|returns?|departs?|trials?|signs?|to (?:trial|coach|stand in))\b)", re.I)
PERSONNEL_KINDS = {"roster", "team_news", "retirement", "announcement"}
RELEVANT = re.compile(r"\b(?:sign\w*|re-?sign\w*|join\w*|rejoin\w*|return\w*|add\w*|bench\w*|"
                      r"loan\w*|recruit\w*|retires?|retirement|trial\w*|stand\w*|parts?|leav\w*|left|"
                      r"depart\w*|release\w*|coach\w*|IGL|agent|contract\w*|roster|promot\w*|replac\w*|"
                      r"disband\w*|transfer\w*|recall\w*|picks?|inactive|brought|brings?|steps?)\b",re.I)


def split_people(raw):
    return re.split(r",\s*|\s+(?:and|&)\s+", raw)


def render(match, row, known):
    """Resolve clear actors; a literal nickname absent from the player DB needs corroborating context."""
    groups = match.groupdict()
    values = {}
    teams = [groups[k] for k in ("team", "club") if groups.get(k)]
    has_team = any(club_name(v, known) for v in teams)
    local_context = row["kind"] in PERSONNEL_KINDS
    for k,v in groups.items():
        if k=="term":
            values[k]=f"至 {v} 年" if v else ""
        elif k=="duration":
            values[k]={"one":"一","two":"两","three":"三","six":"六"}[v.casefold()]
        elif k=="years":
            values[k]={"one":"一","two":"两","three":"三","four":"四","five":"五"}[v.casefold()]
        elif k=="game":
            values[k]=v
        elif k=="role":
            values[k]=ROLES[v.casefold()]
        elif k=="event":
            if (not EVENT.search(v) or VAGUE_EVENT.fullmatch(v) or len(v)>70 or
                re.search(r'[;:"“”?!]|\b(?:after|as|following|despite|where|instead|with|against)\b', v, re.I)):
                return None
            values[k]=v
        elif k in {"team","club"}:
            norm=v.casefold()
            if norm in BAD_NAMES or not club_name(v, known):
                return None
            if re.search(r"\bstand[ -]in\b", match.string, re.I) and norm in known["player"]:
                return None
            values[k]=v
        else:
            names=split_people(v)
            if len(names)>4: return None
            for name in names:
                norm=name.casefold()
                if norm in BAD_NAMES or norm.isnumeric() or not name:
                    return None
                if norm not in known["player"] and norm not in HISTORICAL_PEOPLE:
                    # "stand in for X" can mean for a player or a club. Never infer the type.
                    if (not NICK.fullmatch(name) or club_name(norm, known) or norm.startswith("ex-") or
                        re.search(r"\bloses?\b", match.string, re.I) or
                        not ((has_team and local_context) or (row["kind"]=="retirement" and not teams))):
                        return None
            values[k]="、".join(names)
    return values


def extract(row, known):
    title=html.unescape(row["original_title"]).replace("’","'").replace(chr(96),"'").replace("´","'")
    title=re.sub(r"^(?:official(?:ly)?|confirmed)\s*:\s*", "", title, flags=re.I)
    title=" ".join(title.replace(chr(0x2060), "").split()).strip(" *!")
    if (not RELEVANT.search(title) or "?" in title or DENY.search(title)
        or row.get("kind") in {"preview_analysis","interview","video","highlights","reported_claim","proposal"}):
        return []
    # Direct quotes after a clearly independent action can be omitted without interpreting the quote.
    title=re.split(r':\s*["“]',title,maxsplit=1)[0]
    if '"' in title or "“" in title:
        return []
    result=[]
    previous_team=None
    parts = []
    for segment in re.split(r"\s*;\s*", title):
        start = 0
        for comma in INDEPENDENT.finditer(segment):
            if RELEVANT.search(segment[start:comma.start()]):
                parts.append(segment[start:comma.start()])
                start = comma.end()
        parts.append(segment[start:])
    for part in parts:
        for clause in COMMA_CHANGE.split(part):
            if not clause: continue
            if previous_team and CONTINUATION.match(clause):
                clause=previous_team+" "+clause
            previous_team=None
            for topic,pattern,zh in RULES:
                match=pattern.fullmatch(clause)
                if not match: continue
                values=render(match,row,known)
                if values is None: continue
                if match.re.pattern.startswith("(?P<team>"):
                    previous_team=values.get("team")
                category="retirement" if topic==RETIRE else "team_event" if topic==ORG else "transfer"
                result.append((topic,category,zh.format(**values),clause))
                break
    return result
