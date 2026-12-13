## AGENTS.md 维护规范

`AGENTS.md` 面向所有开发环境与后续智能体，只保留**长期有效、跨环境通用**的工程规则，保持简短和高信噪比。

### 允许写入（通用开发规则）
- **架构与模块边界**：跨端复用约定、共享包职责、核心数据模型边界、不可破坏的兼容性约定。
- **界面与接口规范**：统一组件复用要求、公共 API 入口、前后端交互与状态管理约定。
- **安全与性能底线**：鉴权、限流、校验、防越权、缓存策略、索引与查询原则、后台任务与内存边界规范。
- **通用研发流程**：数据迁移原则、测试隔离要求、构建与发布通用约定（如标签发布、禁止擅自推送/清库）。

### 禁止写入（本地与临时信息）
- **本机路径与环境细节**：禁止写入盘符、绝对路径（如 `D:\...`、`F:\...`）、本机目录迁移历史、本机 `.tools` 运行时路径、本机固定端口或个人启停脚本细节（相关说明放到 `docs/` 或本机配置中）。
- **临时记录与流水账**：禁止写入某一次具体测试的通过条数、临时日志路径、阶段性 commit/HEAD 哈希、会随时间变化的数据量快照或单次排障记录（变更记录放 `CHANGELOG.md`，专题分析放 `docs/`）。
- **敏感与环境私有信息**：禁止写入密钥、账号、令牌、私有地址、生产环境具体配置或 `.env` 实际值。

### 修改原则
- **先合并、再新增**：新增规则前先检查已有条款，同类约束合并精炼，不重复堆砌。
- **可执行、可核对**：每条规则明确「做什么 / 禁止做什么」，避免空泛口号。
- **及时清理过时规则**：架构或规范变更后同步更新或删除失效条款，禁止保留相互冲突的新旧规则。

## 模块架构与玩法扩展规范

以下约束适用于新增玩法、扩展模式或重构共享能力，后续开发必须遵循：
- **按玩法组织源码**：扩展玩法专属页面、后台、样式、翻译、服务端实现和测试归入 `games/<id>/{client,server,tests}`。前后端 `manifest.ts` 声明本玩法能力，由两端注册表组合；共享底座与经典玩法保留在 `client/src`、`server/src`。玩法专属跨端规则放在该玩法的 `core` 工作区。
- **单一玩法注册入口**：新增或下线玩法时，服务端统一在 `server/src/games/registry.ts`（持久表结构在 `server/src/games/schemas.ts`）声明路由、媒体/大包门禁、单人适配器、选手列表范围、访客认领、在线统计、Socket 与后台任务；前端统一在 `client/src/modes/registry.ts` 声明路由预加载、大厅入口、每日入口、统计/排行榜懒加载标签、占座策略与在线统计分组，并同步补齐 `client/src/i18n/roomKernel.ts` 各语言名称。禁止继续在 `index.ts`、`routes/{auth,game,stats,players}.ts`、`services/presence.ts`、`Stats.tsx`、`AdminPresence.tsx`、`AdminDashboard.tsx` 等中心文件堆叠按玩法分叉的硬编码逻辑或手工加总。
- **严禁跨玩法反向依赖**：各具体玩法目录之间禁止互相导入内部模块、样式或私有工具。跨端共享契约（房间内核协议、在线统计类型、选手角色/国籍分类等）统一放入 `packages/shared-core`（`@friberg/shared-core`），勿放入某单一玩法核心包；后端通用能力统一依赖 `server/src/db/transaction.ts`、`server/src/middleware/identity.ts`、`server/src/services/{matchmakingRestriction,dailyScheduler,byteLruCache,activeStore}.ts` 与 `server/src/rooms/kernel/*`；前端通用工具与动效统一依赖 `client/src/utils/{requestId,sessionStorage}.ts`、`client/src/hooks/*` 与 `client/src/styles/*`。
- **复用对局暂存、房间内核与前端底座**：
  - 后端活跃对局/房间/房间码暂存优先放入 Redis、结算后再落 SQL，统一复用 `server/src/services/activeStore.ts`（含 `createSlottedPracticeStore`、`reserveRedisCode`/`releaseRedisCode`、`setBoundedEntry`）与 `server/src/rooms/kernel/codes.ts`；新增监听型多人 Socket 玩法复用 `server/src/rooms/kernel/watchSocket.ts`（`createWatchRoomSocket`），占座与协议判断统一使用 `isGameId`，禁止手写玩法白名单。
  - 前端多人房间同步/重连/切屏节流与匹配队列统一复用 `useRoomSession`、`useMatchmakingQueue` 与 `useOccupiedRoomPrompt`；选手自动补全复用 `PlayerCombobox`；房间码与选项控件复用 `RoomCodeShare`、`OptionGroup`；标签页会话键统一经 `client/src/utils/sessionStorage.ts` 读写并在 `GAME_SESSION_PREFIXES` 登记，确保切号/登出彻底清理。
  - 玩法专属统计、排行榜、重型规则弹窗与翻译包必须按路由或按需懒加载（i18n 经 `client/src/i18n/lazyBundles.ts` 与 `modes/registry.ts` 的 `i18nBundles` 注入），并在 `client/vite.config.ts` 的 `manualChunks` 中按「基础壳 `app-core` → 次级聚合 `feature-stats` → 单玩法整包 `mode-<id>` → 后台 `admin`」的有向无环层次归组，确保每种玩法独立收敛为单个包且不产生循环分包或向首屏泄漏玩法代码。
  - 玩法全局开关与运行时可用性统一通过 `GET /api/runtime-config`（带 `queryCache` 缓存并在后台修改开关时失效）与前端单飞缓存 `client/src/api/runtimeConfig.ts`（`fetchRuntimeConfig`/`useModeAvailability`）读取，禁止为单个玩法开关在大厅新增额外启动请求。

