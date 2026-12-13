# HLTV 新闻事件库维护

管理员在「后台 → 时间线排序 → 候选事实审核 → 来源新闻」（`/admin/timeline-sort/news`）维护 HLTV 报道。进入页面即可检索，页首可导出当前库，「导入新闻」用于预检和发布，「新闻库版本」用于导出和回退历史版本。新闻库按稳定的 HLTV 编号保存原文与编辑信息。时间线游戏仍从独立题库发题。

「候选事实审核」（`/admin/timeline-sort/facts`）默认按来源列出候选事实。展开一条报道可对照英文标题、证据、日期口径、原评级与复评理由，并可通过、退回待核或重置。审核状态可筛选，写在独立的 `server/data/timeline-fact-reviews.sqlite3`，可用 `TIMELINE_FACT_REVIEW_PATH` 指定路径。相同事实与证据可沿用决定；证据或评级变化后显示未审核。向正式题库发布由「管理时间线题库」完成。

「候选题试玩」使用正式的五张、七张、四档难度及计分规则。审核和试玩读取同一份快照，成绩仅在本页展示。

新加坡 Major 前全量版的快照由 `scripts/build-timeline-fact-snapshot.py` 从最终的 `release/news.jsonl`、`release/cards.json`、版本摘要和撤下清单重建，输出 `release/facts.sqlite3`。正式发布成功后再以 `--activate <发布回执.json>` 运行该脚本。它核对新闻、题库的文件哈希和业务库中两个当前版本，并原子切换 `output/hltv-news/pre-singapore-2026/active/facts.sqlite3`。每张发布题卡对应一条可审核事实，已撤下的新闻保留在该版本的 `withdrawals.jsonl` 中。

首次启用前，后台沿用 `output/hltv-news/pre-singapore-2026/facts.sqlite3`。这份旧版编审基线及独立管理员决定库继续保留。`TIMELINE_FACT_CATALOG_PATH` 可覆盖默认读取位置。

