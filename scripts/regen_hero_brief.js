#!/usr/bin/env node
'use strict';
/**
 * 重生成「今日主要观点」（可指定历史日期）。
 * 用途：2026-12-05 反馈——每日观点只看加密，缺股市联动与消息面。
 * 改造后 prompt 已强制要求引用 us_market（美股指数/权重股/VIX）+ 联网消息面。
 *
 * 用法：
 *   node scripts/regen_hero_brief.js 2026-12-04          # 单日
 *   node scripts/regen_hero_brief.js 2026-11-29 2026-12-05  # 区间
 *   node scripts/regen_hero_brief.js --dry 2026-12-04     # 只打印将要喂给模型的数据
 */

const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const { loadEnv } = require('../lib/env');
const heroBrief = require('../lib/hero_brief');

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const dates = args.filter(a => /^\d{4}-\d{2}-\d{2}$/.test(a));

function range(a, b) {
  const out = [];
  const fmt = (dt) => new Date(dt.getTime() + 8 * 3600000).toISOString().slice(0, 10);  // 按 CST 取日期，避免 UTC 偏移
  let d = new Date(a + 'T00:00:00+08:00');
  const end = new Date(b + 'T00:00:00+08:00');
  while (d <= end) {
    out.push(fmt(d));
    d = new Date(d.getTime() + 86400000);
  }
  return out;
}

(async () => {
  const db = new Database(path.join(ROOT, 'data', 'w1.db'));
  db.pragma('busy_timeout = 8000');
  const env = loadEnv();
  const ctx = { db, env };
  const list = dates.length === 2 ? range(dates[0], dates[1]) : dates;
  if (!list.length) { console.error('用法: node scripts/regen_hero_brief.js [--dry] YYYY-MM-DD [YYYY-MM-DD]'); process.exit(1); }

  for (const day of list) {
    const v = db.prepare('SELECT posture_json, verdict_json, stances_json FROM verdict_daily WHERE date=?').get(day);
    if (!v) { console.log(`[skip] ${day} 无 verdict_daily 行（先跑 backfill_frontend_rows.py）`); continue; }
    const posture = JSON.parse(v.posture_json || '{}');
    const stances = JSON.parse(v.stances_json || '[]');
    const fgiRow = db.prepare('SELECT value FROM fear_greed WHERE ts>=? ORDER BY ts LIMIT 1')
      .get(Math.floor(new Date(day + 'T00:00:00+08:00').getTime() / 1000));
    const snap = {
      posture: { score: posture.score, state: posture.state, inputs: { fgi: fgiRow ? fgiRow.value : null } },
      stances: stances,
      inputs: { fgi: fgiRow ? fgiRow.value : null },
      hero_brief: null
    };
    if (DRY) {
      console.log(`--- ${day} posture=${JSON.stringify(snap.posture)} stances=${stances.length}`);
      const us = require('../lib/hero_brief');   // 触发加载即可
      console.log('    准备生成（dry 不写库）');
      continue;
    }
    try {
      const hb = await heroBrief.generate(ctx, snap, day);
      db.prepare('INSERT OR REPLACE INTO hero_brief_self(date,payload,ts,source) VALUES(?,?,?,?)')
        .run(day, JSON.stringify(hb), Date.now(), hb.source || 'ai');
      console.log(`[ok] ${day} source=${hb.source} news=${hb.news_count || 0} us=${hb.us_market ? (hb.us_market.indices || []).length + 'idx' : 'null'}`);
      console.log(`     ${String(hb.headline_zh || '').slice(0, 48)}`);
      console.log(`     ${String(hb.us_link_zh || '(无股市句)').slice(0, 80)}`);
    } catch (e) {
      console.log(`[err] ${day} ${e.message}`);
    }
  }
  db.close();
})();
