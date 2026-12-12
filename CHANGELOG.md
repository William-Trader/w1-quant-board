# Changelog

W1 量化看板的版本演进记录。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [Unreleased]

## [6.3.1] - 2026-12-12

### Fixed（DeepSeek-V4.1-Flash 适配）
- **AI 正文为空 / 长文被截断**：4.1 Flash 默认思考强度 `high`，思维链会先吃掉 `max_tokens` 额度，导致短任务返回空正文（`empty_completion`）、日报返回不闭合 JSON（`[daily] 生成失败: json parse`）。`lib/ai.js` 的 `chatOnce()` 新增 `reasoning_effort` 支持并默认压到 `low`（`DEEPSEEK_EFFORT` 可覆盖，设 `off` 不带该参数）；非 reasoner 分支默认额度 1600→2400，长文任务（`daily-analysis` / `hero-brief`）预算 3000/6000→4000/8000。
- **端点兼容回退**：`reasoning_effort` 仅 DeepSeek 4.x 识别，其他 OpenAI 兼容端点会返回 400。现遇到 400 自动去掉该参数重发一次，换端点不会直接失败。
- **补数脚本同源修复**：`scripts/backfill_daily_analysis.py` 的 `MODEL` 改为 `deepseek-flash` 并带 `reasoning_effort=low`，避免历史补齐再次出现正文截断。

### Changed（模型统一）
- 全仓库 `deepseek-v4-flash` → `deepseek-flash`：`lib/` 8 处 + `scripts/` 5 处，与 `.env` 的 `DEEPSEEK_MODEL`、`DEEPSEEK_MODEL_REASON`、`TIANJI_AI_MODEL`、`NEWS_LLM_MODEL` 口径对齐；`.env` 新增 `DEEPSEEK_EFFORT=low`。

### Verified
- 日报 JSON 场景实测：一次成功、2.7 秒、`sentiment/label/color/summary/conclusion/btc/eth` 字段齐全且可解析（此前为 `empty_completion` 重试后才偶发成功）。
- `npm test` 全套 0 失败；改动文件 `node --check` 全过。
- 历史数据补齐 8 天（11-13~11-19、12-11）写入 `daily_analysis`，缺口归零、`details/btc/eth` 三列 JSON 全部可解析。

## [6.3.0] - 2026-12-07

### Added（卡密管理后台专业版）
- 后端：`list()` 支持搜索（code / 批次 / 备注 / 使用者）、分页、排序，新增 `listCount()`；`stats()` 增加核销率 `used_rate` 与近 7 日生成趋势 `trend`；新增 `auditList()` 审计查询（action / actor / 关键词筛选 + 分页）与 `revokeBatch()` 批量吊销（逐条写审计）。
- 路由：`GET /api/admin/cardkeys` 返回 `total/page` 元数据；新增 `GET /api/admin/cardkeys/audit`、`POST /api/admin/cardkeys/revoke-batch`。
- 前端 `PANELS.cardkeys` 重写：6 张统计卡 + 近 7 日趋势条 + 批次概览表（含使用率进度条）；三分区 Tab（台账 / 生成 / 审计）；台账支持 300ms 防抖搜索、状态筛选、排序升降序、分页与批量选中吊销；审计页为全量时间线、按 action 着色、支持筛选翻页；新增 `ck-*` 系列样式复用现有设计变量。

### Verified
- 卡密回归测试 11 组全过，敏感信息扫描无命中。


## [6.2.3] - 2026-12-07

### Changed（口径彻底统一为单一来源）
- **8币立场页统一合约口径**：此前 headline 基于合约涨跌、卡片展示现货涨跌，同一页两个数字对不上。v6.2.2 的「合约口径」标注补丁已移除；`/api/coins` 价格与涨跌现在统一取同一份 Coinglass 合约快照，与 headline 完全同源，卡片涨跌精度对齐到 1 位小数。实测 8 币 headline 数字与 change_24h 全部一致。
- **BTC 占比统一为市值口径**：新增权威函数 `btcMarketDominance()`，overview / etf-flows 的 `proxies.btc_dominance` 统一取 market_global 实时库（约 54.6%，CoinGecko），彻底移除「用 BTC OI/总 OI（约 45%）兜底」的混口径逻辑。oi-summary 移除歧义的 `btc_dominance`，只保留语义明确的 `btc_oi_share_pct`（OI 份额），前端同步去除 fallback。至此 `btc_dominance` 全系统只有一个含义：市值占比。

### Verified
- 8 币 headline 与卡片涨跌 1:1 一致（8/8）；四端点占比口径统一（overview/etf-flows/market-global 均 54.6%，oi 份额独立 44.5%）；与 OKX 合约价、CoinGecko 54.56% 交叉验证贴合；单测全绿；104 个 GET 端点 0 异常；外网 HTTPS 与安全门禁正常；已移除 v6.2.2 的 basis-tag 补丁 CSS。

## [6.2.2] - 2026-12-07

