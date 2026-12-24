'use strict';

/**
 * 解析模型输出的 <tool_call> 文本块 → OpenAI tool_calls 结构；
 * 以及流式场景下「边收边吐文本、遇到工具调用块就扣住」的状态机。
 */

const crypto = require('node:crypto');

const OPEN_TAG = '<tool_call>';
const CLOSE_TAG = '</tool_call>';
const TOOL_CALL_RE = /<tool_call>([\s\S]*?)<\/tool_call>/gi;

function newCallId() {
  return 'call_' + crypto.randomBytes(12).toString('hex');
}

function safeJsonParse(s) {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

function normalizeArguments(arg) {
  if (arg === undefined || arg === null) return {};
  if (typeof arg === 'string') {
    const t = arg.trim();
    if (!t) return {};
    const p = safeJsonParse(t);
    return p.ok ? p.value : arg;
  }
  return arg;
}

function toCallObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let name = '';
  let args;
  if (raw.function && typeof raw.function === 'object') {
    name = raw.function.name || '';
    args = raw.function.arguments !== undefined ? raw.function.arguments : raw.function.parameters;
  }
  if (!name) name = raw.name || raw.tool || raw.tool_name || '';
  if (args === undefined) args = raw.arguments ?? raw.parameters ?? raw.input ?? raw.args;
  if (typeof name !== 'string' || !name.trim()) return null;
  return { name: name.trim(), arguments: normalizeArguments(args) };
}

function argsToString(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v ?? {});
  } catch {
    return '{}';
  }
}

/**
 * 解析一个 <tool_call> 块内部的文本。
 * @returns {Array<{name:string, arguments:string}>} arguments 为 JSON 字符串
 */
function extractToolCallsFromBlock(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return [];
  // 容忍模型把 JSON 包在 ```json ... ``` 里
  const fence = s.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  if (fence) s = fence[1].trim();

  let parsed = safeJsonParse(s);
  if (!parsed.ok) {
    // 容错：去掉对象/数组末尾多余的逗号后再试一次
    const fixed = s.replace(/,\s*([}\]])/g, '$1');
    parsed = safeJsonParse(fixed);
  }
  if (!parsed.ok) return [];

  const v = parsed.value;
  let items;
  if (Array.isArray(v)) items = v;
  else if (v && typeof v === 'object' && Array.isArray(v.tool_calls)) items = v.tool_calls;
  else items = [v];

  const out = [];
  for (const it of items) {
    const c = toCallObject(it);
    if (c) out.push({ name: c.name, arguments: argsToString(c.arguments) });
  }
  return out;
}

function toOpenAICall(c) {
  return { id: newCallId(), type: 'function', function: { name: c.name, arguments: c.arguments } };
}

/**
 * 解析完整的 assistant 输出。
 * @param {string} text
 * @param {{hasTools?:boolean}} opts 请求里是否带了 tools；没带 tools 时不做任何转换
 * @returns {{content: string|null, toolCalls: Array}}
 */
function parseAssistantOutput(text, opts = {}) {
  const raw = String(text ?? '');
  if (!opts.hasTools) return { content: raw, toolCalls: [] };

  const calls = [];
  const remainder = raw.replace(TOOL_CALL_RE, (_all, body) => {
    for (const c of extractToolCallsFromBlock(body)) calls.push(toOpenAICall(c));
    return '';
  });

  if (calls.length === 0) {
    // 兜底：整段输出就是一个 JSON 工具调用（没有包 <tool_call> 标签）
    const t = raw.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      const parsed = extractToolCallsFromBlock(t);
      if (parsed.length > 0) {
        return { content: null, toolCalls: parsed.map(toOpenAICall) };
      }
    }
    return { content: raw, toolCalls: [] };
  }

  const content = remainder.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { content: content || null, toolCalls: calls };
}

/**
 * 流式文本过滤器：
 * - 普通文本实时放行；
 * - 遇到 <tool_call> 时扣住，直到 </tool_call> 出现并解析成功，产出 tool_call 事件；
 * - 标签可能被切分在任意 chunk 边界上，需要扣留可能是标签前缀的尾巴。
 */
class ToolCallStreamFilter {
  constructor(hasTools) {
    this.hasTools = !!hasTools;
    this.buf = '';
    this.inTool = false;
    this.toolCalls = [];
  }

  /**
   * 喂入一段文本增量。
   * @returns {Array<{type:'text',text:string}|{type:'tool_call',call:object}>}
   */
  feed(chunk) {
    const out = [];
    if (!this.hasTools) {
      if (chunk) out.push({ type: 'text', text: chunk });
      return out;
    }
    this.buf += chunk;

    while (this.buf) {
      if (this.inTool) {
        const idx = this.buf.indexOf(CLOSE_TAG);
        if (idx < 0) break; // 等待更多数据
        const body = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + CLOSE_TAG.length);
        this.inTool = false;
        const parsed = extractToolCallsFromBlock(body);
        if (parsed.length > 0) {
          for (const c of parsed) {
            const call = toOpenAICall(c);
            this.toolCalls.push(call);
            out.push({ type: 'tool_call', call });
          }
        } else {
          // 块解析失败：把原文当普通文本吐出去，避免丢内容
          out.push({ type: 'text', text: OPEN_TAG + body + CLOSE_TAG });
        }
        continue;
      }

      const idx = this.buf.indexOf(OPEN_TAG);
      if (idx >= 0) {
        if (idx > 0) out.push({ type: 'text', text: this.buf.slice(0, idx) });
        this.buf = this.buf.slice(idx + OPEN_TAG.length);
        this.inTool = true;
        continue;
      }

      // 结尾可能是 OPEN_TAG 的前缀（如 "<tool_c"），先扣住
      let hold = 0;
      const maxHold = Math.min(OPEN_TAG.length - 1, this.buf.length);
      for (let k = maxHold; k >= 1; k--) {
        if (OPEN_TAG.startsWith(this.buf.slice(this.buf.length - k))) {
          hold = k;
          break;
        }
      }
      const emitLen = this.buf.length - hold;
      if (emitLen > 0) out.push({ type: 'text', text: this.buf.slice(0, emitLen) });
      this.buf = hold > 0 ? this.buf.slice(emitLen) : '';
      break;
    }
    return out;
  }

  /** 流结束：把扣留的残余文本吐出（未闭合的工具块按原文当文本处理） */
  finish() {
    const out = [];
    if (!this.buf) return out;
    if (this.inTool) out.push({ type: 'text', text: OPEN_TAG + this.buf });
    else out.push({ type: 'text', text: this.buf });
    this.buf = '';
    this.inTool = false;
    return out;
  }
}

module.exports = {
  parseAssistantOutput,
  extractToolCallsFromBlock,
  ToolCallStreamFilter,
  newCallId,
};