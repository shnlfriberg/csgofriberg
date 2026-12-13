---
name: friberg-timeline-update
description: 为弗一把时间线排序添加人工指定的 HLTV 新闻、增量爬取新闻标题，提炼可排序的双语事实，制作可导入的新版新闻库、题库和审核快照，并按请求在本机测试游戏验证。
---

# 添加和爬取新的词条并制作最新版本数据库

从当前活动版本增量更新。弗一把工作区通常在 `F:\AAfriberg`，运行命令前读取该工程的 `AGENTS.md`、`games/timeline-sort/server/news/README.md` 和 `games/timeline-sort/server/README.md`。技能内的脚本路径相对本文件。按用户指定截止日工作；“最新”以本次采集日为上限，记录实际已覆盖的日期。旧版本“新加坡 Major 之前”的范围仅属于该次历史整理。

全新检出游戏工程时，先从项目私有内容仓库按照其 README 将 game-overlay 中的文件按原相对路径放回游戏工作区。逐条审定的历史题面和校正规则随内容版本维护。

## 采集新增来源

1. 从 SQLite 的活动指针读取新闻和题卡版本，两者各有修订号。对 `server/data/csgofriberg.sqlite3` 用 SQLite 在线 backup 建立同一时点副本。保留活动审核快照（默认 `output/hltv-news/pre-singapore-2026/active/facts.sqlite3`，可被 `TIMELINE_FACT_CATALOG_PATH` 覆盖）。取上次真实的采集覆盖回执和本次截止日规划区间，交界日可重叠。题卡最后日期、最大新闻 ID 都不能证明新闻已采齐。
2. 优先使用已有月归档、保存的 RSS 和用户给定的标题。手工补一篇新闻也可以输入一行 UTF-8 JSONL，字段为 `id,title,published_date,url`。从已有正式版的 `withdrawals.jsonl`、早期 `matchup-withdrawals.jsonl` 和后续批次的 `skipped-candidates.jsonl` 传入已处理编号；核对该批次确已采用。用户明确要求翻案时，单独复核相应编号。
3. 运行 [collect.py](scripts/collect.py)。每个本地月份用一次 `--archive`，每个历史清单用一次 `--withdrawals`。传 `--feed-file` 读取保存的 RSS；需要线上补新且已有采集授权时，`--fetch-rss` 只请求一次 HLTV 公开新闻 RSS 并保存原始响应。示例（从项目根执行，变量使用本次真实路径与日期）：

   ```powershell
   & $python "$skill/scripts/collect.py" --db $backup --since $since --through $through --archive $monthFile --withdrawals $priorWithdrawals --out "$batch/collection"
   ```

   RSS 是滚动窗口。对漏掉的月份，在公开月归档 `https://www.hltv.org/news/archive/<year>/<英文小写月份>` 核对页首月份、逐日标题和页面覆盖，把可见条目存为上面的 JSONL 并保留抓取日期与原页链接。未结束月份要从上次抓取日继续补；遇到 429 按 Retry-After 暂停，对暂缺的区间记缺口。标题日期冲突时用月归档或文章页显示日期核对，不能由 ID 推算。没有核齐则报告实际范围，避免把候选计数当作全量证明。

## 将标题变成题卡

逐条处理 `collection/candidates.jsonl`，输出 UTF-8 `decisions.jsonl`。每个候选 ID 一行。用同届赛报、当地赛表、已存生涯记录和官方补丁做旁证；标题本身已明确的事实直接采用。已有活动新闻但尚无题卡的候选也可以补题。

