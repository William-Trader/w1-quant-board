#!/usr/bin/env node
'use strict';
/** test_ind_api.js — 旧指标 API 兼容回归（engine/evalctx/coin_analysis 依赖） */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');
const I = require('../lib/indicators');

let fails = 0;
function ok(n, c, d) { console.log(`${c ? '[PASS]' : '[FAIL]'} ${n}` + (c ? '' : ' -> ' + (d || ''))); if (!c) fails++; }

const legacy = ['ema', 'sma', 'rsi', 'atr', 'adxCalc', 'zscoreArr'];
for (const k of legacy) ok(`旧 API ${k} 存在且为函数`, typeof I[k] === 'function', typeof I[k]);

const db = new Database(path.join(ROOT, 'data', 'w1.db'), { readonly: true });
const rows = db.prepare("SELECT ts,o,h,l,c FROM klines WHERE symbol='BTC' AND interval='4h' ORDER BY ts").all();
const bars = rows.map(r => ({ ts: r.ts, o: r.o, h: r.h, l: r.l, c: r.c }));
const closes = bars.map(b => b.c);
db.close();

ok('ema 返回等长序列', I.ema(closes, 20).length === closes.length);
ok('sma 前 n-1 位 null', I.sma(closes, 20)[18] === null && I.sma(closes, 20)[19] != null);
ok('rsi 落在 0~100', I.rsi(closes, 14).every(v => v >= 0 && v <= 100));
ok('atr 非负', I.atr(bars, 14).every(v => v >= 0));
ok('adxCalc 落在 0~100', I.adxCalc(bars, 14).every(v => v >= 0 && v <= 100));
ok('zscoreArr 返回数值', Number.isFinite(I.zscoreArr(closes.slice(-30))));

for (const mod of ['../lib/engine', '../lib/evalctx', '../lib/research/coin_analysis']) {
  try { require(mod); ok(`${mod} 可加载`, true); }
  catch (e) { ok(`${mod} 可加载`, false, e.message); }
}

(async () => {
  try {
    const r = await fetch('http://127.0.0.1:3300/api/coin/analysis?symbol=BTC');
    const j = await r.json();
    ok('/api/coin/analysis 返回 200', r.status === 200 && j.ok !== false, r.status + ' ' + JSON.stringify(j).slice(0, 80));
  } catch (e) { ok('/api/coin/analysis 返回 200', false, e.message); }
  console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
  process.exit(fails ? 1 : 0);
})();
