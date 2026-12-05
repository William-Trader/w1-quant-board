#!/usr/bin/env node
'use strict';
/**
 * refactor_indicators.js — 把各文件里重复的指标实现替换为 lib/indicators.js
 *   做法：删除本地 function 定义 → 顶部注入 require 别名（调用点一行都不用改）
 *   用法：node scripts/refactor_indicators.js [--dry]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.dirname(__dirname);
const DRY = process.argv.includes('--dry');

const PLAN = [
  { file: 'lib/daily_analysis.js', lib: './indicators', fns: ['emaArr', 'rsiArr', 'atrArr'] },
  { file: 'lib/dir_engine.js', lib: './indicators', fns: ['emaArr', 'rsiArr', 'atrArr', 'adxArr', 'pctileRank', 'zscoreOf'] },
  { file: 'lib/dir_prod.js', lib: './indicators', fns: ['emaArr', 'rsiArr', 'atrArr', 'adxArr', 'macdArr', 'pctileRank', 'zscoreLast'] },
  { file: 'scripts/alpha1_live.js', lib: '../lib/indicators', fns: ['emaArr', 'rsiArr', 'atrArr', 'adxArr'] },
  { file: 'scripts/backtest_v4.js', lib: '../lib/indicators', fns: ['emaArr', 'rsiArr', 'atrArr', 'adxArr', 'pctileRank'] },
  { file: 'scripts/bt_dual.exp.js', lib: '../lib/indicators', fns: ['emaArr', 'rsiArr', 'atrArr', 'adxArr', 'pctileRank'] },
  { file: 'scripts/bt_unnamed.js', lib: '../lib/indicators', fns: ['emaArr', 'atrArr', 'adxArr'] },
];

function findFunctionSpan(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{', 'g');
  const m = re.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  // 连带吃掉后面的换行
  while (i < src.length && (src[i] === '\n' || src[i] === '\r')) i++;
  return { start: m.index, end: i };
}

let totalRemoved = 0;
for (const plan of PLAN) {
  const fp = path.join(ROOT, plan.file);
  if (!fs.existsSync(fp)) { console.log('[skip] missing', plan.file); continue; }
  let src = fs.readFileSync(fp, 'utf8');
  const removed = [];
  for (const fn of plan.fns) {
    const span = findFunctionSpan(src, fn);
    if (!span) { console.log('  [miss]', plan.file, fn); continue; }
    src = src.slice(0, span.start) + src.slice(span.end);
    removed.push(fn);
  }
  if (!removed.length) { console.log('[noop]', plan.file); continue; }

  const alias = 'const _IND = require(\'' + plan.lib + '\');\n'
    + removed.map(fn => 'const ' + fn + ' = _IND.' + fn + ';   // 2026-12-05 收敛至 lib/indicators.js').join('\n')
    + '\n';

  // 注入位置：'use strict' 之后；没有就文件开头
  const us = src.match(/^'use strict';\s*\n/m) || src.match(/^"use strict";\s*\n/m);
  if (us) {
    const idx = src.indexOf(us[0]) + us[0].length;
    src = src.slice(0, idx) + alias + src.slice(idx);
  } else {
    src = alias + src;
  }

  if (!DRY) fs.writeFileSync(fp, src);
  totalRemoved += removed.length;
  console.log(`[${DRY ? 'dry' : 'ok'}] ${plan.file}: 移除 ${removed.length} 个 (${removed.join(', ')})`);
}
console.log('合计移除本地实现', totalRemoved, '处');