- 题面同时写中文和英文。给出主体、实际动作和能区分这一次事件的细节。仅有选手与对手名字、阶段战绩、未获证实的转会或只说“公布阵容”的标题，若现有材料不能补足则舍弃。晋级写明赛事和阶段。两队同日重赛须区分首战、决胜场、地图或比分；位置、日期相近不能单独证明是同一场。需要区分跨年同名赛事时，在赛事名后写 `（2017 届）`、`(2017 edition)`。
- `published_date` 取报道日，`event_date` 无可靠依据时填 null。题卡按报道日排序则用 `date_kind=report`；决赛、排名、公告或生效日可核实时用相应口径。赛前排表不能写成已获胜。“预计签约”不能写成“已经加盟”。原题、原文链接和能支撑新增细节的旁证要可追溯。
- 给每张卡写重要度和具体理由。历史级用于影响整个项目的标志性事件；重要级用于有分量的冠军、纪录或顶级阵容变动；一般级用于有明确背景的晋级、变阵或突出表现；日常级用于可唯一定位的常规赛果或个人操作。五杀、比分、晋级等字样本身不决定等级。参考类不进入可玩题库。
- `action=accept` 提供 `news_id` 和非空的 `cards` 数组。新来源另填符合 `games/timeline-sort/server/news/library.ts` 的完整 `news` 对象；已有来源可省略 `news` 复用原值，或只提供经审核要补的新闻字段。卡的必填字段见 `games/timeline-sort/server/rules.ts`。至少填写 `id,text_cn,text_en,date,date_kind,category,band,entities,news_url,news_source_id,event_key,importance,importance_reason`。不给未核实的事实虚构图片、发生日期或证据。每条独立事实给一个稳定 ID，跨稿同义事实对照现役卡处理。为识别重复，可先用新闻编号、对阵、赛事、主体和日期检索再比双语题面。
- 无法成题用 `{"news_id":123,"action":"discard","reason":"具体原因"}`；重复用 `duplicate` 并在理由写明已有题卡或来源编号。一篇新闻里的独立事实分别给卡。只要还有待核的候选，就单独记录，先别把该批次标为已完成。

## 制作并验证新版

1. 用 [edition.py](scripts/edition.py) 把已审新增卡与**备份中当前生效的整库**合并。该脚本拒绝覆盖已有卡 ID、缺少裁决、来源不符和重复题面，保留既有管理员更改。它输出完整 `cards.json`、`news.jsonl`、`summary.json` 及清单。被舍弃的新候选进 `skipped-candidates.jsonl`；真正撤下旧数据需要单独按用户指示处理。没有新可玩事实就沿用当前库。示例：

   ```powershell
   & $python "$skill/scripts/edition.py" --project . --db $backup --through $through --candidates "$batch/collection/candidates.jsonl" --decisions "$batch/decisions.jsonl" --out $edition
   if ($LASTEXITCODE -ne 0) { throw "题库制包失败" }
   if (Test-Path "$edition/cards.json") {
       & $python scripts/build-timeline-fact-snapshot.py --edition $edition --baseline $currentFacts
   }
   ```

2. 全部候选均被舍弃时，保存 `skipped-candidates.jsonl` 供下次采集去重，到此结束。若已生成新版，从同一备份制作可写的演练库。用本项目 Node 运行 `server/dist/games/timeline-sort/server/news/importCli.js`（变更相关源码后先构建服务端）。本机 SQLite 显式设置 `NODE_ENV=test`、`DB_CLIENT=sqlite`、`DB_URL=<演练库绝对路径>`、`NODE_OPTIONS=--require=F:/AAfriberg/.tools/sqlite-shim.cjs`。从本批 `summary.json.base` 取三个参数，不沿用上次版本号：

   ```powershell
   $base = (Get-Content -Raw -Encoding utf8 "$edition/summary.json" | ConvertFrom-Json).base
   $inputs = @("$edition/news.jsonl","$edition/cards.json",$base.news.version,$base.news.revision,$base.game.revision)
   $preview = (& $node server/dist/games/timeline-sort/server/news/importCli.js preview-edition @inputs) | ConvertFrom-Json
   if ($LASTEXITCODE -ne 0 -or !$preview.receipt) { throw "双库预检失败" }
   & $node server/dist/games/timeline-sort/server/news/importCli.js publish-edition @inputs $preview.receipt
   ```

   预检须核对预期增改数、两份文件哈希、全部来源和关联条目、四档难度 × 五/七张的可用性。核对试玩、后台两处计数、旧局回放及管理员编辑。导入导出验收可从「题库工具」导出 JSON，再从「候选事实审核 → 来源新闻」导出 JSONL，在隔离库增量和完整替换后重新导出并逐条比对。配图二进制、用户战绩及人工审核决定有各自的存储。
3. 用户要的是文件时，交付上一步的完整版本包。用户要求实装本机测试游戏时，先将 `DB_URL` 切到指定的本机游戏库，再次运行同样的预检；只有基线、哈希和演练回执都相同才发布。版本变动时从新基线重新合并。保存成功命令返回的完整 JSON 为 `publication.json`，再执行 `scripts/build-timeline-fact-snapshot.py --edition $edition --activate "$edition/publication.json" --db $liveDb`（配置有自定义审核快照位置时同步传 `--active`）。验证真实页面抽题、结算及回放使用新版本。报告日期覆盖、新增新闻/卡、跳过原因、可抽数与各档分布，以及发布到哪个环境。发布到 GitHub 或其他服务器依照用户当次要求。
