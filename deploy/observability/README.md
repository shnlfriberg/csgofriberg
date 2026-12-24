# 弗一把 · 单机可观测平台

独立 Compose，不随游戏发布启停。适用于使用 systemd、cgroup v2 和 Docker systemd 驱动的 Linux 生产机。仅将 Grafana 映射到宿主机 `127.0.0.1:3300`。Grafana、VictoriaMetrics、Loki 和 Alloy 不接入游戏网络；两个数据库 exporter 同时接入游戏和监控网络。基础总览不依赖游戏版本，玩法与接口面板需要支持指标导出的游戏镜像。

## 首次安装

先确认部署机使用 `csgofriberg_default`，游戏 Compose 项目名是 `csgofriberg`，两个实例的容器端口 `3000` 映射至宿主机回环地址；默认 Redis 无需单独口令。非默认数据库名在监控 Compose 目录独立设置 `POSTGRES_DB`，不要复制业务 `.env`。需要 Python 3.9+、OpenSSL、Docker Compose、root 权限。只在目标机独立目录运行，不要从开发工作区执行 `prepare.sh`。

1. 将本目录的配置与脚本复制到新建的 `/opt/observability`，目录由 root 持有且权限为 `0700`。不要覆盖已存在的 `private/`、`signals/` 或 `*-data/`。准备脚本使用 PostgreSQL 容器本地管理连接，在事务中创建独立 `friberg_metrics` 登录角色，授予 `pg_monitor`、限制 3 条连接；不授予业务表权限。若角色已存在且本地缺少密钥，先核实原部署，不覆盖原角色。
2. 检查 `/etc/systemd/system/friberg-signals.*` 未被别的部署占用，再执行：

```bash
cd /opt/observability
docker compose config -q
docker compose pull
bash prepare.sh
install -m 0644 friberg-signals.service friberg-signals.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now friberg-signals.timer
docker compose up -d
```

3. 等至少 3 分钟，执行 `python3 -I check.py`。它通过 Grafana API 校验仪表盘每个查询、两实例就绪、所有抓取目标、数据库及告警规则。发布期间的短暂缺测可能需要再等一次评估周期。初始密码变更后改用 `python3 -I check.py --prompt`，交互输入当前密码。

## 玩法与接口

从生产总览顶部进入「玩法与接口」，或访问 `/d/friberg-game`。升级旧监控栈时先备份配置，更新 `compose.yaml`、`alerts.yaml`、两个仪表盘 JSON、`collect.py` 和 `check.py`，执行 `docker compose config -q` 和 `docker compose up -d --no-deps grafana`。保留原数据、密钥、采集定时器和游戏进程。回退时恢复原配置并只重建 Grafana。

1. **先更新监控。** 旧游戏镜像没有 `io.friberg.game-metrics=1` 标签，采集器跳过业务数据，面板显示等待，缺测不等于零流量。`python3 -I check.py` 仍检查总览和所有新查询能否执行。
2. **按正常发布流程更新游戏双实例。** 新镜像默认 `GAME_METRICS=1`。进程每 30 秒在容器已有的 `/tmp` 内原子替换权限为 `0600` 的 `friberg-game.json`。宿主机通过 `docker cp` 读取快照，不开放指标端口，也不使用管理员 API 或浏览器 Cookie。单文件上限 1 MiB，超过 90 秒或无法解析时标记该实例导出失败，仍保留基础监控。带标签镜像若单独关闭导出会触发异常告警。
3. **完成滚动发布后等待两到三个采样周期**，运行 `python3 -I check.py --require-game`（已改密码时追加 `--prompt`）。要求两实例均有新快照、连接池和事件循环指标，且存在全站在线及玩法数据。排查时先核对 `systemctl status friberg-signals.timer`，再查看 `grep -E '^friberg_(game_export_up|presence_up)' signals/friberg.prom`。没有相应流量时，接口、ACK、匹配的分位数可为空，不应为验收向生产灌入样本。

