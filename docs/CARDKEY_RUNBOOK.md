# 卡密体系交接手册（Card Key Runbook）

上线时间：2026-12-05 19:30 CST｜模型：**卡密 = 邀请 + 时长**

---

## 1. 模型

- 会员权益判定**不变**：仍然看 `users.expires_at`（`lib/auth.js` 的 `vipOf`），老会员在期时间照旧生效，交接不断档。
- 兑换卡密 = 账户 `status='approved'` + 有效期顺延 N 天（在期用户从原到期日累加，过期/待审批用户从当前时间起算）。
- 新增字段：`users.member_source`（`legacy`=存量 / `card`=卡密 / `owner`=老板）。
- **所有者判定口径（严格）**：`users.username === 'OWNER_USERNAME(env)'`。不看 `is_owner`、不看后台密码——所以 7baobtc（也是 is_owner）无法生成/提取卡密。

## 2. 表结构

- `card_keys`：`code`(唯一) / `batch` 批次 / `days` 天数 / `note` 备注 / `status`(unused|used|revoked) / `created_by` / `used_by`+`used_username`+`used_at`
- `card_key_audit`：generate / redeem / revoke / migrate 全量审计
- `users_archived`：被消除账户的完整归档（含密码哈希），可回滚

## 3. API

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `POST /api/member/redeem` `{code}` | 会员登录 | 兑换；owner/permanent 账号拒绝（防浪费） |
| `GET /api/member/membership` | 会员登录 | 返回 vip + `member_source` |
| `POST /api/admin/cardkeys/generate` `{count,days,note}` | **requireCardOwner** | 批量生成，返回批次号+卡密数组 |
| `GET /api/admin/cardkeys?status=&batch=&limit=` | **requireCardOwner** | 台账+统计 |
| `POST /api/admin/cardkeys/revoke` `{code}` | **requireCardOwner** | 吊销未使用卡密 |
| `GET /api/admin/cardkeys/export?status=unused` | **requireCardOwner** | 导出 txt（卡密⇥天数⇥批次⇥备注） |

卡密格式：16 位 `XXXX-XXXX-XXXX-XXXX`，字符集已剔除 0/O/1/I 等易混字符，大小写与横杠自动归一。

## 4. 前端入口

- **会员侧**：「我的账户」页新增「卡密激活/续期」卡片；到期锁卡页可直接输入卡密激活（激活后自动刷新）。
- **所有者侧**：导航多出「🎟 卡密」页（仅 OWNER_USERNAME(env) 可见），含生成 / 台账 / 统计 / 吊销 / 导出下载。

## 5. 日常操作

```bash
# 生成（也可以直接用页面）
curl -X POST https://7baobtc.com/api/admin/cardkeys/generate \
  -b "<OWNER_USERNAME(env) 的用户会话 cookie>" \
  -H 'Content-Type: application/json' \
  -d '{"count":20,"days":30,"note":"12月推广"}'
```
- 页面生成后点「复制」或「下载 txt」发给客户即可。
- 客户投诉卡密无效：先查台账（卡密管理页搜码），看状态是 used / revoked / 拼错。
- **已使用的卡不能吊销**；要收回某会员权益，直接在后台把该用户到期时间改掉。

## 6. 本次迁移记录（2026-12-05）

- 备份：`backups/db/w1-precard-20261205-1917.db`（全库 2.0G）+ `backups/users-precard-*.json`（15 户清单）
- **消除**：`Bluebbb`（#11，过期 18 天）→ 完整归档到 `users_archived`（含密码哈希），sessions 已清理
- **保留**：在期会员 8 人 + 老板 2 人（权益不变，打 `legacy`/`owner` 基线）；pending 账户 4 人（xiaolaotou / q791257452 / pentesttest01 / w32441）——他们现在需要一张卡密才能激活，不再依赖人工审批

## 7. 回滚路径

```bash
# 整库回滚（会丢掉迁移后所有写入，慎用）
pm2 stop w1-board
cp backups/db/w1-precard-20261205-1917.db data/w1.db
pm2 restart w1-board
```
- 只想恢复 Bluebbb：从 `users_archived` 取该行插回 `users` 即可（归档表就是为这个设计的）。
- 代码回滚：`lib/cardkey.js` / `lib/auth.js.bak-card` / `lib/routes.js.bak-card` / `public/app.js.bak-cardkey` 均有备份。

## 8. 验收结论（全部实测）

- 单元回归 22/22（生成/兑换/顺延/并发防重/吊销/导出/owner 拒绝）
- HTTP 层 11/11：未登录 401、is_owner 但非本号 403、普通会员 403、本号全通、兑换幂等
- `/healthz` 200；前端 `app.js` 已带 `PANELS.cardkeys`（浏览器强刷 Ctrl+F5 生效）

## 9. 注册赠送（2026-12-05 19:40 追加）

- 新用户注册立即生效：status=approved，expires_at = 注册时刻 + REG_GIFT_DAYS 天（默认 7，.env 加 REG_GIFT_DAYS=N 可改，设 0 关闭赠送），member_source=trial。
- 7 天到期后，锁卡页出现卡密输入框，用卡密续期（这是卡密体系的转化入口）。
- 老的 4 个 pending 账户（注册于改动前）不受影响：仍需管理员审批，或让他们重新注册拿 7 天。
- 防滥用：注册限频每 IP 5 次/窗口（auth.js 里 REG_MAX / REG_WINDOW_MS）。
- 前端文案已同步：注册按钮「注册（送 7 天会员）」、成功提示、到期锁卡提示。

## 10. 取消人工批准（2026-12-05 19:40 追加）

- 注册即生效，**人工批准机制整体移除**：
  - `auth.js` 登录侧的 pending 403 分支删除；`requireAuth` 只拦 `rejected`（封禁仍可用）。
  - `POST /api/admin/users/:id/approve|reject` 两个接口删除（delete/expiry/permanent/bt-open/owner 保留）。
  - 后台用户表里的「批准/拒绝」按钮移除。
- 存量 pending 账户已于当晚由后台清理（不在库中）。
- 安全收口：`/api/okx/*`（个人交易面）从 `requireVip` 改为 `requireCardOwner`（仅 OWNER_USERNAME(env)）——当前该组路由本就被策略层 410 拦截，此改动是双保险。
- 备份：`*.bak-noapp`。
