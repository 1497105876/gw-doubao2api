'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeConfig, applyEnv, loadConfig, DEFAULTS, merge } = require('../lib/config');
const { isAuthorized, extractToken } = require('../lib/auth');
const { Limiter } = require('../lib/limits');
const { estimateTokens, estimateUsage } = require('../lib/usage');
const { buildPrompt, normalizeTools, contentToText } = require('../lib/prompt');
const { parseAssistantOutput, ToolCallStreamFilter } = require('../lib/toolcalls');
const { runDoubao, buildArgs, resolveSpawnSpec } = require('../lib/cli');
const { AcpPool, AcpSession } = require('../lib/acp');
const { KeyStore } = require('../lib/keystore');
const { clip } = require('../lib/store');
const { Metrics } = require('../lib/metrics');
const {
  parseModelListOutput,
  fetchCliModels,
  ModelCatalog,
  normalizeModelSettings,
  normalizeModelKey,
  buildPublicModelIds,
  matchCatalogModel,
  DEFAULT_MODEL_SETTINGS,
} = require('../lib/models');

const FAKE_BIN = path.join(__dirname, 'fake-doubao.js');
const WORKDIR = path.join(__dirname, '.tmp', 'workdir');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    failed += 1;
    console.log(' FAIL  ' + name);
    console.log('       ' + String((e && e.stack) || e).split('\n').slice(0, 4).join('\n       '));
  }
}

function baseConfig(cliOverrides = {}) {
  return normalizeConfig({
    apiKeys: ['test-key-1234567890'],
    logLevel: 'silent',
    cli: { bin: FAKE_BIN, workdir: WORKDIR, timeoutMs: 5000, ...cliOverrides },
  });
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 2000, label = '条件') {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleepMs(10);
  }
  throw new Error('waitFor 超时：' + label + (last ? '（' + last.message + '）' : ''));
}

