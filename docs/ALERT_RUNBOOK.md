# W1 告警处置 Runbook（自动修复智能体专用）

原则：只做可逆、低风险动作；宁可上报，不猜、不删、不改配置。

## 1. 先跑自愈引擎
```
cd /home/ubuntu/w1-board && flock -n /tmp/alert_autofix_agent.lock node scripts/alert_autofix.js
```
输出字段：`api_ok`、`stale`（断供表）、`repairs`（已做动作）、`swept`（收敛条数）、`open_alerts`。
`open_alerts=0` 且无 `failed` → 结束，回复 NO_REPLY。

## 2. 按告警类型处置

| 告警 | 含义 | 允许动作 |
|---|---|---|
| `health`（某表断供） | 采集失败或上游限流 | 先跑自愈引擎对应采集；仍失败则重跑一次该 JOBS 任务；持续 >2h 才重启 w1-board |
| `PM2服务离线` | 进程挂了 | `pm2 restart <name> --update-env`，只限 w1-board / btc-oracle / search-server |
| `w1-board API 无响应` | 站点进程假死 | 先 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3300/healthz`；非 200 才重启 w1-board |
| `磁盘占用 >85%` | 空间不足 | 只清 `/tmp` 下 >7 天日志与 `/home/ubuntu/w1-board/logs/*.log.*`；禁止删 DB/备份 |
| `skyeye:*` | 行情事件播报（一次性） | 不需要修复；超过 24h 仍 open 可置 resolved，备注 auto-swept |
| `market_watch:*` / `alt_radar` | 监测播报（一次性） | 同上；不需要重启任何服务 |
| `源健康 ok=0` 连续 | 上游/代理问题 | 检查 mihomo 代理 `systemctl is-active mihomo-proxy`；不要改代理配置 |

## 3. 明确禁止
- 禁止 `VACUUM`、删库、删 `data/*.db`、删 `backups/`。
- 禁止修改 `.env`、crontab、nginx、pm2 启动参数。
- 禁止重启整机、禁止 `pm2 delete`。
- 禁止把 P1 告警直接静默超过 1h 来“消除”告警；只能 resolved 并写明原因。

## 4. 结束条件
- 修复成功：简短记录动作 + 重跑第 1 步确认，回复 NO_REPLY。
- 仍失败：只回复一行 `需人工: <表名/进程> <原因>`。

## 5. 新增哨兵：报表缺口 / 模型余额 / token 成本（2026-12-05 事故后）

**事故**：DeepSeek 余额耗尽 → 4 个定时分析任务连续失败 14~15 天，前端「每日分析 / 姿态曲线 / 观点历史」三张卡出现空洞，但全系统无告警，只在 `/tmp/*.log` 里沉默。

**哨兵**：`scripts/report_guard.js`（crontab 每 2 小时 `:13` 跑一次；每天 09:10 带 `--fix`）

| 检查项 | 触发条件 | 级别 | dedup_key |
|---|---|---|---|
| 报表缺口 | 近 7 天 `daily_analysis` / `verdict_daily` / `hero_brief_self` 缺日期 | P1 / P1 / P2 | `report:<table>` |
| 模型余额 | 任一 DEEPSEEK key 余额 ≤ 5 元或不可用 | P1 | `llm:balance_low` |
| 定时任务连续失败 | openclaw `consecutive_errors >= 3` | P2 | `llm:cron_fail:<name>` |
| 当日 token 成本 | 当日合计 > 80 万 token | P2 | `cost:daily_tokens` |

处置：
```bash
cd /home/ubuntu/w1-board
node scripts/report_guard.js --json          # 只读体检，输出全部检查项
node scripts/report_guard.js --fix           # 自动补齐缺日（会消耗模型额度，余额 ≤5 元时自动跳过）
GUARD_LOOKBACK=30 node scripts/report_guard.js --json   # 拉长回看窗口查历史空洞
```
- 余额不足：充值 https://platform.deepseek.com/top_up ，三把 key 都要充（A/B 双 key + openclaw 网关 key）。
- 报表缺口：优先 `--fix`；若 `--fix` 失败，看 `/tmp/report_guard.log` 与 `/tmp/bf_da.log`。
- 阈值可用环境变量覆盖：`GUARD_BALANCE_FLOOR`、`GUARD_DAILY_TOKEN_CAP`、`GUARD_LOOKBACK`。

## 6. 数据口径坑（写任何分析/补齐脚本必看）

1. **时间戳单位不统一**：`news_hist.ts` / `macro_indicators_cache.ts` / `fear_greed.ts` 是**秒**；K线、OI、`fgi_hist.ts` 是**毫秒**。按毫秒查秒级表会静默命中最新一行 → 等于偷看未来。
2. **`futures_markets.payload` 是 gzip blob**（`1f 8b` 开头），直接 `json.loads` 会报 UnicodeDecodeError，必须 `gzip.decompress` 后再解。
3. **5m 与 4h 的成交量口径不一致**（同一时段求和相差数倍），不要用 `v*c` 当成交额。
4. 补齐脚本：`scripts/backfill_daily_analysis.py`（每日分析）、`scripts/backfill_frontend_rows.py`（姿态曲线 + 观点历史，纯结构、不调模型）、`scripts/backfill_reports.py` + `scripts/gen_llm_reports.py`（日报/美联储/美股/周报文本）。
5. 所有补齐行带 `backfill` 标记（`details.backfill` / `ai_source='backfill'` / `source='backfill'`），可与原始行区分。
