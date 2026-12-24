'use strict';

/**
 * 粗略的 token 用量估算。
 * doubao CLI 的 stream-json 结果里不返回 usage，这里用经验公式给出近似值：
 * CJK 字符约 1 token/字，其他字符约 4 字符/token。仅供展示与粗略上限参考。
 */

const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

function estimateUsage(promptText, outputText) {
  const prompt_tokens = estimateTokens(promptText);
  const completion_tokens = estimateTokens(outputText);
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

module.exports = { estimateTokens, estimateUsage };