'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { normalizeConfig } = require('../lib/config');
const { createLogger } = require('../lib/logger');
const { createApp, clientIp } = require('../server');

const FAKE_BIN = path.join(__dirname, 'fake-doubao.js');
const TMP_DIR = path.join(__dirname, '.tmp');
const WORKDIR = path.join(TMP_DIR, 'workdir');
const LOG_FILE = path.join(TMP_DIR, 'fake-invocations.log');
const KEY = 'test-key-1234567890';
const AUTH = { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' };
const ADMIN_PASSWORD = 'test-admin-password-123';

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

function makeApp(cliOverrides = {}, limitsOverrides = {}, extra = {}, appOpts = {}) {
  const cfg = normalizeConfig({
    host: '127.0.0.1',
    port: 0,
    apiKeys: [KEY],
    logLevel: 'silent',
    maxProcesses: 0,
    warmProcesses: 0,
    idleTimeoutMinutes: 30,
    stateFile: path.join(TMP_DIR, 'state.json'),
    sessionsDir: path.join(TMP_DIR, 'sessions'),
    adminPassword: ADMIN_PASSWORD,
    ...extra,
    cli: {
      bin: FAKE_BIN,
      workdir: WORKDIR,
      timeoutMs: 5000,
      maxConcurrent: 2,
      maxQueue: 4,
      ...cliOverrides,
    },
    limits: limitsOverrides,
    models: [
      { id: 'doubao-cli' },
      { id: 'doubao-cli-high', effort: 'high' },
    ],
  });
  const app = createApp(cfg, { log: createLogger('silent'), ...appOpts });
  return app;
}

async function start(app) {
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return `http://127.0.0.1:${port}`;
}

async function loginAdmin(base, password = ADMIN_PASSWORD, dashPath = '/admin') {
  const res = await fetch(base + dashPath + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (res.status !== 200) return { 'x-admin-token': 'invalid' };
  const j = await res.json();
  return { 'x-admin-token': j.token };
}

function rawLogin(base, password = ADMIN_PASSWORD, dashPath = '/admin') {
  return fetch(base + dashPath + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

async function postChat(base, body, headers = AUTH) {
  return fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function readSSE(res) {
  const text = await res.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6);
      events.push(payload === '[DONE]' ? '[DONE]' : JSON.parse(payload));
    }
  }
  return events;
}

function readInvocations() {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.rmSync(LOG_FILE, { force: true });
  for (const f of ['state.json', 'custom-state.json', 'off-state.json']) fs.rmSync(path.join(TMP_DIR, f), { force: true });
  for (const d of ['sessions', 'custom-sessions', 'off-sessions']) fs.rmSync(path.join(TMP_DIR, d), { recursive: true, force: true });
  process.env.FAKE_DOUBAO_LOG = LOG_FILE;

  const app = makeApp();
  const base = await start(app);

  try {
    // ------------------------------------------------------------ 基础路由

    await test('GET /healthz 免鉴权返回 ok', async () => {
      const res = await fetch(base + '/healthz');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok' });
    });

    await test('GET / 返回服务信息', async () => {
      const res = await fetch(base + '/');
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.name, 'gw-doubao2api');
      assert.ok(Array.isArray(j.endpoints));
    });

    await test('GET /v1/models 无 key 返回 401', async () => {
      const res = await fetch(base + '/v1/models');
      assert.equal(res.status, 401);
      const j = await res.json();
      assert.equal(j.error.code, 'invalid_api_key');
    });

    await test('GET /v1/models 错误 key 返回 401', async () => {
      const res = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer wrong-key-000' } });
      assert.equal(res.status, 401);
    });

    await test('x-api-key 也能鉴权；模型列表正确', async () => {
      const res = await fetch(base + '/v1/models', { headers: { 'x-api-key': KEY } });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.object, 'list');
      assert.deepEqual(j.data.map((m) => m.id), ['doubao-cli', 'doubao-cli-high']);
      assert.equal(j.data[0].object, 'model');
    });

    await test('未知路由 404、方法不对 405', async () => {
      const r1 = await fetch(base + '/v1/nope', { headers: AUTH });
      assert.equal(r1.status, 404);
      assert.equal((await r1.json()).error.code, 'not_found');
      const r2 = await fetch(base + '/v1/chat/completions', { headers: AUTH });
      assert.equal(r2.status, 405);
      assert.equal((await r2.json()).error.code, 'method_not_allowed');
    });

    // ------------------------------------------------------------ 请求校验

    await test('非法 JSON → 400 invalid_json', async () => {
      const res = await postChat(base, '{bad json');
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'invalid_json');
    });

    await test('messages 缺失 → 400 invalid_messages', async () => {
      const res = await postChat(base, { model: 'doubao-cli' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'invalid_messages');
    });

    await test('未知模型 → 404 model_not_found', async () => {
      const res = await postChat(base, { model: 'nope', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error.code, 'model_not_found');
    });

    // ------------------------------------------------------------ 非流式

    await test('非流式：正常文本响应', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: '你好呀' }],
      });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.object, 'chat.completion');
      assert.equal(j.model, 'doubao-cli');
      assert.ok(j.id.startsWith('chatcmpl-'));
      assert.equal(j.choices[0].message.role, 'assistant');
      assert.equal(j.choices[0].message.content, '回显：你好呀');
      assert.equal(j.choices[0].finish_reason, 'stop');
      assert.ok(j.usage.prompt_tokens > 0);
      assert.ok(j.usage.total_tokens >= j.usage.completion_tokens);
    });

    await test('不传 model 时使用第一个模型', async () => {
      const res = await postChat(base, { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.model, 'doubao-cli');
      assert.equal(j.choices[0].message.content, '回显：hi');
    });

    await test('模型映射 CLI 参数：--effort / -C / --permission-mode / stdin', async () => {
      const before = readInvocations().length;
      const res = await postChat(base, {
        model: 'doubao-cli-high',
        messages: [{ role: 'user', content: '查看参数' }],
      });
      assert.equal(res.status, 200);
      const inv = readInvocations();
      assert.ok(inv.length > before);
      const argv = inv[inv.length - 1].argv;
      const joined = argv.join('\u0000');
      assert.ok(argv.includes('-C'));
      assert.ok(argv.includes(WORKDIR));
      assert.ok(joined.includes('--output-format\u0000stream-json'));
      assert.ok(joined.includes('--effort\u0000high'));
      assert.ok(joined.includes('--permission-mode\u0000ask_always'));
      assert.deepEqual(argv.slice(-2), ['-p', '-']);
    });

    await test('非流式：工具调用解析为 tool_calls', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: 'FAKE_TOOLCALL 请帮我创建 hello.txt' }],
        tools: [{
          type: 'function',
          function: {
            name: 'create_file',
            description: '创建文件',
            parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
          },
        }],
      });
      assert.equal(res.status, 200);
      const j = await res.json();
      const msg = j.choices[0].message;
      assert.equal(j.choices[0].finish_reason, 'tool_calls');
      assert.equal(msg.role, 'assistant');
      assert.ok(msg.content.includes('好的，我来创建文件。'));
      assert.equal(msg.tool_calls.length, 1);
      assert.equal(msg.tool_calls[0].type, 'function');
      assert.equal(msg.tool_calls[0].function.name, 'create_file');
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: 'hello.txt', content: 'hello world' });
      assert.ok(/^call_/.test(msg.tool_calls[0].id));
    });

    await test('非流式：thinking → reasoning_content', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: 'FAKE_THINK 想一想' }],
      });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.choices[0].message.reasoning_content, '先想一下再回答。');
      assert.equal(j.choices[0].message.content, '想好了，这是回答。');
    });

    await test('非流式：CLI 报错 → 502 cli_error', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: 'FAKE_ERROR 出错' }],
      });
      assert.equal(res.status, 502);
      const j = await res.json();
      assert.equal(j.error.code, 'cli_error');
      assert.ok(j.error.message.includes('模拟错误'));
    });

    // ------------------------------------------------------------ 流式

    await test('流式：文本 chunk + finish_reason + [DONE]', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        messages: [{ role: 'user', content: '流式你好' }],
      });
      assert.equal(res.status, 200);
      assert.ok(String(res.headers.get('content-type')).includes('text/event-stream'));
      const events = await readSSE(res);
      assert.equal(events[events.length - 1], '[DONE]');
      const chunks = events.slice(0, -1);
      assert.equal(chunks[0].choices[0].delta.role, 'assistant');
      const text = chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join('');
      assert.equal(text, '回显：流式你好');
      const last = chunks[chunks.length - 1];
      assert.equal(last.choices[0].finish_reason, 'stop');
      assert.equal(chunks.length > 2, true);
    });

    await test('流式：工具调用（标签跨 chunk）+ tool_calls delta', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        messages: [{ role: 'user', content: 'FAKE_TOOLCALL 流式建文件' }],
        tools: [{ type: 'function', function: { name: 'create_file', parameters: { type: 'object' } } }],
      });
      assert.equal(res.status, 200);
      const events = await readSSE(res);
      assert.equal(events[events.length - 1], '[DONE]');
      const chunks = events.slice(0, -1);
      const text = chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join('');
      assert.ok(text.includes('好的，我来创建文件。'));
      assert.ok(!text.includes('<tool_call>'));
      const tcChunks = chunks.filter((c) => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.tool_calls);
      assert.equal(tcChunks.length, 1);
      const tc = tcChunks[0].choices[0].delta.tool_calls[0];
      assert.equal(tc.index, 0);
      assert.equal(tc.type, 'function');
      assert.equal(tc.function.name, 'create_file');
      assert.deepEqual(JSON.parse(tc.function.arguments), { path: 'hello.txt', content: 'hello world' });
      assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, 'tool_calls');
    });

    await test('流式：stream_options.include_usage 输出 usage chunk', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: '用量' }],
      });
      const events = await readSSE(res);
      const usageChunk = events.slice(0, -1).find((c) => c.usage);
      assert.ok(usageChunk);
      assert.deepEqual(usageChunk.choices, []);
      assert.ok(usageChunk.usage.prompt_tokens > 0);
    });

    await test('流式：thinking 走 reasoning_content delta', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        messages: [{ role: 'user', content: 'FAKE_THINK 流式想想' }],
      });
      const events = await readSSE(res);
      const think = events.slice(0, -1)
        .map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.reasoning_content) || '')
        .join('');
      assert.equal(think, '先想一下再回答。');
    });

    await test('流式：CLI 报错时发送 error 事件后 [DONE]', async () => {
      const res = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        messages: [{ role: 'user', content: 'FAKE_ERROR 流式出错' }],
      });
      assert.equal(res.status, 200);
      const events = await readSSE(res);
      assert.equal(events[events.length - 1], '[DONE]');
      const errEv = events.find((e) => e && e.error);
      assert.ok(errEv);
      assert.equal(errEv.error.code, 'cli_error');
    });

    // ------------------------------------------------------------ 超时

    await test('CLI 超时 → 504 timeout', async () => {
      const slowApp = makeApp({ timeoutMs: 200 });
      const slowBase = await start(slowApp);
      try {
        const res = await postChat(slowBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: 'FAKE_SLOW 慢任务' }],
        });
        assert.equal(res.status, 504);
        const j = await res.json();
        assert.equal(j.error.code, 'timeout');
      } finally {
        await slowApp.close();
      }
    });

    // ------------------------------------------------------------ 并发

    await test('并发 1 + 队列 1：第三个请求 429 queue_full，前两个正常', async () => {
      const limApp = makeApp({ maxConcurrent: 1, maxQueue: 1 });
      const limBase = await start(limApp);
      try {
        const before = readInvocations().length;
        const p1 = postChat(limBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: 'FAKE_SLOW 一' }],
        });
        await waitFor(() => readInvocations().length > before, 3000);
        const p2 = postChat(limBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: 'FAKE_SLOW 二' }],
        });
        await new Promise((r) => setTimeout(r, 80));
        const r3 = await postChat(limBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: '第三个' }],
        });
        assert.equal(r3.status, 429);
        assert.equal((await r3.json()).error.code, 'queue_full');

        const r1 = await p1;
        const r2 = await p2;
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal((await r1.json()).choices[0].message.content, '回显：FAKE_SLOW 一');
        assert.equal((await r2.json()).choices[0].message.content, '回显：FAKE_SLOW 二');
      } finally {
        await limApp.close();
      }
    });

    // ------------------------------------------------------------ 体积 / 长度

    await test('请求体超限 → 413 request_too_large', async () => {
      const smallApp = makeApp({}, { maxBodyBytes: 1024 });
      const smallBase = await start(smallApp);
      try {
        const res = await postChat(smallBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: 'x'.repeat(4000) }],
        });
        assert.equal(res.status, 413);
        assert.equal((await res.json()).error.code, 'request_too_large');
      } finally {
        await smallApp.close();
      }
    });

    await test('提示词超限 → 400 prompt_too_large', async () => {
      const smallApp = makeApp({}, { maxPromptChars: 1000 });
      const smallBase = await start(smallApp);
      try {
        const res = await postChat(smallBase, {
          model: 'doubao-cli',
          messages: [{ role: 'user', content: 'x'.repeat(2000) }],
        });
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'prompt_too_large');
      } finally {
        await smallApp.close();
      }
    });

    // ------------------------------------------------------------ 监控看板

    const ADMIN = await loginAdmin(base);

    await test('请求体未发完就断开：记录 client_aborted 且服务不崩', async () => {
      const port = app.server.address().port;
      await new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            'POST /v1/chat/completions HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Authorization: Bearer ' + KEY + '\r\n' +
            'Content-Type: application/json\r\n' +
            'Content-Length: 1000\r\n\r\n' +
            '{"model":"doubao-cli","messages":[{"role":"user"'
          );
          setTimeout(() => { sock.destroy(); resolve(); }, 100);
        });
        sock.on('error', () => resolve());
      });
      await new Promise((r) => setTimeout(r, 250));
      const calls = await (await fetch(base + '/admin/api/calls?status=0', { headers: ADMIN })).json();
      assert.ok(calls.items.some((c) => c.error === 'client_aborted'));
      assert.equal((await fetch(base + '/healthz')).status, 200);
    });

    await test('GET /admin 返回控制台页面（免鉴权、带 CSP、页面不含 API Key）', async () => {
      const res = await fetch(base + '/admin');
      assert.equal(res.status, 200);
      assert.ok(String(res.headers.get('content-type')).includes('text/html'));
      assert.ok(String(res.headers.get('content-security-policy')).includes("default-src 'none'"));
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      const html = await res.text();
      assert.ok(html.includes('gw-doubao2api 控制台'));
      assert.ok(!html.includes(KEY));
    });

    await test('管理密码登录与鉴权；未登录 401、POST 405', async () => {
      const j0 = await (await fetch(base + '/')).json();
      assert.ok(j0.endpoints.includes('/admin'));
      const bad = await loginAdmin(base, 'wrong-password');
      assert.equal((await fetch(base + '/admin/api/keys', { headers: bad })).status, 401);
      const r1 = await fetch(base + '/admin/api/stats');
      assert.equal(r1.status, 401);
      assert.equal((await r1.json()).error.code, 'admin_auth_required');
      const r2 = await fetch(base + '/admin/api/stats', { method: 'POST', headers: ADMIN, body: '{}' });
      assert.equal(r2.status, 405);
      assert.equal((await r2.json()).error.code, 'method_not_allowed');
    });

    await test('clientIp：仅本机反代信任 XFF 最右项，非回环连接忽略 XFF', async () => {
      // 非回环直连：忽略可伪造的 X-Forwarded-For
      assert.equal(clientIp({ socket: { remoteAddress: '203.0.113.7' }, headers: { 'x-forwarded-for': '1.2.3.4' } }), '203.0.113.7');
      assert.equal(clientIp({ socket: { remoteAddress: '::ffff:203.0.113.7' }, headers: { 'x-forwarded-for': '1.2.3.4' } }), '203.0.113.7');
      // 回环反代：取最右一项，忽略客户端伪造的前缀；非法值回退 socket 地址
      assert.equal(clientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.9' } }), '198.51.100.9');
      assert.equal(clientIp({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': ' 198.51.100.10 ' } }), '198.51.100.10');
      assert.equal(clientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': 'not-an-ip' } }), '127.0.0.1');
      assert.equal(clientIp({ socket: { remoteAddress: '::1' }, headers: {} }), '::1');
      assert.equal(clientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), '127.0.0.1');

      // 端到端：测试服务监听在回环（等同同机反代），调用记录应取最右一项
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: 'XFF 记录测试' }],
      }, Object.assign({}, AUTH, { 'x-forwarded-for': '1.2.3.4, 198.51.100.23' }));
      assert.equal(res.status, 200);
      await res.json();
      const calls = await (await fetch(base + '/admin/api/calls?limit=1', { headers: ADMIN })).json();
      assert.equal(calls.items[0].ip, '198.51.100.23');
    });

    await test('管理令牌：闲置过期与绝对过期', async () => {
      const stFile = path.join(TMP_DIR, 'tok-state.json');
      const seDir = path.join(TMP_DIR, 'tok-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const tokApp = makeApp({}, {}, { stateFile: stFile, sessionsDir: seDir }, {
        adminAuth: { tokenIdleMs: 200, tokenMaxMs: 1500, maxTokens: 8, sweepIntervalMs: 60000 },
      });
      const tokBase = await start(tokApp);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const stats = (token) => fetch(tokBase + '/admin/api/stats', { headers: { 'x-admin-token': token } });
      try {
        // 闲置过期：超过 tokenIdleMs 未访问即失效
        const t1 = (await (await rawLogin(tokBase)).json()).token;
        assert.equal((await stats(t1)).status, 200);
        await sleep(280);
        assert.equal((await stats(t1)).status, 401);

        // 滑动续期：每 80ms 访问一次（< idle 200ms），连续 5 次仍有效
        const t2 = (await (await rawLogin(tokBase)).json()).token;
        const t2Start = Date.now();
        for (let i = 0; i < 5; i++) {
          await sleep(80);
          assert.equal((await stats(t2)).status, 200);
        }
        // 超过绝对有效期 tokenMaxMs 后，即使一直活跃也失效
        const rest = 1500 - (Date.now() - t2Start) + 120;
        if (rest > 0) await sleep(rest);
        assert.equal((await stats(t2)).status, 401);
      } finally {
        await tokApp.close();
      }
    });

    await test('管理令牌：数量上限淘汰最久未使用', async () => {
      const stFile = path.join(TMP_DIR, 'tok-max-state.json');
      const seDir = path.join(TMP_DIR, 'tok-max-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const tokApp = makeApp({}, {}, { stateFile: stFile, sessionsDir: seDir }, {
        adminAuth: { tokenIdleMs: 5000, tokenMaxMs: 20000, maxTokens: 2, sweepIntervalMs: 60000 },
      });
      const tokBase = await start(tokApp);
      const stats = (token) => fetch(tokBase + '/admin/api/stats', { headers: { 'x-admin-token': token } });
      try {
        const a = (await (await rawLogin(tokBase)).json()).token;
        const b = (await (await rawLogin(tokBase)).json()).token;
        assert.equal((await stats(a)).status, 200); // 刷新 a，使 b 成为最久未使用
        const c = (await (await rawLogin(tokBase)).json()).token;
        assert.equal((await stats(a)).status, 200);
        assert.equal((await stats(b)).status, 401);
        assert.equal((await stats(c)).status, 200);
      } finally {
        await tokApp.close();
      }
    });

    await test('管理登录限速：连续失败锁定、429 + Retry-After、按 IP 隔离、成功清零', async () => {
      const stFile = path.join(TMP_DIR, 'lock-state.json');
      const seDir = path.join(TMP_DIR, 'lock-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const lockApp = makeApp({}, {}, { stateFile: stFile, sessionsDir: seDir }, {
        adminAuth: { loginMaxFailures: 3, loginWindowMs: 1000, loginLockMs: 300, sweepIntervalMs: 60000 },
      });
      const lockBase = await start(lockApp);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const loginFrom = (password, xff) => fetch(lockBase + '/admin/api/login', {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json' }, xff ? { 'x-forwarded-for': xff } : {}),
        body: JSON.stringify({ password }),
      });
      try {
        assert.equal((await loginFrom('bad-1')).status, 401);
        assert.equal((await loginFrom('bad-2')).status, 401);
        const third = await loginFrom('bad-3');
        assert.equal(third.status, 429);
        assert.equal((await third.json()).error.code, 'admin_login_rate_limited');
        assert.ok(Number(third.headers.get('retry-after')) >= 1, '应带 Retry-After 头');

        // 锁定期间即使密码正确也拒绝
        const lockedCorrect = await loginFrom(ADMIN_PASSWORD);
        assert.equal(lockedCorrect.status, 429);

        // 其他 IP 不受影响（测试服务在回环上，XFF 最右项即限速 key）
        assert.equal((await loginFrom(ADMIN_PASSWORD, '203.0.113.50')).status, 200);

        // 锁定到期后恢复
        await sleep(380);
        assert.equal((await loginFrom(ADMIN_PASSWORD)).status, 200);

        // 成功登录后失败计数清零：再错 2 次仍只是 401，第 3 次才锁定
        assert.equal((await loginFrom('bad-4')).status, 401);
        assert.equal((await loginFrom('bad-5')).status, 401);
        assert.equal((await loginFrom(ADMIN_PASSWORD)).status, 200);
      } finally {
        await lockApp.close();
      }
    });

    await test('看板统计：成功请求入账、结构完整、不含提示词与 Key', async () => {
      const before = await (await fetch(base + '/admin/api/stats', { headers: ADMIN })).json();
      const res = await postChat(base, {
        model: 'doubao-cli',
        messages: [{ role: 'user', content: '看板统计秘密文本' }],
      });
      assert.equal(res.status, 200);
      await res.json();
      const after = await (await fetch(base + '/admin/api/stats', { headers: ADMIN })).json();

      assert.equal(after.totals.requests, before.totals.requests + 1);
      assert.equal(after.totals.ok, before.totals.ok + 1);
      assert.equal(after.service.version, require('../package.json').version);
      assert.deepEqual(after.service.models, ['doubao-cli', 'doubao-cli-high']);
      assert.equal(after.runtime.maxConcurrent, 2);
      assert.equal(after.runtime.active, 0);
      assert.equal(after.runtime.queued, 0);
      assert.ok(after.latency.samples >= 1);
      assert.ok(after.system.rssBytes > 0);
      const r = after.recent[0];
      assert.equal(r.model, 'doubao-cli');
      assert.equal(r.ok, true);
      assert.equal(r.status, 200);
      assert.equal(r.finish, 'stop');
      assert.equal(r.stream, false);
      assert.ok(r.durationMs > 0);
      assert.ok(r.promptTokens > 0 && r.completionTokens > 0);
      assert.ok(!JSON.stringify(after).includes('看板统计秘密文本'));
      assert.ok(!JSON.stringify(after).includes(KEY));
      assert.equal(after.byModel['doubao-cli'].requests, before.byModel['doubao-cli'].requests + 1);
    });

    await test('看板统计：流式工具调用、CLI 失败、模型不存在均入账', async () => {
      const before = await (await fetch(base + '/admin/api/stats', { headers: ADMIN })).json();
      const r1 = await postChat(base, {
        model: 'doubao-cli',
        stream: true,
        messages: [{ role: 'user', content: 'FAKE_TOOLCALL 统计' }],
        tools: [{ type: 'function', function: { name: 'create_file', parameters: { type: 'object' } } }],
      });
      assert.equal(r1.status, 200);
      await readSSE(r1);

      const r2 = await postChat(base, { model: 'doubao-cli', messages: [{ role: 'user', content: 'FAKE_ERROR 统计' }] });
      assert.equal(r2.status, 502);
      await r2.json();

      const r3 = await postChat(base, { model: 'nope', messages: [{ role: 'user', content: 'x' }] });
      assert.equal(r3.status, 404);
      await r3.json();

      const after = await (await fetch(base + '/admin/api/stats', { headers: ADMIN })).json();
      assert.equal(after.totals.requests, before.totals.requests + 3);
      assert.equal(after.totals.failed, before.totals.failed + 2);
      assert.equal(after.totals.streaming, before.totals.streaming + 1);
      assert.equal(after.totals.toolCalls, before.totals.toolCalls + 1);
      assert.equal(after.byError.cli_error, (before.byError.cli_error || 0) + 1);
      assert.equal(after.byError.model_not_found, (before.byError.model_not_found || 0) + 1);
      // 最新在前：404 → 502 → 流式 tool_calls
      assert.equal(after.recent[0].status, 404);
      assert.equal(after.recent[0].ok, false);
      assert.equal(after.recent[0].error, 'model_not_found');
      assert.equal(after.recent[1].status, 502);
      assert.equal(after.recent[1].error, 'cli_error');
      assert.equal(after.recent[2].stream, true);
      assert.equal(after.recent[2].ok, true);
      assert.equal(after.recent[2].finish, 'tool_calls');
      assert.equal(after.recent[2].toolCalls, 1);
    });

    await test('dashboard.enabled=false 时看板路由返回 404', async () => {
      const offApp = makeApp({}, {}, { dashboard: { enabled: false }, stateFile: path.join(TMP_DIR, 'off-state.json'), sessionsDir: path.join(TMP_DIR, 'off-sessions') });
      const offBase = await start(offApp);
      try {
        assert.equal((await fetch(offBase + '/admin')).status, 404);
        assert.equal((await fetch(offBase + '/admin/api/stats', { headers: await loginAdmin(offBase) })).status, 404);
        const j = await (await fetch(offBase + '/')).json();
        assert.ok(!j.endpoints.includes('/admin'));
      } finally {
        await offApp.close();
      }
    });

    await test('自定义 dashboard.path 与 recentSize 生效', async () => {
      const customApp = makeApp({}, {}, { dashboard: { path: '/ops/panel', recentSize: 2 }, stateFile: path.join(TMP_DIR, 'custom-state.json'), sessionsDir: path.join(TMP_DIR, 'custom-sessions') });
      const customBase = await start(customApp);
      try {
        assert.equal((await fetch(customBase + '/admin')).status, 404);
        const page = await fetch(customBase + '/ops/panel');
        assert.equal(page.status, 200);
        assert.ok((await page.text()).includes('gw-doubao2api 控制台'));
        assert.equal((await fetch(customBase + '/ops/panel/api/stats')).status, 401);
        for (const content of ['一', '二', '三']) {
          const r = await postChat(customBase, { messages: [{ role: 'user', content }] });
          assert.equal(r.status, 200);
          await r.json();
        }
        const s = await (await fetch(customBase + '/ops/panel/api/stats', { headers: await loginAdmin(customBase, ADMIN_PASSWORD, '/ops/panel') })).json();
        assert.equal(s.totals.requests, 3);
        assert.equal(s.recent.length, 2);
      } finally {
        await customApp.close();
      }
    });

    // ------------------------------------------------------------ Key 管理与明细
    await test('Key 管理：新建、明文只显示一次、启停、重置、调用明细与 session 正文', async () => {
      const stFile = path.join(TMP_DIR, 'mgr-state.json');
      const seDir = path.join(TMP_DIR, 'mgr-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const mgr = makeApp({}, {}, { apiKeys: [], stateFile: stFile, sessionsDir: seDir });
      const mgrBase = await start(mgr);
      try {
        const A = await loginAdmin(mgrBase);
        assert.equal((await fetch(mgrBase + '/v1/models')).status, 401);

        const c1 = await (await fetch(mgrBase + '/admin/api/keys', {
          method: 'POST', headers: Object.assign({'content-type':'application/json'}, A),
          body: JSON.stringify({ name: '主用 Key', sessionPolicy: { mode: 'idle', idleMinutes: 15 } }),
        })).json();
        assert.ok(c1.key && c1.key.length >= 8);
        assert.equal(c1.record.name, '主用 Key');
        assert.equal('sessionPolicy' in c1.record, false, 'sessionPolicy 字段已移除');
        assert.equal(c1.record.enabled, true);

        const keys = await (await fetch(mgrBase + '/admin/api/keys', { headers: A })).json();
        assert.equal(keys.keys.length, 1);
        assert.ok(!JSON.stringify(keys).includes(c1.key));
        assert.ok(!keys.keys[0].hash);

        const h1 = { authorization: 'Bearer ' + c1.key, 'content-type': 'application/json' };
        assert.equal((await fetch(mgrBase + '/v1/models', { headers: h1 })).status, 200);
        const chat = await postChat(mgrBase, { model: 'doubao-cli', messages: [{ role: 'user', content: 'KEY_MGMT_SECRET' }] }, h1);
        assert.equal(chat.status, 200);
        const chatJson = await chat.json();
        const callId = chatJson.id;

        const calls = await (await fetch(mgrBase + '/admin/api/calls?keyId=' + c1.record.id, { headers: A })).json();
        assert.equal(calls.total, 1);
        const rec = calls.items[0];
        assert.equal(rec.callId, callId);
        assert.equal(rec.keyId, c1.record.id);
        assert.equal(rec.status, 200);
        assert.ok(rec.ip);
        assert.ok(rec.ttftMs >= 0);
        assert.ok(rec.durationMs > 0);
        assert.ok(rec.engine === 'oneshot' || rec.engine === 'acp');
        assert.ok(!JSON.stringify(calls).includes('KEY_MGMT_SECRET'));

        const sess = await (await fetch(mgrBase + '/admin/api/sessions/' + c1.record.id + '/' + callId, { headers: A })).json();
        assert.ok(sess.prompt.includes('KEY_MGMT_SECRET'));
        assert.ok(sess.response);

        // 停用 → 401，启用 → 200
        await fetch(mgrBase + '/admin/api/keys/' + c1.record.id, {
          method: 'PATCH', headers: Object.assign({'content-type':'application/json'}, A),
          body: JSON.stringify({ enabled: false }),
        });
        assert.equal((await fetch(mgrBase + '/v1/models', { headers: h1 })).status, 401);
        await fetch(mgrBase + '/admin/api/keys/' + c1.record.id, {
          method: 'PATCH', headers: Object.assign({'content-type':'application/json'}, A),
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal((await fetch(mgrBase + '/v1/models', { headers: h1 })).status, 200);

        // 重置密钥 → 旧 key 失效
        const r1 = await (await fetch(mgrBase + '/admin/api/keys/' + c1.record.id + '/reset', { method: 'POST', headers: A })).json();
        assert.notEqual(r1.key, c1.key);
        assert.equal((await fetch(mgrBase + '/v1/models', { headers: h1 })).status, 401);
        assert.equal((await fetch(mgrBase + '/v1/models', { headers: { authorization: 'Bearer ' + r1.key } })).status, 200);

        // 最后一个 Key 不允许删除
        const del = await fetch(mgrBase + '/admin/api/keys/' + c1.record.id, { method: 'DELETE', headers: A });
        assert.equal(del.status, 400);
        assert.equal((await del.json()).error.code, 'last_key');

        // 持久化：重启后保留 Key 与统计
        const statBefore = await (await fetch(mgrBase + '/admin/api/keys', { headers: A })).json();
        await mgr.keyStore.flush();
        await mgr.close();
        const mgr2 = makeApp({}, {}, { apiKeys: [], stateFile: stFile, sessionsDir: seDir });
        const base2 = await start(mgr2);
        try {
          const A2 = await loginAdmin(base2);
          const k2 = await (await fetch(base2 + '/admin/api/keys', { headers: A2 })).json();
          assert.equal(k2.keys.length, 1);
          assert.equal(k2.keys[0].name, '主用 Key');
          assert.equal(k2.keys[0].stats.requests, statBefore.keys[0].stats.requests);
          assert.equal('sessionPolicy' in k2.keys[0], false, '重启后也不带旧会话策略字段');
          assert.equal((await fetch(base2 + '/v1/models', { headers: { authorization: 'Bearer ' + r1.key } })).status, 200);
        } finally {
          await mgr2.close();
        }
      } finally {
        try { await mgr.close(); } catch { /* 可能已关闭 */ }
      }
    });

    await test('全局设置：热进程池 n/m/t 运行时修改、校验、立即生效与重启持久化', async () => {
      const stFile = path.join(TMP_DIR, 'settings-state.json');
      const seDir = path.join(TMP_DIR, 'settings-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const sApp = makeApp({}, {}, { apiKeys: [], stateFile: stFile, sessionsDir: seDir });
      const sBase = await start(sApp);
      try {
        const A = Object.assign({ 'content-type': 'application/json' }, await loginAdmin(sBase));
        assert.equal((await fetch(sBase + '/admin/api/settings')).status, 401);

        let r = await (await fetch(sBase + '/admin/api/settings', { headers: A })).json();
        assert.deepEqual(r.settings.pool, { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 30 });
        assert.equal(r.pool.maxProcesses, 0);
        assert.equal(r.pool.total, 0);

        const patch = (body) => fetch(sBase + '/admin/api/settings', {
          method: 'PATCH', headers: A, body: JSON.stringify(body),
        });
        let pr = await patch({ pool: { maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 5 } });
        assert.equal(pr.status, 200);
        r = await pr.json();
        assert.deepEqual(r.settings.pool, { maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 5 });
        assert.equal(r.pool.maxProcesses, 2);
        assert.equal(r.pool.warmProcesses, 1);
        assert.equal(r.pool.idleTimeoutMinutes, 5);

        // 修改后立即按 m=1 预热待命空进程（假 CLI 的 ACP 模式）
        await waitFor(async () => {
          const cur = await (await fetch(sBase + '/admin/api/settings', { headers: A })).json();
          return cur.pool.idle === 1 && cur.pool.total === 1;
        }, 4000);
        assert.equal(await waitFor(() => sApp.acpPool.status().idle === 1 && sApp.acpPool.status().total === 1, 3000), true);

        const ov = await (await fetch(sBase + '/admin/api/overview', { headers: A })).json();
        assert.equal(ov.pool.maxProcesses, 2);
        assert.equal(ov.pool.warmProcesses, 1);
        assert.equal(ov.runtime.pool.maxProcesses, 2);

        for (const bad of [
          { pool: { maxProcesses: -1 } },
          { pool: { warmProcesses: 3 } },
          { pool: { idleTimeoutMinutes: 0 } },
          { pool: { idleTimeoutMinutes: 'abc' } },
          { pool: { maxProcesses: null } },
          { pool: null },
          { pool: [] },
        ]) {
          const res = await patch(bad);
          assert.equal(res.status, 400, 'bad value ' + JSON.stringify(bad));
          assert.equal((await res.json()).error.code, 'invalid_settings');
        }
        r = await (await fetch(sBase + '/admin/api/settings', { headers: A })).json();
        assert.deepEqual(r.settings.pool, { maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 5 });

        // 关闭进程池：空闲进程立即回收
        pr = await patch({ pool: { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 10 } });
        assert.equal(pr.status, 200);
        r = await pr.json();
        assert.deepEqual(r.settings.pool, { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 10 });
        assert.equal(await waitFor(() => sApp.acpPool.status().total === 0, 3000), true);

        // 再设回 2/1/5 供重启后验证持久化优先于 config 默认值 0/0/30
        pr = await patch({ pool: { maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 5 } });
        assert.equal(pr.status, 200);
        await waitFor(() => sApp.acpPool.status().idle === 1, 3000);
      } finally {
        await sApp.close();
      }

      const sApp2 = makeApp({}, {}, { apiKeys: [], stateFile: stFile, sessionsDir: seDir });
      const sBase2 = await start(sApp2);
      try {
        const A2 = await loginAdmin(sBase2);
        const r2 = await (await fetch(sBase2 + '/admin/api/settings', { headers: A2 })).json();
        assert.deepEqual(r2.settings.pool, { maxProcesses: 2, warmProcesses: 1, idleTimeoutMinutes: 5 });
        assert.equal(await waitFor(() => sApp2.acpPool.status().idle === 1, 3000), true);
      } finally {
        await sApp2.close();
      }
    });

    await test('Key 管理：不再有单 Key 会话策略与常驻限制，旧字段被忽略', async () => {
      const stFile = path.join(TMP_DIR, 'key-policy-removed-state.json');
      const seDir = path.join(TMP_DIR, 'key-policy-removed-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const kApp = makeApp({}, {}, { apiKeys: [], stateFile: stFile, sessionsDir: seDir });
      const kBase = await start(kApp);
      try {
        const A = Object.assign({ 'content-type': 'application/json' }, await loginAdmin(kBase));
        const postKey = (body) => fetch(kBase + '/admin/api/keys', { method: 'POST', headers: A, body: JSON.stringify(body) });
        const created = [];
        for (let i = 0; i < 3; i++) {
          const res = await postKey({ name: 'Key' + i, sessionPolicy: { mode: 'always' } });
          assert.equal(res.status, 201, '多个 Key 都可创建，不受旧常驻上限限制');
          const j = await res.json();
          assert.equal('sessionPolicy' in j.record, false);
          created.push(j.record);
        }
        const listed = await (await fetch(kBase + '/admin/api/keys', { headers: A })).json();
        assert.equal(listed.keys.length, 3);
        assert.ok(listed.keys.every((k) => !('sessionPolicy' in k)));
        assert.ok(listed.pool && listed.pool.maxProcesses === 0, '/keys 返回当前进程池状态');

        const patchRes = await fetch(kBase + '/admin/api/keys/' + created[0].id, {
          method: 'PATCH', headers: A,
          body: JSON.stringify({ name: '名称改了', sessionPolicy: { mode: 'idle', idleMinutes: 5 } }),
        });
        assert.equal(patchRes.status, 200);
        const pj = await patchRes.json();
        assert.equal(pj.record.name, '名称改了');
        assert.equal('sessionPolicy' in pj.record, false);

        // 旧的单 Key 释放接口已移除
        const rel = await fetch(kBase + '/admin/api/keys/' + created[0].id + '/release', { method: 'POST', headers: A });
        assert.equal(rel.status, 404);

        const del = await fetch(kBase + '/admin/api/keys/' + created[1].id, { method: 'DELETE', headers: A });
        assert.equal(del.status, 200);
        assert.equal((await (await fetch(kBase + '/admin/api/keys', { headers: A })).json()).keys.length, 2);
      } finally {
        await kApp.close();
      }
    });

    await test('热进程池 HTTP：同 Key 请求并行使用不同进程、后台补足待命、引擎为 acp', async () => {
      const stFile = path.join(TMP_DIR, 'pool-parallel-state.json');
      const seDir = path.join(TMP_DIR, 'pool-parallel-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const pApp = makeApp({}, {}, {
        apiKeys: [KEY], stateFile: stFile, sessionsDir: seDir,
        maxProcesses: 3, warmProcesses: 2, idleTimeoutMinutes: 30,
      });
      const pBase = await start(pApp);
      try {
        assert.equal(await waitFor(() => pApp.acpPool.status().idle === 2 && pApp.acpPool.status().total === 2, 4000), true, '启动后预热 2 个待命空进程');

        const t0 = Date.now();
        const p1 = postChat(pBase, { model: 'doubao-cli', messages: [{ role: 'user', content: 'FAKE_SLOW 并行一' }] });
        const p2 = postChat(pBase, { model: 'doubao-cli', messages: [{ role: 'user', content: 'FAKE_SLOW 并行二' }] });
        // 同一个 Key 的两个慢请求应同时占用两个不同进程（旧版同 Key 会串行）
        assert.equal(await waitFor(() => pApp.acpPool.status().busy === 2, 1500), true, '同 Key 两个请求并行进入两个进程');
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        const j1 = await r1.json();
        const j2 = await r2.json();
        assert.ok(j1.choices[0].message.content.includes('并行一'));
        assert.ok(j2.choices[0].message.content.includes('并行二'));
        assert.ok(Date.now() - t0 < 2300, '两个 1200ms 的请求并行完成，而不是串行 2400ms');

        await waitFor(() => pApp.acpPool.status().busy === 0 && pApp.acpPool.status().resetting === 0, 3000);
        const st = pApp.acpPool.status();
        assert.ok(st.total >= 2, '进程池保留复用进程');
        const A = await loginAdmin(pBase);
        const calls = await (await fetch(pBase + '/admin/api/calls', { headers: A })).json();
        assert.equal(calls.total, 2);
        assert.ok(calls.items.every((c) => c.engine === 'acp' && c.ok === true));
      } finally {
        await pApp.close();
      }
      assert.equal(pApp.acpPool.status().total, 0, '关闭服务后进程池清空');
    });

    await test('热进程池 HTTP：model/effort 热切、切回默认重置、工具调用解析兼容', async () => {
      const stFile = path.join(TMP_DIR, 'pool-model-state.json');
      const seDir = path.join(TMP_DIR, 'pool-model-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const pApp = makeApp({}, {}, {
        apiKeys: [KEY], stateFile: stFile, sessionsDir: seDir,
        maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 30,
      });
      const pBase = await start(pApp);
      const promptLogs = () => readInvocations().filter((x) => x.method === 'session/prompt');
      try {
        assert.equal(await waitFor(() => pApp.acpPool.status().idle === 1, 4000), true);
        const before = promptLogs().length;

        const toolBody = {
          model: 'doubao-cli-high',
          messages: [{ role: 'user', content: 'FAKE_TOOLCALL' }],
          tools: [{ type: 'function', function: { name: 'create_file', description: '创建文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
        };
        const r1 = await postChat(pBase, toolBody);
        assert.equal(r1.status, 200);
        const j1 = await r1.json();
        assert.equal(j1.choices[0].finish_reason, 'tool_calls');
        assert.equal(j1.choices[0].message.tool_calls.length, 1);
        assert.equal(j1.choices[0].message.tool_calls[0].function.name, 'create_file');

        const r2 = await postChat(pBase, { model: 'doubao-cli-high', messages: [{ role: 'user', content: '同模型再问一次' }] });
        assert.equal(r2.status, 200);
        const j2 = await r2.json();
        assert.ok(j2.choices[0].message.content.includes('同模型再问一次'));

        const r3 = await postChat(pBase, { model: 'doubao-cli', messages: [{ role: 'user', content: '切回默认' }] });
        assert.equal(r3.status, 200);
        const j3 = await r3.json();
        assert.ok(j3.choices[0].message.content.includes('切回默认'));

        const logs = promptLogs().slice(before);
        assert.equal(logs.length, 3, '每次请求都真正发到 ACP 进程');
        assert.equal(logs[0].effort, 'high');
        assert.equal(logs[1].effort, 'high');
        assert.equal(logs[1].model, '');
        assert.equal(logs[2].effort, '', '切回默认模型/默认 effort 必须使用干净会话');
        assert.equal(logs[2].model, '');
      } finally {
        await pApp.close();
      }
    });

    await test('热进程池 HTTP：池满队列上限返回 429 queue_full，进程崩溃后自动补位恢复', async () => {
      const stFile = path.join(TMP_DIR, 'pool-queue-state.json');
      const seDir = path.join(TMP_DIR, 'pool-queue-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      const qApp = makeApp({ maxQueue: 0 }, {}, {
        apiKeys: [KEY], stateFile: stFile, sessionsDir: seDir,
        maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 30,
      });
      const qBase = await start(qApp);
      try {
        assert.equal(await waitFor(() => qApp.acpPool.status().idle === 1, 4000), true);
        const first = postChat(qBase, { messages: [{ role: 'user', content: 'FAKE_SLOW 占满唯一进程' }] });
        assert.equal(await waitFor(() => qApp.acpPool.status().busy === 1, 1500), true);
        const second = await postChat(qBase, { messages: [{ role: 'user', content: '排队应被拒' }] });
        assert.equal(second.status, 429);
        const sj = await second.json();
        assert.equal(sj.error.code, 'queue_full');
        const fr = await first;
        assert.equal(fr.status, 200);
        assert.ok((await fr.json()).choices[0].message.content.includes('占满唯一进程'));
      } finally {
        await qApp.close();
      }

      const cSt = path.join(TMP_DIR, 'pool-crash-state.json');
      const cSe = path.join(TMP_DIR, 'pool-crash-sessions');
      fs.rmSync(cSt, { force: true });
      fs.rmSync(cSe, { recursive: true, force: true });
      const cApp = makeApp({}, {}, {
        apiKeys: [KEY], stateFile: cSt, sessionsDir: cSe,
        maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 30,
      });
      const cBase = await start(cApp);
      try {
        assert.equal(await waitFor(() => cApp.acpPool.status().idle === 1, 4000), true);
        const crashRes = await postChat(cBase, { messages: [{ role: 'user', content: 'FAKE_ACP_CRASH' }] });
        assert.equal(crashRes.status, 502);
        const cj = await crashRes.json();
        assert.equal(cj.error.code, 'cli_error');

        // 崩溃进程被摘除后后台补位，下一个请求正常成功
        assert.equal(await waitFor(() => cApp.acpPool.status().idle === 1 && cApp.acpPool.status().total === 1, 4000), true, '崩溃后自动补位');
        const okRes = await postChat(cBase, { messages: [{ role: 'user', content: '崩溃恢复测试' }] });
        assert.equal(okRes.status, 200);
        const okJson = await okRes.json();
        assert.ok(okJson.choices[0].message.content.includes('崩溃恢复测试'));
      } finally {
        await cApp.close();
      }
    });

    // ------------------------------------------------------------ 动态模型目录

    await test('动态模型：在线勾选暴露、名称解析、CLI 升级换 ID 自动跟随、模式切换与持久化', async () => {
      const stFile = path.join(TMP_DIR, 'models-state.json');
      const seDir = path.join(TMP_DIR, 'models-sessions');
      fs.rmSync(stFile, { force: true });
      fs.rmSync(seDir, { recursive: true, force: true });
      delete process.env.FAKE_MODEL_LIST_JSON;
      delete process.env.FAKE_MODEL_LIST_FAIL;

      const mApp = makeApp({}, {}, { stateFile: stFile, sessionsDir: seDir });
      const mBase = await start(mApp);
      const ADMIN = await loginAdmin(mBase);
      const listPublicIds = async () => {
        const j = await (await fetch(mBase + '/v1/models', { headers: AUTH })).json();
        return j.data.map((m) => m.id);
      };
      const patchModels = (body) => fetch(mBase + '/admin/api/models', {
        method: 'PATCH', headers: { ...ADMIN, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const lastChatArgv = () => {
        const chats = readInvocations().filter((x) => Array.isArray(x.argv) && x.argv.includes('-p'));
        return chats[chats.length - 1].argv;
      };

      try {
        // 未登录不能读模型管理
        assert.equal((await fetch(mBase + '/admin/api/models')).status, 401);
        // 默认仅静态模型（兼容旧行为）
        assert.deepEqual(await listPublicIds(), ['doubao-cli', 'doubao-cli-high']);

        // 参数校验：非法 mode / 非字符串元素 → 400
        assert.equal((await patchModels({ mode: 'bad-mode' })).status, 400);
        assert.equal((await patchModels({ exposed: ['a', 1] })).status, 400);

        // 勾选 Kimi K3.2 Flash、DeepSeek V4.1 Flash、Auto，无需重启立即生效
        const pr = await patchModels({ mode: 'selected', exposed: ['Kimi K3.2 Flash', 'DeepSeek V4.1 Flash', 'Auto'] });
        assert.equal(pr.status, 200);
        const pj = await pr.json();
        assert.deepEqual(pj.settings.exposed, ['Kimi K3.2 Flash', 'DeepSeek V4.1 Flash', 'Auto']);
        assert.deepEqual(await listPublicIds(), ['doubao-cli', 'doubao-cli-high', 'Auto', 'DeepSeek V4.1 Flash', 'Kimi K3.2 Flash']);

        // 用稳定名称调用 → CLI 收到当前真实 ID
        let r = await postChat(mBase, { model: 'DeepSeek V4.1 Flash', messages: [{ role: 'user', content: '测稳定名' }] });
        assert.equal(r.status, 200);
        const rj = await r.json();
        assert.equal(rj.model, 'DeepSeek V4.1 Flash');
        let argv = lastChatArgv();
        assert.equal(argv[argv.indexOf('--model') + 1], 'person-deepseek-v4-1-flash-261017');

        // 好打的连字符别名 / 直接传真实 ID / 没勾选但直接传名字 都能调
        r = await postChat(mBase, { model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: '别名' }] });
        assert.equal(r.status, 200);
        assert.equal((await r.json()).model, 'Kimi K3.2 Flash');

        r = await postChat(mBase, { model: 'person-kimi-k3-2-flash', messages: [{ role: 'user', content: '真实ID' }] });
        assert.equal(r.status, 200);
        await r.json();

        r = await postChat(mBase, { model: '豆包 2.2 Turbo', messages: [{ role: 'user', content: '未勾选但可用' }] });
        assert.equal(r.status, 200);
        await r.json();
        argv = lastChatArgv();
        assert.equal(argv[argv.indexOf('--model') + 1], 'seed-2-2-preview');

        // 关键场景：CLI 模型升级，真实 ID 日期后缀从 261017 变成 270101
        process.env.FAKE_MODEL_LIST_JSON = JSON.stringify([
          { id: '9', name: 'Auto', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
          { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', is_default: false, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
          { id: 'person-deepseek-v4-1-flash-270101', name: 'DeepSeek V4.1 Flash', is_default: true, efforts: ['low', 'medium', 'high'], default_effort: 'high' },
          { id: 'person-kimi-k3-2-flash', name: 'Kimi K3.2 Flash', is_default: false, efforts: ['low', 'high', 'max'], default_effort: 'high' },
        ]);
        const rr = await (await fetch(mBase + '/admin/api/models/refresh', { method: 'POST', headers: ADMIN })).json();
        assert.ok(rr.available.some((m) => m.id === 'person-deepseek-v4-1-flash-270101'));
        // 客户端仍然传同一个稳定名称（而且暴露在 /v1/models 里的 id 也没变），无需改客户端配置
        assert.ok((await listPublicIds()).includes('DeepSeek V4.1 Flash'));
        assert.ok(!(await listPublicIds()).includes('person-deepseek-v4-1-flash-270101'));
        r = await postChat(mBase, { model: 'DeepSeek V4.1 Flash', messages: [{ role: 'user', content: '升级后再测' }] });
        assert.equal(r.status, 200);
        await r.json();
        argv = lastChatArgv();
        assert.equal(argv[argv.indexOf('--model') + 1], 'person-deepseek-v4-1-flash-270101');
        delete process.env.FAKE_MODEL_LIST_JSON;

        // 拉取失败时回退缓存，动态模型依然可用
        process.env.FAKE_MODEL_LIST_FAIL = '1';
        const staleRes = await (await fetch(mBase + '/admin/api/models/refresh', { method: 'POST', headers: ADMIN })).json();
        assert.equal(staleRes.stale, true);
        assert.ok(staleRes.error);
        assert.ok(staleRes.available.length >= 4);
        r = await postChat(mBase, { model: 'DeepSeek V4.1 Flash', messages: [{ role: 'user', content: '缓存兜底' }] });
        assert.equal(r.status, 200);
        await r.json();
        delete process.env.FAKE_MODEL_LIST_FAIL;

        // 持久化：关掉重开（共享 stateFile）后勾选设置仍在
        await mApp.close();
        const mApp2 = makeApp({}, {}, { stateFile: stFile, sessionsDir: seDir });
        const mBase2 = await start(mApp2);
        try {
          const ADMIN2 = await loginAdmin(mBase2);
          const ids2 = await (await fetch(mBase2 + '/v1/models', { headers: AUTH })).json();
          assert.ok(ids2.data.map((m) => m.id).includes('Kimi K3.2 Flash'));

          // all 模式暴露全部模型；static 模式只用配置文件模型且拒绝动态名称
          await fetch(mBase2 + '/admin/api/models', { method: 'PATCH', headers: { ...ADMIN2, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'all' }) });
          const idsAll = await (await fetch(mBase2 + '/v1/models', { headers: AUTH })).json();
          assert.ok(idsAll.data.map((m) => m.id).includes('豆包 2.2 Turbo'));

          await fetch(mBase2 + '/admin/api/models', { method: 'PATCH', headers: { ...ADMIN2, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'static' }) });
          const idsStatic = await (await fetch(mBase2 + '/v1/models', { headers: AUTH })).json();
          assert.deepEqual(idsStatic.data.map((m) => m.id), ['doubao-cli', 'doubao-cli-high']);
          const r404 = await postChat(mBase2, { model: 'DeepSeek V4.1 Flash', messages: [{ role: 'user', content: 'static 拒绝' }] });
          assert.equal(r404.status, 404);
          assert.equal((await r404.json()).error.code, 'model_not_found');
        } finally {
          await mApp2.close();
        }
      } finally {
        delete process.env.FAKE_MODEL_LIST_JSON;
        delete process.env.FAKE_MODEL_LIST_FAIL;
        try { await mApp.close(); } catch { /* 已关闭 */ }
      }
    });
  } finally {
    await app.close();
  }

  console.log(`\nhttp: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});