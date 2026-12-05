#!/usr/bin/env node
'use strict';
/**
 * migrate_cardkey.js — 卡密机制迁移（幂等）
 *   1) 建 card_keys / card_key_audit 表，users 加 member_source 列
 *   2) 到期会员账户：归档到 users_archived 后从 users 删除（可回滚）
 *   3) 其余存量会员打 member_source='legacy' 基线
 * 用法：node scripts/migrate_cardkey.js [--execute]   （不带 --execute 只打印计划）
 */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const cardkey = require('../lib/cardkey');

const EXEC = process.argv.includes('--execute');
const db = new Database(path.join(ROOT, 'data', 'w1.db'));
db.pragma('busy_timeout = 8000');

cardkey.ensureSchema(db);

// users_archived（与 users 同构 + 归档元数据）
db.exec(`
  CREATE TABLE IF NOT EXISTS users_archived (
    id INTEGER, username TEXT, password_hash TEXT, status TEXT, created_at INTEGER,
    approved_at INTEGER, expires_at INTEGER, permanent INTEGER, is_owner INTEGER,
    nickname TEXT, bt_open INTEGER, admin_note TEXT,
    archived_at INTEGER NOT NULL, archived_reason TEXT NOT NULL
  );
`);

const now = Date.now();
const expired = db.prepare(`
  SELECT * FROM users
  WHERE permanent=0 AND is_owner=0 AND expires_at IS NOT NULL AND expires_at < ?
`).all(now);

console.log('计划：');
console.log('- 到期待消除账户:', expired.map(u => `#${u.id} ${u.username}`).join(', ') || '(无)');
const pend = db.prepare("SELECT id, username FROM users WHERE status='pending'").all();
console.log('- 保留：pending 账户（可用卡密激活，不删除）:', pend.map(u => u.username).join(', ') || '(无)');
const active = db.prepare(`
  SELECT COUNT(*) n FROM users
  WHERE status='approved' AND (permanent=1 OR is_owner=1 OR expires_at IS NULL OR expires_at >= ?)
`).get(now).n;
console.log('- 保留：在期会员', active, '人（交接期权益不变）');

if (!EXEC) { console.log('\n（dry-run，加 --execute 执行）'); db.close(); process.exit(0); }

const tx = db.transaction(() => {
  for (const u of expired) {
    db.prepare(`INSERT INTO users_archived
      (id,username,password_hash,status,created_at,approved_at,expires_at,permanent,is_owner,nickname,bt_open,admin_note,archived_at,archived_reason)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(u.id, u.username, u.password_hash, u.status, u.created_at, u.approved_at, u.expires_at,
        u.permanent, u.is_owner, u.nickname, u.bt_open, u.admin_note, now,
        '卡密机制迁移：会员已到期，账户归档消除');
    db.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=?").run(u.id);
    db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  }
  // 存量在期/永久会员打基线
  db.prepare("UPDATE users SET member_source='legacy' WHERE member_source IS NULL AND is_owner=0").run();
  db.prepare("UPDATE users SET member_source='owner' WHERE is_owner=1 AND member_source IS NULL").run();
});
tx();

cardkey.audit(db, 'migrate', 'system', null, { archived: expired.map(u => u.username), at: now });

const after = db.prepare('SELECT COUNT(*) n FROM users').get().n;
const arch = db.prepare('SELECT COUNT(*) n FROM users_archived').get().n;
console.log(`\n执行完成：users 剩 ${after} 个（归档表 ${arch} 个）`);
db.close();
