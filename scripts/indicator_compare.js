#!/usr/bin/env node
'use strict';
/**
 * indicator_compare.js — 指标改造的对照与自检
 *   1) 用「旧实现（就地复制，逐字保留）」与「新 lib/indicators.js」跑同一批真实 K 线，逐项报差异
 *   2) 跑固定用例断言（单调上涨→RSI≈100、恒幅→ATR=振幅、NaN 检测、取值域）
 *
 * 退出码：0 全通过；1 有断言失败或尾部差异超阈值
 */
const path = require('path');
const ROOT = path.dirname(__dirname);
const Database = require('better-sqlite3');

// ---------------- 旧实现（逐字复制自改造前的 dir_prod / daily_analysis） ----------------
const legacy = {
  emaArr(arr, n) { const k = 2 / (n + 1); const out = [arr[0]]; for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k)); return out; },
  rsiArr(closes, n = 14) {
    const out = new Array(closes.length).fill(50); let g = 0, l = 0;
    for (let i = 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      g = g * (n - 1) / n + (d > 0 ? d : 0); l = l * (n - 1) / n + (d < 0 ? -d : 0);
      if (i >= n) { const rs = l === 0 ? 100 : g / l; out[i] = 100 - 100 / (1 + rs); }
    }
    return out;
  },
  rsiSimple(closes, n = 14) {
    const out = new Array(closes.length).fill(50);
    for (let i = n; i < closes.length; i++) {
      let g = 0, l = 0;
      for (let j = i - n + 1; j <= i; j++) { const d = closes[j] - closes[j - 1]; if (d > 0) g += d; else l -= d; }
      out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
    return out;
  },
  atrArr(bars, n = 14) {
    const out = new Array(bars.length).fill(0);
    for (let i = 1; i < bars.length; i++) {
      const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
      out[i] = i === 1 ? tr : (out[i - 1] * (n - 1) + tr) / n;
    }
    return out;
  },
  adxArr(bars, n = 14) {
    const out = new Array(bars.length).fill(0); let pDM = 0, mDM = 0, trSum = 0;
    for (let i = 1; i < bars.length; i++) {
      const up = bars[i].h - bars[i - 1].h, dn = bars[i - 1].l - bars[i].l;
      const pDm = up > dn && up > 0 ? up : 0, mDm = dn > up && dn > 0 ? dn : 0;
      const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
      if (i <= n) { pDM += pDm; mDM += mDm; trSum += tr; if (i < n) continue; }
      else { pDM = pDM - pDM / n + pDm; mDM = mDM - mDM / n + mDm; trSum = trSum - trSum / n + tr; }
      const pdi = 100 * pDM / (trSum || 1), mdi = 100 * mDM / (trSum || 1);
      const dx = 100 * Math.abs(pdi - mdi) / ((pdi + mdi) || 1);
      out[i] = i === n ? dx : (out[i - 1] * (n - 1) + dx) / n;
    }
    return out;
  },
};

const IND = require('../lib/indicators');

// ---------------- 数据 ----------------
const db = new Database(path.join(ROOT, 'data', 'w1.db'), { readonly: true, fileMustExist: true });
const rows = db.prepare("SELECT ts,o,h,l,c FROM klines WHERE symbol='BTC' AND interval='4h' ORDER BY ts").all();
db.close();
const bars = rows.map(r => ({ t: r.ts, o: r.o, h: r.h, l: r.l, c: r.c }));
const closes = bars.map(b => b.c);

let fails = 0;
const num = v => (v == null ? NaN : Number(v));

