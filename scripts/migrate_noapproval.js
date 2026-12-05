#!/usr/bin/env node
'use strict';
/**
 * migrate_noapproval.js — 取消人工批准：存量 pending 账户转正（送 7 天），
 * 疑似渗透测试账号自动拒绝。幂等。
 */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const cardkey = require('../lib/cardkey');

const EXEC = process.argv.includes('--execute');
const DAY = 86400000;
const now = Date.now();
const db = new Database(path.join(ROOT, 'data', 'w1.db'));
db.pragma('busy_timeout = 8000');

const pending = db.prepare("SELECT * FROM users WHERE status='pending'").all();
console.log('pending 账户：');
for (const u of pending) {
  const isScan = /pentest|scan|bot|test\d*$/i.test(u.username);
  console.log(`  - ${u.username} → ${isScan ? 'rejected（疑似扫描器）' : 'approved + 送7天'}`);
}

if (!EXEC) { console.log('（dry-run，加 --execute 执行）'); db.close(); process.exit(0); }

const tx = db.transaction(() => {
  for (const u of pending) {
    const isScan = /pentest|scan|bot|test\d*$/i.test(u.username);
    if (isScan) {
      db.prepare("UPDATE users SET status='rejected', admin_note=COALESCE(admin_note||' | ','')||'自动拒绝：疑似扫描/测试账号（2026-12-05 取消人工批准迁移）' WHERE id=?").run(u.id);
      db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=?").run(u.id);
      cardkey.audit(db, 'migrate_reject', 'system', null, { username: u.username });
    } else {
      db.prepare(`UPDATE users SET status='approved', approved_at=?, expires_at=COALESCE(expires_at, ?),
        member_source=COALESCE(member_source,'trial') WHERE id=?`).run(now, now + 7 * DAY, u.id);
      cardkey.audit(db, 'migrate_approve', 'system', null, { username: u.username, gift_days: 7 });
    }
  }
});
tx();
console.log('执行完成。剩余 pending:', db.prepare("SELECT COUNT(*) FROM users WHERE status='pending'").get().n);
db.close();
