#!/usr/bin/env node
'use strict';
/**
 * test_cardkey.js — 卡密机制的回归测试（用临时库副本，不碰生产库）
 * 用法：node scripts/test_cardkey.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const cardkey = require('../lib/cardkey');
const { OWNER_USERNAME } = cardkey;

let fails = 0;
function ok(name, cond, detail) {
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}` + (cond ? '' : ' -> ' + (detail || '')));
  if (!cond) fails++;
}

// 造一个干净临时库
const tmp = path.join(os.tmpdir(), 'cardkey-test-' + Date.now() + '.db');
const db = new Database(tmp);
db.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password_hash TEXT,
    status TEXT, created_at INTEGER, approved_at INTEGER, expires_at INTEGER, permanent INTEGER DEFAULT 0,
    is_owner INTEGER DEFAULT 0, nickname TEXT, bt_open INTEGER DEFAULT 0, admin_note TEXT, member_source TEXT);
  CREATE TABLE sessions (token TEXT PRIMARY KEY, kind TEXT, user_id INTEGER, created_at INTEGER, expires_at INTEGER);
  CREATE TABLE source_health (source TEXT, ok INTEGER, ms INTEGER, detail TEXT, ts INTEGER);
`);
cardkey.ensureSchema(db);

// 造用户：owner / 普通会员（在期） / 新人（未 approved）
const now = Date.now();
const ins = db.prepare('INSERT INTO users(username,status,expires_at,permanent,is_owner,created_at) VALUES(?,?,?,?,?,?)');
const insUser = (u, st, exp, pm, own) => ins.run(u, st, exp, pm, own, now);
insUser(OWNER_USERNAME, 'approved', now + 800 * 86400000, 0, 1);   // id=1 owner
insUser('legacy_user', 'approved', now + 30 * 86400000, 0, 0);    // id=2 在期
insUser('expired_user', 'approved', now - 10 * 86400000, 0, 0);   // id=3 已过期
insUser('newbie', 'pending', null, 0, 0);                          // id=4 新人

const U = (name) => db.prepare('SELECT * FROM users WHERE username=?').get(name);
const fresh = (name) => db.prepare('SELECT * FROM users WHERE username=?').get(name);

// 1. 生成
const g = cardkey.genBatch(db, { count: 5, days: 30, note: '测试批次', actor: OWNER_USERNAME });
ok('生成 5 张 30 天卡', g.codes.length === 5 && g.days === 30 && g.batch.startsWith('CK'));
ok('卡密格式 4-4-4-4', g.codes.every(c => /^[-A-Z0-9]{19}$/.test(c)), g.codes[0]);
ok('卡密不含易混字符', g.codes.every(c => !/[0O1I]/.test(c)));
ok('生成已入审计', db.prepare('SELECT COUNT(*) n FROM card_key_audit WHERE action=?').get('generate').n === 1);
ok('状态统计 unused=5', cardkey.stats(db).unused === 5);

// 2. 兑换：在期用户顺延
const u2 = fresh('legacy_user');
const r1 = cardkey.redeem(db, u2, g.codes[0]);
ok('在期用户兑换成功', r1.ok === true, JSON.stringify(r1));
ok('有效期 = 原到期 + 30 天', Math.abs(r1.expires_at - (u2.expires_at + 30 * 86400000)) < 1000, `期望 ${u2.expires_at + 30 * 86400000} 实得 ${r1.expires_at}`);
ok('member_source=card', fresh('legacy_user').member_source === 'card');
ok('卡变 used', db.prepare('SELECT status FROM card_keys WHERE code=?').get(r1.code).status === 'used');

// 3. 重复兑换拒绝
const r2 = cardkey.redeem(db, U('legacy_user'), g.codes[0]);
ok('同码二次兑换拒绝', r2.ok === false && r2.error === 'code_used', JSON.stringify(r2));

// 4. 过期用户兑换：从当前时间起算
const u3 = fresh('expired_user');
const r3 = cardkey.redeem(db, u3, g.codes[1]);
ok('过期用户兑换成功并转 approved', r3.ok === true && fresh('expired_user').status === 'approved');
ok('过期用户从 now 起算 30 天', Math.abs(r3.expires_at - (now + 30 * 86400000)) < 1500, `差 ${r3.expires_at - (now + 30 * 86400000)}ms`);

// 5. 新人（pending）兑换：激活账户
const u4 = fresh('newbie');
const r4 = cardkey.redeem(db, u4, g.codes[2]);
ok('pending 用户兑换即激活', r4.ok === true && fresh('newbie').status === 'approved' && fresh('newbie').approved_at > 0);

// 6. owner 兑换拒绝（不浪费卡）
const r5 = cardkey.redeem(db, U(OWNER_USERNAME), g.codes[3]);
ok('owner 兑换被拒', r5.ok === false && r5.error === 'already_permanent');

// 7. 格式/不存在/小写输入
const r6 = cardkey.redeem(db, U('legacy_user'), 'BAD-CODE');
ok('格式错误拒绝', r6.ok === false && r6.error === 'code_format');
const r7 = cardkey.redeem(db, U('legacy_user'), 'AAAA-BBBB-CCCC-DDDD');
ok('不存在码拒绝', r7.ok === false && r7.error === 'code_not_found');
ok('大小写/横杠归一后可兑换', cardkey.normCode(g.codes[4].toLowerCase().replace(/-/g, '')) === cardkey.normCode(g.codes[4]));

// 8. 并发防重（同一码串行 50 次兑换只成功 1 次）——放在吊销之前，用 codes[4]
let success = 0;
for (let i = 0; i < 50; i++) { const r = cardkey.redeem(db, fresh('legacy_user'), g.codes[4]); if (r.ok) success++; }
ok('50 次兑换仅 1 次成功', success === 1, `成功 ${success} 次`);

// 9. 吊销（对 codes[3]，仍未使用）
const r8 = cardkey.revoke(db, g.codes[3], OWNER_USERNAME);
ok('未使用卡可吊销', r8.ok === true);
const rv = cardkey.redeem(db, U('legacy_user'), g.codes[3]);
ok('吊销卡兑换拒绝', rv.ok === false && rv.error === 'code_revoked');

// 10. 导出（新生成一批专用于导出断言）
const g2 = cardkey.genBatch(db, { count: 2, days: 7, note: '导出测试', actor: OWNER_USERNAME });
const txt = cardkey.exportText(cardkey.list(db, { status: 'unused', batch: g2.batch }), { batch: g2.batch });
ok('导出含表头与两张卡密', txt.includes('# W1 卡密导出') && txt.includes(g2.codes[0]) && txt.includes(g2.codes[1]));

// 11. 权限口径：OWNER_USERNAME 严格匹配
ok('所有者账号判定来自 env', !!OWNER_USERNAME && OWNER_USERNAME !== 'CHANGE_ME');
ok('其他 is_owner 账号（7baobtc）不在口径内', OWNER_USERNAME !== '7baobtc');

fs.unlinkSync(tmp);
console.log(fails ? `\n${fails} 项未通过` : '\n全部通过（11 组用例）');
process.exit(fails ? 1 : 0);
