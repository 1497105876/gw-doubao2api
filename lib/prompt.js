'use strict';

/**
 * 把 OpenAI Chat Completions 的 messages 转成一段交给 doubao CLI 的纯文本。
 *
 * 本模块不写、不追加任何网关自己的提示词（没有角色规则、没有工具格式约束、
 * 也没有“独立对话”之类的限制性前缀）：只把请求带来的消息内容和角色标签
 * 按原顺序铺开，模型看到什么完全由客户端自己的 messages 决定。
 *
 * - 请求里的 tools 定义不再写进提示词，只返回 toolNames 供响应解析层判断
 *   是否保留 <tool_call> 文本块的兼容解析；
 * - 历史里的 assistant.tool_calls / tool 结果按中性文本保留，保持多轮信息完整。
 */

class PromptTooLargeError extends Error {
  constructor(length, max) {
    super(`提示词过长（${length} 字符，上限 ${max} 字符）。请减少会话历史。`);
    this.name = 'PromptTooLargeError';
    this.code = 'prompt_too_large';
    this.httpStatus = 400;
  }
}

/** 把 OpenAI 的 content（string | 多段数组 | null）压平成文本 */
function contentToText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === 'string') {
        parts.push(p);
      } else if (p && typeof p === 'object') {
        if (typeof p.text === 'string') parts.push(p.text);
        else if (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image') parts.push('[图片已省略]');
        else if (p.type === 'input_audio' || p.type === 'audio') parts.push('[音频已省略]');
        else if (typeof p.content === 'string') parts.push(p.content);
      }
    }
    return parts.join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

/** 把 OpenAI tools 定义归一化成 [{name, description, parameters}] */
function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const f = t.function && typeof t.function === 'object' ? t.function : t;
    if (typeof f.name !== 'string' || !f.name.trim()) continue;
    out.push({
      name: f.name.trim(),
      description: typeof f.description === 'string' ? f.description : '',
      parameters: f.parameters && typeof f.parameters === 'object'
        ? f.parameters
        : { type: 'object', properties: {} },
    });
  }
  return out;
}

function normalizeArguments(args) {
  if (args === undefined || args === null) return {};
  if (typeof args === 'string') {
    const t = args.trim();
    if (!t) return {};
    try {
      return JSON.parse(t);
    } catch {
      return args;
    }
  }
  return args;
}

/** 单条消息 → 纯文本：role 标签 + 内容（不含任何指令或额外说明） */
function serializeMessage(m) {
  const role = String(m.role || 'user');

  if (role === 'assistant') {
    const text = contentToText(m.content).trim();
    const lines = [];
    if (text) lines.push(text);
    const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
      const payload = { name: fn.name || '', arguments: normalizeArguments(fn.arguments) };
      lines.push('tool_call: ' + JSON.stringify(payload));
    }
    if (lines.length === 0) return '';
    return 'assistant:\n' + lines.join('\n');
  }

  const text = contentToText(m.content);
  if (role === 'tool' || role === 'function') return 'tool:\n' + text;
  if (!text && (role === 'system' || role === 'developer')) return '';
  return role + ':\n' + text;
}

/**
 * 构造提示词：只拼请求 messages 本身的内容。
 * @param {object} body  OpenAI chat completions 请求体
 * @param {{maxPromptChars?:number}} [opts]
 * @returns {{prompt:string, toolNames:string[]}}
 */
function buildPrompt(body, opts = {}) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  const tools = normalizeTools(body && body.tools);
  const toolNames = tools.map((t) => t.name);

  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const s = serializeMessage(m);
    if (s) parts.push(s);
  }

  const prompt = parts.join('\n\n');
  const max = Number(opts.maxPromptChars) || 0;
  if (max > 0) {
    const len = Array.from(prompt).length; // 按 Unicode 码点计数，与 CLI 限制口径一致
    if (len > max) throw new PromptTooLargeError(len, max);
  }
  return { prompt, toolNames };
}

module.exports = {
  buildPrompt,
  normalizeTools,
  contentToText,
  PromptTooLargeError,
};