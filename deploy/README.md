# Docker 生产部署

生产镜像仅支持 PostgreSQL，由 GitHub Actions 发布到：

```text
ghcr.io/shnlfriberg/csgofriberg
```

运行镜像基于 distroless Node.js，仅包含生产 Node 依赖、编译后的服务端
JavaScript、编译后的前端资源以及输出到 `server/dist` 的选手种子文件。镜像中
不包含 pnpm、Rust、TypeScript、Vite、源码、测试、构建工具和 SQLite 驱动。

自带的 Compose 编排会运行两个应用实例、PostgreSQL 和 Redis。反向代理与 TLS
不在该编排范围内。两个应用端口默认都绑定在 `127.0.0.1`。

双实例布局请至少准备 2 GB 内存：容器内存限制合计可能超过 1 GB，宿主机、
Docker 守护进程和文件系统缓存也需要余量。

## 1. 安装 Docker

安装带 Compose 插件的 Docker Engine，并验证：

```bash
docker version
docker compose version
```

## 2. 创建部署目录

服务器上只需要仓库中的四个文件：

```text
compose.yaml
deploy/.env.example
deploy/README.md
deploy/update.sh
```

例如：

```bash
sudo mkdir -p /opt/csgofriberg
sudo cp compose.yaml /opt/csgofriberg/compose.yaml
sudo cp deploy/.env.example /opt/csgofriberg/.env
sudo cp deploy/update.sh /opt/csgofriberg/update.sh
cd /opt/csgofriberg
sudo chmod 600 .env
sudo chmod 700 update.sh
sudo editor .env
```

生成相互独立的密钥：

```bash
openssl rand -base64 48
openssl rand -base64 48
openssl rand -hex 24
```

前两个值分别用于 `JWT_SECRET` 和 `GUEST_ID_SALT`，十六进制值用于
`POSTGRES_PASSWORD`。Compose 会根据 PostgreSQL 相关变量拼出 `DB_URL`，
因此密码只需配置一次。

`CORS_ORIGINS` 必须设置为精确的公网 origin（如 `https://game.example.com`），
末尾不带斜杠。

设置 `SHOW_LEADERBOARD=false` 可隐藏排行榜入口并禁用排行榜 API，默认为
`true`。

PostgreSQL 数据存放在 `PGDATA_PATH`，默认为部署目录下的 `./data/pgdata`。
主 Compose 的 `POSTGRES_MEM_LIMIT` 默认 `384m`。内存充足的机器可设为 `1g`。
`update.sh` 先加载部署目录的 `compose.yaml`，再加载同目录下可选的 `compose.override.yaml`。
覆盖文件中的值优先，文件不可读或合并配置校验失败会中止更新。用 `docker compose config --quiet`
预检配置。已有数据库容器可用 `docker update` 在线调额，首次重建数据库请安排维护窗口。
独立 Grafana 监控栈和验证方法见 [observability/README.md](observability/README.md)。

如果你的 Docker 安装不会自动创建 bind-mount 目录，请在首次启动前手动创建
父目录：

```bash
mkdir -p data/pgdata
```

## 3. 启动

GHCR 包为公开时：

```bash
docker compose pull
docker compose up -d
docker compose ps
docker compose logs -f app-1 app-2
```