### Fixed（行情计算口径统一）
- **资金费率单位 100 倍偏差**：`/api/coin/analysis` 的 `positioning.funding` 原样返回 Coinglass 百分数（-0.006229），与全系统小数约定（-0.00006229）不一致，导致币种分析页费率显示差 100 倍。统一 ÷100 对齐，前端 `(funding*100).toFixed(4)+%` 展示，并与 `/api/sentiment-extra` 交叉验证一致。
- **BTC 占比口径混淆**：`/api/oi-summary` 的 `btc_dominance`（约 44.6%）实为 BTC 未平仓合约占全市场 OI 的份额，前端却标注为「BTC 市占率」，与真实市值占比（CoinGecko 约 54.6%）冲突。新增语义明确的 `btc_oi_share_pct`（保留 `btc_dominance` 兼容），前端标签改为「BTC OI 份额」。
- **立场涨跌与卡片涨跌口径不一**：8 币立场 headline 基于合约 24h 涨跌、卡片展示现货涨跌，两个数字对不上引发困惑。`/api/coins` 显式返回 `change_24h_futures` 与 `price_basis`，前端为 headline 加「合约口径」标注，保留双口径透明。

### Changed（个人中心「简洁清爽」）
- `PANELS.account` 弱化强渐变与发光、缩小头像/大数字、统一留白与卡片间距、按钮改扁平；补充 520px 移动端适配。只做样式覆盖不改结构，便于回滚。

### Verified
- 单元测试 10 组全绿；11 个前端资源全 200；104 个 GET 端点 0 异常（44×200 + 59×鉴权门禁 + 1×参数）；费率/占比与 OKX、CoinGecko 实盘交叉验证一致（BTC 占比 54.6% vs 真实 54.62%）；外网 HTTPS 三处修复均生效；安全门禁完好。

## [6.2.1] - 2026-12-06

### Security
- **owner 账号脱敏**：原先硬编码在 8 个源码文件中的所有者账号（`lib/cardkey.js`、`lib/auth.js`、`public/app.js`、测试脚本、文档等）改为从 `.env` 的 `OWNER_USERNAME` 读取；`.env.example` 仅保留 `CHANGE_ME` 占位，真实值不入库。
- 前端改用后端下发的 `is_card_owner` 标志判断卡密权限，不再依赖客户端硬编码账号。
- 修正历史提交作者归属：全部提交统一到 `William-Trader <331161833+William-Trader@users.noreply.github.com>`，贡献图正确显示。

### Changed
- 同步开发版工作区改动（66 项）到主分支，涵盖数据采集、分析引擎、前端与脚本更新。
- 恢复 `.mailmap`、4 张说明截图与 6 个工具脚本，避免分支覆盖时丢失内容。
- `.gitignore` 增加 `w1.db`、`__pycache__/`、`*.pyc`，运行时产物不再入库。

### Verified
- 卡密回归测试 11 组全部通过；线上 pm2 reload 后接口 HTTP 200，服务正常。

## [6.2.0] - 2026-11-18

### Added
- Coinglass 自适应限流 / 熔断 / 自愈；今日分析、币种分析、观点演化、情报卡片流。
- 通知适配器（告警推送）。

### Changed
- 清理根目录死代码与散落的 `.bak` 备份；移除零字节 DB 空壳。

## [6.1.0] - 2026-10-25

### Added
- 研究 / 交易支持 Hub：体制实验室、仓位压力、新闻冲击、跨资产、回放、风险舱。
- 统一告警中心：自适应阈值、评分卡、SLO、`/metrics`、跨源一致性校验。
- 分组式 7 页签导航：Today / Market Map / Events / Cross-Asset / Watchlist。

### Changed
- 移除实盘信号 / 实盘控制 / 回测 / 预言机四个页签（迁至 L1）。
- 新增公开 `/api/health/sources` 与看板顶部数据源红绿灯。
- 历史载荷压缩 + 透明解压层 + 数据质量评分 + JSON gzip；大表行数改用 `MAX(rowid)` 近似，接口首调 2.9s → 1.0s。
- Coinglass 令牌桶限流（`CG_RPM`）+ 429 全局冷却，抑制限流风暴。
- 单体 `index.html` 拆分为 `app.css` / `app.js` + 版本号缓存失效（437KB → 4KB）。
- 支持 `LOG_FORMAT=json` 结构化日志（默认文本，向后兼容）。

### Fixed
- 新闻去重与英文情绪判定；兼容 LSR 表的 BTCUSDT 符号后缀，压力分恢复 LSR 分量。
- 恢复被研究 CSS 覆盖的 `app.css`。

## [5.0.0] - 2026-08-09

### Added
- W1 量化看板基线：算法修复、测试、回测、CI 基建。
- 指标战绩页：W1~W4 四窗口完整回测、净值曲线、逐笔明细、对照组与评分拆解。
- FR 数据基建：`funding_history` / `lsr_history` 轻量历史表（90 天），回测引擎接入历史因子。
- `fear_greed` 采集增加 alternative.me 备用源，Coinglass 限流时兜底。

### Security
- `.env` 权限收紧至 600；`.env.example`、`deploy.sh` 脱敏；`gitignore` 密钥防护。
- 反造假审计修复：修复 FGI 时间戳单位错配导致未来函数隐患；净值口径改为真实结算，废弃夸大的简化模型；252/252 样本逐条复现。

### Changed
- 策略 v3 升级 + OKX 实盘控制 + 采集层 bug 修复。
- 系统工程化清理：归档备份与调试文件，清理 cron 死任务与 DB 残留，新增日志轮转配置。

---

_说明：v5.0 之前为私有开发阶段，未纳入公开仓库历史。完整逐提交记录见 `git log`。_
