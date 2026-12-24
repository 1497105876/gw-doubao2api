'use strict';

/**
 * 把 OpenAI Chat Completions 的 messages + tools 翻译成一段给 doubao CLI 的提示词。
 *
 * 设计要点：
 * - doubao CLI 本身是自带工具的 Agent，这里要把它降级成「纯语言模型」：
 *   在提示词里明确禁止它调用内置工具，并要求它用 <tool_call> 文本块表达对外部工具的调用意图。
 * - 外部框架（如 dsh）传来的 tools 定义原样放进 <tools>，让模型按 schema 产出参数。
 * - 历史里的 assistant.tool_calls / tool 结果也序列化成同样的 <tool_call> / <tool_result> 格式，
 *   保持多轮工具调用的一致性。
 */

class PromptTooLargeError extends Error {
  constructor(length, max) {
    super(`提示词过长（${length} 字符，上限 ${max} 字符）。请减少历史消息或 tools 定义。`);
    this.name = 'PromptTooLargeError';
    this.code = 'prompt_too_large';
    this.httpStatus = 400;
  }
}

const BRIDGE_INTRO = `你现在是一个外部 Agent 框架调用的「纯语言模型」后端。外部框架会自己执行工具，你只负责思考并给出下一条 assistant 回复。

严格规则：
1. 禁止调用你自己的任何内置工具（不能执行命令、读写文件、联网、搜索等）。
2. 你有且只有两种输出方式：
   - 直接输出给用户的普通文本；
   - 需要调用外部工具时，输出一个或多个下面格式的 <tool_call> 块：
<tool_call>
{"name":"工具名","arguments":{ ... }}
</tool_call>
3. <tool_call> 块不要用 markdown 代码块包裹；可以一次输出多个块；块外不要附加解释性文字。
4. 工具名和参数必须符合下方「当前可用的外部工具」中的定义；不要虚构不存在的工具。
5. 如果不需要调用工具，直接输出回复文本即可。`;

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

function attrEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function serializeMessage(m) {
  const role = String(m.role || 'user');

  if (role === 'assistant') {
    const text = contentToText(m.content).trim();
    const parts = [];
    if (text) parts.push(text);
    const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function && typeof tc.function === 'object' ? tc.function : {};
      const payload = { name: fn.name || '', arguments: normalizeArguments(fn.arguments) };
      parts.push('<tool_call>\n' + JSON.stringify(payload) + '\n</tool_call>');
    }
    if (parts.length === 0) parts.push('（空）');
    return '<assistant>\n' + parts.join('\n') + '\n</assistant>';
  }

  if (role === 'tool' || role === 'function') {
    const idAttr = m.tool_call_id ? ` tool_call_id="${attrEscape(m.tool_call_id)}"` : '';
    const nameAttr = m.name ? ` name="${attrEscape(m.name)}"` : '';
    return `<tool_result${idAttr}${nameAttr}>\n${contentToText(m.content)}\n</tool_result>`;
  }

  if (role === 'user') {
    return `<user>\n${contentToText(m.content)}\n</user>`;
  }

  // 未知角色按普通消息处理
  return `<${role}>\n${contentToText(m.content)}\n</${role}>`;
}

/**
 * 构造提示词。
 * @param {object} body  OpenAI chat completions 请求体
 * @param {{maxPromptChars?:number}} [opts]
 * @returns {{prompt:string, toolNames:string[]}}
 */
function buildPrompt(body, opts = {}) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  const tools = normalizeTools(body && body.tools);
  const toolNames = tools.map((t) => t.name);

  const parts = [];
  parts.push(BRIDGE_INTRO);

  if (tools.length > 0) {
    parts.push('## 当前可用的外部工具（由外部框架真正执行）\n<tools>\n' + JSON.stringify(tools) + '\n</tools>');
  } else {
    parts.push('## 当前可用的外部工具\n（本轮没有提供外部工具，只能输出普通文本回复，不要输出 <tool_call>。）');
  }

  const systemTexts = [];
  const conv = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user');
    if (role === 'system' || role === 'developer') systemTexts.push(contentToText(m.content));
    else conv.push(m);
  }

  if (systemTexts.length > 0) {
    parts.push('## 系统提示（来自外部框架）\n<system>\n' + systemTexts.join('\n\n') + '\n</system>');
  }

  const convLines = conv.map(serializeMessage);
  parts.push('## 对话历史\n' + convLines.join('\n'));

  parts.push(
    '## 你的下一条回复\n' +
    '只输出 assistant 回复内容本身（普通文本，或一个/多个 <tool_call> 块）。\n' +
    '（提醒：不要调用你自己的任何内置工具；如需调用外部工具，只能输出 <tool_call> 块。）'
  );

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