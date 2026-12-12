'use strict';
const { warn } = require('./log');
// DeepSeek 双 key 故障转移。任何 AI 故障都不能拖垮系统 —— 调用方负责兜底模板。
async function chatOnce(base, model, key, messages, timeoutMs = 30000, maxTokens, effort) {
  // 2026-09-07 4核优化: reasoner 模型 chain-of-thought 长，默认 30s 常超时→hero_brief/分析退模板。非reasoner保持30s，reasoner放宽到90s。
  if (String(model).includes('reasoner')) timeoutMs = Math.max(timeoutMs, 90000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const isReasoner = String(model).includes('reasoner');
    // 2026-12-12: DeepSeek-V4.1-Flash 默认 high effort，1600 额度常被思维链吃光→正文空。
    // 默认额度提到 2400，并按 reasoning_effort 压低思维链长度（low 足够本项目的结构化短输出）。
    const body = isReasoner
      ? { model, messages, max_tokens: maxTokens || 8000 }
      : { model, messages, temperature: 0.4, max_tokens: maxTokens || 2400 };
    if (effort) body.reasoning_effort = effort;
    const post = () => fetch(base.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    let res = await post();
    // reasoning_effort 只有 DeepSeek 4.x 认识；别的兼容端会 400，去掉参数重发一次。
    if (res.status === 400 && body.reasoning_effort) {
      warn(`[ai] ${model} reasoning_effort=${body.reasoning_effort} 被拒绝，改为不带参数重试`);
      delete body.reasoning_effort;
      res = await post();
    }
    if (!res.ok) throw new Error(`http_${res.status}`);
    const data = await res.json();
    const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!text) throw new Error('empty_completion');
    const usage = (data && data.usage) || null;
    return { text, usage };
  } finally {
    clearTimeout(timer);
  }
}

const mask = k => (k && k.length > 12 ? `${k.slice(0, 5)}...${k.slice(-4)}` : '(none)');

/**
 * @param {string} [tag] 调用方标签（如 'verdict'/'hero-brief'/'tianji'/'advisor'），用于 token 用量归因
 * @returns {Promise<{text, source}>} source: 'deepseek-a'|'deepseek-b'，全挂时抛错由调用方兜底
 */
async function chat(env, messages, modelOverride, tag) {
  const base = env.DEEPSEEK_BASE || 'https://api.deepseek.com';
  const model = modelOverride || env.DEEPSEEK_MODEL || 'deepseek-flash';
  const effort = env.DEEPSEEK_EFFORT === 'off' ? null : (env.DEEPSEEK_EFFORT || 'low');
  const keys = [
    ['deepseek-a', env.DEEPSEEK_KEY_A],
    ['deepseek-b', env.DEEPSEEK_KEY_B]
  ].filter(([, k]) => k);
  let lastErr = null;
  // 估算输入 token（若上游未返回 usage，作为兜底：中文约 1.5 字/token）
  const estIn = messages.reduce((s, m) => s + String(m.content || '').length, 0);
  const longForm = tag === 'daily-analysis' || tag === 'hero-brief';
  for (const [name, key] of keys) {
    // 2026-12-05 bugfix：v4-flash 会先输出思维链，默认 1600 可能被推理吃光导致空正文。
    // 遇到 empty_completion 时用更大额度重发一次，再失败才切 key。
    const budgets = longForm ? [4000, 8000] : [undefined, 4000];
    for (let bi = 0; bi < budgets.length; bi++) {
      try {
        const r = await chatOnce(base, model, key, messages, undefined, budgets[bi], effort);
        recordUsage(env, model, tag, r.usage, estIn);
        return { text: r.text, source: name };
      } catch (e) {
        lastErr = e;
        if (/empty_completion/.test(e.message) && bi < budgets.length - 1) {
          warn(`[ai] ${name} empty_completion (budget ${budgets[bi] || 'default'}), retry with ${budgets[bi + 1]}`);
          continue;
        }
        warn(`[ai] ${name} (${mask(key)}) failed: ${e.message}`);
        break;
      }
    }
  }
  throw lastErr || new Error('no_ai_key');
}

// ---- token 用量记账（追加到 data/ai_usage.csv，便于每日汇总） ----
const fs = require('fs');
const path = require('path');
function recordUsage(env, model, tag, usage, estInChars) {
  try {
    const file = path.join(__dirname, '..', 'data', 'ai_usage.csv');
    const pt = (usage && usage.prompt_tokens) ? usage.prompt_tokens : Math.round(estInChars / 1.5);
    const ct = (usage && usage.completion_tokens) ? usage.completion_tokens : 0;
    const rct = (usage && usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) ? usage.completion_tokens_details.reasoning_tokens : 0;
    const line = [Date.now(), new Date().toISOString(), model, tag || 'unknown', pt, ct, rct].join(',');
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch (e) { /* 计量失败不影响主流程 */ }
}

module.exports = { chat };
