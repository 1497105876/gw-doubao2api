#!/usr/bin/env node
'use strict';

/**
 * fake-doubao：测试用的 doubao CLI 替身（实现本服务用到的 stream-json 与 acp serve 子集）。
 *
 * 通过提示词中的标记选择输出：
 *   FAKE_TOOLCALL   文本 + 单个 <tool_call> 块（按小块输出，故意把标签切在 chunk 边界上）
 *   FAKE_MULTI      文本 + 两个 <tool_call> 块（其中一个 arguments 是 JSON 字符串）
 *   FAKE_THINK      thinking_delta + 文本
 *   FAKE_ERROR      is_error 结果，退出码 1
 *   FAKE_SLOW       延迟 1200ms 再输出
 *   FAKE_ACP_CRASH  ACP 模式下在对话中途直接退出进程（模拟常驻进程崩溃）
 *   默认            回显最后一条 user 消息的内容
 *
 * 环境变量 FAKE_DOUBAO_LOG 指定文件时，把调用与 ACP 事件追加成 JSON Lines。
 */

const fs = require('node:fs');

const SESSION = 'fake-session-0001';
const MSG = 'fake-msg-0001';
const argv = process.argv.slice(2);

function logInvocation() {
  const p = process.env.FAKE_DOUBAO_LOG;
  if (!p) return;
  try {
    fs.appendFileSync(p, JSON.stringify({ argv, ts: Date.now() }) + '\n');
  } catch {
    // 忽略
  }
}

function logEvent(extra) {
  const p = process.env.FAKE_DOUBAO_LOG;
  if (!p) return;
  try {
    fs.appendFileSync(p, JSON.stringify({ argv, ts: Date.now(), ...extra }) + '\n');
  } catch {
    // 忽略
  }
}

