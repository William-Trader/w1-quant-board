#!/usr/bin/env node
'use strict';
/**
 * verify_cardkey_http.js — 卡密体系 HTTP 层验收（用临时账号，测完自清理）
 * 验证：owner 才能生成/提取；is_owner 但非 owner 账号 → 403；普通会员 → 403；未登录 → 401；
 *       兑换接口正常 + 幂等拒绝。
 */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const auth = require('../lib/auth');
const cardkey = require('../lib/cardkey');

const BASE = 'http://127.0.0.1:3300';
const db = new Database(path.join(ROOT, 'data', 'w1.db'));
db.pragma('busy_timeout = 8000');

let fails = 0;
function chk(name, cond, detail) {
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}` + (cond ? '' : ' -> ' + (detail || '')));
  if (!cond) fails++;
}

async function main() {
  cardkey.ensureSchema(db);
  const now = Date.now();
  // 幂等：清掉上次中断残留的临时数据
  db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id IN (SELECT id FROM users WHERE username='cardtest_tmp')").run();
  db.prepare("DELETE FROM card_keys WHERE note='HTTP验收' AND status='unused'").run();
  db.prepare("DELETE FROM users WHERE username='cardtest_tmp'").run();
  // 临时账号
  const ins = db.prepare(`INSERT INTO users(username,password_hash,status,expires_at,permanent,is_owner,created_at)
    VALUES(?,?,?,?,?,?,?)`).run('cardtest_tmp', 'x', 'approved', now + 7 * 86400000, 0, 0, now);
  const tmpId = Number(ins.lastInsertRowid);
  const owner = db.prepare('SELECT * FROM users WHERE username=?').get(cardkey.OWNER_USERNAME);
  const otherOwner = db.prepare('SELECT * FROM users WHERE username=?').get('7baobtc');

  const mkCookie = (user) => {
    const s = auth.createSession(db, 'user', user.id);
    return auth.USER_COOKIE + '=' + s.token;
  };
  const ownerCookie = mkCookie(owner);
  const otherCookie = mkCookie(otherOwner);
  const tmpCookie = mkCookie({ id: tmpId });
  const memberCookie = mkCookie(db.prepare('SELECT * FROM users WHERE status=? AND is_owner=0 AND username!=? LIMIT 1').get('approved', 'cardtest_tmp'));

  const call = async (method, p, cookie, body) => {
    const res = await fetch(BASE + p, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 文本接口 */ }
    return { status: res.status, json, text: json ? null : text };
  };

  // 1. 权限口径
  const noAuth = await call('GET', '/api/admin/cardkeys', null);
  chk('未登录访问卡密列表 → 401', noAuth.status === 401, noAuth.status);
  const other = await call('GET', '/api/admin/cardkeys', otherCookie);
  chk('is_owner 但非 owner 账号 → 403', other.status === 403, JSON.stringify(other.json).slice(0, 80));
  const normal = await call('GET', '/api/admin/cardkeys', memberCookie);
  chk('普通会员访问卡密 → 403', normal.status === 403, normal.status);
  const ownerList = await call('GET', '/api/admin/cardkeys', ownerCookie);
  chk('所有者账号可读卡密列表', ownerList.status === 200 && ownerList.json.ok === true, ownerList.status);

  // 2. 生成
  const gen = await call('POST', '/api/admin/cardkeys/generate', ownerCookie, { count: 2, days: 1, note: 'HTTP验收' });
  chk('所有者账号可生成', gen.status === 200 && gen.json.codes.length === 2, JSON.stringify(gen.json).slice(0, 80));
  const code = gen.json.codes[0];

  // 3. 兑换（临时账号）
  const redeem1 = await call('POST', '/api/member/redeem', tmpCookie, { code });
  chk('临时账号兑换成功', redeem1.status === 200 && redeem1.json.ok === true, JSON.stringify(redeem1.json).slice(0, 100));
  const after = db.prepare('SELECT expires_at, status, member_source FROM users WHERE id=?').get(tmpId);
  chk('兑换后有效期顺延 1 天', Math.abs(after.expires_at - (now + 8 * 86400000)) < 1500, after.expires_at);
  chk('兑换后 member_source=card', after.member_source === 'card');
  const redeem2 = await call('POST', '/api/member/redeem', tmpCookie, { code });
  chk('同码二次兑换 → 400 code_used', redeem2.status === 400 && redeem2.json.error === 'code_used', JSON.stringify(redeem2.json).slice(0, 80));

  // 4. membership 查询
  const ms = await call('GET', '/api/member/membership', tmpCookie);
  chk('membership 接口返回卡密来源', ms.status === 200 && ms.json.member_source === 'card', JSON.stringify(ms.json).slice(0, 100));

  // 5. 导出（owner）
  const exp = await call('GET', '/api/admin/cardkeys/export', ownerCookie);
  chk('所有者账号可导出文本', exp.status === 200 && exp.text && exp.text.includes('# W1 卡密导出'), exp.status);

  // ---- 清理 ----
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id IN (?,?)").run(tmpId, otherOwner.id);
    db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=?").run(owner.id);
    db.prepare('DELETE FROM card_keys WHERE code=?').run(code);
    db.prepare('DELETE FROM users WHERE id=?').run(tmpId);
  });
  tx();
  console.log('清理完成：临时账号/会话/验收卡密已删除');
  db.close();
  console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error('fatal:', e.message); process.exit(1); });
