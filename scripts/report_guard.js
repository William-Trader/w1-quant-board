#!/usr/bin/env node
'use strict';
/**
 * report_guard.js — 报表产出 / 模型余额 / token 成本 三合一哨兵
 * ------------------------------------------------------------------
 * 背景（2026-12-05 事故复盘）：DeepSeek 余额耗尽后，4 个定时分析任务连续失败
 * 14~15 天，前端三张卡（每日分析 / 姿态曲线 / 观点历史）出现空洞，但系统没有任何
 * 告警——只在 /tmp 日志里躺着。这个脚本把「发现空洞 → 告警 → 自动补齐」做成常规能力。
 *
 * 用法：
 *   node scripts/report_guard.js            只检查，发现问题写 alerts（会按冷却推送 QQ）
 *   node scripts/report_guard.js --fix      检查 + 自动补齐缺失日期（消耗模型额度）
 *   node scripts/report_guard.js --json     只输出 JSON，不写告警
 *   GUARD_LOOKBACK=30                       自定义回看天数（默认 7）
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const ROOT = path.dirname(__dirname);
const DATA = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA, 'w1.db');
const OPENCLAW_DB = path.join(process.env.HOME || '/home/ubuntu', '.openclaw', 'state', 'openclaw.sqlite');

const args = process.argv.slice(2);
const FIX = args.includes('--fix');
const JSON_ONLY = args.includes('--json');
const LOOKBACK = Math.max(1, Number(process.env.GUARD_LOOKBACK) || 7);
const BALANCE_FLOOR = Number(process.env.GUARD_BALANCE_FLOOR || 5);      // 元
const DAILY_TOKEN_CAP = Number(process.env.GUARD_DAILY_TOKEN_CAP || 800000);

function cstDates(n) {
  const out = [];
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  for (let i = 0; i < n; i++) {
    const d = new Date(now.getTime() - i * 86400 * 1000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;   // 今天往前
}

function openDb() {
  const Database = require('better-sqlite3');
  const db = new Database(DB_PATH, { fileMustExist: true });
  db.pragma('busy_timeout = 8000');
  return db;
}

// ---------- 1. 产出完整性 ----------
const REPORT_TABLES = [
  { table: 'daily_analysis', label: '每日分析', rule: 'report:daily_analysis', sev: 'P1' },
  { table: 'verdict_daily', label: '每日姿态判断', rule: 'report:verdict_daily', sev: 'P1' },
  { table: 'hero_brief_self', label: '今日主要观点', rule: 'report:hero_brief_self', sev: 'P2' },
];

function checkReports(db) {
  const dates = cstDates(LOOKBACK);
  const out = [];
  for (const cfg of REPORT_TABLES) {
    let have = new Set();
    try {
      const rows = db.prepare(`SELECT date FROM ${cfg.table} WHERE date >= ?`).all(dates[dates.length - 1]);
      have = new Set(rows.map(r => r.date));
    } catch (e) {
      out.push({ ...cfg, missing: dates, error: e.message });
      continue;
    }
    const missing = dates.filter(d => !have.has(d));
    if (missing.length) out.push({ ...cfg, missing });
  }
  return out;
}

// ---------- 2. 模型余额 ----------
async function checkBalance() {
  const keys = [];
  try {
    const txt = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*(DEEPSEEK_KEY_A|DEEPSEEK_KEY_B)\s*=\s*(.+)$/);
      if (m) keys.push({ name: m[1], key: m[2].trim() });
    }
  } catch (e) { return [{ error: 'read .env: ' + e.message }]; }
  const out = [];
  for (const k of keys) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10000);
      const res = await fetch('https://api.deepseek.com/user/balance', {
        headers: { Authorization: 'Bearer ' + k.key }, signal: ctrl.signal
      });
      clearTimeout(t);
      const d = await res.json();
      const cny = ((d.balance_infos || []).find(x => x.currency === 'CNY') || {});
      out.push({ name: k.name, available: !!d.is_available, balance: Number(cny.total_balance) });
    } catch (e) {
      out.push({ name: k.name, error: e.message });
    }
  }
  return out;
}

// ---------- 3. openclaw 定时任务连续失败 ----------
function checkCronFails() {
  if (!fs.existsSync(OPENCLAW_DB)) return [];
  try {
    const Database = require('better-sqlite3');
    const db = new Database(OPENCLAW_DB, { readonly: true, fileMustExist: true });
    const rows = db.prepare('SELECT name, consecutive_errors, last_error FROM cron_jobs WHERE enabled=1 AND consecutive_errors>=3').all();
    db.close();
    return rows;
  } catch (e) { return [{ error: e.message }]; }
}

// ---------- 4. 当日 token 成本 ----------
function todayTokens() {
  const fp = path.join(DATA, 'ai_usage.csv');
  if (!fs.existsSync(fp)) return { tokens: 0, byTag: {} };
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  let tokens = 0; const byTag = {};
  for (const line of fs.readFileSync(fp, 'utf8').split('\n')) {
    const p = line.split(',');
    if (p.length < 6 || !p[1] || p[1].slice(0, 10) !== today) continue;
    const n = (Number(p[4]) || 0) + (Number(p[5]) || 0);
    tokens += n;
    byTag[p[3]] = (byTag[p[3]] || 0) + n;
  }
  return { tokens, byTag };
}

// ---------- 5. 自动补齐 ----------
function runScript(name, dates) {
  const script = path.join(ROOT, 'scripts', name);
  if (!fs.existsSync(script)) return { ok: false, error: 'missing ' + name };
  try {
    const out = execFileSync('python3', [script, ...dates], { cwd: ROOT, timeout: 900000, encoding: 'utf8' });
    return { ok: true, tail: out.trim().split('\n').slice(-4).join(' | ') };
  } catch (e) {
    return { ok: false, error: (e.message || '').slice(0, 200) };
  }
}

async function main() {
  const db = openDb();
  db.prepare("CREATE TABLE IF NOT EXISTS report_guard_runs (ts INTEGER PRIMARY KEY, summary TEXT, fixed TEXT)").run();

  const report = { ts: new Date().toISOString(), lookback: LOOKBACK, gaps: [], balance: [], cronFails: [], cost: {}, fixed: [] };
  report.gaps = checkReports(db);
  report.balance = await checkBalance();
  report.cronFails = checkCronFails();
  report.cost = todayTokens();

  // --- 自动补齐（仅在确认有余额时）---
  if (FIX) {
    const usable = report.balance.filter(b => b.available && b.balance > BALANCE_FLOOR);
    if (usable.length) {
      const da = report.gaps.find(g => g.table === 'daily_analysis');
      if (da && da.missing.length) {
        report.fixed.push({ daily_analysis: runScript('backfill_daily_analysis.py', da.missing.slice().reverse()) });
      }
      const other = report.gaps.filter(g => g.table !== 'daily_analysis');
      if (other.length) {
        const dates = [...new Set(other.flatMap(g => g.missing))].sort();
        report.fixed.push({ verdict_hero: runScript('backfill_frontend_rows.py', dates) });
      }
      report.gaps = checkReports(db);   // 补齐后复检
    } else {
      report.fixed.push({ skipped: '余额低于阈值，未自动补齐' });
    }
  }

  // --- 告警（含自愈后自动收敛）---
  if (!JSON_ONLY) {
    const alerts = require('../lib/alerts');
    const env = require('../lib/env').loadEnv();
    try { alerts.ensureSchema(db); } catch (e) { /* 表已存在 */ }

    const active = {};                       // rule -> [dedup_key...]
    const keys = [];                          // 本次仍然成立的全部 key
    const mark = (rule, key) => { active[rule] = active[rule] || []; active[rule].push(key); keys.push(key); };

    for (const g of report.gaps) {
      mark(g.rule, g.rule);
      await alerts.emit(db, env, {
        dedup_key: g.rule,
        rule: g.rule,
        severity: g.sev,
        title: `📉【W1·报表缺口】${g.label} 缺 ${g.missing.length} 天`,
        detail: `缺失日期：${g.missing.slice().sort().join(', ')}\n处置：node scripts/report_guard.js --fix`,
        payload: { missing: g.missing }
      }, { cooldownSec: 21600 });
    }

    for (const b of report.balance) {
      if (b.error) {
        mark('llm:balance_err', 'llm:balance_err');
        await alerts.emit(db, env, { dedup_key: 'llm:balance_err', rule: 'llm:balance_err', severity: 'P2', title: '⚠️【W1·模型】余额查询失败', detail: `${b.name}: ${b.error}` }, { cooldownSec: 21600 });
      } else if (!b.available || b.balance <= BALANCE_FLOOR) {
        mark('llm:balance_low', 'llm:balance_low');
        await alerts.emit(db, env, {
          dedup_key: 'llm:balance_low', rule: 'llm:balance_low', severity: 'P1',
          title: `💸【W1·模型】${b.name} 余额不足（${b.balance} 元）`,
          detail: `阈值 ${BALANCE_FLOOR} 元。余额耗尽会让日报/美联储/美股播报全部静默失败。\n充值：https://platform.deepseek.com/top_up`
        }, { cooldownSec: 21600 });
      }
    }

    for (const c of report.cronFails) {
      if (c.error) continue;
      const key = 'llm:cron_fail:' + c.name;
      mark('llm:cron_fail', key);
      await alerts.emit(db, env, {
        dedup_key: key, rule: 'llm:cron_fail', severity: 'P2',
        title: `🔁【W1·定时任务】${c.name} 连续失败 ${c.consecutive_errors} 次`,
        detail: String(c.last_error || '').slice(0, 300)
      }, { cooldownSec: 21600 });
    }

    if (report.cost.tokens > DAILY_TOKEN_CAP) {
      const top = Object.entries(report.cost.byTag).sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([k, v]) => `${k}:${v}`).join(', ');
      mark('cost:daily_tokens', 'cost:daily_tokens');
      await alerts.emit(db, env, {
        dedup_key: 'cost:daily_tokens', rule: 'cost:daily_tokens', severity: 'P2',
        title: `💰【W1·成本】当日 token ${report.cost.tokens}，超阈值 ${DAILY_TOKEN_CAP}`,
        detail: `Top tag: ${top}`
      }, { cooldownSec: 43200 });
    }

    // 条件已消失的告警自动收敛，避免"一次失败挂一辈子"
    const rules = new Set(['llm:balance_low', 'llm:balance_err', 'llm:cron_fail', 'cost:daily_tokens',
      ...REPORT_TABLES.map(t => t.rule)]);
    let swept = 0;
    for (const rule of rules) swept += alerts.resolveMissing(db, rule, active[rule] || []);
    if (swept) report.swept = swept;
  }

  db.prepare('INSERT OR REPLACE INTO report_guard_runs(ts,summary,fixed) VALUES(?,?,?)')
    .run(Date.now(), JSON.stringify({ gaps: report.gaps.map(g => ({ t: g.table, n: g.missing.length })), balance: report.balance, tokens: report.cost.tokens }), JSON.stringify(report.fixed));
  db.close();

  if (JSON_ONLY) {
    console.log(JSON.stringify(report, null, 1));
  } else {
    const gaps = report.gaps.reduce((s, g) => s + g.missing.length, 0);
    console.log(`[guard] gaps=${gaps} balance=${report.balance.map(b => b.name + ':' + (b.balance != null ? b.balance : 'ERR')).join(' ')} cronFails=${report.cronFails.length} tokensToday=${report.cost.tokens}${report.fixed.length ? ' fixed=' + JSON.stringify(report.fixed) : ''}`);
  }
}

main().catch(e => { console.error('[guard] fatal:', e.message); process.exit(1); });
