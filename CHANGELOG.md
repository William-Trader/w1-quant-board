# Changelog

W1 量化看板的版本演进记录。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [Unreleased]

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