function makeMockEnv(controls = {}) {
  const env = { controls, instances: [], waiters: [] };
  env.factory = (sessionOpts) => {
    const s = {
      opts: sessionOpts,
      dead: false,
      child: null,
      updateListeners: new Set(),
      started: 0,
      stopped: 0,
      newSessionCalls: 0,
      configCalls: [],
      promptCalls: [],
      notifications: [],
      sessions: new Map(),
      seq: 0,
      _waiter: null,
      async start() {
        this.started += 1;
        if (env.controls.startDelay) await sleepMs(env.controls.startDelay);
        if (env.controls.startFail) throw new Error('模拟启动失败');
        if (this.dead) throw new Error('dead');
        return {};
      },
      async newSession() {
        this.newSessionCalls += 1;
        if (this.dead) throw new Error('dead');
        if (env.controls.newSessionFail) throw new Error('ACP session/new 超时');
        const sid = 'ms-' + (++this.seq);
        this.sessions.set(sid, { model: '', effort: '' });
        return sid;
      },
      async setConfig(sid, id, val) {
        if (env.controls.setConfigFail) {
          this.configCalls.push({ sid, id, value: val, failed: true });
          return false;
        }
        this.configCalls.push({ sid, id, value: val });
        const c = this.sessions.get(sid) || { model: '', effort: '' };
        c[id] = val;
        this.sessions.set(sid, c);
        return true;
      },
      async request(method, params) {
        if (method !== 'session/prompt') return {};
        const c = this.sessions.get(params.sessionId) || { model: '', effort: '' };
        const text = (params.prompt || []).map((p) => (p && p.text) || '').join('');
        this.promptCalls.push({ sid: params.sessionId, model: c.model, effort: c.effort, text });
        if (env.controls.holdPrompt) {
          return new Promise((resolve, reject) => {
            const w = {
              session: this,
              resolve: (res) => { this._waiter = null; resolve(res || { stopReason: 'end_turn' }); },
              reject,
            };
            this._waiter = w;
            env.waiters.push(w);
          });
        }
        if (env.controls.errorPrompt && text.includes(env.controls.errorPrompt)) {
          throw new Error('模拟对话失败');
        }
        if (env.controls.timeoutPrompt) {
          const err = new Error('模拟对话超时');
          err.code = 'timeout';
          throw err;
        }
        for (const fn of this.updateListeners) {
          fn({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回显：' + text } } });
        }
        return { stopReason: 'end_turn' };
      },
      notify(method, params) { this.notifications.push({ method, params }); },
      stop() { this.stopped += 1; this.dead = true; },
      crash(err) {
        this.dead = true;
        if (this._waiter) {
          const w = this._waiter;
          this._waiter = null;
          w.reject(err || new Error('模拟进程崩溃'));
        }
        if (this.opts.onDead) this.opts.onDead(this, err || new Error('模拟进程崩溃'));
      },
    };
    env.instances.push(s);
    return s;
  };
  return env;
}

function releaseNextPrompt(env) {
  const w = env.waiters.shift();
  if (!w) throw new Error('没有等待中的 prompt');
  w.resolve({ stopReason: 'end_turn' });
}

async function main() {
  // ------------------------------------------------------------------ config

  await test('config: apiKeys 允许为空（Key 改由 KeyStore 管理）', () => {
    const cfg = normalizeConfig({});
    assert.deepEqual(cfg.apiKeys, []);
    assert.equal(cfg.maxProcesses, 4);
    assert.equal(cfg.warmProcesses, 2);
    assert.equal(cfg.idleTimeoutMinutes, 30);
    assert.equal(cfg.maxResidentSessions, undefined);
    assert.equal(cfg.ignoreHistoryPrompt, undefined);
  });

  await test('config: 热进程池 n/m/t 校验与只给 n 时自动夹 m', () => {
    const base = { apiKeys: ['test-key-1234567890'] };
    const n0 = normalizeConfig({ ...base, maxProcesses: 0 });
    assert.equal(n0.maxProcesses, 0);
    assert.equal(n0.warmProcesses, 0);
    assert.equal(n0.idleTimeoutMinutes, 30);
    const n1 = normalizeConfig({ ...base, maxProcesses: 1 });
    assert.equal(n1.maxProcesses, 1);
    assert.equal(n1.warmProcesses, 1);
    const custom = normalizeConfig({ ...base, maxProcesses: 6, warmProcesses: 3, idleTimeoutMinutes: 45 });
    assert.deepEqual(
      { n: custom.maxProcesses, m: custom.warmProcesses, t: custom.idleTimeoutMinutes },
      { n: 6, m: 3, t: 45 }
    );
    assert.throws(() => normalizeConfig({ ...base, maxProcesses: 2, warmProcesses: 3 }), /热进程池配置非法/);
    assert.throws(() => normalizeConfig({ ...base, maxProcesses: 65 }), /热进程池配置非法/);
    assert.throws(() => normalizeConfig({ ...base, maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 0 }), /热进程池配置非法/);
  });

  await test('config: 默认值与默认模型', () => {
    const cfg = normalizeConfig({ apiKeys: ['test-key-1234567890'] });
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.port, 8790);
    assert.equal(cfg.cli.bin, 'doubao');
    assert.equal(cfg.cli.permissionMode, 'ask_always');
    assert.equal(cfg.cli.workdir, path.resolve(__dirname, '..', 'data', 'workdir'));
    assert.deepEqual(cfg.models.map((m) => m.id), ['doubao-cli']);
  });

  await test('config: 非法值被拒绝', () => {
    const base = { apiKeys: ['test-key-1234567890'] };
    assert.throws(() => normalizeConfig({ ...base, port: 70000 }), /port/);
    assert.throws(() => normalizeConfig({ ...base, cli: { effort: 'turbo' } }), /effort/);
    assert.throws(() => normalizeConfig({ ...base, cli: { permissionMode: 'yolo' } }), /permissionMode/);
    assert.throws(() => normalizeConfig({ ...base, apiKeys: ['short'] }), /apiKeys/);
    assert.throws(() => normalizeConfig({
      ...base,
      models: [{ id: 'a' }, { id: 'a' }],
    }), /重复/);
    assert.throws(() => normalizeConfig({ ...base, logLevel: 'loud' }), /logLevel/);
  });

  await test('config: 环境变量覆盖', () => {
    const cfg = normalizeConfig({ apiKeys: ['test-key-1234567890'] });
    const withEnv = applyEnv(merge(DEFAULTS, cfg), {
      DOUBAO_API_PORT: '9000',
      DOUBAO_API_KEYS: 'key-aaaaaa,key-bbbbbb',
      DOUBAO_CLI_EFFORT: 'high',
      DOUBAO_CLI_MAX_CONCURRENT: '4',
      DOUBAO_MAX_PROCESSES: '6',
      DOUBAO_WARM_PROCESSES: '3',
      DOUBAO_IDLE_TIMEOUT_MINUTES: '45',
    });
    const out = normalizeConfig(withEnv);
    assert.equal(out.port, 9000);
    assert.deepEqual(out.apiKeys, ['key-aaaaaa', 'key-bbbbbb']);
    assert.equal(out.cli.effort, 'high');
    assert.equal(out.cli.maxConcurrent, 4);
    assert.equal(out.maxProcesses, 6);
    assert.equal(out.warmProcesses, 3);
    assert.equal(out.idleTimeoutMinutes, 45);
  });

  await test('config: loadConfig 读文件 + 环境变量优先', () => {
    const tmp = path.join(__dirname, '.tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const cfgPath = path.join(tmp, 'config.test.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      port: 8899,
      apiKeys: ['file-key-123456'],
      cli: { effort: 'low' },
    }), 'utf8');
    const cfg = loadConfig({ configPath: cfgPath, env: { DOUBAO_API_PORT: '8900' } });
    assert.equal(cfg.port, 8900);
    assert.deepEqual(cfg.apiKeys, ['file-key-123456']);
    assert.equal(cfg.cli.effort, 'low');
    assert.throws(() => loadConfig({ configPath: path.join(tmp, 'nope.json'), env: {} }), /找不到配置文件/);
    fs.unlinkSync(cfgPath);
  });

  // ------------------------------------------------------------------ prompt

  await test('prompt: 只拼 messages 原文，不注入任何网关提示词', () => {
    const b = buildPrompt({
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' },
      ],
    });
    assert.equal(b.prompt, 'system:\n你是助手\n\nuser:\n你好');
    assert.ok(!b.prompt.includes('纯语言模型'));
    assert.ok(!b.prompt.includes('严格规则'));
    assert.ok(!b.prompt.includes('<tool_call>'));
    assert.ok(!b.prompt.includes('本轮是独立对话'));
    assert.equal(b.toolNames.length, 0);
  });

  await test('prompt: tools 只归一化名字，不写进提示词', () => {
    const tools = [
      {
        type: 'function',
        function: {
          name: 'create_file',
          description: '创建文件',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
      { name: 'flat_tool', description: '扁平写法', parameters: { type: 'object', properties: {} } },
      { type: 'function', function: { description: '缺名字，应忽略' } },
    ];
    assert.equal(normalizeTools(tools).length, 2);
    const b = buildPrompt({ messages: [{ role: 'user', content: 'hi' }], tools });
    assert.deepEqual(b.toolNames, ['create_file', 'flat_tool']);
    assert.equal(b.prompt, 'user:\nhi');
    assert.ok(!b.prompt.includes('create_file'));
    assert.ok(!b.prompt.includes('缺名字'));
  });

  await test('prompt: assistant.tool_calls 与 tool 结果按中性文本保留', () => {
    const b = buildPrompt({
      messages: [
        { role: 'user', content: '创建 a.txt' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'create_file', arguments: '{"path":"a.txt"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'create_file', content: '已创建' },
      ],
      tools: [{ type: 'function', function: { name: 'create_file', parameters: { type: 'object' } } }],
    });
    assert.equal(b.prompt, [
      'user:\n创建 a.txt',
      'assistant:\ntool_call: {"name":"create_file","arguments":{"path":"a.txt"}}',
      'tool:\n已创建',
    ].join('\n\n'));
  });

  await test('prompt: 多段 content 压平，图片占位', () => {
    assert.equal(
      contentToText([{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'https://x' } }]),
      'hi\n[图片已省略]'
    );
    assert.equal(contentToText(null), '');
  });

  await test('prompt: 超过上限抛 prompt_too_large', () => {
    assert.throws(
      () => buildPrompt({ messages: [{ role: 'user', content: 'x'.repeat(2000) }] }, { maxPromptChars: 1000 }),
      (e) => e && e.code === 'prompt_too_large' && e.httpStatus === 400
    );
  });

  // ---------------------------------------------------------------- toolcalls

  await test('toolcalls: 单个块 + 前后文本', () => {
    const t = parseAssistantOutput(
      '好的。\n<tool_call>\n{"name":"create_file","arguments":{"path":"a.txt"}}\n</tool_call>\n',
      { hasTools: true }
    );
    assert.equal(t.content, '好的。');
    assert.equal(t.toolCalls.length, 1);
    assert.equal(t.toolCalls[0].type, 'function');
    assert.equal(t.toolCalls[0].function.name, 'create_file');
    assert.deepEqual(JSON.parse(t.toolCalls[0].function.arguments), { path: 'a.txt' });
    assert.ok(/^call_[0-9a-f]{24}$/.test(t.toolCalls[0].id));
  });

  await test('toolcalls: 多个块 + 代码围栏 + 字符串 arguments', () => {
    const raw = [
      '开始',
      '<tool_call>{"name":"a","arguments":{"x":1}}</tool_call>',
      '<tool_call>\n```json\n{"name":"b","arguments":"{\\"y\\":2}"}\n```\n</tool_call>',
    ].join('\n');
    const r = parseAssistantOutput(raw, { hasTools: true });
    assert.equal(r.content, '开始');
    assert.equal(r.toolCalls.length, 2);
    assert.equal(r.toolCalls[0].function.name, 'a');
    assert.equal(r.toolCalls[1].function.name, 'b');
    assert.deepEqual(JSON.parse(r.toolCalls[1].function.arguments), { y: 2 });
  });

  await test('toolcalls: 无 tools 时不做转换', () => {
    const raw = '<tool_call>{"name":"a","arguments":{}}</tool_call>';
    const r = parseAssistantOutput(raw, { hasTools: false });
    assert.equal(r.content, raw);
    assert.equal(r.toolCalls.length, 0);
  });

  await test('toolcalls: 兜底解析纯 JSON 输出', () => {
    const r = parseAssistantOutput('{"tool_calls":[{"name":"x","arguments":{"k":"v"}}]}', { hasTools: true });
    assert.equal(r.content, null);
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].function.name, 'x');
  });

  await test('toolcalls: 非法 JSON 块原样保留为文本', () => {
    const raw = '前<tool_call>not json</tool_call>后';
    const r = parseAssistantOutput(raw, { hasTools: true });
    assert.equal(r.toolCalls.length, 0);
    assert.equal(r.content, raw);
  });

  await test('toolcalls: 容忍尾随逗号', () => {
    const r = parseAssistantOutput('<tool_call>{"name":"a","arguments":{"x":1,},}</tool_call>', { hasTools: true });
    assert.equal(r.toolCalls.length, 1);
    assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { x: 1 });
  });

  // ------------------------------------------------------------ stream filter

  await test('stream filter: 普通文本逐段放行', () => {
    const f = new ToolCallStreamFilter(false);
    const ev = [...f.feed('abc'), ...f.feed('def'), ...f.finish()];
    assert.equal(ev.map((e) => e.text).join(''), 'abcdef');
  });

  await test('stream filter: 标签被切在 chunk 边界上', () => {
    const f = new ToolCallStreamFilter(true);
    const events = [];
    for (const p of ['你好<to', 'ol_call>{"name":"a","arguments":{}}</tool', '_call>结束']) {
      events.push(...f.feed(p));
    }
    events.push(...f.finish());
    const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
    const calls = events.filter((e) => e.type === 'tool_call');
    assert.equal(text, '你好结束');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].call.function.name, 'a');
    assert.equal(f.toolCalls.length, 1);
  });

  await test('stream filter: 疑似标签前缀被扣留到 finish', () => {
    const f = new ToolCallStreamFilter(true);
    let joined = f.feed('hello <').filter((e) => e.type === 'text').map((e) => e.text).join('');
    joined += f.finish().filter((e) => e.type === 'text').map((e) => e.text).join('');
    assert.equal(joined, 'hello <');
  });

  await test('stream filter: 一次多个工具块', () => {
    const f = new ToolCallStreamFilter(true);
    const ev = f.feed('<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>');
    assert.equal(ev.filter((e) => e.type === 'tool_call').length, 2);
    assert.equal(f.finish().length, 0);
  });

  await test('stream filter: 解析失败的块按文本吐出', () => {
    const f = new ToolCallStreamFilter(true);
    const ev = [...f.feed('<tool_call>bad</tool_call>'), ...f.finish()];
    const text = ev.filter((e) => e.type === 'text').map((e) => e.text).join('');
    assert.equal(text, '<tool_call>bad</tool_call>');
  });

  // ---------------------------------------------------------------- auth etc.

  await test('auth: Bearer 与 x-api-key 提取与校验', () => {
    const req = (headers) => ({ headers });
    assert.equal(extractToken(req({ authorization: 'Bearer abc' })), 'abc');
    assert.equal(extractToken(req({ authorization: 'bearer abc' })), 'abc');
    assert.equal(extractToken(req({ 'x-api-key': 'kk' })), 'kk');
    assert.equal(extractToken(req({})), '');
    assert.equal(isAuthorized(req({ authorization: 'Bearer key-one-123' }), ['key-one-123', 'key-two-456']), true);
    assert.equal(isAuthorized(req({ authorization: 'Bearer nope' }), ['key-one-123']), false);
    assert.equal(isAuthorized(req({}), ['key-one-123']), false);
  });

  await test('limiter: 并发上限 + 排队 + 队列满拒绝', async () => {
    const lim = new Limiter(1, 1);
    const r1 = await lim.acquire();
    const p2 = lim.acquire();
    let err3 = null;
    try {
      await lim.acquire();
    } catch (e) {
      err3 = e;
    }
    assert.equal(err3 && err3.code, 'queue_full');
    assert.equal(lim.active, 1);
    r1();
    const r2 = await p2;
    assert.equal(lim.active, 1);
    r2();
    assert.equal(lim.active, 0);
  });

  await test('usage: 估算', () => {
    assert.equal(estimateTokens('你好'), 2);
    assert.equal(estimateTokens('abcd'), 1);
    const u = estimateUsage('abcd', '你好');
    assert.deepEqual(u, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  });

  // --------------------------------------------------------------------- cli

  await test('cli: buildArgs 顺序与参数覆盖', () => {
    const args = buildArgs(
      { workdir: '/tmp/x', model: 'm1', effort: 'low', permissionMode: 'ask_risky', extraArgs: ['--foo', 'bar'] },
      { cliModel: 'm2', effort: 'high' }
    );
    assert.deepEqual(args, [
      '-C', '/tmp/x',
      '--output-format', 'stream-json',
      '--model', 'm2',
      '--effort', 'high',
      '--permission-mode', 'ask_risky',
      '--foo', 'bar',
      '-p', '-',
    ]);
  });

  await test('cli: resolveSpawnSpec 识别 node shebang 脚本', () => {
    const spec = resolveSpawnSpec(FAKE_BIN);
    assert.equal(spec.command, process.execPath);
    assert.equal(spec.prefix[0], path.resolve(FAKE_BIN));
  });

  await test('cli: runDoubao 正常输出与流式回调', async () => {
    const cfg = baseConfig();
    const deltas = [];
    const run = runDoubao({
      prompt: 'user:\n你好',
      cliCfg: cfg.cli,
      modelCfg: cfg.models[0],
      onTextDelta: (d) => deltas.push(d),
    });
    const res = await run.done;
    assert.equal(res.ok, true);
    assert.equal(res.text, '回显：你好');
    assert.equal(deltas.join(''), '回显：你好');
    assert.equal(res.sessionId, 'fake-session-0001');
  });

  await test('cli: runDoubao 超时终止', async () => {
    const cfg = baseConfig({ timeoutMs: 200 });
    const run = runDoubao({ prompt: 'FAKE_SLOW <user>x</user>', cliCfg: cfg.cli });
    const res = await run.done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'timeout');
  });

  await test('cli: runDoubao 外部取消', async () => {
    const cfg = baseConfig({ timeoutMs: 5000 });
    const ac = new AbortController();
    const run = runDoubao({ prompt: 'FAKE_SLOW <user>x</user>', cliCfg: cfg.cli, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const res = await run.done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'aborted');
  });

  await test('cli: runDoubao 错误结果', async () => {
    const cfg = baseConfig();
    const res = await runDoubao({ prompt: 'FAKE_ERROR <user>x</user>', cliCfg: cfg.cli }).done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'cli_error');
    assert.ok(res.message.includes('模拟错误'));
  });

  // ------------------------------------------------------------------ metrics

  await test('metrics: 记录、汇总与快照', () => {
    const m = new Metrics({ startedAtMs: Date.now() - 5000, maxRecent: 10 });
    m.record({ model: 'm1', ok: true, status: 200, finish: 'stop', durationMs: 100, promptTokens: 10, completionTokens: 2 });
    m.record({ model: 'm1', ok: false, status: 502, error: 'cli_error', finish: 'error', durationMs: 300 });
    m.record({ model: 'm2', stream: true, ok: true, status: 200, finish: 'tool_calls', toolCalls: 2, durationMs: 200, promptTokens: 20, completionTokens: 5 });
    m.recordAuthFailure();

    const s = m.snapshot({ service: { version: 'x' }, runtime: { active: 1 } });
    assert.equal(s.totals.requests, 3);
    assert.equal(s.totals.ok, 2);
    assert.equal(s.totals.failed, 1);
    assert.equal(s.totals.successRate, 66.7);
    assert.equal(s.totals.streaming, 1);
    assert.equal(s.totals.toolCalls, 2);
    assert.equal(s.totals.authFailures, 1);
    assert.deepEqual(s.byStatus, { 200: 2, 502: 1 });
    assert.deepEqual(s.byError, { cli_error: 1 });
    assert.deepEqual(s.byFinish, { stop: 1, error: 1, tool_calls: 1 });
    assert.equal(s.byModel.m1.requests, 2);
    assert.equal(s.byModel.m1.ok, 1);
    assert.equal(s.byModel.m1.failed, 1);
    assert.equal(s.byModel.m1.avgMs, 200);
    assert.equal(s.byModel.m2.toolCalls, 2);
    assert.equal(s.byModel.m2.avgMs, 200);
    assert.equal(s.latency.samples, 3);
    assert.equal(s.latency.avgMs, 200);
    assert.equal(s.latency.p50Ms, 200);
    assert.equal(s.latency.p95Ms, 300);
    assert.equal(s.latency.maxMs, 300);
    assert.deepEqual(s.tokens, { prompt: 30, completion: 7, total: 37 });
    assert.equal(s.recent.length, 3);
    assert.equal(s.recent[0].model, 'm2');
    assert.equal(s.recent[2].model, 'm1');
    assert.equal(s.service.version, 'x');
    assert.equal(s.runtime.active, 1);
    assert.ok(s.uptimeMs >= 5000);
    assert.ok(s.system.rssBytes > 0);
  });

  await test('metrics: 环形缓冲裁剪、最新在前、空快照', () => {
    const empty = new Metrics().snapshot();
    assert.equal(empty.totals.requests, 0);
    assert.equal(empty.totals.successRate, null);
    assert.equal(empty.latency.samples, 0);
    assert.equal(empty.latency.avgMs, 0);
    assert.deepEqual(empty.recent, []);

    const m = new Metrics({ maxRecent: 3 });
    for (let i = 0; i < 5; i++) m.record({ model: 'm', ok: true, status: 200, durationMs: 10 + i });
    assert.equal(m.recent.length, 3);
    assert.equal(m.recent[0].durationMs, 14);
    assert.equal(m.recent[2].durationMs, 12);
    assert.equal(m.snapshot().totals.requests, 5);
  });

  await test('metrics: 非法/缺省字段被规整，快照不含提示词字段', () => {
    const m = new Metrics();
    m.record({ model: 'm', ok: true, status: 200, durationMs: -5, toolCalls: 'x', promptTokens: NaN });
    const s = m.snapshot();
    const r = s.recent[0];
    assert.equal(r.durationMs, 0);
    assert.equal(r.toolCalls, 0);
    assert.equal(r.promptTokens, 0);
    assert.equal(r.error, null);
    assert.equal('messages' in r, false);
    assert.equal('content' in r, false);
  });

  // ---------------------------------------------------------------- dashboard

  await test('config: dashboard 默认值与路径规范化', () => {
    const cfg = normalizeConfig({ apiKeys: ['test-key-1234567890'] });
    assert.deepEqual(cfg.dashboard, { enabled: true, path: '/admin', recentSize: 100 });

    const c1 = normalizeConfig({ apiKeys: ['test-key-1234567890'], dashboard: { path: 'ops/panel/' } });
    assert.equal(c1.dashboard.path, '/ops/panel');
    const c2 = normalizeConfig({ apiKeys: ['test-key-1234567890'], dashboard: { path: '  ' } });
    assert.equal(c2.dashboard.path, '/admin'); // 空路径回退默认

    const base = { apiKeys: ['test-key-1234567890'] };
    assert.throws(() => normalizeConfig({ ...base, dashboard: { path: '/' } }), /dashboard\.path/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { path: '/v1/models' } }), /dashboard\.path/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { path: '/v1/whatever' } }), /dashboard\.path/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { path: '/healthz' } }), /dashboard\.path/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { path: '/bad path!' } }), /dashboard\.path/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { recentSize: 0 } }), /recentSize/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { recentSize: 1001 } }), /recentSize/);
    assert.throws(() => normalizeConfig({ ...base, dashboard: { enabled: 'yes' } }), /dashboard\.enabled/);
  });

  await test('config: dashboard 环境变量覆盖', () => {
    const cfg = normalizeConfig(applyEnv(
      merge(DEFAULTS, { apiKeys: ['test-key-1234567890'] }),
      {
        DOUBAO_API_DASHBOARD_ENABLED: 'false',
        DOUBAO_API_DASHBOARD_PATH: '/ops/panel',
        DOUBAO_API_DASHBOARD_RECENT_SIZE: '42',
      }
    ));
    assert.equal(cfg.dashboard.enabled, false);
    assert.equal(cfg.dashboard.path, '/ops/panel');
    assert.equal(cfg.dashboard.recentSize, 42);

    const cfg2 = normalizeConfig(applyEnv(
      merge(DEFAULTS, { apiKeys: ['test-key-1234567890'] }),
      { DOUBAO_API_DASHBOARD_ENABLED: '0' }
    ));
    assert.equal(cfg2.dashboard.enabled, false);
  });

  await test('keystore: 调用记录落盘重载后保持最新在前且保留最新记录', () => {
    const file = path.join(__dirname, '.tmp', 'keystore-order.json');
    try { fs.unlinkSync(file); } catch { /* 忽略 */ }
    const s1 = new KeyStore({ file, seedKeys: ['seed-key-123456'], flushDelayMs: 0, maxCalls: 100 });
    for (let i = 1; i <= 120; i++) s1.addCall({ callId: 'c' + i, ts: i, ok: true });
    s1.close();
    const s2 = new KeyStore({ file, flushDelayMs: 0, maxCalls: 100 });
    assert.equal(s2.calls[0].callId, 'c120');
    assert.equal(s2.calls[s2.calls.length - 1].callId, 'c21');
    assert.equal(s2.listCalls({ limit: 10 }).items[0].callId, 'c120');
    s2.close();
  });

  await test('acp: session/request_permission 用原 id 回标准 cancelled result', () => {
    const s = Object.create(AcpSession.prototype);
    s.pending = new Map();
    s.updateListeners = new Set();
    const sent = [];
    s._send = (obj) => sent.push(obj);
    s._onMessage({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { toolCall: {} } });
    assert.deepEqual(sent, [{ jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } }]);
  });

  await test('acp: request 超时抛出带 timeout 错误码', async () => {
    const s = Object.create(AcpSession.prototype);
    s.nextId = 1;
    s.pending = new Map();
    s.dead = false;
    s.child = { stdin: { write() {} } };
    let err = null;
    try { await s.request('session/prompt', {}, 20); } catch (e) { err = e; }
    assert.ok(err, '应该超时');
    assert.equal(err.code, 'timeout');
    assert.equal(s.pending.size, 0, '超时后清理 pending 请求');
  });

  await test('acp pool: 启动预热 m 个待命空进程，受 n 限制且 close 全停', async () => {
    const env = makeMockEnv();
    const pool = new AcpPool({
      maxProcesses: 4, warmProcesses: 2, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 2 && pool.status().total === 2, 1500, '预热 2 个');
    assert.equal(env.instances.length, 2);
    assert.ok(env.instances.every((s) => s.started === 1 && s.newSessionCalls === 1));
    const st = pool.status();
    assert.equal(st.maxProcesses, 4);
    assert.equal(st.warmProcesses, 2);
    assert.equal(st.busy, 0);
    assert.equal(st.starting, 0);
    assert.equal(st.processes.length, 2);
    assert.ok(st.processes.every((p) => p.state === 'idle' && p.model === '' && p.effort === ''));
    pool.close();
    assert.equal(pool.status().total, 0);
    assert.ok(env.instances.every((s) => s.stopped === 1));
  });

  await test('acp pool: 请求取用空进程、后台补足 m，结束后 /new 复位归还', async () => {
    const env = makeMockEnv({ holdPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 4, warmProcesses: 2, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 2, 1500, '预热完成');

    const run1 = pool.run({ prompt: 'user:\n你好', modelCfg: { cliModel: '', effort: '' } });
    await waitFor(() => pool.status().busy === 1 && env.waiters.length === 1, 1500, '请求进入执行');
    // 一个空进程被取走后，后台应补一个新空进程：busy1 + idle(旧的1 + 新的1) = 3
    await waitFor(() => {
      const s = pool.status();
      return s.busy === 1 && s.idle === 2 && s.total === 3;
    }, 1500, '后台补足待命空进程');
    assert.equal(env.instances.length, 3);

    releaseNextPrompt(env);
    const res1 = await run1.done;
    assert.equal(res1.ok, true);
    assert.equal(res1.engine, 'acp');
    assert.equal(res1.text, '');
    // 请求结束后进程 /new 复位回空闲，总共 3 个都空闲（多余的空闲由空闲超时 t 回收，不立即杀）
    await waitFor(() => {
      const s = pool.status();
      return s.busy === 0 && s.resetting === 0 && s.idle === 3 && s.total === 3;
    }, 1500, '请求结束复位');
    pool.close();
  });

  await test('acp pool: 池满全忙 FIFO 排队，队列满返回 queue_full，排队可取消', async () => {
    const env = makeMockEnv({ holdPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 1, warmProcesses: 1, maxQueue: 1, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 1, 1500, '预热完成');

    const run1 = pool.run({ prompt: 'user:\n1' });
    await waitFor(() => pool.status().busy === 1 && env.waiters.length === 1, 1500, 'run1 占满');

    const run2 = pool.run({ prompt: 'user:\n2' });
    await waitFor(() => pool.status().queued === 1, 1500, 'run2 排队');

    const res3 = await pool.run({ prompt: 'user:\n3' }).done;
    assert.equal(res3.ok, false);
    assert.equal(res3.code, 'queue_full');

    // run1 结束复位后，run2 自动取用同一个进程执行
    releaseNextPrompt(env);
    const res1 = await run1.done;
    assert.equal(res1.ok, true);
    await waitFor(() => env.waiters.length === 1 && pool.status().busy === 1 && pool.status().queued === 0, 1500, 'run2 接棒');
    releaseNextPrompt(env);
    const res2 = await run2.done;
    assert.equal(res2.ok, true);
    assert.equal(res1.engine, 'acp');
    assert.equal(res2.engine, 'acp');
    assert.equal(env.instances.length, 1, 'n=1 时只有一个进程来回复用');
    await waitFor(() => pool.status().idle === 1 && pool.status().busy === 0, 1500, '回到待命');

    // 排队中的请求可被客户端断开取消：立即出队且不占名额
    const run4 = pool.run({ prompt: 'user:\n4' });
    await waitFor(() => pool.status().busy === 1 && env.waiters.length === 1, 1500, 'run4 占满');
    const ac = new AbortController();
    const runAbort = pool.run({ prompt: 'user:\nabort', signal: ac.signal });
    await waitFor(() => pool.status().queued === 1, 1500, 'abort 请求排队');
    ac.abort();
    const resAbort = await runAbort.done;
    assert.equal(resAbort.ok, false);
    assert.equal(resAbort.code, 'aborted');
    assert.equal(pool.status().queued, 0);
    releaseNextPrompt(env);
    assert.equal((await run4.done).ok, true);
    await waitFor(() => pool.status().idle === 1 && pool.status().busy === 0, 1500, '回到待命');
    pool.close();
  });

  await test('acp pool: model/effort 相同跳过热切，不同才 set_config，切回默认重建干净会话', async () => {
    const env = makeMockEnv();
    const pool = new AcpPool({
      maxProcesses: 1, warmProcesses: 1, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    const high = { cliModel: 'm1', effort: 'high' };
    const def = { cliModel: '', effort: '' };
    pool.start();
    await waitFor(() => pool.status().idle === 1, 1500, '预热完成');
    assert.equal(env.instances[0].configCalls.length, 0);

    const r1 = await pool.run({ prompt: 'user:\n一', modelCfg: high }).done;
    assert.equal(r1.ok, true);
    await waitFor(() => pool.status().idle === 1, 1500, 'r1 复位');
    const s0 = env.instances[0];
    // 请求阶段切 model+effort 2 次；复位预热再对空会话切 2 次（下次同配置可直接跳过）
    assert.equal(s0.configCalls.length, 4);
    assert.deepEqual(s0.promptCalls[0], { sid: s0.promptCalls[0].sid, model: 'm1', effort: 'high', text: 'user:\n一' });

    const r2 = await pool.run({ prompt: 'user:\n二', modelCfg: high }).done;
    assert.equal(r2.ok, true);
    await waitFor(() => pool.status().idle === 1, 1500, 'r2 复位');
    // 第二次同配置：请求阶段零 set_config；只有复位预热对新建会话应用了 2 次
    assert.equal(s0.configCalls.length, 6);
    assert.equal(s0.promptCalls[1].model, 'm1');
    assert.equal(s0.promptCalls[1].effort, 'high');

    const sessionsBefore = s0.newSessionCalls;
    const r3 = await pool.run({ prompt: 'user:\n三', modelCfg: def }).done;
    assert.equal(r3.ok, true);
    await waitFor(() => pool.status().idle === 1, 1500, 'r3 复位');
    // 切回默认（空 model/effort）：无法用 set_config 清空旧配置，应新建干净会话，且不再调用 set_config
    assert.ok(s0.newSessionCalls > sessionsBefore, '切回默认应新建干净会话');
    assert.equal(s0.configCalls.length, 6);
    assert.equal(s0.promptCalls[2].model, '');
    assert.equal(s0.promptCalls[2].effort, '');
    pool.close();
  });

  await test('acp pool: 空闲超时只回收超出 m 的多余空进程，忙碌进程和必需待命不被杀', async () => {
    const env = makeMockEnv({ holdPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 2, warmProcesses: 1, idleTimeoutMs: 80,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 1, 1500, '预热完成');

    const run1 = pool.run({ prompt: 'user:\nslow' });
    await waitFor(() => env.waiters.length === 1 && pool.status().busy === 1, 1500, '开始执行');
    // 后台补到 1 个待命空进程（busy1 + idle1 = 2 = n）
    await waitFor(() => pool.status().idle === 1 && pool.status().total === 2, 1500, '补待命');
    await sleepMs(200);
    let st = pool.status();
    assert.equal(st.busy, 1, '忙碌进程越过 t 也不回收');
    assert.equal(st.idle, 1, '待命目标 m=1 的空进程保留（计时顺延）');
    assert.equal(st.total, 2);

    releaseNextPrompt(env);
    await run1.done;
    await waitFor(() => pool.status().idle === 2 && pool.status().busy === 0, 1500, '结束后两个空闲');
    // 此时 idle=2 > m=1，空闲超时触发后应缩容到 1 个空进程
    await waitFor(() => pool.status().total === 1 && pool.status().idle === 1, 1500, '空闲回收缩容');
    await sleepMs(180);
    st = pool.status();
    assert.equal(st.total, 1, '最后保留的 m=1 个待命空进程不再被杀');
    assert.equal(st.idle, 1);
    pool.close();
  });

  await test('acp pool: 运行时调整 n/m/t，只回收空闲进程，忙碌进程结束后再收敛', async () => {
    const env = makeMockEnv({ holdPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 3, warmProcesses: 3, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 3, 1500, '预热 3 个');

    const run1 = pool.run({ prompt: 'user:\nbusy' });
    await waitFor(() => pool.status().busy === 1 && env.waiters.length === 1, 1500, '一个忙碌');
    assert.equal(pool.status().total, 3, 'n=3 已满，不会额外补进程');

    assert.equal(pool.configure({ maxProcesses: 2, warmProcesses: 3, idleTimeoutMinutes: 10 }), null, 'm>n 非法');
    assert.equal(pool.configure({ maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 0 }), null, 't 非法');
    assert.equal(pool.configure({ maxProcesses: -1, warmProcesses: 0, idleTimeoutMinutes: 10 }), null);

    const cfg1 = pool.configure({ maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 10 });
    assert.deepEqual(cfg1, { maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 10 });
    await waitFor(() => pool.status().total === 1 && pool.status().busy === 1 && pool.status().idle === 0, 1500, '调小后只留忙碌进程');

    // n=0 关闭进程池：忙碌进程仍等本轮结束，结束后释放，不再预热
    assert.deepEqual(pool.configure({ maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 10 }), { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 10 });
    assert.equal(pool.status().total, 1);
    releaseNextPrompt(env);
    const r1 = await run1.done;
    assert.equal(r1.ok, true);
    await waitFor(() => pool.status().total === 0, 1500, '关闭后释放');
    pool.close();
  });

  await test('acp pool: 进程崩溃使当前请求失败并从池中摘除补位，后续请求恢复', async () => {
    const env = makeMockEnv({ holdPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 2, warmProcesses: 1, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 1, 1500, '预热');

    const run1 = pool.run({ prompt: 'user:\ncrash' });
    await waitFor(() => env.waiters.length === 1 && pool.status().busy === 1, 1500, '执行中');
    const busySession = env.waiters[0].session;
    busySession.crash(new Error('模拟进程崩溃'));
    const r1 = await run1.done;
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'cli_error');
    assert.match(r1.message, /崩溃/);

    // 后台自动补位，新的空进程可用，后续请求成功
    await waitFor(() => pool.status().idle === 1 && pool.status().total === 1, 1500, '自动补位');
    env.controls.holdPrompt = false;
    const r2 = await pool.run({ prompt: 'user:\n恢复' }).done;
    assert.equal(r2.ok, true);
    assert.equal(r2.text, '回显：user:\n恢复');
    await waitFor(() => pool.status().idle === 1, 1500, '复位');
    pool.close();
  });

  await test('acp pool: 对话超时返回 timeout 并丢弃坏进程、补新进程', async () => {
    const env = makeMockEnv({ timeoutPrompt: true });
    const pool = new AcpPool({
      maxProcesses: 1, warmProcesses: 1, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    pool.start();
    await waitFor(() => pool.status().idle === 1 && env.instances.length === 1, 1500, '预热');
    const first = env.instances[0];

    const r1 = await pool.run({ prompt: 'user:\n超时测试' }).done;
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'timeout');

    // 超时进程不再复用：直接杀掉并补一个新待命进程
    await waitFor(() => first.stopped === 1 && env.instances.length === 2 && pool.status().idle === 1, 1500, '超时进程被替换');
    assert.equal(pool.status().total, 1);
    env.controls.timeoutPrompt = false;
    const r2 = await pool.run({ prompt: 'user:\n恢复' }).done;
    assert.equal(r2.ok, true);
    assert.equal(r2.text, '回显：user:\n恢复');
    pool.close();
  });

  await test('acp pool: 启动失败退回一次性 CLI，并进入重试退避不把请求卡死', async () => {
    const env = makeMockEnv({ startFail: true });
    let fallbackCalls = 0;
    const pool = new AcpPool({
      maxProcesses: 1, warmProcesses: 1, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
      fallback: async () => { fallbackCalls += 1; return { done: Promise.resolve({ ok: true, text: '一次性结果', thinking: '', engine: 'oneshot' }) }; },
    });
    pool.start();
    const res = await pool.run({ prompt: 'user:\n你好' }).done;
    assert.equal(res.ok, true);
    assert.equal(res.engine, 'oneshot');
    assert.equal(res.text, '一次性结果');
    assert.ok(fallbackCalls >= 1);
    await waitFor(() => pool.status().total === 0, 1000, '失败进程不残留');
    pool.close();
  });

  await test('acp pool: session/new 失败时 done 返回结果对象而不 reject', async () => {
    const env = makeMockEnv({ newSessionFail: true });
    const pool = new AcpPool({
      maxProcesses: 1, warmProcesses: 0, idleTimeoutMs: 10000,
      sessionFactory: env.factory,
    });
    const res = await pool.run({ prompt: 'hi' }).done;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'cli_error');
    assert.match(res.message, /session\/new/);
    pool.close();
  });

  await test('dashboard: 表单失败原地报错、弹窗多通道关闭与键盘可达、禁用原生 confirm', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard.html'), 'utf8');
    // 错误容器与失败处理逻辑
    assert.ok(html.includes('id="formErr"'), '表单弹窗要有错误提示容器');
    const bStart = html.indexOf('function bindKeyForm');
    const bEnd = html.indexOf('function keyFormBody');
    assert.ok(bStart > 0 && bEnd > bStart);
    const bf = html.slice(bStart, bEnd);
    assert.ok(bf.includes('if(btn.disabled) return'), '提交按钮必须有防连点守卫');
    assert.ok(bf.includes('showFormError(e.message'), '失败要调用 showFormError 显示原因');
    assert.ok(bf.includes('btn.disabled = false'), '失败后恢复提交按钮');
    assert.ok(bf.includes('btn.textContent = okLabel'), '失败后恢复按钮文案');
    const catchPart = bf.slice(bf.indexOf('.catch('));
    assert.ok(!catchPart.includes('openModal(') && !catchPart.includes('closeModal('), '失败分支不得替换或关闭弹窗');

    // 新弹窗结构：固定顶栏 + 右上角 × + 独立滚动正文 + 底部操作栏；支持 Esc 与遮罩关闭
    assert.ok(html.includes('class="modal-head"') && html.includes('class="modal-body"') && html.includes('class="modal-foot"'));
    assert.ok(html.includes('id="modalX"'), '所有弹窗顶栏必须有右上角关闭按钮');
    assert.ok(html.includes("key === 'Escape'"), '支持 Esc 关闭弹窗');
    assert.ok(html.includes("$('modalMask').onclick"), '支持点击遮罩关闭');
    assert.ok(html.includes('class="modal-close-btn"'), '右上角关闭按钮样式存在');

    assert.ok(!/用户视角|提供商视角/.test(html), '不应再出现用户视角/提供商视角文案');
    assert.ok(!/[^a-zA-Z]confirm\(/.test(html), '不使用原生 confirm，统一自定义确认弹窗');
    assert.ok(/if\(token && !modalOpen\)/.test(html), '弹窗打开时不自动刷新');
    const maxIn = html.match(/<input id="setPoolMax"[^>]*>/);
    const warmIn = html.match(/<input id="setPoolWarm"[^>]*>/);
    const idleIn = html.match(/<input id="setPoolIdle"[^>]*>/);
    assert.ok(maxIn && maxIn[0].includes('type="number"') && maxIn[0].includes('min="0"') && maxIn[0].includes('max="64"'), 'setPoolMax 数字输入 0–64');
    assert.ok(warmIn && warmIn[0].includes('type="number"') && warmIn[0].includes('max="64"'), 'setPoolWarm 数字输入');
    assert.ok(idleIn && idleIn[0].includes('type="number"') && idleIn[0].includes('min="1"'), 'setPoolIdle 数字输入');
    assert.ok(html.includes('id="poolSettingsPanel"'), '有热进程池设置面板');
    assert.ok(html.includes('id="savePoolSettings"'), '有保存进程池设置按钮');
    assert.ok(!html.includes('data-act="release"'), '不再提供单 Key 手动释放按钮');
    assert.ok(!html.includes('sessionPolicy'), '控制台不再出现 per-key sessionPolicy');
    assert.ok(html.indexOf('id="poolSettingsPanel"') > html.indexOf('id="tabOverview"'));
    assert.ok(html.indexOf('id="poolSettingsPanel"') < html.indexOf('id="tabKeys"'));
    assert.ok(html.indexOf('id="callsFilterPanel"') > html.indexOf('id="tabKeys"'));
    assert.ok(html.indexOf('id="callsFilterPanel"') < html.indexOf('id="tabCalls"'));
  });

  await test('limiter: 排队中 abort 立即出队且不占名额', async () => {
    const lim = new Limiter(1, 2);
    const r1 = await lim.acquire();
    const ac = new AbortController();
    const p2 = lim.acquire(ac.signal);
    assert.equal(lim.queue.length, 1);
    ac.abort();
    await assert.rejects(p2, (e) => e.code === 'client_aborted');
    assert.equal(lim.queue.length, 0);
    r1();
    assert.equal(lim.active, 0);
  });

  await test('keystore: pool settings 持久化且非法值不落盘', () => {
    const file = path.join(__dirname, '.tmp', 'keystore-settings.json');
    try { fs.unlinkSync(file); } catch { /* 忽略 */ }
    const s1 = new KeyStore({ file, flushDelayMs: 0 });
    assert.deepEqual(s1.getSettings(), {});
    assert.deepEqual(
      s1.setSettings({ pool: { maxProcesses: 3, warmProcesses: 1, idleTimeoutMinutes: 20 } }).pool,
      { maxProcesses: 3, warmProcesses: 1, idleTimeoutMinutes: 20 }
    );
    assert.equal(s1.setSettings({ pool: { maxProcesses: 1, warmProcesses: 2, idleTimeoutMinutes: 20 } }), null);
    assert.equal(s1.setSettings({ pool: { maxProcesses: 99, warmProcesses: 1, idleTimeoutMinutes: 20 } }), null);
    assert.equal(s1.setSettings({ pool: { maxProcesses: 3, warmProcesses: 1, idleTimeoutMinutes: 0 } }), null);
    assert.equal(s1.setSettings({ pool: null }), null);
    assert.deepEqual(s1.getSettings().pool, { maxProcesses: 3, warmProcesses: 1, idleTimeoutMinutes: 20 });
    s1.close();
    const s2 = new KeyStore({ file, flushDelayMs: 0 });
    assert.deepEqual(s2.getSettings().pool, { maxProcesses: 3, warmProcesses: 1, idleTimeoutMinutes: 20 });
  });

  await test('keystore: 兼容旧 state.json，忽略旧 maxResidentSessions / sessionPolicy 字段', () => {
    const file = path.join(__dirname, '.tmp', 'keystore-legacy.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      keys: [{ id: 'k_old', name: '旧 Key', hash: 'a'.repeat(64), enabled: true, sessionPolicy: { mode: 'always', idleMinutes: 30 } }],
      calls: [],
      settings: { maxResidentSessions: 2 },
    }), 'utf8');
    const ks = new KeyStore({ file, flushDelayMs: 0 });
    assert.equal(ks.list().length, 1);
    assert.equal('sessionPolicy' in ks.list()[0], false, '公开 Key 不再带 sessionPolicy');
    assert.deepEqual(ks.getSettings(), {}, '旧 maxResidentSessions 被忽略，等待新配置默认值接管');
    ks.close();
  });

  await test('keystore: listCalls 支持模型模糊匹配、成功/失败/中断状态过滤', () => {
    const ks = new KeyStore({ flushDelayMs: 0 });
    // 真实 this.calls 是 addCall 用 unshift 写入的最新在前顺序
    ks.calls = [
      { callId: '4', model: 'Auto', ok: true, status: 200 },
      { callId: '3', model: 'Kimi K3.1 Pro', ok: false, status: 0 },
      { callId: '2', model: 'DeepSeek V4.1 Flash', ok: false, status: 502 },
      { callId: '1', model: 'Kimi K3.2 Flash', ok: true, status: 200 },
    ];
    assert.deepEqual(ks.listCalls({ model: 'kimi' }).items.map((c) => c.callId), ['3', '1']);
    assert.deepEqual(ks.listCalls({ model: 'k3.2' }).items.map((c) => c.callId), ['1']);
    assert.deepEqual(ks.listCalls({ model: 'FLASH' }).items.map((c) => c.callId).sort(), ['1', '2']);
    assert.deepEqual(ks.listCalls({ status: 'ok' }).items.map((c) => c.callId), ['4', '1']);
    assert.deepEqual(ks.listCalls({ status: 'fail' }).items.map((c) => c.callId), ['3', '2']);
    assert.deepEqual(ks.listCalls({ status: '0' }).items.map((c) => c.callId), ['3']);
    assert.equal(ks.listCalls({ status: '502' }).total, 1);
  });

  await test('keystore: update enabled 容忍字符串布尔，不会把 "true" 当停用', () => {
    const ks = new KeyStore({ flushDelayMs: 0 });
    const c = ks.create({ name: 't' });
    assert.equal(ks.update(c.record.id, { enabled: 'true' }).enabled, true);
    assert.equal(ks.update(c.record.id, { enabled: 'false' }).enabled, false);
    assert.equal(ks.update(c.record.id, { enabled: 'banana' }).enabled, false);
  });

  await test('store: clip 按码点截断不切坏代理对', () => {
    const out = clip('a😀b', 2);
    assert.ok(out.startsWith('a😀'));
    assert.ok(out.endsWith('[已截断]'));
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(out));
  });

  // ------------------------------------------------------------ 动态模型目录

  const sampleModelStdout = [
    '[cli-chat] {"level":"info","eventName":"cli_task_started"}',
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: {
        type: 'model_list',
        models: [
          { id: '9', name: 'Auto', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
          { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', is_default: true, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
          { id: 'person-kimi-k3-2-flash', name: 'Kimi K3.2 Flash', is_default: false, efforts: ['low', 'high'], default_effort: 'high' },
        ],
      },
    }),
    '[cli-chat] {"level":"info","eventName":"cli_task_finished"}',
  ].join('\n');

  await test('models: 解析 model list 真实 stdout（容错混入的非 JSON 行）与裸数组', () => {
    const list = parseModelListOutput(sampleModelStdout);
    assert.equal(list.length, 3);
    assert.equal(list[1].id, 'person-deepseek-v4-1-flash-261017');
    assert.equal(list[1].name, 'DeepSeek V4.1 Flash');
    assert.equal(list[1].isDefault, true);
    assert.deepEqual(list[1].efforts, ['low', 'medium', 'high']);
    const bare = parseModelListOutput(JSON.stringify([{ id: 4, name: 'Doubao 2.1 Turbo' }]));
    assert.equal(bare[0].id, '4');
    assert.throws(() => parseModelListOutput('not json at all'), /解析模型列表|无输出/);
  });

  await test('models: fetchCliModels 通过 fake-doubao 子进程拿到结构化列表，失败能抛出原因', async () => {
    const list = await fetchCliModels({ bin: FAKE_BIN, cwd: WORKDIR, timeoutMs: 8000 });
    assert.ok(list.length >= 4);
    assert.ok(list.some((m) => m.name === 'Kimi K3.2 Flash' && m.id === 'person-kimi-k3-2-flash'));

    process.env.FAKE_MODEL_LIST_FAIL = '1';
    try {
      await assert.rejects(() => fetchCliModels({ bin: FAKE_BIN, cwd: WORKDIR, timeoutMs: 8000 }), /model list 失败|模拟 model list 失败/);
    } finally {
      delete process.env.FAKE_MODEL_LIST_FAIL;
    }
  });

  await test('models: ModelCatalog 缓存 TTL、并发去重、force 刷新、失败回退缓存', async () => {
    let calls = 0;
    let failNext = false;
    const cat = new ModelCatalog({
      ttlMs: 60000,
      fetcher: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        if (failNext) throw new Error('模拟拉取失败');
        return parseModelListOutput(sampleModelStdout);
      },
    });
    const [a, b] = await Promise.all([cat.list(), cat.list()]);
    assert.equal(calls, 1);
    assert.equal(a.models.length, 3);
    assert.equal(b.models[0].id, '9');

    await cat.list();
    assert.equal(calls, 1, 'TTL 内应命中缓存');

    failNext = true;
    const stale = await cat.list({ force: true });
    assert.equal(calls, 2);
    assert.equal(stale.stale, true);
    assert.ok(stale.error.includes('模拟拉取失败'));
    assert.equal(stale.models.length, 3, '失败后仍返回上次成功的缓存');
    failNext = false;

    const forced = await cat.list({ force: true });
    assert.equal(forced.stale, false);
    assert.equal(calls, 3);
  });

  await test('models: 设置校验与宽松名称解析（真实 ID / 名称 / 连字符别名 / 歧义拒绝）', () => {
    assert.equal(normalizeModelSettings({ mode: 'bogus' }), null);
    assert.equal(normalizeModelSettings({ exposed: ['a', 123] }), null);
    const ok = normalizeModelSettings({ mode: 'all', exposed: [' Auto ', 'Auto', '', 'Kimi K3.2 Flash'] });
    assert.deepEqual(ok, { mode: 'all', exposed: ['Auto', 'Kimi K3.2 Flash'] });
    const loaded = normalizeModelSettings({ mode: 123, exposed: 'bad' }, DEFAULT_MODEL_SETTINGS, { strict: false });
    assert.deepEqual(loaded, { mode: 'selected', exposed: [] });

    assert.equal(normalizeModelKey('Kimi K3.2 Flash'), normalizeModelKey('kimi-k3.2-flash'));

    const list = parseModelListOutput(sampleModelStdout);
    assert.equal(matchCatalogModel(list, 'DeepSeek V4.1 Flash').id, 'person-deepseek-v4-1-flash-261017');
    assert.equal(matchCatalogModel(list, 'person-kimi-k3-2-flash').name, 'Kimi K3.2 Flash');
    assert.equal(matchCatalogModel(list, 'kimi-k3.2-flash').name, 'Kimi K3.2 Flash');
    assert.equal(matchCatalogModel(list, 'deepseek-v4.1-flash').name, 'DeepSeek V4.1 Flash');
    assert.equal(matchCatalogModel(list, '不存在的模型'), null);

    const staticM = [{ id: 'doubao-cli' }];
    assert.deepEqual(
      buildPublicModelIds(staticM, { mode: 'selected', exposed: ['Kimi K3.2 Flash'] }, list),
      ['doubao-cli', 'Kimi K3.2 Flash']
    );
    assert.deepEqual(
      buildPublicModelIds(staticM, { mode: 'all', exposed: [] }, list),
      ['doubao-cli', 'Auto', 'DeepSeek V4.1 Flash', 'Kimi K3.2 Flash']
    );
    assert.deepEqual(buildPublicModelIds(staticM, { mode: 'static', exposed: ['Auto'] }, list), ['doubao-cli']);
  });

  console.log(`\nunit: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});