function readPrompt() {
  const i = argv.indexOf('-p');
  if (i >= 0 && argv[i + 1] !== undefined && argv[i + 1] !== '-') {
    return Promise.resolve(argv[i + 1]);
  }
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    setTimeout(() => resolve(buf), 2000).unref();
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function chunk(str, size) {
  const chars = Array.from(String(str));
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const DEFAULT_MODEL_LIST = [
  { id: '9', name: 'Auto', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
  { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
  { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', is_default: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  { id: 'person-kimi-k3-2-flash', name: 'Kimi K3.2 Flash', is_default: false, efforts: ['low', 'high', 'max'], default_effort: 'high' },
];

function buildOutput(prompt) {
  let full;
  let thinking = '';
  if (prompt.includes('FAKE_TOOLCALL')) {
    full = '好的，我来创建文件。\n<tool_call>\n{"name":"create_file","arguments":{"path":"hello.txt","content":"hello world"}}\n</tool_call>\n完成。';
  } else if (prompt.includes('FAKE_MULTI')) {
    full = '开始。\n<tool_call>\n{"name":"read_file","arguments":{"path":"a.txt"}}\n</tool_call>\n<tool_call>\n{"name":"create_file","arguments":"{\\"path\\":\\"b.txt\\",\\"content\\":\\"hi\\"}"}\n</tool_call>';
  } else if (prompt.includes('FAKE_THINK')) {
    thinking = '先想一下再回答。';
    full = '想好了，这是回答。';
  } else {
    // prompt 为纯文本对话：role:\n内容，取最后一条 user 消息
    const re = /^(system|developer|user|assistant|tool):\n/gm;
    const marks = [];
    let mm;
    while ((mm = re.exec(prompt))) {
      marks.push({ role: mm[1], labelStart: mm.index, contentStart: re.lastIndex });
    }
    let last = '';
    for (let i = marks.length - 1; i >= 0; i--) {
      if (marks[i].role !== 'user') continue;
      const end = i + 1 < marks.length ? marks[i + 1].labelStart : prompt.length;
      last = prompt.slice(marks[i].contentStart, end).trim();
      break;
    }
    full = '回显：' + (last || '(空)');
  }
  return { full, thinking };
}

async function waitCancelable(ms, session) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (session && session.cancelled) return true;
    await sleep(Math.min(50, Math.max(1, end - Date.now())));
  }
  return !!(session && session.cancelled);
}

// ------------------------------------------------------------------ ACP 模拟服务

function runAcpServe() {
  process.stderr.write('[cli-chat] {"level":"info","eventName":"fake_acp_started"}\n');
  let buf = '';
  let sessionSeq = 0;
  const sessions = new Map();

  function reply(obj) {
    try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* 对端已关 */ }
  }

  async function handle(msg) {
    const id = msg.id;
    const method = msg.method;
    const params = msg.params || {};

    if (method === 'initialize') {
      logEvent({ method: 'initialize' });
      reply({ jsonrpc: '2.0', id, result: { protocolVersion: 1, serverInfo: { name: 'fake-doubao', version: '1.0.0' } } });
      return;
    }
    if (method === 'session/new') {
      const sid = 'fake-acp-sess-' + (++sessionSeq);
      sessions.set(sid, { model: '', effort: '', cancelled: false });
      logEvent({ method: 'session/new', sessionId: sid });
      reply({ jsonrpc: '2.0', id, result: { sessionId: sid } });
      return;
    }
    if (method === 'session/set_config_option') {
      const s = sessions.get(params.sessionId);
      if (s) {
        if (params.configId === 'model') s.model = String(params.value == null ? '' : params.value);
        else if (params.configId === 'effort') s.effort = String(params.value == null ? '' : params.value);
      }
      logEvent({
        method: 'session/set_config_option',
        sessionId: params.sessionId || '',
        configId: params.configId || '',
        value: params.value == null ? '' : String(params.value),
      });
      reply({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'session/cancel') {
      const s = sessions.get(params.sessionId);
      if (s) s.cancelled = true;
      if (id !== undefined && id !== null) reply({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'session/prompt') {
      const sid = params.sessionId;
      const s = sessions.get(sid);
      if (!s) {
        reply({ jsonrpc: '2.0', id, error: { code: -32002, message: 'session not found' } });
        return;
      }
      s.cancelled = false;
      const text = (params.prompt || []).map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
      logEvent({ method: 'session/prompt', sessionId: sid, model: s.model, effort: s.effort, text });
      // 异步跑这一轮，允许期间收到 session/cancel 通知
      Promise.resolve().then(async () => {
        if (text.includes('FAKE_ACP_CRASH')) {
          await sleep(30);
          process.exit(1);
        }
        if (text.includes('FAKE_SLOW')) {
          const cancelled = await waitCancelable(1200, s);
          if (cancelled) {
            reply({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
            return;
          }
        }
        if (text.includes('FAKE_ACP_ERROR') || text.includes('FAKE_ERROR')) {
          await sleep(10);
          reply({ jsonrpc: '2.0', id, error: { code: -32000, message: '模拟错误：模型不可用' } });
          return;
        }
        if (s.cancelled) {
          reply({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
          return;
        }
        const { full, thinking } = buildOutput(text);
        if (thinking) {
          for (const piece of chunk(thinking, 4)) {
            reply({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: piece } } },
            });
          }
        }
        for (const piece of chunk(full, 7)) {
          if (s.cancelled) break;
          reply({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } } },
          });
          // 让出事件循环，real 流式里也能及时处理 cancel
          await sleep(0);
        }
        reply({ jsonrpc: '2.0', id, result: { stopReason: s.cancelled ? 'cancelled' : 'end_turn' } });
      }).catch((e) => {
        reply({ jsonrpc: '2.0', id, error: { code: -32000, message: String(e && e.message || e) } });
      });
      return;
    }
    if (id !== undefined && id !== null) {
      reply({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported method: ' + method } });
    }
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '').trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.method) Promise.resolve(handle(msg)).catch(() => { /* 忽略 */ });
    }
  });
  process.stdin.on('end', () => {
    setTimeout(() => process.exit(0), 30);
  });
}

async function main() {
  logInvocation();

  if (argv[0] === 'acp' && argv[1] === 'serve') {
    runAcpServe();
    return;
  }

  // 只读模型列表子命令：与真实 CLI 一样 JSON 走 stdout，[cli-chat] 日志走 stderr
  if (argv[0] === 'model' && argv[1] === 'list') {
    process.stderr.write('[cli-chat] {"level":"info","eventName":"cli_task_started"}\n');
    const delay = Number(process.env.FAKE_MODEL_LIST_DELAY) || 0;
    if (delay > 0) await sleep(delay);
    if (process.env.FAKE_MODEL_LIST_FAIL === '1') {
      emit({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: { type: 'text', content: '模拟 model list 失败' },
      });
      process.exitCode = 1;
      return;
    }
    let models = DEFAULT_MODEL_LIST;
    if (process.env.FAKE_MODEL_LIST_JSON) {
      try { models = JSON.parse(process.env.FAKE_MODEL_LIST_JSON); } catch { /* 用默认 */ }
    }
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: { type: 'model_list', models },
    });
    process.stderr.write('[cli-chat] {"level":"info","eventName":"cli_task_finished","meta":{"code":"ok"}}\n');
    return;
  }

  const prompt = await readPrompt();
  process.stderr.write('[cli-chat] {"level":"info","eventName":"fake_cli_started"}\n');

  if (prompt.includes('FAKE_SLOW')) await sleep(1200);

  emit({ type: 'system', subtype: 'init', session_id: SESSION });

  if (prompt.includes('FAKE_ERROR')) {
    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      session_id: SESSION,
      result: { type: 'text', content: '模拟错误：模型不可用' },
    });
    process.exitCode = 1;
    return;
  }

  const { full, thinking } = buildOutput(prompt);

  if (thinking) {
    for (const piece of chunk(thinking, 4)) {
      emit({
        type: 'stream_event',
        session_id: SESSION,
        message_id: MSG,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: piece } },
      });
    }
  }
  for (const piece of chunk(full, 7)) {
    emit({
      type: 'stream_event',
      session_id: SESSION,
      message_id: MSG,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } },
    });
  }

  const content = [];
  if (thinking) content.push({ type: 'thinking', thinking });
  content.push({ type: 'text', text: full });
  emit({ type: 'assistant', session_id: SESSION, message: { id: MSG, role: 'assistant', content } });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: SESSION,
    result: { type: 'text', content: full },
    message_id: MSG,
    tool_calls_truncated: false,
  });
}

main().catch((e) => {
  process.stderr.write(String((e && e.stack) || e) + '\n');
  process.exitCode = 1;
});