若包为私有，先用带 `read:packages` 权限的 GitHub token 登录：

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u GITHUB_USERNAME --password-stdin
```

Compose 会先运行一次性的 `migrate` 服务：它负责创建或更新表和索引，并且
仅在选手表为空时导入内置的选手种子数据。迁移未成功退出前，两个应用实例都
不会启动。应用启动时只做只读的表结构就绪检查；表结构变更完全由迁移服务
负责，因此两个实例不会并发执行 DDL。

PostgreSQL 应用连接的单条语句超时为 15 秒。独立 `migrate` 进程的单条语句
超时为 5 分钟，锁等待上限为 15 秒。经典对局的 `total_rounds` 按主键每批
检查 1,000 条，只回填与 `bo_type` 不一致的记录。若此前在该步骤超时，确认已备份
并切换到包含修复的镜像后，重新运行 `docker compose run --rm migrate` 即可；
已完成的批次不会重复写入。若报锁等待超时，先排查阻塞事务，不要并行启动迁移。

`app-1` 监听 `APP_PORT_1`（默认 `3000`），`app-2` 监听 `APP_PORT_2`
（默认 `3001`）。二者共用同一 Redis 命名空间与 PostgreSQL 数据库。
Socket.IO 广播通过 Redis Adapter 跨实例转发，多人房间、匹配队列、限流和
进行中的单人对局都共享在 Redis 中。

每个应用实例维护自己的 PostgreSQL 连接池。默认 `DB_POOL_MAX=10` 时，两个
实例最多占用 20 个应用连接；PostgreSQL 总连接上限为 40，为迁移和运维操作
保留余量。

Node 进程会优雅处理 `SIGTERM`/`SIGINT`：先停止接收新的 HTTP 与 Socket.IO
连接，关闭活跃 socket，停止后台 worker，最后释放 Redis 和 PostgreSQL 连接。
Compose 给这个排空过程留出 30 秒，超时才强制停止容器。

启动失败时单独查看迁移输出：

```bash
docker compose logs migrate
docker compose ps -a migrate app-1 app-2
```

健康检查：

```bash
curl http://127.0.0.1:3000/api/health
curl http://127.0.0.1:3001/api/health
```

## 4. 反向代理

当应用前面只有一层可信反向代理时，保持 `TRUST_PROXY=true`，且该模式下不要
把 Node 端口暴露到公网。Nginx 需要同时转发 HTTP 和 Socket.IO WebSocket
流量，并设置：

```nginx
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

HTTP 与 Socket.IO 的限流都以最近一跳可信代理为准。

upstream 配置示例：

```nginx
upstream csgofriberg_backend {
    least_conn;
    server 127.0.0.1:3000 max_fails=1 fail_timeout=5s;
    server 127.0.0.1:3001 max_fails=1 fail_timeout=5s;
    keepalive 64;
}

location /assets/ {
    proxy_pass http://csgofriberg_backend;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_connect_timeout 1s;
    proxy_next_upstream error timeout http_404 http_502 http_503 http_504;
    proxy_next_upstream_tries 2;
}

location / {
    proxy_pass http://csgofriberg_backend;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_next_upstream error timeout http_502 http_503 http_504;
}

location /socket.io/ {
    proxy_pass http://csgofriberg_backend;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_connect_timeout 1s;
    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_next_upstream_tries 2;
    proxy_read_timeout 90s;
    proxy_send_timeout 90s;
    proxy_buffering off;
}
```

独立的 `/assets/` location 是滚动更新的必要条件：Vite 资源使用内容哈希
文件名，旧实例对新实例产出的 chunk 会返回 404（反之亦然），对 `http_404`
重试可以让 Nginx 从另一个实例取到该 chunk。应用刻意不对缺失的 `/assets/`
路径或其他带扩展名的 URL（如 `/missing.js`）返回 SPA 的 `index.html`
兜底——模块请求收到 HTML 会因 MIME 类型错误而失败。只有不带扩展名的应用
路由才使用 SPA 兜底。

当前客户端的 Socket.IO 仅使用 WebSocket 传输，因此不需要粘性会话。若要
启用 HTTP 长轮询，请先配置好会话亲和。

## 5. 创建或重置管理员

在一次性的应用容器中运行编译后的管理命令，使用与生产相同的镜像和网络：

```bash
docker compose run --rm \
  -e ADMIN_USERNAME=admin \
  -e ADMIN_PASSWORD='replace-with-at-least-12-characters' \
  app-1 server/dist/db/createAdmin.js
```

命令运行期间密码对本地进程环境可见。在共享服务器上，请使用仅 root 可读的
临时环境文件，并通过 `docker compose run --env-file` 传入。

## 6. 更新与回滚

**2026-11-07 安全修复首次升级例外：** Socket.IO adapter 频道改为
`${REDIS_PREFIX}socket.io`，旧实例仍使用默认频道，不能与新实例混用。首次跨越此版本
时应安排维护窗口，先按下文暂停断线判负，再停止两个旧应用、执行一次迁移、
启动两个新应用并检查健康；不要直接按常规滚动流程升级。测试/预发布/生产须使用
不同 `REDIS_PREFIX`，同一部署的两个实例须相同。回滚跨越此边界也须协调切换。

本次迁移仅新增可空文本列 `card_participants.replay_summary` 和
`match_records.team_scores`。先备份，再由独立 migrate 容器执行 DDL；不要让两个
生产应用并发迁移。不重写旧回放、旧分数或题库；旧记录缺少摘要时继续兼容读取。

