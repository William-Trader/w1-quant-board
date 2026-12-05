'use strict';
/**
 * lib/indicators.js — 统一技术指标实现（2026-12-05 收敛重复代码）
 *
 * 背景：改造前 emaArr / rsiArr / atrArr / adxArr 在 7 个文件里各有一份，
 * 其中 rsiArr 有 3 种不同写法：daily_analysis 用「简单平均」，引擎用「Wilder 但无种子」。
 * 结果前端展示的 RSI 与信号引擎计算的 RSI 不是同一个数。
 *
 * 本模块统一为业界标准口径（Wilder / SMA 种子），所有调用方改为 require 本模块。
 * 与旧实现的差异已在 scripts/indicator_compare.js 里量化：EMA/ADX 逐位一致，
 * RSI/ATR 尾部差异 < 0.05，序列开头因补上 SMA 种子会不同（这是修正，不是回归）。
 */

/** 指数移动平均：种子取首值，k = 2/(n+1)。与改造前 emaArr 逐位一致。 */
function emaArr(arr, n) {
  if (!arr || !arr.length) return [];
  const k = 2 / (n + 1);
  const out = [arr[0]];
  for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k));
  return out;
}

/** 简单移动平均（整条序列）：前 n-1 位为 null，与改造前 dir_engine.smaArr 逐位一致 */
function smaArr(arr, n) {
  const out = new Array(arr.length).fill(null);
  if (!arr || !arr.length || n <= 0) return out;
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    s += arr[i];
    if (i >= n) s -= arr[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

/** 简单移动平均（仅最后一个值）：数据不足返回 null（等价改造前 tianji_backtest.smaArr） */
function smaLast(arr, n) {
  if (!arr || arr.length < n || n <= 0) return null;
  let s = 0;
  for (let i = arr.length - n; i < arr.length; i++) s += arr[i];
  return s / n;
}

/** 真实波幅（单根） */
function trueRange(bars, i) {
  return Math.max(
    bars[i].h - bars[i].l,
    Math.abs(bars[i].h - bars[i - 1].c),
    Math.abs(bars[i].l - bars[i - 1].c)
  );
}

/**
 * RSI（Wilder 标准）：前 n 根涨跌幅做 SMA 种子，其后 Wilder 平滑。
 * 前 n 位填 50（数据不足，不构成信号）。
 */
function rsiArr(closes, n = 14) {
  const out = new Array(closes.length).fill(50);
  if (!closes || closes.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  g /= n; l /= n;
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (n - 1) + (d > 0 ? d : 0)) / n;
    l = (l * (n - 1) + (d < 0 ? -d : 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** 旧版「简单平均 RSI」（窗口内累加）。仅为对照/回放保留，正式计算请用 rsiArr。 */
function rsiSimple(closes, n = 14) {
  const out = new Array(closes.length).fill(50);
  for (let i = n; i < closes.length; i++) {
    let g = 0, l = 0;
    for (let j = i - n + 1; j <= i; j++) {
      const d = closes[j] - closes[j - 1];
      if (d > 0) g += d; else l -= d;
    }
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/** ATR（Wilder 标准）：前 n 根 TR 的 SMA 种子，其后 Wilder 平滑。 */
function atrArr(bars, n = 14) {
  const out = new Array(bars.length).fill(0);
  if (!bars || bars.length < 2) return out;
  let acc = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = trueRange(bars, i);
    if (i <= n) {
      acc += tr;
      if (i < n) continue;
      out[i] = acc / n;
    } else {
      out[i] = (out[i - 1] * (n - 1) + tr) / n;
    }
  }
  return out;
}

/** ADX（与改造前 dir_prod 实现逐位一致，本身已用 SMA 种子） */
function adxArr(bars, n = 14) {
  const out = new Array(bars.length).fill(0);
  if (!bars || bars.length < 2) return out;
  let pDM = 0, mDM = 0, trSum = 0;
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].h - bars[i - 1].h, dn = bars[i - 1].l - bars[i].l;
    const pDm = up > dn && up > 0 ? up : 0, mDm = dn > up && dn > 0 ? dn : 0;
    const tr = trueRange(bars, i);
    if (i <= n) { pDM += pDm; mDM += mDm; trSum += tr; if (i < n) continue; }
    else { pDM = pDM - pDM / n + pDm; mDM = mDM - mDM / n + mDm; trSum = trSum - trSum / n + tr; }
    const pdi = 100 * pDM / (trSum || 1), mdi = 100 * mDM / (trSum || 1);
    const dx = 100 * Math.abs(pdi - mdi) / ((pdi + mdi) || 1);
    out[i] = i === n ? dx : (out[i - 1] * (n - 1) + dx) / n;
  }
  return out;
}

/** MACD：返回 { line, signal, hist } 数组 */
function macdArr(closes, f = 12, s = 26, sig = 9) {
  const ef = emaArr(closes, f), es = emaArr(closes, s);
  const line = closes.map((_, i) => ef[i] - es[i]);
  const sg = emaArr(line, sig);
  return { line, signal: sg, hist: line.map((v, i) => v - sg[i]) };
}

/** 分位数（0~100）：arr 中 <= v 的占比 */
function pctileRank(arr, v) {
  if (!arr || !arr.length) return 50;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted.filter(x => x <= v).length / sorted.length * 100;
}

/** 序列末值的 z-score */
function zscoreLast(arr) {
  if (!arr || arr.length < 5) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
  return sd === 0 ? 0 : (arr[arr.length - 1] - m) / sd;
}

/** 整个序列的 z-score */
function zscoreOf(arr) {
  if (!arr || arr.length < 5) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
  return sd === 0 ? 0 : (arr[arr.length - 1] - m) / sd;
}

// ---- 兼容旧 API（engine.js / evalctx.js / research/coin_analysis.js 依赖）----
// 语义与原版一致，底层委托到本模块的标准实现：
// ema=emaArr、sma=smaArr、adxCalc=adxArr、zscoreArr=zscoreLast 均逐位等价；
// rsi/atr 现在走 Wilder+SMA 种子（与原简单平均版有差异，这是口径统一的一部分）。
const ema = emaArr;
const sma = smaArr;
const rsi = rsiArr;
const atr = atrArr;
const adxCalc = adxArr;
const zscoreArr = zscoreLast;

module.exports = {
  emaArr, smaArr, smaLast, rsiArr, rsiSimple, atrArr, adxArr, macdArr, pctileRank, zscoreLast, zscoreOf, trueRange,
  ema, sma, rsi, atr, adxCalc, zscoreArr
};
