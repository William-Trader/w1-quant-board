#!/usr/bin/env node
'use strict';
/**
 * test_json_salvage.js — 容错解析的用例回归（不依赖网络/DB）
 */
const J = require('../lib/json_salvage');

let fails = 0;
function t(name, text, want, check) {
  try {
    const got = want === 'array' ? J.parseArray(text) : J.parseObject(text);
    const ok = check(got);
    console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}` + (ok ? '' : ' -> ' + JSON.stringify(got).slice(0, 120)));
    if (!ok) fails++;
  } catch (e) {
    console.log(`[FAIL] ${name} threw ${e.message}`);
    fails++;
  }
}
function tThrow(name, text) {
  try {
    J.parse(text);
    console.log(`[FAIL] ${name} 本应抛错`);
    fails++;
  } catch (e) {
    console.log(`[PASS] ${name} 正确抛错 (${e.message})`);
  }
}

t('正常对象', '{"results":[{"index":1,"points":["a"]}]}', 'object', o => o.results.length === 1 && o.results[0].index === 1);
t('```json 包裹', '```json\n{"a":1}\n```', 'object', o => o.a === 1);
t('前后夹带文字', '好的，结果如下：{"a":2} 以上。', 'object', o => o.a === 2);
t('尾逗号', '{"results":[{"index":1},]}', 'object', o => o.results.length === 1);
t('尾部截断（数组未闭合）', '{"results":[{"index":1,"points":["x"]},{"index":2,"poin', 'object', o => Array.isArray(o.results) && o.results.length >= 1);
t('嵌套截断', '{"results":[{"index":1,"points":[{"a":1},', 'object', o => o.results && o.results.length === 1);
t('纯数组', '[{"symbol":"BTC"},{"symbol":"ETH"}]', 'array', a => a.length === 2);
t('数组截断', '[{"symbol":"BTC"},{"sym', 'array', a => a.length === 1);
t('字符串里有括号', '{"s":"a}b]c","n":1}', 'object', o => o.n === 1 && o.s === 'a}b]c');
t('转义引号', '{"s":"he said \\"hi\\"","n":2}', 'object', o => o.n === 2);
tThrow('完全无 JSON', '抱歉，我无法回答');
tThrow('空串', '');

// 与实际故障样本形状一致：模型把数组写成 JSON 时缺一个引号导致解析中断
t('残缺尾元素被丢弃而非整批失败', '{"results":[{"index":1,"points":["a","b"]},{"index":2,"points":["c"}]}', 'object', o => Array.isArray(o.results) && o.results.length >= 1 && o.results[0].index === 1);

console.log(fails ? `\n${fails} 项未通过` : '\n全部通过');
process.exit(fails ? 1 : 0);
