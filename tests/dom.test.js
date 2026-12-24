'use strict';

/**
 * 控制台前端交互回归测试（无第三方依赖）：
 * 用最小 DOM 树在 vm 中真实执行 lib/dashboard.html 的内联脚本，连接本地 createApp（fake-doubao CLI）。
 * 重点覆盖：
 *  - 新建 / 编辑失败留在原表单，已输入内容不丢，可原地改后重试
 *  - 弹窗打开时不触发 5 秒自动刷新，输入不被覆盖
 *  - 重置、删除必须二次确认，确认前旧 Key 仍可用
 *  - 直接进入调用明细也有 Key 筛选项，自动刷新不清筛选输入
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { normalizeConfig } = require('../lib/config');
const { createLogger } = require('../lib/logger');
const { createApp } = require('../server');

const FAKE_BIN = path.join(__dirname, 'fake-doubao.js');
const TMP_DIR = path.join(__dirname, '.tmp', 'dom');
const ADMIN_PASSWORD = 'dom-test-admin-password-123';

// ------------------------------------------------------------ 极简 DOM 实现

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function makeClassList(el) {
  const read = () => String(el.attrs.class || '').split(/\s+/).filter(Boolean);
  const write = (arr) => { el.attrs.class = arr.join(' '); };
  return {
    add(...cs) { const a = read(); cs.forEach((c) => { if (!a.includes(c)) a.push(c); }); write(a); },
    remove(...cs) { write(read().filter((c) => !cs.includes(c))); },
    contains(c) { return read().includes(c); },
    toggle(c, force) {
      const a = read();
      const has = a.includes(c);
      const want = force === undefined ? !has : !!force;
      if (want && !has) { a.push(c); write(a); }
      else if (!want && has) write(a.filter((x) => x !== c));
    },
  };
}

function createNode(tag) {
  if (tag === '#text') {
    return { tag: '#text', text: '', parent: null, children: [] };
  }
  const el = {
    tag,
    attrs: {},
    style: {},
    children: [],
    parent: null,
    disabled: false,
    checked: false,
    onclick: null,
    oninput: null,
    onchange: null,
    onkeydown: null,
    _listeners: {},
    _value: undefined,
    getAttribute(name) { return this.attrs[name] !== undefined ? this.attrs[name] : null; },
    setAttribute(name, val) { this.attrs[name] = String(val); },
    removeAttribute(name) { delete this.attrs[name]; },
    addEventListener(type, fn) { (this._listeners[type] || (this._listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      const arr = this._listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; },
    select() { if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    click() {
      if (this.disabled) return;
      const evt = makeDomEvent('click', this, {});
      if (typeof this.onclick === 'function') this.onclick.call(this, evt);
    },
    dispatchEvent(raw) { return dispatchDomEvent(this, raw); },
    appendChild(child) { child.parent = this; this.children.push(child); return child; },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      return child;
    },
    querySelectorAll(sel) { return queryAll(this, sel); },
    querySelector(sel) { return queryAll(this, sel)[0] || null; },
  };
  Object.defineProperty(el, 'classList', { get: () => makeClassList(el), enumerable: false });
  Object.defineProperty(el, 'dataset', {
    get() {
      const ds = {};
      for (const [k, v] of Object.entries(el.attrs)) {
        if (k.startsWith('data-')) {
          const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          ds[key] = v;
        }
      }
      return ds;
    },
  });
  Object.defineProperty(el, 'value', {
    get() {
      if (el._value !== undefined) return el._value;
      if (el.tag === 'select') {
        const opts = el.children.filter((c) => c.tag === 'option');
        const sel = opts.find((o) => 'selected' in o.attrs) || opts[0];
        return sel ? (sel.attrs.value !== undefined ? sel.attrs.value : textOf(sel)) : '';
      }
      return el.attrs.value !== undefined ? el.attrs.value : '';
    },
    set(v) { el._value = String(v == null ? '' : v); },
  });
  Object.defineProperty(el, 'textContent', {
    get() { return textOf(el); },
    set(v) {
      const t = createNode('#text');
      t.text = String(v == null ? '' : v);
      t.parent = el;
      el.children = [t];
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el.children.map(serialize).join(''); },
    set(v) {
      el.children = parseFragment(String(v == null ? '' : v), el.ownerDocument);
      el.children.forEach((c) => { c.parent = el; });
    },
  });
  return el;
}

function textOf(node) {
  if (node.tag === '#text') return node.text;
  return node.children.map(textOf).join('');
}

function serialize(node) {
  if (node.tag === '#text') return node.text;
  const attrs = Object.entries(node.attrs)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ' ' + k + (v === '' && k === 'disabled' ? ' disabled' : '="' + String(v).replace(/"/g, '&quot;') + '"'))
    .join('');
  const open = '<' + node.tag + attrs + '>';
  if (VOID_TAGS.has(node.tag)) return open;
  return open + node.children.map(serialize).join('') + '</' + node.tag + '>';
}

function parseFragment(html, doc) {
  const root = createNode('#root');
  root.ownerDocument = doc;
  const stack = [root];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m.index > last) {
      const t = createNode('#text');
      t.text = html.slice(last, m.index);
      t.parent = stack[stack.length - 1];
      stack[stack.length - 1].children.push(t);
    }
    last = tokenRe.lastIndex;
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === name) { stack.length = i; break; }
      }
      continue;
    }
    const el = createNode(name);
    el.ownerDocument = doc;
    const attrText = m[3] || '';
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let a;
    while ((a = attrRe.exec(attrText))) {
      const val = a[3] !== undefined ? a[3] : (a[4] !== undefined ? a[4] : (a[5] !== undefined ? a[5] : ''));
      el.attrs[a[1]] = val;
    }
    // 对齐真实浏览器：HTML 布尔属性自动映射到 DOM 属性
    if ('disabled' in el.attrs) el.disabled = true;
    if ('checked' in el.attrs) el.checked = true;
    if (el.attrs.style) {
      String(el.attrs.style).split(';').forEach((part) => {
        const idx = part.indexOf(':');
        if (idx > 0) {
          const prop = part.slice(0, idx).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          el.style[prop] = part.slice(idx + 1).trim();
        }
      });
    }
    stack[stack.length - 1].children.push(el);
    el.parent = stack[stack.length - 1];
    // 浏览器把 script / style 当原始文本处理，绝不把里面的 HTML 模板字符串解析成 DOM 元素
    if (!m[4] && (name === 'script' || name === 'style')) {
      const closeRe = new RegExp('</' + name + '\\s*>', 'ig');
      closeRe.lastIndex = tokenRe.lastIndex;
      const cm = closeRe.exec(html);
      const endPos = cm ? cm.index : html.length;
      const t = createNode('#text');
      t.text = html.slice(tokenRe.lastIndex, endPos);
      t.parent = el;
      el.children = [t];
      tokenRe.lastIndex = cm ? closeRe.lastIndex : html.length;
      last = tokenRe.lastIndex;
      continue;
    }
    if (!m[4] && !VOID_TAGS.has(name)) stack.push(el);
  }
  if (last < html.length) {
    const t = createNode('#text');
    t.text = html.slice(last);
    t.parent = stack[stack.length - 1];
    stack[stack.length - 1].children.push(t);
  }
  return root.children;
}

function walk(node, visit) {
  for (const c of node.children || []) {
    visit(c);
    walk(c, visit);
  }
}

function matchSimple(el, sel) {
  if (el.tag === '#text' || el.tag === '#root') return false;
  sel = sel.trim();
  if (sel.startsWith('.')) return (String(el.attrs.class || '').split(/\s+/)).includes(sel.slice(1));
  if (sel.startsWith('[') && sel.endsWith(']')) return sel.slice(1, -1) in el.attrs;
  if (sel.includes('.')) {
    const [tag, cls] = sel.split('.');
    return el.tag === tag.toLowerCase() && (String(el.attrs.class || '').split(/\s+/)).includes(cls);
  }
  return el.tag === sel.toLowerCase();
}

function queryAll(root, selector) {
  const chain = selector.trim().split(/\s+/).filter(Boolean);
  const results = [];
  function matchChain(el, idx) {
    if (!matchSimple(el, chain[idx])) return false;
    if (idx === 0) return true;
    for (let p = el.parent; p; p = p.parent) {
      if (matchChain(p, idx - 1)) return true;
    }
    return false;
  }
  walk(root, (el) => { if (matchChain(el, chain.length - 1)) results.push(el); });
  return results;
}

function makeDomEvent(type, target, props) {
  return Object.assign({
    type,
    target: target || null,
    currentTarget: null,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  }, props || {});
}

function dispatchDomEvent(node, raw) {
  const evt = raw && typeof raw.preventDefault === 'function' ? raw : makeDomEvent((raw && raw.type) || 'click', node, raw);
  if (!evt.target) evt.target = node;
  let cur = node;
  while (cur) {
    evt.currentTarget = cur;
    const inline = cur['on' + evt.type];
    if (typeof inline === 'function') inline.call(cur, evt);
    const fns = (cur._listeners && cur._listeners[evt.type]) ? cur._listeners[evt.type].slice() : [];
    for (const fn of fns) fn.call(cur, evt);
    if (evt.propagationStopped) break;
    cur = (cur === node.ownerDocument) ? null : (cur.parent || node.ownerDocument);
  }
  return !evt.defaultPrevented;
}

function makeDocument(html) {
  const doc = {
    activeElement: null,
    hidden: false,
    _listeners: {},
    documentElement: createNode('html'),
    body: createNode('body'),
    createElement: (tag) => { const n = createNode(tag.toLowerCase()); n.ownerDocument = doc; return n; },
    getElementById(id) {
      let hit = null;
      walk(doc.documentElement, (el) => { if (!hit && el.attrs && el.attrs.id === id) hit = el; });
      return hit;
    },
    querySelectorAll: (sel) => queryAll(doc.documentElement, sel),
    querySelector: (sel) => queryAll(doc.documentElement, sel)[0] || null,
    execCommand: () => true,
    addEventListener(type, fn) { (this._listeners[type] || (this._listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      const arr = this._listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent(raw) { return dispatchDomEvent(this, raw); },
  };
  doc.ownerDocument = doc;
  doc.documentElement.ownerDocument = doc;
  doc.body.ownerDocument = doc;
  doc.documentElement.appendChild(doc.body);
  const bodyHtml = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));
  const nodes = parseFragment(bodyHtml, doc);
  nodes.forEach((n) => { n.parent = doc.body; });
  doc.body.children = nodes;
  return doc;
}

// ------------------------------------------------------------ 测试工具

let passed = 0;
let failed = 0;
const openApps = new Set();

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    failed += 1;
    console.log(' FAIL  ' + name);
    console.log('       ' + String((e && e.stack) || e).split('\n').slice(0, 6).join('\n       '));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startEnv(opts = {}) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const stateFile = path.join(TMP_DIR, 'state-' + process.pid + '-' + Math.random().toString(16).slice(2, 8) + '.json');
  const sessionsDir = stateFile + '-sessions';
  const cfg = normalizeConfig({
    host: '127.0.0.1',
    port: 0,
    apiKeys: opts.apiKeys || [],
    logLevel: 'silent',
    maxProcesses: opts.maxProcesses ?? 0,
    warmProcesses: opts.warmProcesses ?? 0,
    idleTimeoutMinutes: opts.idleTimeoutMinutes ?? 30,
    stateFile,
    sessionsDir,
    adminPassword: ADMIN_PASSWORD,
    cli: { bin: FAKE_BIN, workdir: path.join(TMP_DIR, 'workdir'), timeoutMs: 5000, maxConcurrent: 2, maxQueue: 4 },
    models: [{ id: 'doubao-cli' }],
  });
  const app = createApp(cfg, { log: createLogger('silent') });
  openApps.add(app);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dashboard.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const bodyScript = scripts[scripts.length - 1];

  const document = makeDocument(html);
  const intervalFns = [];
  const timers = new Set();
  const storage = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  };
  const fetchCalls = [];
  const clipboard = { text: null };
  const hooks = { failNextKeyCreate: false, failNextKeyPatch: false };
  const win = { scrollY: 0, scrollTo(x, y) { this.scrollY = y; } };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    window: win,
    document,
    navigator: { clipboard: { writeText: async (t) => { clipboard.text = t; } } },
    localStorage: storage(),
    sessionStorage: storage(),
    URLSearchParams,
    Promise,
    JSON,
    Date,
    Number,
    String,
    Array,
    Object,
    Math,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms || 0, 60000)); t.unref && t.unref(); timers.add(t); return t; },
    clearTimeout: (t) => { clearTimeout(t); timers.delete(t); },
    setInterval: (fn) => { intervalFns.push(fn); return intervalFns.length; },
    clearInterval() {},
    fetch: (url, init) => {
      fetchCalls.push({ url, method: (init && init.method) || 'GET' });
      if (fetchCalls.length > 200) { if (fetchCalls.length === 201) console.error('FETCH LOOP at', url, new Error().stack.split('\n').slice(0,6).join(' | ')); throw new Error('fetch storm guard'); }
      const u = String(url);
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (hooks.failNextKeyCreate && method === 'POST' && /\/admin\/api\/keys$/.test(u)) {
        hooks.failNextKeyCreate = false;
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: { code: 'mock_fail', message: '模拟保存失败' } }) });
      }
      if (hooks.failNextKeyPatch && method === 'PATCH' && /\/admin\/api\/keys\/[^/]+$/.test(u)) {
        hooks.failNextKeyPatch = false;
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: { code: 'mock_fail', message: '模拟保存失败' } }) });
      }
      return fetch(String(url).startsWith('http') ? url : base + url, init);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(bodyScript, sandbox);

  const $ = (id) => document.getElementById(id);

  async function login() {
    $('pwd').value = ADMIN_PASSWORD;
    await $('loginBtn').onclick();
    await sleep(120);
  }

  async function clickNav(tabName) {
    const btn = document.querySelectorAll('.nav button').find((b) => b.dataset.tab === tabName);
    assert.ok(btn, '找不到导航按钮 ' + tabName);
    btn.onclick();
    await sleep(120);
  }

  async function clickModalButton(id) {
    const b = $(id);
    assert.ok(b, '弹窗中找不到按钮 ' + id);
    b.onclick();
    await sleep(150);
  }

  async function apiDirect(method, path, body, token) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-admin-token'] = token;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  }

  const adminToken = async () => (await apiDirect('POST', '/admin/api/login', { password: ADMIN_PASSWORD })).json.token;

  async function stop() {
    openApps.delete(app);
    for (const t of timers) clearTimeout(t);
    try { await app.close(); } catch { /* 忽略 */ }
    fs.rmSync(stateFile, { force: true });
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }

  return { $, document, base, app, intervalFns, fetchCalls, clipboard, hooks, login, clickNav, clickModalButton, apiDirect, adminToken, stop, sleep };
}