## 玩法界面与接口规范

以下规范适用于本工作区新建或修改的玩法，后续开发默认遵循。
- 好友房向玩家展示五位房间码，房主和已加入的玩家都能在手机上一键复制。复用 `RoomCodeShare` 和对应玩法现有的房间码格式，例如时间线用五位字母数字码，接龙用五位数字码并保留前导零。
- 建房表单、赛制、题数、难度选择、按钮和筛选器先查找相同交互的成熟页面。已有适用组件时必须复用，沿用项目的控件样式、间距和交互反馈，避免直接使用未套用项目样式的浏览器默认控件。
- 时间线接入项目既有动效系统，遵循全局动效开关及系统减少动态效果的偏好。题库概览用已有模态框展示。生涯、统计和历史记录沿用同类页面的内容宽度、居中对齐和移动端排版。
- 浏览器地址栏和可分享链接只表达公开入口、模式、日期等筛选条件。对局、房间和个人回放的内部 ID 保存在与身份绑定的页面历史状态或标签页会话中。开局、刷新、重连、续局和返回大厅时都应遵循这一约定。
- 选手补全和展示统一通过 `/api/players/list` 获取所需名单。玩法有难度、历史版本或实时资格要求时，在同一列表接口按相应范围读取。开局、状态、作答、重开及房间推送只返回对局所需字段，避免重复传输完整选手名单。服务端负责校验提交的选手资格。
- 按稳定的 `playerId` 请求选手照片，使用 `/api/players/:playerId/photo`。由服务端解析当前照片或对局快照中的照片引用；前台和后台的照片展示都复用此入口。素材路径和图片哈希留在资源管理层。

## 性能、安全与复用规范

- **安全底线不可退让**：新增或改造任何路由、Socket 事件与后台操作时，必须沿用既有 Cookie/JWT/访客身份链、PoW、限流、`zod` 参数与翻页上限校验及资源归属校验。优化鉴权或缓存时，不得破坏封禁、改密/登出撤销、越权拦截和防重放边界。
- **前端优先复用既有组件与接口**：开发页面、弹窗、表格、筛选、统计、倒计时和房间交互前，先查找并复用项目已有组件与 Hook（如 `Page`、`DataTable`、`OptionGroup`、`PlayerCombobox`、`StatsOverview`、`StatsHistory`、`StatsModeTabs`、`RoomCodeShare`、`useCareerStats`、`useRoomSession`、`useMatchmakingQueue`、`useOccupiedRoomPrompt`、`useCountdown`/`useSecondTicker`），并复用既有聚合/共享接口（如 `/api/players/list`、`/api/players/:playerId/photo`、`/api/game`、`/api/stats`、`/api/admin/counts`）；禁止为角标计数或局部状态并发拉取多个完整分页列表，也禁止进场时通过 HTTP 与 WS 重复拉取同一份完整状态。
- **前端节流与低功耗**：已有 WS 推送的场景不再叠加高频盲轮询，仅保留长周期（如 60s）可见态兜底与节流后的切回同步；`window.focus` 与 `document.visibilitychange` 必须合并节流去重；倒计时必须隔离为独立叶子组件并复用 `useCountdown`/`useSecondTicker`，严禁在整页或整盘组件上挂高频 `setInterval`；隐藏标签页（`document.hidden`）暂停轮询、管理端在线订阅与后台 PoW 续期，并防止慢请求重入堆积。
- **后端重视缓存、严控缓存碎片与误失效**：全站统计、排行榜、在线概览、目录配置、每日题单等读多写少数据必须走 `queryCache`（合理配置 `localTtlMs` 与 `staleSeconds` SWR 后台单飞刷新）。带多维筛选的统计按单一分组键缓存并在内存聚合，避免筛选组合导致缓存键爆炸；不要在每局结算或用户注册时清空全局统计/排行榜缓存，个人统计缓存按身份单键管理并在结算、认领、审核等写路径精确失效。
- **后端尽量减少查表与大范围扫表**：
  - 高频聚合与分页查询必须检查 `EXPLAIN` 并配齐覆盖索引（Index-Only Scan，主键表计数优先 `COUNT(*)`），避免回表读取 `payload`/`replay`/`deck`/`moves`/`guesses` 等大 JSON 字段，避免破坏索引的 `OR` 条件与无序 `OFFSET` 全扫历史表（大表巡检改用主键游标分页）。
  - 单次请求/指令/WS 数据包内避免重复查库与重复 `JSON.parse`：已由 `socket.use` 完成同包鉴权的事件通过 `consumePacketIdentityVerified` 跳过二次查 `users`；多连接定期巡检采用全局单定时器分批 `WHERE id IN (...)` 而非每连接独立定时器；已完成回放走无锁只读路径，不触发活跃对局的行锁与资格全查。
  - 热路径建局只读目录/配置行时在 PostgreSQL 上使用 `FOR SHARE` 替代排他锁 `FOR UPDATE`，将纯计算抽题移出长事务。
