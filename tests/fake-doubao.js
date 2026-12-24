#!/usr/bin/env node
'use strict';

/**
 * fake-doubao：测试用的 doubao CLI 替身（只实现本服务用到的 stream-json 子集）。
 *
 * 通过提示词中的标记选择输出：
 *   FAKE_TOOLCALL  文本 + 单个 <tool_call> 块（按小块输出，故意把标签切在 chunk 边界上）
 *   FAKE_MULTI     文本 + 两个 <tool_call> 块（其中一个 arguments 是 JSON 字符串）
 *   FAKE_THINK     thinking_delta + 文本
 *   FAKE_ERROR     is_error 结果，退出码 1
 *   FAKE_SLOW      延迟 1200ms 再输出
 *   默认           回显最后一条 user 消息的内容
 *
 * 环境变量 FAKE_DOUBAO_LOG 指定文件时，把每次调用的 argv 追加成 JSON Lines。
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

async function main() {
  logInvocation();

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