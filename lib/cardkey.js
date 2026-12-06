'use strict';
/**
 * lib/cardkey.js — 卡密（激活码）机制
 *
 * 模型：卡密 = 邀请 + 时长。
 *   - 会员权益仍以 users.expires_at 为准（老会员到期时间照旧生效，交接不断档）
 *   - 兑换卡密 = 账户置为 approved + 有效期顺延 N 天
 *   - 生成/提取/吊销只允许 OWNER_USERNAME 这一个账号（username 精确匹配）
 *
 * 表：
 *   card_keys(code UNIQUE, batch, days, note, status, created_by, created_at,
 *             used_by, used_username, used_at, revoked_at, revoked_by, meta)
 *   card_key_audit(ts, action, actor, code, detail)
 */

const crypto = require('crypto');

const { loadEnv } = require('./env');
const OWNER_USERNAME = loadEnv().OWNER_USERNAME || '';   // 唯一有权生成/提取卡密的账号（从 .env 读，不入库）
const DAY_MS = 86400000;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';  // 去掉 0O1I 等易混字符
const CODE_CHARS = 16;

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      batch TEXT,
      days INTEGER NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'unused',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_by INTEGER,
      used_username TEXT,
      used_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_card_status ON card_keys(status);
    CREATE INDEX IF NOT EXISTS idx_card_created ON card_keys(created_at);
    CREATE INDEX IF NOT EXISTS idx_card_batch ON card_keys(batch);
    CREATE TABLE IF NOT EXISTS card_key_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor TEXT,
      code TEXT,
      detail TEXT
    );
  `);
  const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!cols.includes('member_source')) {
    db.exec('ALTER TABLE users ADD COLUMN member_source TEXT');
  }
}

function normCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== CODE_CHARS) return null;
  return s.replace(/(.{4})(?=.)/g, '$1-');
}

function randCode() {
  const buf = crypto.randomBytes(CODE_CHARS);
  let out = '';
  for (let i = 0; i < CODE_CHARS; i++) out += ALPHABET[buf[i] % ALPHABET.length];
  return out.replace(/(.{4})(?=.)/g, '$1-');
}

function audit(db, action, actor, code, detail) {
  try {
    db.prepare('INSERT INTO card_key_audit(ts,action,actor,code,detail) VALUES(?,?,?,?,?)')
      .run(Date.now(), action, actor || null, code || null,
        detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)));
  } catch (e) { /* 审计失败不影响主流程 */ }
}

/** 批量生成 */
function genBatch(db, opts) {
  ensureSchema(db);
  const count = Math.max(1, Math.min(Number(opts.count) || 10, 500));
  const days = Math.max(1, Math.min(Number(opts.days) || 30, 3650));
  const note = opts.note ? String(opts.note).slice(0, 120) : null;
  const actor = opts.actor || 'unknown';
  const batch = 'CK' + new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '')
    + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();

  const stmt = db.prepare('INSERT INTO card_keys(code,batch,days,note,status,created_by,created_at) VALUES(?,?,?,?,?,?,?)');
  const codes = [];
  const now = Date.now();
  const tx = db.transaction(() => {
    for (let i = 0; i < count; i++) {
      let code = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        const c = randCode();
        try {
          stmt.run(c, batch, days, note, 'unused', actor, now);
          code = c;
          break;
        } catch (e) {
          if (!/UNIQUE/.test(e.message)) throw e;   // 碰撞就重摇
        }
      }
      if (!code) throw new Error('code_collision_too_many');
      codes.push(code);
    }
  });
  tx();
  audit(db, 'generate', actor, null, { batch, count, days, note });
  return { batch, days, codes };
}

/** 兑换（原子：防同一码并发重复使用） */
function redeem(db, user, rawCode) {
  ensureSchema(db);
  const code = normCode(rawCode);
  if (!code) return { ok: false, error: 'code_format', message: '卡密格式不对（应为 16 位，形如 XXXX-XXXX-XXXX-XXXX）' };
  if (!user) return { ok: false, error: 'login_required', message: '请先登录' };
  if (user.is_owner || user.permanent) {
    return { ok: false, error: 'already_permanent', message: '该账号已是长期/所有者权限，无需兑换' };
  }

  let result = null;
  const tx = db.transaction(() => {
    const row = db.prepare('SELECT * FROM card_keys WHERE code=?').get(code);
    if (!row) { result = { ok: false, error: 'code_not_found', message: '卡密不存在' }; return; }
    if (row.status === 'revoked') { result = { ok: false, error: 'code_revoked', message: '该卡密已被吊销' }; return; }
    if (row.status === 'used') {
      result = { ok: false, error: 'code_used', message: '该卡密已被使用（' + (row.used_at ? new Date(row.used_at).toISOString().slice(0, 10) : '-') + '）' };
      return;
    }
    const now = Date.now();
    const cur = Number(user.expires_at || 0);
    const base = Math.max(cur, now);
    const next = base + Number(row.days) * DAY_MS;
    db.prepare("UPDATE card_keys SET status='used', used_by=?, used_username=?, used_at=? WHERE id=? AND status='unused'")
      .run(user.id, user.username, now, row.id);
    db.prepare("UPDATE users SET expires_at=?, status='approved', approved_at=COALESCE(approved_at,?), member_source='card' WHERE id=?")
      .run(next, now, user.id);
    audit(db, 'redeem', user.username, code, { days: row.days, expires_at: next, batch: row.batch });
    result = { ok: true, code, days_added: Number(row.days), expires_at: next, batch: row.batch };
  });
  tx();
  return result;
}

/** 列表（管理用） */
function _listWhere(opts) {
  const where = [];
  const args = [];
  if (opts.status && opts.status !== 'all') { where.push('status=?'); args.push(opts.status); }
  if (opts.batch) { where.push('batch=?'); args.push(opts.batch); }
  const q = opts.q ? String(opts.q).trim() : '';
  if (q) {
    // 搜索：卡密 / 批次 / 备注 / 使用者，均做前缀与包含匹配（参数化，防注入）
    where.push('(code LIKE ? OR batch LIKE ? OR note LIKE ? OR used_username LIKE ?)');
    const like = '%' + q + '%';
    args.push(like, like, like, like);
  }
  return { where, args };
}

function list(db, opts = {}) {
  ensureSchema(db);
  const limit = Math.max(1, Math.min(Number(opts.limit) || 200, 1000));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const { where, args } = _listWhere(opts);
  const order = opts.order === 'asc' ? 'ASC' : 'DESC';
  const sortable = { id: 'id', created_at: 'created_at', days: 'days', used_at: 'used_at', status: 'status' };
  const sortCol = sortable[opts.sort] || 'id';
  const sql = 'SELECT * FROM card_keys' + (where.length ? ' WHERE ' + where.join(' AND ') : '')
    + ' ORDER BY ' + sortCol + ' ' + order + ', id DESC LIMIT ? OFFSET ?';
  return db.prepare(sql).all(...args, limit, offset);
}

/** 符合条件的总数（分页用） */
function listCount(db, opts = {}) {
  ensureSchema(db);
  const { where, args } = _listWhere(opts);
  const sql = 'SELECT COUNT(*) n FROM card_keys' + (where.length ? ' WHERE ' + where.join(' AND ') : '');
  return db.prepare(sql).get(...args).n || 0;
}

/** 统计 */
function stats(db) {
  ensureSchema(db);
  const row = db.prepare("SELECT COUNT(*) n, SUM(status='unused') unused, SUM(status='used') used, SUM(status='revoked') revoked FROM card_keys").get();
  const byBatch = db.prepare('SELECT batch, days, COUNT(*) n, SUM(status=\'unused\') unused, SUM(status=\'used\') used FROM card_keys GROUP BY batch ORDER BY MAX(id) DESC LIMIT 20').all();
  const daysIssued = db.prepare("SELECT SUM(days) d FROM card_keys WHERE status='used'").get();
  const since = Date.now() - 7 * 86400000;
  const trend = db.prepare("SELECT date(created_at/1000,'unixepoch','localtime') d, COUNT(*) n FROM card_keys WHERE created_at>=? GROUP BY d ORDER BY d").all(since);
  const usedRate = row.n ? Math.round((row.used || 0) / row.n * 1000) / 10 : 0;
  return { total: row.n || 0, unused: row.unused || 0, used: row.used || 0, revoked: row.revoked || 0, days_redeemed: daysIssued.d || 0, used_rate: usedRate, byBatch, trend };
}

/** 吊销（仅未使用） */
function revoke(db, rawCode, actor) {
  ensureSchema(db);
  const code = normCode(rawCode);
  if (!code) return { ok: false, error: 'code_format' };
  const row = db.prepare('SELECT * FROM card_keys WHERE code=?').get(code);
  if (!row) return { ok: false, error: 'code_not_found' };
  if (row.status === 'used') return { ok: false, error: 'code_used', message: '已使用的卡密不能吊销（需要作废会员请直接改账户到期时间）' };
  db.prepare("UPDATE card_keys SET status='revoked', revoked_at=?, revoked_by=? WHERE code=?").run(Date.now(), actor || null, code);
  audit(db, 'revoke', actor, code, { batch: row.batch });
  return { ok: true, code };
}

/** 审计日志查询（全量时间线，支持筛选与分页） */
function auditList(db, opts = {}) {
  ensureSchema(db);
  const where = [];
  const args = [];
  if (opts.action && opts.action !== 'all') { where.push('action=?'); args.push(opts.action); }
  if (opts.actor) { where.push('actor=?'); args.push(String(opts.actor)); }
  const q = opts.q ? String(opts.q).trim() : '';
  if (q) { where.push('(code LIKE ? OR detail LIKE ?)'); args.push('%'+q+'%', '%'+q+'%'); }
  const lim = Math.max(1, Math.min(Number(opts.limit) || 100, 500));
  const off = Math.max(0, Number(opts.offset) || 0);
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = db.prepare('SELECT COUNT(*) n FROM card_key_audit' + w).get(...args).n || 0;
  const rows = db.prepare('SELECT * FROM card_key_audit' + w + ' ORDER BY id DESC LIMIT ? OFFSET ?').all(...args, lim, off);
  return { total, rows };
}

/** 批量吊销（仅未使用；逐条走 revoke 保证审计一致性） */
function revokeBatch(db, codes, actor) {
  ensureSchema(db);
  const list = Array.isArray(codes) ? codes.slice(0, 200) : [];
  const out = { ok: true, succeeded: 0, failed: [], batch: null };
  const batch = 'REVOKE-' + new Date().toISOString().replace(/[-:T]/g,'').slice(0,12);
  out.batch = batch;
  for (const raw of list) {
    const r = revoke(db, raw, actor);
    if (r.ok) out.succeeded++;
    else out.failed.push({ code: String(raw||'').slice(0,30), error: r.error });
  }
  return out;
}

/** 纯文本导出（给「提取卡密」用） */
function exportText(rows, meta) {
  const head = [
    '# W1 卡密导出',
    '# 生成时间：' + new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (CST)',
    meta && meta.batch ? '# 批次：' + meta.batch : '# 全部未使用',
    '# 格式：卡密<TAB>天数<TAB>批次<TAB>备注',
    ''
  ].join('\n');
  const lines = rows.map(r => [r.code, r.days, r.batch || '', r.note || ''].join('\t'));
  return head + lines.join('\n') + '\n';
}

module.exports = {
  OWNER_USERNAME, DAY_MS,
  ensureSchema, normCode, genBatch, redeem, list, listCount, stats, revoke, revokeBatch, auditList, exportText, audit
};
