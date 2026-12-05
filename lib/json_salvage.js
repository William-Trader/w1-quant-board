'use strict';
/**
 * lib/json_salvage.js — LLM 返回 JSON 的容错解析
 *
 * 场景：模型偶尔返回尾部截断、尾逗号、```json 包裹、前后夹带说明文字。
 * 改造前各调用方都是 `JSON.parse(text.replace(/```/g,''))` —— 一次格式抖动整批数据就丢。
 * 这里按「原样 → 截到最后一个闭合括号 → 去尾逗号 → 逐级砍尾元素补括号」四段式降级，
 * 只在直接解析失败时才走兜底，成功路径行为完全不变。
 */

/** 补齐未闭合的 {} 与 []（正确处理字符串与转义） */
function closeBrackets(s) {
  const st = [];
  let inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') st.push(ch);
    else if (ch === '}' || ch === ']') st.pop();
  }
  let out = s;
  while (st.length) { const c = st.pop(); out += (c === '{' ? '}' : ']'); }
  return out;
}

/**
 * @param {string} text 模型原始输出
 * @param {'object'|'array'} want 期望根类型
 * @returns {*} 解析结果
 * @throws 全部降级都失败时抛错
 */
function parse(text, want = 'object') {
  let s = String(text == null ? '' : text).trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();

  const open = want === 'array' ? s.indexOf('[') : s.indexOf('{');
  if (open < 0) {
    // 期望对象但只有数组（或反之），退回另一括号
    const alt = want === 'array' ? s.indexOf('{') : s.indexOf('[');
    if (alt < 0) throw new Error('no_json');
    s = s.slice(alt);
  } else {
    s = s.slice(open);
  }

  // 1) 原样
  try { return JSON.parse(s); } catch (e) { /* next */ }

  // 2) 截到最后一个闭合符（尾部夹带文字/多段 JSON）
  const lastCur = s.lastIndexOf('}'), lastBrk = s.lastIndexOf(']');
  const cut = Math.max(lastCur, lastBrk);
  if (cut > 0) {
    for (const end of [cut + 1, lastCur + 1, lastBrk + 1]) {
      if (end <= 0) continue;
      try { return JSON.parse(s.slice(0, end)); } catch (e) { /* next */ }
    }
  }

  // 3) 去尾逗号
  const noTrail = s.replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(noTrail); } catch (e) { /* next */ }

  // 4) 逐级砍掉不完整尾元素并补括号
  for (let i = noTrail.length - 1; i > 0; i--) {
    const ch = noTrail[i];
    if (ch !== '}' && ch !== ']') continue;
    const sub = closeBrackets(noTrail.slice(0, i + 1));
    try { return JSON.parse(sub); } catch (e) { /* next */ }
  }

  throw new Error('bad_json');
}

/** 对象解析（最常用） */
function parseObject(text) { return parse(text, 'object'); }
/** 数组解析 */
function parseArray(text) { return parse(text, 'array'); }

module.exports = { parse, parseObject, parseArray, closeBrackets };
