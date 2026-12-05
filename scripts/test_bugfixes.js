#!/usr/bin/env node
'use strict';
/**
 * test_bugfixes.js — 本轮 bug 修复的行为回归
 *  A) AI 空响应（思维链吃光额度）必须自动加额度重试一次
 *  B) 新闻源退避必须逐级升级 6→30→120→360→720 分钟，跳过采集不得清零
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.dirname(__dirname);
let fails = 0;
function ok(name, cond, detail) {
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}` + (cond ? '' : ' -> ' + (detail || '')));
  if (!cond) fails++;
}

async function testAiRetry() {
  const origFetch = global.fetch;
  let calls = 0;
  const bodies = [];
  global.fetch = async (url, opt) => {
    calls++;
    bodies.push(JSON.parse(opt.body));
    const content = calls === 1 ? '' : 'ok';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
    };
  };
  try {
    const ai = require('../lib/ai');
    const r = await ai.chat(
      { DEEPSEEK_KEY_A: 'sk-test-a', DEEPSEEK_KEY_B: 'sk-test-b' },
      [{ role: 'user', content: 'hello' }],
      'deepseek-v4-flash', 'news-points'
    );
    ok('空响应后自动重试并返回内容', r.text === 'ok' && calls === 2, `calls=${calls} text=${r.text}`);
    ok('第一次用默认额度，第二次升到 4000', bodies[0].max_tokens === 1600 && bodies[1].max_tokens === 4000,
      JSON.stringify(bodies.map(b => b.max_tokens)));
    ok('重试仍走同一个 key（不浪费备用 key）', r.source === 'deepseek-a', r.source);
  } catch (e) {
    ok('空响应后自动重试并返回内容', false, e.message);
  } finally {
    global.fetch = origFetch;
  }
}

function testNewsBackoff() {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'news.js'), 'utf8');
  const a = src.indexOf('var _failCount = {};');
  const b = src.indexOf('// 记录消息面各源健康度');
  if (a < 0 || b < 0) { ok('提取退避函数', false, 'anchors not found'); return; }
  let now = 1000000000000;
  const FakeDate = { now: () => now };
  const factory = new Function('warn', 'Date', src.slice(a, b) + '\nreturn { _shouldSkip, _markResult, _skipUntil };');
  const M = factory(() => {}, FakeDate);
  const levels = [];
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < 3; i++) M._markResult('wallstreetcn', false);  // 3 连败
    const delay = M._skipUntil['wallstreetcn'] - now;
    levels.push(Math.round(delay / 60000));
    // 模拟「跳过采集」：旧代码在这里会 _markResult(name,true) 把等级清零；修复后不调用
    ok(`第 ${round + 1} 级退避生效`, M._shouldSkip('wallstreetcn') === true);
    now = M._skipUntil['wallstreetcn'] + 1;   // 时间推进到可重试
  }
  const expected = [6, 30, 120, 360, 720, 10080];
  ok('退避逐级升级 6/30/120/360/720/10080 分钟', JSON.stringify(levels) === JSON.stringify(expected), JSON.stringify(levels));
  // 成功后重置
  M._markResult('wallstreetcn', true);
  ok('采集成功后退避清零', M._shouldSkip('wallstreetcn') === false);
}

(async () => {
  await testAiRetry();
  testNewsBackoff();
  console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
  process.exit(fails ? 1 : 0);
})();