已发布新闻修订后，可从当前版本重新制作双语题卡。生成脚本、编辑稿、八种组合的配额及后台发布流程见[游戏题库维护说明](../README.md#从新闻库制作下一版题卡)。

1. 导出当前版本，或准备 UTF-8 JSONL 增量文件。每行一篇报道。已有编号按完整行更新，缺席的报道保留。
2. 选择文件与导入方式，点击「导入预检」。默认「增量更新」保留缺席的报道。「完整替换」允许从新版本中移除缺席的报道，旧版本可取回。页面列出新增、更新、移除、发布后总数及各档数量。上传和预检期间当前库可照常搜索及导出。
3. 核对后点击「发布此版本」。已生效的同内容重复导入沿用当前版本。并发修改后，刷新到当前版本并重新预检。
4. 通过重要度、报道日期或事件日期以及标题、事件或编号筛选报道。「新闻库版本」可导出已发布快照并启用历史版本。回退后仍可重新启用更新的快照。

| 字段 | 约定 |
| --- | --- |
| `news_id`、`url` | 正整数 HLTV 文章编号及对应的 `hltv.org/news/<id>` 地址。 |
| `original_title`、`published_date` | 原文标题与报道日期，日期为 `YYYY-MM-DD`。 |
| `title_zh`、`event_zh` | 中文标题及事件描述。已审条目两项均必填。 |
| `event_key` | 稳定的事件标识。多篇报道可引用同一事件标识。 |
| `event_date` | 已知事件日期，格式为 `YYYY-MM-DD`。缺少可核对日期填 `null`。 |
| `kind`、`origin` | 事件类型及采集或编辑来源。 |
| `importance`、`importance_reason` | 下表五种稳定英文值之一，附中文判定理由。已审条目须填写理由。 |
| `review_status` | `draft` 或 `reviewed`。草稿的中文标题、事件描述和判断理由可为空。 |
| `body_evidence`、`body_verified_at` | 核对正文时成对填写。记录支撑编辑结论的原文段落摘要或引文位置，以及核对日期或带时区的时间。后台可展开查看，导出与重新导入均保留。 |
| `body_review`、`body_review_reason` | `verified` 要求已保存正文依据，`pending` 要求写明待核问题，`not_requested` 表示未列入本轮核对。旧版可以省略这两项。|
| `related_news_ids` | 其他报道的 HLTV 编号数组，可关联事件前因、正式决定、后续或上次发生的记录。后台点击编号即可查阅。 |
| `occurrence_number`、`occurrence_scope` | 同一事项第几次发生，以及用什么主体、时期、项目计算。两项一同填写。 |

## 五档判定

| 档位 | 应用口径 |
| --- | --- |
| 历史 `historical` | 传奇选手、当时的超一线队伍或 CNCS 代表人物与队伍的关键职业变动；年度前三揭晓、Major 冠军、重大制度转折和对职业圈有长期影响的风波。 |
| 重要 `important` | 一线主体有明确后果的人事、重要风波与参赛资格裁定、年度第 4–20 名揭晓、重要赛事的关键结果；小众队伍也可能取得有历史背景的重大突破。 |
| 一般 `general` | 知名队伍的常规变阵、知名选手的常规角色调整，或通常授予 HLTV MVP 的赛事赛果和个人奖项等。影响主要集中在本队或一站赛事。 |
| 日常 `routine` | BESTIA、9INE 等级队伍的普通动态、地方赛和常规安排。按报道当年的主体地位与本次事件影响判定。 |
| 采访等废旧资料 `reference` | 观点采访、展望、图集、节目等无法单独提炼出明确事件的资料。保留完整新闻与来源。采访里确认实际转会、退役、处罚或纪录时，按该事实评级。 |

高位 Top 按年度前三执行。国际新闻的前两档按具体事实影响判定。以 TYLOO、Lynn Vision、Rare Atom、ViCi 等 CNCS 主体为实际当事方的事件至少列为重要，击败这些队伍的直接比赛结果也适用。具有明确历史意义的突破可以进入历史档。只提及中国城市或赛事背景时按报道主体判定。

赛事中的残局、ACE、片段集锦、观点采访及普通罚款或短期纪律处分归资料，后台的「仅事件新闻」以及游戏新发牌会排除这些内容。重大裁决可以单列事件，并用关联编号交代调查、裁定、上诉和后续。爆料、匿名消息及未获证实的人事传闻从当前版本删除；另行发表的正式公告单独保留。每个阶段都可导出及回退，已完成对局按原快照复盘。

同一事实的多篇报道可共用事件键。正式租借与后来第二次租借使用各自的事件键。年度榜次数从 2013 赛季开始统计，Major 冠军次数按俱乐部名称统计。正文证据不足时保留具体待核问题。后台可组合使用「重要度」和「正文核对」查询。

从旧双档数据重建本版时，在工作区根目录运行以下命令，随后对磁盘上的 `library.jsonl` 做「完整替换」预检。仅做增量会保留旧版中的爆料。未来单条勘误仍可用后台增量更新。

~~~powershell
$edition = 'output/hltv-news/five-tier'
C:\py311\python.exe -B external-scraper/timeline_news_importance.py output/hltv-news/events-draft.jsonl --output "$edition/news.jsonl"
C:\py311\python.exe -B external-scraper/timeline_news_title_repairs.py
C:\py311\python.exe -B external-scraper/timeline_news_five_tier.py --source output/hltv-news/events-draft.jsonl --classified "$edition/news.jsonl" --cards output/hltv-news/existing-514-graded.json --edits "$edition/editorial-overrides.jsonl" "$edition/milestone-edits.jsonl" --body-reviews "$edition/body-reviews.jsonl" "$edition/body-batch-reviewed.jsonl" --title-repairs "$edition/title-repairs.jsonl" --contexts "$edition/event-context-edits.jsonl" "$edition/discipline-contexts.jsonl" --out $edition
~~~

未来的重要纪律案件可在编辑稿中加入 `significant_discipline: true`、历史或重要档及具体判定依据。关联报道必须指向已知来源编号。标题分级、中文校订和真正核过正文的证据分别保存。

## 脚本与接口

CLI 需显式设置 `DB_URL` 指向已迁移的目标库。先运行预检，使用其返回的 `version` 发布同一暂存内容，或用 `cancel` 清除候选。使用本机 SQLite 时沿用项目 Node 26 和 SQLite shim。

~~~powershell
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts preview F:/path/to/news.jsonl
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts preview-replace F:/path/to/full-news.jsonl
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts publish <version>
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts publish-with-cards <version> F:/path/to/cards.json <题库当前修订号>
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts cancel <version>
~~~

需要将完整新闻快照和正式题库一起切换时，可使用双库预检和发布命令。

~~~powershell
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts preview-edition <完整新闻.jsonl> <题库.json> <当前新闻UUID> <当前新闻修订号> <当前题库修订号>
pnpm --filter server exec tsx ../games/timeline-sort/server/news/importCli.ts publish-edition <完整新闻.jsonl> <题库.json> <当前新闻UUID> <当前新闻修订号> <当前题库修订号> <预检receipt>
~~~

预检只读，返回两份输入的 SHA-256、新闻增改删数量、题卡与主来源数量、一篇多题的来源数，以及五张和七张各档能否组局。每张卡及每个关联报道都须能在替换后的新闻库找到对应编号。题库使用 `{"format":1,"cards":[…]}`。发布时重新核对输入与基准修订，分块暂存新闻，再在同一事务中切换新闻和题库版本。旧对局和已有每日题单仍按各自保存的题面展示。

后台接口走站点管理员会话与 PoW。路径前缀为 `/api/admin/timeline-news`。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /` | 读取当前 `version`、`revision` 及计数。 |
| `POST /imports` | 用当前 `{revision}` 创建上传并返回暂存版本 UUID。`mode` 可选，`merge` 增量更新，`replace` 完整替换。 |
| `PUT /imports/:version/chunks/:chunk` | 从 0 开始上传顺序编号的 `{rows:[…]}`。每块最多 384 KiB 与 750 行，可原样重试。重复报道 ID 会拒绝该块。 |
| `POST /imports/:version/preview` | 用 `{chunks}` 确认收齐分块并预检。 |
| `POST /imports/:version/publish` | 激活通过预检的暂存版本。 |
| `DELETE /imports/:version` | 删除本管理员尚未发布的暂存内容。 |
| `GET /entries` | 分页查看报道。可选 `version`、`q`、`importance`、`bodyReview`、`from`、`to`、`dateField=published\|event` 和 `page`。 |
| `GET /versions` | 按 `page` 列出已发布快照。 |
| `GET /export/:version` | 流式导出所选快照的 UTF-8 JSONL。 |
| `POST /activate` | 用 `{version,revision}` 启用历史快照。 |

## 数据库

- 由单一迁移进程建立 `timeline_news_pointer`、`timeline_news_versions`、`timeline_news_rows`、`timeline_news_chunks`，readiness 会检查四张表。备份整站时包含四张表。
- 每个发生内容变化的已发布版本保存完整 SQL 快照。缺席记录在发布事务中从基准版本复制，活动指针在同一事务更新。完整快照保留各版本的报道溯源记录，持续发布会增加存储量。
- 每个库最多 150,000 篇。未发布的候选内容由导入操作续期，超 24 小时的暂存记录由后续导入清理。历史版本可读、可导出及回退。
- 隔离验收运行 `scripts/test-integrated.ps1 -Suite server -TestFiles games/timeline-sort/tests/server/news/library.test.ts`。

## 本机归档与编辑

2026-11-27 这批归档的目标为 2012-08 至 2026-11，共 172 个月，最后一个月截至采集日。每个成功月份各有一个 UTF-8 JSONL 文件。对应回执记录原归档链接、实际抓取时间、条数和 SHA-256。失败月份可单独重试。HLTV 页面出现真人验证时由浏览器使用者完成，回到原进度后再继续。

在工作区根目录运行下列命令。首条命令对新增 ID 做本机标题初译，第二条按来源、日期及 ID 校验并合并编辑结果。编辑文件按参数先后覆盖，正文复核的优先级最高。

单独交付采集资料时，可运行 `C:\py311\python.exe -B external-scraper/timeline_news_assemble.py --archive .local-data/hltv-news-20261127 --out output/hltv-news --index-only`。生成的 `news-index.jsonl` 和 `archive-manifest.json` 保存所有已核对的标题、日期、链接及覆盖回执。加 `--release` 可要求所有月份均已采全。

本轮交付为全期索引和中文标题初译。下列合并命令加 `--require-headlines` 时，须满足每月归档均已完成、每条原题均有中文译题并通过基本文本检查。`headlines-zh.jsonl` 一行对应一篇新闻，包含中英文标题、来源、日期、初判重要度、译法、译题疑点和正文核对状态。后续在事件重构阶段处理 `body_review=pending` 的记录。标题交付的完整性与正文编辑发布分别记录在 `coverage-summary.json`。

~~~powershell
$newsWork = '.local-data/hltv-news-20261127'
$newsOut = 'output/hltv-news'
C:\py311\python.exe -B external-scraper/timeline_news_editorial.py "$newsWork/months/*.jsonl" --output "$newsOut/editorial-progress.jsonl" --device cuda
$edits = @("$newsOut/editorial-progress.jsonl") + @(Get-ChildItem -LiteralPath $newsOut -Filter 'editorial-reviewed-*.jsonl' -File | Sort-Object Name | Select-Object -ExpandProperty FullName)
C:\py311\python.exe -B external-scraper/timeline_news_assemble.py --archive $newsWork --out $newsOut --edits @edits --body-reviews "$newsOut/body-reviewed.jsonl" --event-links "$newsOut/event-links.jsonl" --graded-cards "$newsOut/existing-514-graded.json"
~~~

`news-index.jsonl` 保留已采原题，`events-draft.jsonl` 可在隔离库做往返测试，`body-review-queue.jsonl` 列出重要与含混报道及逐条待核原因。对已查看的正文，记录原文证据、核对日期、实际主体和报道性质。仅在正文或其他可核对资料提供日期时填写发生日。传闻、采访引语与赛前预告在中文中保留归属和时态。核实多篇同一事实后应共用稳定的 `event_key`。全部月份、译文和待核正文就绪后，用同一合并命令加 `--release` 生成 `events-release.jsonl`，再在后台导入预检。

译题的专名、数字或队伍身份尚有疑问时，编辑器可写入 `needs_title_review`。`title-review-queue.jsonl` 保留对应原题、初译及疑点，供编辑逐条处理。原始新闻可独立交付，正式事件版本会检查未处理的译题和正文。用原 514 张卡片的来源核查归档时，运行 `external-scraper/timeline_news_crosscheck.py --archive .local-data/hltv-news-20261127 --cards output/hltv-news/existing-514-graded.json --out output/hltv-news/source-crosscheck.json`，它读取来源中记载的报道日，与归档月份、新闻编号和报道日交叉核对。

后台的「可玩题卡待核正文」同时选择当前可玩题卡和待核正文。队列展示来源报道、卡面题目、采用的日期及待核原因，优先列出转会或事件日与报道日不同的条目。筛选接口支持 `scope=playable&bodyReview=pending`。