常规滚动更新使用自带的更新脚本：

```bash
cd /opt/csgofriberg
sudo ./update.sh
```

脚本会阻止并发更新、拉取配置的镜像、确认现有 PostgreSQL 健康后用 `run --rm --no-deps migrate`
执行迁移，避免更新应用时连带重建数据库。随后逐个替换 `app-1` 和 `app-2`，
每一步都等待 Docker 健康检查通过后才继续。数据库和 Redis 的配置变更需另行应用。
如果更新后的实例在 180 秒内未变为 healthy，脚本会停止该实例，保留另一个
实例继续对外服务。

每次前端构建都会以构建时间戳作为资源版本。两个实例都恢复 healthy 后，
打开管理后台选择「资源版本」并广播当前版本：本地版本不一致的在线客户端会
弹出刷新提示。最近一次广播存储在 Redis 中，重连和新打开的客户端也会收到。

用 `UPDATE_HEALTH_TIMEOUT_SECONDS` 调整健康检查等待时限。旧镜像默认保留
以便回滚；设置 `PRUNE_OLD_IMAGES=1` 可在更新成功后清理未使用的镜像。

```bash
sudo UPDATE_HEALTH_TIMEOUT_SECONDS=300 ./update.sh
sudo PRUNE_OLD_IMAGES=1 ./update.sh
```

等效的手动流程如下：先执行一次迁移，再逐个替换应用实例。替换期间 Nginx
保持另一个实例可用，Socket.IO 客户端通过共享的 Redis 状态重连：

```bash
docker compose pull migrate app-1 app-2
docker compose up migrate
docker compose up -d --no-deps app-1
docker compose ps app-1
curl http://127.0.0.1:3000/api/health
docker compose up -d --no-deps app-2
docker compose ps app-2
curl http://127.0.0.1:3001/api/health
docker image prune -f
```

单个实例的停机不再设置全局维护标记，否则会影响健康实例上的断线判负逻辑。
当两个实例必须同时停止时，请先显式暂停断线判负（最长 10 分钟）再停止：

```bash
docker compose run --rm app-1 server/dist/maintenance.js 120
docker compose stop app-1 app-2
```

参数为维护窗口的秒数。常规滚动更新不需要这个命令。

如需可确定性的生产发布，把 `IMAGE` 固定为已发布的版本号或 commit 标签，
例如：

```text
IMAGE=ghcr.io/shnlfriberg/csgofriberg:sha-0123456789ab
```

回滚时把 `IMAGE` 改回上一个标签并执行：

```bash
docker compose pull migrate app-1 app-2
docker compose up migrate
docker compose up -d --no-deps app-1
docker compose up -d --no-deps app-2
```

PostgreSQL 数据位于配置的 `PGDATA_PATH` bind mount，Redis 数据位于命名
卷中，更换应用镜像不会影响二者。

## 7. 备份

PostgreSQL：

```bash
docker compose exec -T postgres \
  pg_dump -U csgofriberg -d csgofriberg -Fc > csgofriberg.dump
```

Redis 存放进行中的对局、房间、队列和缓存，PostgreSQL 是持久的历史数据
存储。Compose 中已启用 Redis AOF，容器重启后活跃状态可以恢复。

`REDIS_COMMAND_TIMEOUT_MS` 默认 1500 毫秒，作用于限流等请求路径上的
Redis 操作，避免 Redis 拥塞时无限期挂起 HTTP 请求。

密码哈希在有界的 worker 线程池中执行，登录和注册不会阻塞主 HTTP 与
Socket.IO 事件循环。`PASSWORD_WORKERS` 默认每实例 1 个（整个编排共 2 个），
`PASSWORD_QUEUE_LIMIT` 默认每实例 64。`BCRYPT_ROUNDS` 默认 8 以降低认证的
CPU 开销；成本不同的既有哈希会在下次登录成功后自动重新哈希。新注册和重置密码
要求至少 10 字符、UTF-8 编码最多 72 字节。既有超过 72 字节的密码仍可登录，
但跳过自动重新哈希；用户重设密码后采用新限制。

未完成的单人对局在最后一次操作后最多在 Redis 中保留 1800 秒（30 分钟），
对局结束或显式退出会立即清除。

## 8. 安全修复后的运行指标与上传预算