function actionButtons(env) {
  return env.document.querySelectorAll('[data-act]');
}

async function main() {
  // ---------------------------------------------------------------- 新建失败留表单

  await test('新建失败：留在原表单，名称保留、显示原因、按钮恢复；重试成功', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      await env.login();
      await env.clickNav('keys');
      assert.ok(env.$('poolSettingsPanel'), 'Key 管理页有热进程池设置面板');
      assert.ok(!env.$('poolSettingsPanel').classList.contains('hidden'), 'Key 管理页显示进程池设置');
      assert.ok(env.$('poolSetWarn').textContent.includes('已关闭热进程池'), 'n=0 时提示进程池关闭');

      env.hooks.failNextKeyCreate = true;
      env.$('newKeyBtn').onclick();
      env.$('fName').value = 'win的dsh';
      await env.clickModalButton('okM');

      // 失败后：表单仍在、内容原封不动、有错误原因、按钮恢复
      assert.ok(env.$('fName'), '失败后表单弹窗不能被关闭或替换');
      assert.equal(env.$('fName').value, 'win的dsh');
      assert.equal(env.$('formErr').style.display, 'block');
      assert.ok(env.$('formErr').textContent.includes('模拟保存失败'), '显示失败原因');
      assert.equal(env.$('okM').disabled, false);
      assert.equal(env.$('okM').textContent, '创建');
      assert.equal(!!env.$('secretText'), false, '失败不能展示成功明文弹窗');
      assert.equal(env.document.getElementById('tabTitle').textContent, 'Key 管理');

      // 修改输入后旧错误提示消失，再点创建重试成功
      env.$('fName').value = 'win的dsh';
      env.$('fName').oninput();
      assert.equal(env.$('formErr').style.display, 'none', '修改输入后旧错误提示消失');
      await env.clickModalButton('okM');

      const secretEl = env.$('secretText');
      assert.ok(secretEl && /^sk-[a-f0-9]{48}$/.test(secretEl.textContent), '重试成功后展示明文');
      assert.ok(!env.$('fName'), '只有成功后才关闭表单弹窗');

      // 复制按钮真实反馈
      await env.clickModalButton('copySecret');
      await sleep(50);
      assert.equal(env.clipboard.text, secretEl.textContent);
      assert.ok(env.$('copyMsg').textContent.includes('已复制'));

      await env.clickModalButton('closeSecret');
      assert.equal(env.$('modalHost').children.length, 0, '点关闭后弹窗消失');

      const list = await env.apiDirect('GET', '/admin/api/keys', undefined, tok);
      const added = list.json.keys.find((k) => k.name === 'win的dsh');
      assert.ok(added && !('sessionPolicy' in added));
    } finally {
      await env.stop();
    }
  });

  await test('自动刷新：弹窗打开时不触发刷新，输入不被打断', async () => {
    const env = await startEnv();
    try {
      await env.login();
      await env.clickNav('keys');
      env.$('newKeyBtn').onclick();
      env.$('fName').value = '写到一半的名字';

      const before = env.fetchCalls.length;
      // 手动触发定时器回调（模拟 5 秒到点）
      for (const fn of env.intervalFns) fn();
      await env.sleep(120);

      assert.equal(env.fetchCalls.length, before, '弹窗打开时自动刷新不应发起请求');
      assert.equal(env.$('fName').value, '写到一半的名字');
    } finally {
      await env.stop();
    }
  });

  await test('编辑失败：保留改动与弹窗，修正后原地保存成功', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      const c2 = await env.apiDirect('POST', '/admin/api/keys', { name: '改我' }, tok);

      await env.login();
      await env.clickNav('keys');
      const editBtn = actionButtons(env).find((b) => b.dataset.act === 'edit' && b.dataset.id === c2.json.record.id);
      assert.ok(editBtn);
      editBtn.onclick();
      assert.ok(!env.$('fMode'), '编辑 Key 弹窗不再有会话策略字段');
      env.hooks.failNextKeyPatch = true;
      env.$('fName').value = '改成新名字';
      await env.clickModalButton('okM');

      assert.ok(env.$('fName'), '编辑失败弹窗不能关');
      assert.equal(env.$('fName').value, '改成新名字');
      assert.equal(env.$('formErr').style.display, 'block');
      assert.ok(env.$('formErr').textContent.includes('模拟保存失败'));

      env.$('fName').oninput();
      assert.equal(env.$('formErr').style.display, 'none');
      await env.clickModalButton('okM');
      assert.equal(env.$('modalHost').children.length, 0, '保存成功后关闭弹窗');

      const g = await env.apiDirect('GET', '/admin/api/keys', undefined, tok);
      const updated = g.json.keys.find((k) => k.id === c2.json.record.id);
      assert.equal(updated.name, '改成新名字');
      assert.equal('sessionPolicy' in updated, false);
    } finally {
      await env.stop();
    }
  });

  await test('重置与删除：先二次确认，确认前旧 Key 仍能调用，确认后才失效', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      const created = await env.apiDirect('POST', '/admin/api/keys', { name: '重要 Key' }, tok);
      const plainKey = created.json.key;
      const id = created.json.record.id;
      // 多留一个 Key，避免后端「至少保留一个 Key」保护挡住删除测试
      await env.apiDirect('POST', '/admin/api/keys', { name: '备用 Key' }, tok);
      const useKey = async () => (await fetch(env.base + '/v1/models', { headers: { authorization: 'Bearer ' + plainKey } })).status;

      await env.login();
      await env.clickNav('keys');

      // 点重置 -> 先弹确认框，旧 Key 不能立即失效
      actionButtons(env).find((b) => b.dataset.act === 'reset' && b.dataset.id === id).onclick();
      assert.ok(env.$('cfOk') && env.$('cfCancel'), '重置必须先弹确认弹窗');
      assert.equal(await useKey(), 200, '还没点确认，旧 Key 不能失效');

      // 点取消 -> 旧 Key 继续有效
      env.$('cfCancel').onclick();
      assert.equal(env.$('modalHost').children.length, 0);
      assert.equal(await useKey(), 200);

      // 再点重置 -> 确认 -> 弹新密钥明文，旧 Key 失效
      actionButtons(env).find((b) => b.dataset.act === 'reset' && b.dataset.id === id).onclick();
      await env.clickModalButton('cfOk');
      await env.sleep(100);
      assert.ok(env.$('secretText') && env.$('secretText').textContent.startsWith('sk-'), '确认重置后拿到新明文');
      assert.equal(await useKey(), 401, '确认重置后旧 Key 应立即失效');
      await env.clickModalButton('closeSecret');

      // 删除 -> 取消不删 -> 确认才删
      actionButtons(env).find((b) => b.dataset.act === 'del' && b.dataset.id === id).onclick();
      assert.ok(env.$('cfCancel'), '删除也要先确认');
      env.$('cfCancel').onclick();
      let list = await env.apiDirect('GET', '/admin/api/keys', undefined, tok);
      assert.ok(list.json.keys.some((k) => k.id === id), '取消删除后 Key 应保留');

      actionButtons(env).find((b) => b.dataset.act === 'del' && b.dataset.id === id).onclick();
      await env.clickModalButton('cfOk');
      list = await env.apiDirect('GET', '/admin/api/keys', undefined, tok);
      assert.ok(!list.json.keys.some((k) => k.id === id), '确认删除后 Key 被移除');
    } finally {
      await env.stop();
    }
  });

  await test('调用明细：直接进去就有 Key 筛选项，自动刷新不清正在输入的模型名', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      await env.apiDirect('POST', '/admin/api/keys', { name: '筛选项A' }, tok);

      await env.login();
      // 刻意不先去总览/Key 页加载 currentKeys，直接进调用明细
      await env.clickNav('calls');
      assert.ok(!env.$('callsFilterPanel').classList.contains('hidden'), '调用明细页显示筛选条');
      assert.ok(env.$('fltKey').innerHTML.includes('筛选项A'), '直接进调用明细也拉到了 Key 列表');
      assert.equal(env.$('fltKey').value, '', '默认选中全部 Key');

      // 正在输入模型名，触发自动刷新
      env.$('fltModel').value = 'doubao-cli-high';
      const before = env.fetchCalls.length;
      for (const fn of env.intervalFns) fn();
      await env.sleep(150);
      assert.ok(env.fetchCalls.length > before, '没有弹窗时自动刷新正常执行');
      assert.equal(env.$('fltModel').value, 'doubao-cli-high', '自动刷新不能把正在输入的筛选内容清掉');

      // 清空筛选按钮恢复默认
      env.$('fltReset').onclick();
      await env.sleep(120);
      assert.equal(env.$('fltModel').value, '');
    } finally {
      await env.stop();
    }
  });

  await test('登录失败保留输入的密码并给出提示，登录按钮防重复点击', async () => {
    const env = await startEnv();
    try {
      env.$('pwd').value = 'wrong-password';
      await env.$('loginBtn').onclick();
      assert.equal(env.$('pwd').value, 'wrong-password');
      assert.ok(env.$('loginErr').textContent.length > 0);
      assert.equal(env.$('loginBtn').disabled, false);
      assert.equal(env.$('loginBtn').textContent, '登录');
    } finally {
      await env.stop();
    }
  });

  await test('模型页：拉取实时模型、勾选不被自动刷新冲掉、保存即生效、切换全量模式', async () => {
    const KEY = 'dom-model-key-123456';
    const env = await startEnv({ apiKeys: [KEY] });
    try {
      const tok = await env.adminToken();
      await env.login();
      env.clickNav('models');
      await env.sleep(600); // 首次需拉起 fake-doubao model list 子进程

      assert.ok(env.$('tabModels').textContent.includes('Kimi K3.2 Flash'));
      assert.ok(env.$('tabModels').textContent.includes('DeepSeek V4.1 Flash'));

      const boxes = env.document.querySelectorAll('[data-mcheck]');
      assert.ok(boxes.length >= 4);
      for (const cb of boxes) {
        const n = cb.getAttribute('data-mname');
        if (n === 'Kimi K3.2 Flash' || n === 'Auto') {
          cb.checked = true;
          cb.onchange.call(cb);
        }
      }
      assert.ok(env.$('saveModels').textContent.includes('未保存'));

      // 触发定时自动刷新：未保存的勾选不应被冲掉
      for (const fn of env.intervalFns) fn();
      await env.sleep(400);
      const boxesAfter = env.document.querySelectorAll('[data-mcheck]');
      const kimiBox = boxesAfter.find((b) => b.getAttribute('data-mname') === 'Kimi K3.2 Flash');
      const autoBox = boxesAfter.find((b) => b.getAttribute('data-mname') === 'Auto');
      assert.equal(kimiBox.checked, true);
      assert.equal(autoBox.checked, true);

      // 保存后立即生效到 /v1/models
      await env.$('saveModels').onclick();
      await env.sleep(500);
      const st = await env.apiDirect('GET', '/admin/api/models', undefined, tok);
      assert.equal(st.status, 200);
      assert.deepEqual(st.json.settings.exposed.slice().sort(), ['Auto', 'Kimi K3.2 Flash']);
      const pub = await (await fetch(env.base + '/v1/models', { headers: { authorization: 'Bearer ' + KEY } })).json();
      const ids = pub.data.map((m) => m.id);
      assert.ok(ids.includes('Kimi K3.2 Flash') && ids.includes('Auto'));

      // 切到「全部自动同步」模式：无需手勾也自动暴露所有模型
      const sel = env.$('modelMode');
      sel.value = 'all';
      sel.onchange.call(sel);
      assert.equal(env.$('modelMode').value, 'all');
      await env.$('saveModels').onclick();
      await env.sleep(400);
      const pub2 = await (await fetch(env.base + '/v1/models', { headers: { authorization: 'Bearer ' + KEY } })).json();
      assert.ok(pub2.data.map((m) => m.id).includes('豆包 2.2 Turbo'));
    } finally {
      await env.stop();
    }
  });

  async function seedCalls(env, key, prompts) {
    for (const p of prompts) {
      const r = await fetch(env.base + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'doubao-cli', messages: [{ role: 'user', content: p }] }),
      });
      assert.equal(r.status, 200);
      await r.json();
    }
  }

  await test('调用详情：右上角 × / Esc / 点遮罩 / 底部按钮四种关闭全通，点弹窗内部不误关，默认显示回复标签', async () => {
    const KEY = 'dom-detail-key-123456';
    const env = await startEnv({ apiKeys: [KEY] });
    try {
      await seedCalls(env, KEY, ['问题甲aaa', '问题乙bbb']);
      await env.login();
      await env.clickNav('calls');
      await env.sleep(200);

      const openFirstRow = async () => {
        const rows = env.document.querySelectorAll('[data-call]');
        assert.ok(rows.length >= 2);
        rows[0].onclick();
        await env.sleep(200);
        assert.ok(env.$('modalX') && env.$('modalX').classList.contains('modal-close-btn'), '右上角固定 × 存在');
        assert.ok(env.$('closeDetail') && env.$('modalFoot'), '底部固定关闭栏存在');
        assert.equal(env.document.body.style.overflow, 'hidden', '弹窗打开时锁定背景滚动');
        assert.equal(env.$('dtResponse').classList.contains('on'), true, '默认停在回复正文标签');
        assert.ok(env.$('detailPre').textContent.includes('回显：'), '默认展示回复正文内容');
      };

      // 1. 标签切换与内容复制
      await openFirstRow();
      assert.ok(env.$('detailPre').textContent.includes('问题乙bbb'));
      env.$('dtPrompt').onclick();
      assert.ok(env.$('dtPrompt').classList.contains('on'));
      assert.ok(env.$('detailPre').textContent.includes('问题乙bbb'), '提示词标签包含输入内容');
      env.$('dtResponse').onclick();
      assert.equal(env.$('dtResponse').classList.contains('on'), true);

      // 方式 1：右上角 ×
      env.$('modalX').onclick();
      assert.equal(env.$('modalHost').children.length, 0);
      assert.equal(env.document.body.style.overflow, '', '关闭后恢复背景滚动');

      // 方式 2：焦点在弹窗内部元素上按 Esc（冒泡到 document）
      await openFirstRow();
      env.$('detailPre').dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(env.$('modalHost').children.length, 0, '焦点在内部时按 Esc 也能关');

      // 方式 3：点遮罩——点内部不关闭，点真遮罩才关闭
      await openFirstRow();
      env.$('modalMask').onclick({ target: env.$('modalBox') });
      assert.ok(env.$('modalBox'), '点在弹窗内部不能关闭弹窗');
      env.$('modalMask').onclick({ target: env.$('modalMask') });
      assert.equal(env.$('modalHost').children.length, 0, '点在遮罩空白处立即关闭');

      // 方式 4：底部关闭按钮
      await openFirstRow();
      env.$('closeDetail').onclick();
      assert.equal(env.$('modalHost').children.length, 0);

      // 总览页的最近调用也可点击打开同一个详情
      await env.clickNav('overview');
      await env.sleep(150);
      const ovRows = env.document.querySelectorAll('[data-ov-call]');
      assert.ok(ovRows.length >= 2, '总览最近调用行可点');
      ovRows[0].onclick();
      await env.sleep(200);
      assert.ok(env.$('dtResponse'), '总览打开的也是新版详情弹窗');
      env.$('modalX').onclick();
      assert.equal(env.$('modalHost').children.length, 0);
    } finally {
      await env.stop();
    }
  });

  await test('调用详情：上一条/下一条与方向键连续翻看、到底禁用；关闭/换弹窗后旧异步响应不串写', async () => {
    const KEY = 'dom-nav-key-123456';
    const env = await startEnv({ apiKeys: [KEY] });
    try {
      await seedCalls(env, KEY, ['甲111', '乙222', '丙333']);
      await env.login();
      await env.clickNav('calls');
      await env.sleep(200);

      // 列表最新在前：第 1 行是「丙333」，下一条是「乙222」，再下一条是「甲111」
      env.document.querySelectorAll('[data-call]')[0].onclick();
      await env.sleep(200);
      assert.ok(env.$('detailPre').textContent.includes('丙333'));
      assert.equal(env.$('prevDetail').disabled, true, '第一条时「上一条」禁用');
      assert.equal(env.$('nextDetail').disabled, false);

      env.$('nextDetail').onclick();
      await env.sleep(200);
      assert.ok(env.$('detailPre').textContent.includes('乙222'), '不关闭弹窗直接看下一条');
      assert.ok(env.$('detailPos').textContent.includes('本页第 2 / 3 条'));

      env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      await env.sleep(200);
      assert.ok(env.$('detailPre').textContent.includes('甲111'), '方向键右键也能切下一条');
      assert.equal(env.$('nextDetail').disabled, true, '到最后一条时「下一条」禁用');

      env.document.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      await env.sleep(200);
      assert.ok(env.$('detailPre').textContent.includes('乙222'), '方向键左键切回上一条');

      // 快速切到下一条再立刻关掉弹窗，旧请求回来不能把弹窗复活
      env.$('closeDetail').onclick();
      assert.equal(env.$('modalHost').children.length, 0);
      await env.sleep(250);
      assert.equal(env.$('modalHost').children.length, 0, '已关闭的详情弹窗不能被迟到的响应重新打开或写入');
    } finally {
      await env.stop();
    }
  });

  await test('Key 管理页：热进程池全局设置 n/m/t 保存立即生效，非法输入原地报错', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      await env.login();
      await env.clickNav('keys');
      assert.equal(env.$('setPoolMax').value, '0');
      assert.equal(env.$('setPoolWarm').value, '0');
      assert.equal(env.$('setPoolIdle').value, '30');

      // 非法组合：m > n
      env.$('setPoolMax').value = '1';
      env.$('setPoolWarm').value = '2';
      env.$('setPoolIdle').value = '15';
      env.$('savePoolSettings').onclick();
      await env.sleep(100);
      assert.ok(env.$('poolSetMsg').textContent.includes('不能大于'), 'm>n 原地报错');
      let st = await env.apiDirect('GET', '/admin/api/settings', undefined, tok);
      assert.deepEqual(st.json.settings.pool, { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 30 }, '非法值不保存');

      // 修正后保存：立即生效并持久化
      env.$('setPoolWarm').value = '1';
      env.$('setPoolWarm').oninput();
      env.$('savePoolSettings').onclick();
      await env.sleep(200);
      assert.ok(env.$('poolSetMsg').textContent.includes('已保存'), '显示保存成功');
      st = await env.apiDirect('GET', '/admin/api/settings', undefined, tok);
      assert.deepEqual(st.json.settings.pool, { maxProcesses: 1, warmProcesses: 1, idleTimeoutMinutes: 15 });
      for (let i = 0; i < 80 && env.app.acpPool.status().idle !== 1; i++) await env.sleep(50);
      assert.equal(env.app.acpPool.status().idle, 1, '保存后按 m=1 预热待命空进程');

      // 自动刷新后输入框与状态提示同步为服务端值
      env.$('setPoolMax').blur();
      for (const fn of env.intervalFns) fn();
      await env.sleep(200);
      assert.ok(env.$('poolSetNote').textContent.includes('待命空进程 1/1'), '面板展示当前进程池状态');
      assert.equal(env.$('poolSetWarn').style.display, 'none');

      // 关闭进程池
      env.$('setPoolMax').value = '0';
      env.$('setPoolWarm').value = '0';
      env.$('setPoolIdle').value = '20';
      env.$('savePoolSettings').onclick();
      await env.sleep(200);
      st = await env.apiDirect('GET', '/admin/api/settings', undefined, tok);
      assert.deepEqual(st.json.settings.pool, { maxProcesses: 0, warmProcesses: 0, idleTimeoutMinutes: 20 });
    } finally {
      await env.stop();
    }
  });

  await test('Key 表单：连点只建一个 Key；未保存按 Esc 二次确认防误丢、× 一下即关；不再有进程释放按钮', async () => {
    const env = await startEnv();
    try {
      const tok = await env.adminToken();
      const c1 = await env.apiDirect('POST', '/admin/api/keys', { name: '普通Key' }, tok);
      await env.login();
      await env.clickNav('keys');

      const relBtn = env.document.querySelectorAll('[data-act]').find((b) => b.dataset.act === 'release' && b.dataset.id === c1.json.record.id);
      assert.equal(relBtn, undefined, '单 Key 不再有「释放」按钮');

      // 未修改表单按一次 Esc 直接关
      env.$('newKeyBtn').onclick();
      env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(env.$('modalHost').children.length, 0);

      // 改过内容：第一次 Esc 提醒不关、内容保留；第二次 Esc 放弃并关闭
      env.$('newKeyBtn').onclick();
      env.$('fName').value = '写到一半的名字';
      env.$('fName').oninput();
      env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.ok(env.$('fName'), '脏表单第一次 Esc 不应直接丢弃内容');
      assert.equal(env.$('fName').value, '写到一半的名字');
      env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(env.$('modalHost').children.length, 0, '第二次 Esc 确认放弃并关闭');

      // 右上角 × 始终一下即关，不弹二次确认
      env.$('newKeyBtn').onclick();
      env.$('fName').value = '不想写了';
      env.$('fName').oninput();
      env.$('modalX').onclick();
      assert.equal(env.$('modalHost').children.length, 0, '点 × 立即关闭，无需二次确认');

      // 连点提交只创建一个 Key（不再有会话策略字段）
      const beforeKeys = (await env.apiDirect('GET', '/admin/api/keys', undefined, tok)).json.keys.length;
      env.$('newKeyBtn').onclick();
      assert.ok(!env.$('fMode') && !env.$('fIdle'), '新建表单不再有会话策略字段');
      env.$('fName').value = '防连点Key';
      const p1 = env.$('okM').onclick();
      const p2 = env.$('okM').onclick();
      await Promise.all([p1, p2]);
      await env.sleep(200);
      const keysAfter = (await env.apiDirect('GET', '/admin/api/keys', undefined, tok)).json.keys;
      assert.equal(keysAfter.length, beforeKeys + 1, '连点两次只能创建出一个 Key');
      assert.ok(env.$('secretText'), '成功后弹出一次性密钥弹窗');

      // 未复制时点遮罩不丢密钥，点「复制密钥」后复制标记为已复制
      env.$('modalMask').onclick({ target: env.$('modalMask') });
      assert.ok(env.$('secretText'), '未复制时误点空白不能关掉一次性密钥');
      env.$('copySecret').onclick();
      await env.sleep(50);
      assert.ok(env.$('copyMsg').textContent.includes('已复制'));
      env.$('closeSecret').onclick();
      assert.equal(env.$('modalHost').children.length, 0);
    } finally {
      await env.stop();
    }
  });

  await test('模型页：搜索输入框不重建不失焦、全选只作用搜索结果、刷新列表不丢未保存勾选', async () => {
    const env = await startEnv();
    try {
      await env.login();
      env.clickNav('models');
      await env.sleep(600);

      // 先把 Auto 勾上（在搜索范围之外）
      let autoBox = env.document.querySelectorAll('[data-mcheck]').find((b) => b.getAttribute('data-mname') === 'Auto');
      autoBox.checked = true;
      autoBox.onchange.call(autoBox);

      const searchEl = env.$('modelsSearch');
      searchEl.focus();
      searchEl.value = 'kimi';
      searchEl.oninput.call(searchEl);
      assert.equal(env.document.activeElement, env.$('modelsSearch'), '搜索框聚焦输入时不被重建失焦');
      assert.equal(env.document.activeElement, searchEl, '搜索框保持原 DOM 节点');
      assert.ok(env.$('tabModels').textContent.includes('Kimi K3.2 Flash'));
      assert.ok(!env.$('tabModels').textContent.includes('Kimi K3.1 Pro'), '只显示匹配 kimi 的模型');
      assert.ok(!env.document.querySelectorAll('[data-mcheck]').some((b) => b.getAttribute('data-mname') === 'Auto'));

      // 全选只全选当前搜索结果（kimi），不动搜索外的 Auto
      env.$('modelsSelectAll').onclick();
      // 清空搜索后检查草稿中 Auto 仍在，kimi 也已勾选
      searchEl.value = '';
      searchEl.oninput.call(searchEl);
      const kimiBox = env.document.querySelectorAll('[data-mcheck]').find((b) => b.getAttribute('data-mname') === 'Kimi K3.2 Flash');
      autoBox = env.document.querySelectorAll('[data-mcheck]').find((b) => b.getAttribute('data-mname') === 'Auto');
      assert.equal(kimiBox.checked, true);
      assert.equal(autoBox.checked, true, '全选搜索结果不影响搜索外已勾的 Auto');

      // 刷新模型列表不应吞掉未保存的勾选
      await env.$('refreshModels').onclick();
      await env.sleep(300);
      assert.ok(env.$('saveModels').textContent.includes('未保存'), '刷新后草稿仍是未保存状态');
      assert.ok(env.$('modelsMsgBox').textContent.includes('保留'));
      autoBox = env.document.querySelectorAll('[data-mcheck]').find((b) => b.getAttribute('data-mname') === 'Auto');
      assert.equal(autoBox.checked, true, '刷新后 Auto 勾选仍在');
    } finally {
      await env.stop();
    }
  });

  await test('全局：标签页在后台时暂停自动刷新、可关自动刷新、密码显示开关可用', async () => {
    const env = await startEnv();
    try {
      await env.login();
      await env.sleep(150);

      // 浏览器标签页切到后台：不发自动刷新请求
      env.document.hidden = true;
      let before = env.fetchCalls.length;
      for (const fn of env.intervalFns) fn();
      await env.sleep(120);
      assert.equal(env.fetchCalls.length, before, '后台标签页不发起自动刷新请求');

      // 回到前台恢复
      env.document.hidden = false;
      for (const fn of env.intervalFns) fn();
      await env.sleep(120);
      assert.ok(env.fetchCalls.length > before, '前台正常自动刷新');

      // 用户手动关掉自动刷新开关
      env.$('autoRefreshChk').checked = false;
      before = env.fetchCalls.length;
      for (const fn of env.intervalFns) fn();
      await env.sleep(120);
      assert.equal(env.fetchCalls.length, before, '关闭自动刷新开关后不再自动请求');

      // 密码可见性切换
      assert.equal(env.$('pwd').getAttribute('type'), 'password');
      env.$('pwdToggle').onclick();
      assert.equal(env.$('pwd').getAttribute('type'), 'text');
      assert.equal(env.$('pwdToggle').textContent, '隐藏');
      env.$('pwdToggle').onclick();
      assert.equal(env.$('pwd').getAttribute('type'), 'password');
    } finally {
      await env.stop();
    }
  });

  console.log(`\ndom: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    for (const app of openApps) { try { await app.close(); } catch { /* 忽略 */ } }
  });
