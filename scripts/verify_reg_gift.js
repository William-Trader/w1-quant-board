#!/usr/bin/env node
'use strict';
/** verify_reg_gift.js — 注册赠送 7 天的 HTTP 端到端验收（临时账号自清理） */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const auth = require('../lib/auth');

const BASE = 'http://127.0.0.1:3300';
const db = new Database(path.join(ROOT, 'data', 'w1.db'));
db.pragma('busy_timeout = 8000');

let fails = 0;
function chk(name, cond, detail) {
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}` + (cond ? '' : ' -> ' + (detail || '')));
  if (!cond) fails++;
}

async function main() {
  const uname = 'gifttest_' + Date.now().toString(36).slice(-6);
  const now = Date.now();

  // 1. 注册
  const reg = await fetch(BASE + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: uname, password: 'gifttest123', nickname: '赠送验收' })
  });
  const rj = await reg.json();
  chk('注册成功', reg.status === 200 && rj.ok === true, JSON.stringify(rj).slice(0, 100));
  chk('status=approved（无需人工审批）', rj.status === 'approved', rj.status);
  chk('gift_days=7', rj.gift_days === 7, rj.gift_days);
  chk('expires_at ≈ now+7天', Math.abs(rj.expires_at - (now + 7 * 86400000)) < 2000, rj.expires_at);
  chk('文案已更新', /赠送 7 天/.test(rj.message || ''), rj.message);

  // 2. 立即登录（不再被 pending 门拦）
  const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: uname, password: 'gifttest123' })
  });
  const lj = await login.json();
  const setCookie = login.headers.get('set-cookie') || '';
  const m = setCookie.match(/w1_session=([^;]+)/);
  chk('注册后立即可登录', login.status === 200 && lj.ok === true && m, login.status + ' ' + JSON.stringify(lj).slice(0, 80));

  // 3. membership：来源=trial，等级 normal，≈7 天
  const ms = await fetch(BASE + '/api/member/membership', { headers: { Cookie: 'w1_session=' + (m ? m[1] : '') } });
  const mj = await ms.json();
  chk('member_source=trial', mj.member_source === 'trial', JSON.stringify(mj).slice(0, 120));
  chk('vip 等级=normal（7 天）', mj.vip && mj.vip.level === 'normal', mj.vip && mj.vip.level);

  // 4. 会员接口可用（requireVip 通过）
  const lsr = await fetch(BASE + '/api/member/lsr', { headers: { Cookie: 'w1_session=' + (m ? m[1] : '') } });
  chk('会员栏目可访问（requireVip 通过）', lsr.status === 200, lsr.status);

  // ---- 清理 ----
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=(SELECT id FROM users WHERE username=?)").run(uname);
    db.prepare('DELETE FROM users WHERE username=?').run(uname);
  });
  tx();
  console.log('清理完成：验收账号已删除');
  db.close();
  console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
  process.exit(fails ? 1 : 0);
}

main().catch(e => { console.error('fatal:', e.message); process.exit(1); });