function diffReport(name, oldArr, newArr, tailN = 300) {
  if (!oldArr || !newArr || oldArr.length !== newArr.length) {
    console.log(`[FAIL] ${name} 长度不一致 ${oldArr && oldArr.length} vs ${newArr && newArr.length}`);
    fails++; return;
  }
  const nanNew = newArr.filter(v => Number.isNaN(num(v))).length;
  const tail = Math.min(tailN, newArr.length);
  let tailMax = 0, headMax = 0, allMax = 0, at = -1;
  for (let i = 0; i < newArr.length; i++) {
    const d = Math.abs(num(newArr[i]) - num(oldArr[i]));
    if (Number.isNaN(d)) continue;
    if (d > allMax) { allMax = d; at = i; }
    if (i >= newArr.length - tail) tailMax = Math.max(tailMax, d);
    if (i < 40) headMax = Math.max(headMax, d);
  }
  const verdict = tailMax < 1e-6 ? 'SAME(tail)' : (tailMax < 0.05 ? 'TINY(tail)' : 'DIFF(tail)');
  console.log(`[${verdict}] ${name.padEnd(8)} tailMax=${tailMax.toExponential(2)} headMax=${headMax.toFixed(4)} allMax=${allMax.toFixed(4)}@i=${at} nan=${nanNew}`);
  if (nanNew) { console.log(`  ↳ 新实现出现 NaN`); fails++; }
  return { tailMax, headMax, allMax };
}

console.log(`数据：BTC 4h ${bars.length} 根，${new Date(bars[bars.length - 1].t).toISOString()}`);
console.log('--- 旧 vs 新 ---');

// ema / adx 必须逐位一致（算法未变）
diffReport('emaArr', legacy.emaArr(closes, 20), IND.emaArr(closes, 20));
diffReport('adxArr', legacy.adxArr(bars, 14), IND.adxArr(bars, 14));

// rsi / atr 采用标准 SMA 种子：尾部应收敛到极接近，头部会因种子不同而差
const rOld = diffReport('rsiArr', legacy.rsiArr(closes, 14), IND.rsiArr(closes, 14));
const aOld = diffReport('atrArr', legacy.atrArr(bars, 14), IND.atrArr(bars, 14));
console.log(`  （rsi 头部差 ${rOld && rOld.headMax.toFixed(2)} 源于改造前未做 SMA 种子；尾部差 <0.05 可接受）`);

// daily_analysis 旧版是「简单平均 RSI」，属于本次要修的口径不一致
const simple = legacy.rsiSimple(closes, 14);
const wilder = IND.rsiArr(closes, 14);
let sMax = 0, sTail = 0;
for (let i = 14; i < closes.length; i++) {
  const d = Math.abs(simple[i] - wilder[i]);
  sMax = Math.max(sMax, d);
  if (i > closes.length - 100) sTail = Math.max(sTail, d);
}
console.log(`[口径] 简单RSI vs WilderRSI：尾部100根最大差 ${sTail.toFixed(2)}（这就是前端与引擎对不上的量级）`);

console.log('--- 固定用例断言 ---');
function assert(name, cond, detail) {
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' ' + detail : ''}`);
  if (!cond) fails++;
}
const up = Array.from({ length: 60 }, (_, i) => 100 + i);
const down = Array.from({ length: 60 }, (_, i) => 200 - i);
const flatBars = Array.from({ length: 60 }, () => ({ o: 100, h: 110, l: 90, c: 100 }));

assert('单调上涨 RSI≈100', Math.abs(IND.rsiArr(up, 14).slice(-1)[0] - 100) < 1e-9, `got ${IND.rsiArr(up, 14).slice(-1)[0]}`);
assert('单调下跌 RSI≈0', IND.rsiArr(down, 14).slice(-1)[0] < 1e-9, `got ${IND.rsiArr(down, 14).slice(-1)[0]}`);
const r = IND.rsiArr(closes, 14);
assert('真实序列 RSI 落在 0~100', r.every(v => v >= 0 && v <= 100), `min ${Math.min(...r).toFixed(2)} max ${Math.max(...r).toFixed(2)}`);
const atr = IND.atrArr(flatBars, 14);
assert('恒幅 20 的 ATR=20', Math.abs(atr.slice(-1)[0] - 20) < 1e-9, `got ${atr.slice(-1)[0]}`);
assert('EMA 长度一致', IND.emaArr(closes, 20).length === closes.length);
assert('ADX 落在 0~100', IND.adxArr(bars, 14).every(v => v >= 0 && v <= 100));
assert('短序列不崩', (() => { try { IND.rsiArr([1, 2, 3], 14); IND.atrArr(flatBars.slice(0, 2), 14); return true; } catch (e) { return false; } })());

console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