管理员 Cookie 认证的 `GET /api/admin/traffic` 返回当前进程启动以来的计数：
HTTP 按路由模板统计次数、错误、5xx、响应体字节、耗时直方图；Socket 按接收连接
累计 TCP 收发字节、Engine.IO 包和逻辑事件次数，按事件统计首次 ACK 耗时；
随机匹配按玩法统计成功配对的等待分布。无请求正文、Cookie、查询参数
或用户 ID，也不会每分钟打印指标日志。监控应分别从两个实例采集，按 `pid`、
`startedAt` 区分进程重启，再对计数增量求和；不要将一次负载均衡查询当作全站值。

HTTP 字节是 Node 写出的响应体，Socket 字节包含该 TCP 连接的握手、帧和 ACK。
它们不包含代理 TLS、IP 开销或重传；HTTP 还未扣除代理压缩，不能直接换算运营商
账单或公网 GB/天。部署后需同时采集反向代理的发送字节、请求长度、请求耗时、
上游耗时和压缩比，按 API、图片、静态文件、Socket 分类求和。访问日志只记录
分类与状态，不记录原始 URL 查询、Cookie 或正文。Socket 长连接的代理日志
通常在连接结束后才结算，应与应用的 5 秒采样交叉核对。

应用已在 Engine.IO 握手前按进程限制每 IP 60 次/分钟、20 个原始连接，以及
每实例 2,000 个原始连接；已有跨实例身份连接限制继续生效。Socket 仅用
WebSocket，单帧上限 64 KiB，未启用压缩。边缘代理仍应限制握手与连接数，
防止请求到达 Node 前消耗连接资源。`TRUST_PROXY=true` 只适用于应用端口
不向公网开放、且最近一跳代理覆盖转发 IP 头的部署；共享出口用户较多时先观察
拒绝率再调整部署策略。上述数字是保护阈值，不是已验收的在线人数容量。

上传预算支持以下正整数字节配置（Compose 与 `deploy/.env.example` 同步）：

| 配置 | 默认值 | 范围 |
| --- | ---: | --- |
| `LOCATION_ASSET_MAX_BYTES` | 20 GiB | 累计原图资源 |
| `LOCATION_STAGE_MAX_BYTES` | 8 GiB | 全部 ZIP 暂存目录 |
| `LOCATION_OWNER_STAGE_MAX_BYTES` | 4 GiB | 单个管理员的 ZIP 暂存 |
| `LOCATION_UPLOAD_HOURLY_BYTES` | 128 MiB | 每身份每小时图片原始输入，失败也计入 |
| `LOCATION_UPLOAD_MIN_FREE_BYTES` | 256 MiB | 写入后至少保留的磁盘空间 |

ZIP 入场保守预留压缩输入加最多 1 GiB 解压空间，无 Content-Length 时最多预留
2 GiB。写入持有跨实例存储锁；繁忙返回可重试错误。后台每分钟清理超过两小时的
UUID 暂存目录，不删除已发布图片。预算超出返回 429，应检查磁盘与暂存情况，
不要通过删除题库图片来绕过限制。图寻、经典和海龟汤的全站统计允许最多约
10 秒缓存延迟；卡牌沿用原 60 秒缓存。个人结算与统计刷新保持现有语义。

本次本机验证使用隔离 SQLite 和独立 Redis；目标 PostgreSQL 迁移、容量、
公网代理以及 SMTP/GeeTest 仍需部署验收。完整记录见本机
`docs/security-performance-fixes-20261107.md`。

## 图寻投稿安全配置（2026-11-11）

投稿由服务端要求登录、绑定邮箱且验证完成；管理员身份也不绕过新投稿的邮箱要求。
代码默认开启，`LOCATION_SUBMISSIONS_ENABLED=false` 暂停新上传，既有待审图片和审核仍可使用。
浏览器从 `/api/runtime-config` 读取该开关，不再使用独立编译期开关。

部署前先备份数据库和资源，只由一个 `migrate` 实例执行新增的三个投稿表迁移，再更新应用实例。
迁移保留原 JSON、题库、贡献和历史成绩；旧待审图片通过资产台账保护原地址，不自动搬移或删除。
已被正式题目或历史记录引用的旧图片继续保留其公开历史；已公开内容不能追溯变为秘密。

