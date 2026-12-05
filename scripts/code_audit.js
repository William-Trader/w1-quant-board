#!/usr/bin/env node
'use strict';
/**
 * code_audit.js — 代码集体检（只读，不改任何文件）
 * 输出：孤儿模块、重复实现、静默吞错、未处理拒绝、TODO/风险点
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.dirname(__dirname);
const LIB = path.join(ROOT, 'lib');
const SCAN_DIRS = ['lib', 'scripts'];
const files = [];
for (const d of SCAN_DIRS) {
  for (const f of fs.readdirSync(path.join(ROOT, d))) {
    if (f.endsWith('.js') && !f.includes('.bak')) files.push(path.join(ROOT, d, f));
  }
}
const rootFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.js'));
const all = files.concat(rootFiles.map(f => path.join(ROOT, f)));

const src = new Map();
for (const f of all) src.set(f, fs.readFileSync(f, 'utf8'));

const base = (f) => path.basename(f, '.js');

// 1) 孤儿模块：lib/*.js 没有被任何文件 require
const orphan = [];
for (const f of all) {
  if (!f.startsWith(LIB)) continue;
  const name = base(f);
  const self = src.get(f);
  if (/module\.exports\s*=\s*\{\s*\}\s*;?\s*$/.test(self)) { /* 空导出也先记 */ }
  const used = [...src.entries()].some(([g, t]) => g !== f && new RegExp("require\\(['\"][./]*" + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "['\"]").test(t));
  if (!used) orphan.push(name);
}

// 2) 重复实现：同名导出函数出现在多个文件
const fnMap = {};
for (const [f, t] of src) {
  const re = /^(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/gm;
  let m;
  while ((m = re.exec(t))) {
    const name = m[1];
    if (['main', 'run', 'init', 'now', 'fmt', 'get', 'set', 'clamp', 'sleep', 'esc'].includes(name)) continue;
    (fnMap[name] = fnMap[name] || []).push(path.relative(ROOT, f));
  }
}
const dupFns = Object.entries(fnMap).filter(([, v]) => v.length > 1).sort((a, b) => b[1].length - a[1].length);

// 3) 静默吞错
const silent = [];
for (const [f, t] of src) {
  const n = (t.match(/catch\s*\([^)]*\)\s*\{\s*\}/g) || []).length + (t.match(/catch\s*\{\s*\}/g) || []).length;
  if (n) silent.push([path.relative(ROOT, f), n]);
}
silent.sort((a, b) => b[1] - a[1]);

// 4) 未处理的 Promise 拒绝
const unhandled = all.filter(f => /unhandledRejection/.test(src.get(f))).map(f => path.relative(ROOT, f));

// 5) 风险标记
const marks = { TODO: 0, FIXME: 0, HACK: 0, XXX: 0, 'setInterval 未 unref': 0 };
for (const [, t] of src) {
  for (const k of ['TODO', 'FIXME', 'HACK', 'XXX']) marks[k] += (t.match(new RegExp(k, 'g')) || []).length;
  const si = t.match(/setInterval\(/g) || [];
  const ur = t.match(/\.unref\(\)/g) || [];
  if (si.length && !ur.length) marks['setInterval 未 unref'] += si.length;
}

// 6) 单个文件体量 TOP（维护成本）
const big = [...src.entries()].map(([f, t]) => [path.relative(ROOT, f), t.split('\n').length]).sort((a, b) => b[1] - a[1]).slice(0, 8);

const out = {
  scanned: all.length,
  orphanModules: orphan,
  duplicateFunctions: dupFns.slice(0, 12).map(([n, v]) => ({ fn: n, files: v })),
  silentCatch: silent.slice(0, 10),
  unhandledRejectionHandlers: unhandled,
  markers: marks,
  largestFiles: big,
};
console.log(JSON.stringify(out, null, 1));
