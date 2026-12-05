#!/usr/bin/env node
'use strict';
/**
 * api_contract_scan.js — 模块导出契约扫描
 * 抓这类 bug：const { ema, rsi } = require('./indicators')，但目标模块根本没导出 ema/rsi。
 * 只读、纯静态，不依赖运行。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.dirname(__dirname);

const all = [];
for (const dir of ['lib', 'scripts', 'lib/research']) {
  const d = path.join(ROOT, dir);
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d)) if (f.endsWith('.js') && !f.includes('.bak')) all.push(path.join(ROOT, dir, f));
}
all.push(path.join(ROOT, 'server.js'));

function exportsOf(file) {
  if (!fs.existsSync(file)) return null;
  const s = fs.readFileSync(file, 'utf8');
  const names = new Set();
  let m = /module\.exports\s*=\s*\{([\s\S]*?)\};/.exec(s);
  if (m) {
    for (const part of m[1].split(',')) {
      const t = part.trim().split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(t)) names.add(t);
    }
  }
  const re1 = /module\.exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((m = re1.exec(s))) names.add(m[1]);
  const re2 = /exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((m = re2.exec(s))) names.add(m[1]);
  return names;
}

const problems = [];
for (const file of all) {
  const s = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  // 形式1: const { a, b as c } = require('./x')
  const reDestr = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\(['"]([^'"]+)['"]\)/g;
  let m;
  while ((m = reDestr.exec(s))) {
    const target = path.resolve(path.dirname(file), m[2]);
    const exp = exportsOf(target.endsWith('.js') ? target : target + '.js');
    if (!exp || !exp.size) continue;   // 动态导出，跳过
    for (const item of m[1].split(',')) {
      const name = item.trim().split(/\s+as\s+/)[0].trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      if (!exp.has(name)) problems.push({ file: rel, target: path.relative(ROOT, target), name, kind: 'destructure' });
    }
  }
  // 形式2: const ind = require('./x'); ind.foo(...)
  const reNs = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(['"]([^'"]+)['"]\)/g;
  while ((m = reNs.exec(s))) {
    const ns = m[1];
    const target = path.resolve(path.dirname(file), m[2]);
    const exp = exportsOf(target.endsWith('.js') ? target : target + '.js');
    if (!exp || !exp.size) continue;
    // 只在 require 声明附近 40 行内判定；排除同名局部变量复用与 JS 内置方法（减少误报）
    const lines = s.split('\n');
    const declLine = s.slice(0, m.index).split('\n').length - 1;
    const reUse = new RegExp('(^|[^.\\w])' + ns + '\\.([A-Za-z_$][\\w$]*)\\s*\\(', 'g');
    const BUILTINS = new Set(['toUpperCase', 'toLowerCase', 'toFixed', 'getTime', 'toISOString', 'toString', 'slice', 'push', 'map', 'filter', 'indexOf', 'includes', 'join', 'split', 'replace', 'trim']);
    let u;
    while ((u = reUse.exec(s))) {
      const lineNo = s.slice(0, u.index).split('\n').length - 1;
      if (Math.abs(lineNo - declLine) > 40) continue;
      if (BUILTINS.has(u[2])) continue;
      if (!exp.has(u[2])) problems.push({ file: rel, target: path.relative(ROOT, target), name: u[2], kind: 'namespace' });
    }
  }
}

console.log('扫描文件数:', all.length);
if (!problems.length) console.log('未发现导出契约不匹配');
else {
  const seen = new Set();
  for (const p of problems) {
    const k = p.file + '|' + p.target + '|' + p.name;
    if (seen.has(k)) continue;
    seen.add(k);
    console.log(`[MISMATCH] ${p.file} -> ${p.target}.${p.name} (${p.kind})`);
  }
  console.log('共', seen.size, '处不匹配');
}