私有目录为 `LOCATION_ASSET_DIR + '.submissions'`。Compose 的两个应用实例共享
`location-submissions` 命名卷，挂载在 `/app/location-assets.submissions`；必须将该卷与
数据库、`./data/location-assets` 一起备份和恢复，且目录须由非 root 应用用户可写。
禁止通过 Nginx `alias`、对象存储公共规则或 CDN 绕开 `/location-assets` 的应用保护检查，
更不能公开私有目录。私有读图使用本人/管理员 Cookie 权限、限流和 `private,no-store`；
该精确 GET/HEAD 路径不要求 PoW，避免浏览器 `<img>` 在通行凭证过期后无法刷新。

应用内已有共享 Redis 的投稿全站、IP、身份限流，图片接收和处理并发限制，45 秒接收总时限、
10 秒空闲时限、12 秒转码硬终止，以及每日/待审/字节额度。文件后缀和上传文件名均不参与磁盘路径；
PNG/JPEG/WebP 必须同时通过文件头、解码格式和像素检查，最终只写随机 UUID 命名的转码 WebP。
请求正文压缩被拒绝。发布和拒绝都有持久回执，禁止靠换请求 ID 重投已被判定为隐私/违规/版权问题的精确相同图片。

以下配置为起始保护阈值，不代表已测得的站点容量：

| 配置 | 默认值 |
| --- | --- |
| `LOCATION_SUBMISSION_MAX_PENDING` | 全站 1,000 条待审 |
| `LOCATION_SUBMISSION_MAX_BYTES` | 私有受管图片 512 MiB |
| `LOCATION_SUBMISSION_OWNER_DAILY` | 每账号每天 60 次新投稿（北京时间） |
| `LOCATION_SUBMISSION_TOTAL_DAILY` | 全站每天 1,000 次新投稿 |

既有每账号待审 100 条、每账号每小时 60 次请求、每 IP 每小时 120 次请求和输入字节额度保留。
新增短时准入为全站每分钟 120 次、每账号每分钟 30 次；公开图片每 IP 每分钟 600 次、全站每分钟 6,000 次。
使用真实流量和共享出口情况调节部署策略；Redis 错误时安全入口拒绝请求，不能开放失败绕过。
管理员 `/api/admin/location/metrics` 返回待审数量、最老待审时间、私有占用和额度，监控可以据此告警。

抗 DDoS 还需边缘保护。参考 [Nginx 配置](nginx-location-security.conf.example)，将其 http/server 段合入
实际 TLS 主机，先 `nginx -t`，再在隔离环境核验限流、慢上传和正常批次。示例保留应用的绝对上传时限，
关闭上传代理自动重试，限制接收连接与请求，且不记录参数/正文/Cookie/投稿元数据头。
合入时同时保留 `http` 下的 map/zone 和 `server` 下拒绝非标准投稿 POST 路径的 return 规则：
上传只允许 `/api/location/submissions`，大小写变体、尾部斜杠和该路径下的其他 POST 不得落入通用 API 代理。
投稿额度只计算 POST，读取/刷新待审列表不会占用上传请求或连接额度。
源站端口仍只绑定 loopback；经过 CDN 时，只信任其核实过的代理网段并正确恢复真实客户端 IP，
不要信任公网用户提供的转发头。CDN/WAF 应保护登录、PoW、投稿、图片及 WebSocket 入口，
启用供应商的网络层 DDoS 防护；应用限流不能阻止上游链路被打满。

Node 子进程只继承最小环境并限制 JS 权限、V8 堆、输入/输出和任务时间；原生图像库仍依赖
非 root、只读根目录和容器资源上限。它不等于完整的原生代码 OS 沙箱或病毒检测服务。
审核人员仍须检查隐私、违规内容、二维码及图片使用权。