- **内存边界、后台调度与 Redis 规范**：
  - 所有进程内缓存（`Map`/`Set`）必须有硬上限，二进制与大对象缓存（如 `gridMediaCache`、回放快照）同时限制条数和字节上限，且仅在事务提交后写入缓存，防止未提交脏读与 OOM；网络连接/监听回调必须幂等清理，防止泄漏。
  - 追加型回执/任务表（如 `card_requests`）必须带时间戳索引与定期清理；多实例后台任务使用 `startLeasedWorker`，优先事件驱动或精确本地定时加低频兜底，严禁亚秒/秒级空转全表聚合；定时维护任务先轻量判空再加锁，耗时清理与高频任务拆分。
  - Redis 批量操作使用 `multi()` pipeline 或多键命令（如 `exists(keys)`、`mGet`、`sScan` 分片），禁止在循环内逐键串行调用或对大集合做无上限 `SMEMBERS`/`SCAN`。

## 项目与来源

- 时间线支持五张或七张、四档难度、单人游戏、每日及双人 BO 好友房。题面和规则随局保存。新闻版本和可玩题库分别发布。
- 工作区包含游戏、图寻、卡牌及独立私有仓库，共用游戏账号、选手库与后台.
- 爬虫与选手库更新功能以本机较新版本为准，不要用上游旧实现覆盖。
- 根目录及 `external-scraper/` 均保留完整 `.git`；历史文档中的“根目录没有 Git”和旧绝对路径只描述当时状态。不要重复初始化仓库或擅自推送。

## 必须保留的开发边界

- 真实题库、采集草稿、地图校准、历史快照、战绩、选手 ID、图片和 Redis 活跃状态都是用户数据。
- 不为测试重置本机数据库，不重生成既有每日题单，不重算旧分数，不以种子库覆盖 669 人选手库。
- 数据迁移优先新增表、列和索引，保留原 JSON；破坏性迁移必须另有明确任务范围并有可恢复备份。
- 图寻历史记录同时存在旧 JSON 和新共享快照格式，必须经过存储 codec 读取，不能假定 `JSON.parse(payload)` 得到完整回放。
- 图寻题目 `id`、采集草稿 `id`、`capturePointId`、地图版本和对局版本含义不同，不得混用。
- 默认保留未保存的采集点和图片队列；隐藏工作台只暂停加载，不能通过卸载清空输入。
- 娱乐入口保留统一单色勾线小鸭图标；“你的落点”保留橙色 `#ff9f43`。
- 普通玩家可访客游玩；随机匹配要求已登录并完成邮箱验证。不要把此要求扩大到好友房或全部游戏。

## 修改与验证

- 新增图寻纯计算或跨端类型优先放在 `games/location/core`。前端不要依赖公共或玩法服务端的运行时代码。
- 保持现有 Cookie、PoW、错误码、权限和 Socket 身份链；不要为新页面另建认证或连接。
- 服务端新增持久表时同步 schema、readiness、维护清单及迁移测试；不要在两个生产应用实例启动时并发执行 DDL。
- 使用 `scripts/test-integrated.ps1 -Suite server|client|scraper|all` 隔离数据库、图片与 Redis 前缀；不要直接继承实际 `.env` 运行集成测试。
- `pnpm test` 只覆盖前后端，不包含爬虫。图寻多人变更应覆盖双进程故障演练。
- 单人玩法（经典、海龟汤、图寻单人、卡牌单人）统一走 `/api/game`（`start` 按身份＋mode＋variant 创建或恢复），图寻/卡牌统计走 `/api/stats?variant=`；用户明确不需要兼容升级前页面，不要恢复已删除的旧单人/统计接口。
- 卡牌多人页面的创建、加入、准备、开局、出牌、匹配、目录、补读和续局均走现有 WS，房间 ID 保存在绑定身份的页面/sessionStorage 状态，不写入地址栏；单人和每日仍用原 API。图寻与卡牌均支持至少两名在线玩家全部同意后自动续局，可撤回；随机匹配续局转为好友局，旧战绩保留。图寻作答及重试必须绑定 gameId，不能把上局延迟答案用于新局。
- 完成任务时更新主手册相关事实、设计边界及验证记录；数量和地址应带采集时间，待办不能写成已完成功能。


