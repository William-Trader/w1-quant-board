#!/usr/bin/env node
'use strict';
/**
 * deadcode_scan.js — 交叉引用扫描（只读）
 * 对每个 lib/*.js 与 scripts/*.js 统计：被 require 次数 / 出现在 crontab / openclaw job / pm2 / package.json
 * 输出零引用的候选清单
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.dirname(__dirname);
const sh = (cmd) => { try { return execSync(cmd, { encoding: 'utf8', timeout: 10000 }); } catch (e) { return ''; } };

const crontab = sh('crontab -l 2>/dev/null');
const jobs = sh('openclaw cron list --json 2>/dev/null') || sh('openclaw cron list 2>/dev/null');
const pm2 = sh('pm2 jlist 2>/dev/null');
const pkg = fs.existsSync(path.join(ROOT, 'package.json')) ? fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8') : '';

const jsFiles = [];
for (const dir of ['lib', 'scripts']) {
  const d = path.join(ROOT, dir);
  for (const f of fs.readdirSync(d)) {
    if (f.endsWith('.js') && !f.includes('.bak')) jsFiles.push(path.join(dir, f));
  }
}
const sources = new Map();
for (const f of jsFiles) sources.set(f, fs.readFileSync(path.join(ROOT, f), 'utf8'));
// 根目录入口也算引用源
for (const f of fs.readdirSync(ROOT).filter(f => f.endsWith('.js'))) {
  sources.set(f, fs.readFileSync(path.join(ROOT, f), 'utf8'));
}

const out = [];
for (const f of jsFiles) {
  const base = path.basename(f, '.js');
  const rel = f;
  let requires = 0, mentioned = 0;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reReq = new RegExp("require\\(['\"][^'\"]*" + escaped + "['\"]\\)", 'g');
  const reMent = new RegExp('\\b' + escaped + '\\b', 'g');
  for (const [src, txt] of sources) {
    if (src === rel) continue;
    requires += (txt.match(reReq) || []).length;
    mentioned += (txt.match(reMent) || []).length;
  }
  const inCron = crontab.includes(base);
  const inJobs = jobs.includes(base);
  const inPm2 = pm2.includes(base);
  const inPkg = pkg.includes(base);
  const reachable = requires > 0 || mentioned > 0 || inCron || inJobs || inPm2 || inPkg;
  out.push({ file: rel, requires, mentions: mentioned, cron: inCron, job: inJobs, pm2: inPm2, pkg: inPkg, reachable });
}

const dead = out.filter(x => !x.reachable);
console.log('扫描文件数:', jsFiles.length);
console.log('\n=== 零引用候选（可考虑删除） ===');
for (const d of dead) console.log(' ', d.file);
console.log('\n=== 仅 require 0 但被其它方式提到（需人工确认） ===');
for (const x of out.filter(x => !x.reachable && (x.cron || x.job || x.pm2 || x.pkg))) console.log(' ', x.file);
console.log('\n=== 低引用（require=0 且 mentions<=1）===');
for (const x of out.filter(x => x.requires === 0 && x.mentions <= 1 && x.reachable)) {
  console.log(' ', x.file, 'mentions=' + x.mentions, 'cron=' + x.cron, 'job=' + x.job, 'pm2=' + x.pm2, 'pkg=' + x.pkg);
}