- 全站在线人数按身份去重；采集器只取最新有效的共享快照，不相加。各玩法口径沿用后台在线概览，房间数、单人活跃局和每日在玩数不能混算人数。Redis 读取超过 3 秒则本轮跳过在线快照，进程指标继续上报。
- HTTP 仅导出 API 模板，不含健康检查。Socket ACK 统计收到事件至第一次调用回调的服务端耗时，不是客户端 RTT。先对各实例计数器求速率，再按桶合并估算分位数。HTTP 与 ACK 最后一个有限桶为 5 秒，匹配为 300 秒；尾部落入溢出桶时不能从分位数推断实际最大耗时。
- 经典、图寻、接龙、卡牌的随机匹配每次成功配对只记录先入队方的等待时间。未配对、取消和超时不计入。流量是 Node 层字节数，不代表公网账单。
- 「玩法与接口」的内存面板需同步更新 `collect.py`、`game.json` 和游戏镜像。旧快照仍可采集原指标。`friberg_heap_after_major_gc_bytes` 记录主线程最近一批 Major GC 的异步回调读数，首次回收前缺测，采样时刻见 `friberg_major_gc_sample_timestamp_seconds`。`friberg_old_space_used_bytes` 仅覆盖 V8 的 `old_space`，`friberg_rss_bytes` 覆盖整个进程。ArrayBuffer 已计入 external。
- 九宫格缓存使用 `{game="grid",cache="roster"}` 过滤。`friberg_cache_entries` 每实例最多 2，`friberg_cache_bytes` 统计候选池的序列化字节，最多 2 MiB。`friberg_cache_builds_total`、`friberg_cache_hits_total`、`friberg_cache_coalesced_total`、`friberg_cache_evictions_total` 和 `friberg_cache_oversized_total` 分别统计构建、命中、并发复用、淘汰和超限跳过缓存的次数。

## 登录和告警

在 Netcatty 的 SSH 连接上建立本地转发：本机 `127.0.0.1:3300` → 远端 `127.0.0.1:3300`。浏览器访问 `http://127.0.0.1:3300/d/friberg-overview`。管理员 `admin` 的随机初始密码位于服务器 `private/grafana`，仅在自己的私密终端读取。首次进入后修改密码。该文件只用于初次初始化，不能通过改文件重置已有 Grafana 数据库。

告警在 Grafana 内评估：实例、抓取、数据源或采集时效异常持续 2 分钟；系统盘可用低于 25%、主机可用内存低于 15%、业务容器工作集或数据库连接比例高于 85% 持续 5 分钟。尚需在 Grafana 的 Alerting 中指定联系点、通知策略并测试投递。整机中断不能由同机告警覆盖，另从站外探测首页和 `/api/health/ready`。

## 采集边界

- VictoriaMetrics 直接按 30 秒周期抓取指标，保留 90 天，文件系统剩余 25 GB 时停止写入。Loki 使用本机 TSDB，保留 14 天。保留期不是硬配额，需监控系统盘余量并定期检查 `du -sh *-data`。
- systemd 每 30 秒从宿主机采集两实例、PostgreSQL 和 Redis 的 cgroup v2 指标，通过 Node Exporter textfile 输出。监控容器不挂载 Docker socket。工作集按 `memory.current - inactive_file` 估算，触及上限不等于 OOM。
- 只提取两个应用最近一个采样周期内各至多 100 行中的受支持事件类别；不保存请求正文、原始异常、SQL 或凭据。最长回看 120 秒。另每 5 分钟写就绪心跳，失败时每轮记录。由 Alloy 读取已过滤文件再发至 Loki。这里不是完整审计日志，也不包含业务 Trace 或浏览器监控。
- `docker compose ps`、`systemctl status friberg-signals.timer`、`journalctl -u friberg-signals.service` 用于巡检。修改 `collect.py` 后下一轮自动生效。更新固定摘要前保留旧配置，更新配置后只重建有变动的监控服务。不要对业务项目执行 `down`。

## 停用及恢复

在 `/opt/observability` 执行 `systemctl disable --now friberg-signals.timer`、`docker compose down`，保留全部数据、角色及凭据；恢复时重新启动 timer 和监控 Compose。长期停用可由数据库管理员将 `friberg_metrics` 设为 `NOLOGIN`。不要删除游戏数据目录。

数据库容器的在线调额独立于监控。`docker update --memory 1g --memory-swap 1408m csgofriberg-postgres-1` 保留原 384 MiB 的额外 swap 额度，不重启数据库。重启容器仍有效，但**重新创建**时由部署使用的 Compose 配置决定。使用含 `POSTGRES_MEM_LIMIT` 的主 Compose 时，在业务部署的环境设置 `POSTGRES_MEM_LIMIT=1g`，用 `docker compose -f compose.yaml config -q` 验证。`mem_limit` 不改变 PostgreSQL 内部的 `shared_buffers` 等参数。若要降回原限制，应先确认当前使用量和可回收缓存，安排维护窗口，避免直接压低导致 OOM。