2026-11-11：从 [Nginx 官方稳定版下载地址](https://nginx.org/download/nginx-1.30.6.zip) 获取 Windows
Nginx 1.30.6，在隔离目录对本参考配置运行 `nginx -t` 通过。已修复默认 map hash bucket 过小的问题；
验证日志为 `.local-data/verification/submission-security-20261111/tools/nginx-syntax.log`，下载及配置哈希记录为
同目录的 `nginx-validation.json`。只进行语法检查，未启动 Nginx 监听、Docker 引擎、应用真实代理配置或部署线上。
Linux/PostgreSQL、合入实际 TLS 主机后的完整配置、代理流量行为和目标主机容量仍需部署验收；
本机隔离测试和真实 HTTP 入口检查记录见主手册。

## GitHub Actions 发布

`.github/workflows/docker.yml` 在 pull request 上运行测试和完整的生产构建。
推送到 `main`、`v1.2.3` 形式的版本标签以及手动触发还会构建 `linux/amd64`
镜像并发布到 GHCR。

发布的标签包括：

- `main`：默认分支最新通过 CI 的开发构建
- `1.2.3`、`1.2`：Git 标签 `v1.2.3` 对应的正式版本与次版本系列
- `latest`：最新正式发布，推送 main 不更新它
- `sha-<12 位提交号>`：定位某次源码提交；同一提交重新构建时可能更新

根目录 `package.json` 的版本必须与 `vX.Y.Z` 标签一致，否则 CI 拒绝发布。
正式版本号链接到 GitHub Release，Release 说明由维护者随发布填写。

### 每日选手同步与运行记录维护（0.5.4 起）

先发布游戏服务，再更新私有爬虫。迁移服务创建 `scraper_runs` 和起始时间索引，两个应用实例启动时只核对结构。将此表与 `external_submission_requests`、`player_change_submissions`、`player_change_items`、`card_career_reviews`、`card_requests` 一同纳入 PostgreSQL 备份和恢复核验。运行记录不属于题库内容包，重放同步前应核对已有回执。

正式容器启用 `SCRAPER_REPORT_RUN=1`，使用已有的提交及写入权限上报全量同步摘要。后台「选手管理 → 爬虫运行记录」只显示最近 30 次，记录不含令牌、原始日志和选手明细。每天北京时间 04:00 开始，15 分钟后仍没有上报时，同时检查定时器、容器日志和 API 连接。运行超过 90 分钟仍无完成回执时核对本地报告。上报失败不会自动重放选手提交。维护时保留现有定时器和系统时区。

### 正式镜像核对
Actions 摘要记录版本、完整 Git hash 与镜像 digest。生产环境需要准确复现
镜像时，将 `.env` 中的 `IMAGE` 固定为：

```dotenv
IMAGE=ghcr.io/shnlfriberg/csgofriberg@sha256:实际镜像摘要
```

`migrate`、`app-1`、`app-2` 与题库导入工具共用该值。更新后分别检查两个
应用实例的 `/api/health`，其中 `version` 对象包含 `version`、`gitCommit`、
`builtAt`、`source`、`releaseTag` 和 `dirty`。首页显示当前浏览器加载的前端
构建，后台“资源版本 → 应用构建信息”按需查询服务端，便于识别旧页面或混合部署。

Docker 构建时必须传入 `OCI_REVISION`（完整 Git hash）、`OCI_VERSION` 和
`OCI_CREATED`（UTC ISO 时间）。正式构建另传 `RELEASE_TAG=vX.Y.Z`；开发构建
的 `OCI_VERSION` 为 `X.Y.Z-dev+g<7 位提交号>`。CI 自动生成并传入这些值，
OCI labels 与前后端产物共享这些输入，容器启动时不需要 Git 或运行时版本配置。
`OCI_SOURCE` 默认为本仓库地址；资源更新广播仍独立使用 `RESOURCE_VERSION`。

工作流使用 BuildKit 缓存，生成 provenance 并附带 SBOM。

现有双实例服务器要使用这次构建，可以把 Actions 摘要中的完整镜像地址写入部署目录
的 `.env` 中的 `IMAGE`，然后从含 `compose.yaml` 的目录运行
`sudo bash deploy/update.sh`。按部署示例把脚本与 Compose 文件放在一起的服务器使用
`sudo bash ./update.sh`。脚本拉取镜像、运行数据库结构迁移，依次替换两个应用实例并等待健康检查通过。

选手和时间线内容通过各自的管理后台导入。2026-12-04 核对私有内容仓库时，
其工作流只校验 `players.json`。游戏更新脚本没有从该仓库下载或导入题库的步骤。
服务器若另行安装了自动同步任务，其配置与运行记录需在服务器上查看。

重建已有正式版本时，在 Actions 的 `CI and Docker → Run workflow` 中选择 `main`，
将 `release_tag` 填为已有标签（如 `v0.3.9`）。工作流使用 main 上的最新编排，但测试与
镜像构建均检出该标签，版本、完整提交号与 SHA 镜像标签均来自实际检出内容；不会更新
Git 标签或 `main` 镜像标签。留空则构建所选分支。相同源码重建后的镜像 digest 可能不同。
