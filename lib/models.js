'use strict';

/**
 * 动态模型目录：
 * - 通过只读子命令 `doubao model list --output-format json` 获取当前账号可用模型；
 * - 模型「名称 name」稳定（如 DeepSeek V4.1 Flash），「ID id」常带版本日期、升级后会变（如 ...-261017）；
 * - 控制台勾选与持久化只记稳定名称，运行时从最新目录解析出当时的真实 ID 传给 CLI；
 * - 内存 TTL 缓存 + 并发请求去重 + 拉取失败回退上次成功缓存。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { resolveSpawnSpec, killTree } = require('./cli');

const IS_WIN = process.platform === 'win32';

const MODEL_MODES = ['selected', 'all', 'static'];
const DEFAULT_MODEL_SETTINGS = Object.freeze({ mode: 'selected', exposed: Object.freeze([]) });
const MAX_EXPOSED = 200;
const MAX_EXPOSED_LEN = 200;

/** 正在执行的 model list 子进程（服务关闭时统一清理） */
const activeFetches = new Set();

function killAllModelFetches() {
  for (const child of Array.from(activeFetches)) {
    try { killTree(child); } catch { /* 忽略 */ }
  }
  activeFetches.clear();
}

function normalizeEntry(m) {
  if (!m || typeof m !== 'object') return null;
  const id = m.id !== undefined && m.id !== null ? String(m.id).trim() : '';
  if (!id) return null;
  const name = m.name !== undefined && m.name !== null && String(m.name).trim() ? String(m.name).trim() : id;
  const efforts = Array.isArray(m.efforts) ? m.efforts.filter((x) => typeof x === 'string') : [];
  const defaultEffort = typeof m.default_effort === 'string'
    ? m.default_effort
    : (typeof m.defaultEffort === 'string' ? m.defaultEffort : '');
  return {
    id,
    name,
    isDefault: !!(m.is_default !== undefined ? m.is_default : m.isDefault),
    efforts,
    defaultEffort,
  };
}

function extractRawModels(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj;
  if (obj.result && Array.isArray(obj.result.models)) return obj.result.models;
  if (Array.isArray(obj.models)) return obj.models;
  if (Array.isArray(obj.data)) return obj.data;
  return null;
}

/**
 * 解析 `doubao model list --output-format json` 的标准输出。
 * 真实 CLI 的日志行在 stderr，但这里对 stdout 混入的非 JSON 行也做容错，只认合法 JSON 行。
 */
function parseModelListOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error('doubao CLI model list 无输出');

  // 整体就是一个 JSON 文档的情况（美化缩进 / 单 JSON 行 / 裸数组）
  try {
    const whole = JSON.parse(text);
    const raw = extractRawModels(whole);
    if (raw) {
      if (whole && whole.is_error && raw.length === 0) throw new Error('doubao CLI model list 返回错误');
      return finalizeModels(raw);
    }
  } catch (e) {
    if (e && /doubao CLI/.test(e.message)) throw e;
    // 非单一 JSON 文档，继续按行解析
  }

  let found = null;
  let lastErrorMsg = '';
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || (s[0] !== '{' && s[0] !== '[')) continue;
    let obj;
    try { obj = JSON.parse(s); } catch { continue; }
    if (obj && obj.is_error) {
      const r = obj.result;
      lastErrorMsg = typeof r === 'string' ? r : (r && (r.message || r.content || r.error)) || 'model list 返回错误';
    }
    const raw = extractRawModels(obj);
    if (raw) found = raw; // 取最后一个合法结果事件
  }
  if (found) return finalizeModels(found);
  throw new Error(lastErrorMsg || '未能从 doubao CLI 输出解析模型列表');
}

function finalizeModels(raw) {
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const m = normalizeEntry(item);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  if (out.length === 0) throw new Error('doubao CLI 未返回可用模型');
  return out;
}

/**
 * 拉起一次只读的 `doubao model list --output-format json` 并返回规范化模型数组。
 * stdin 直接关闭（ignore），不等待任何输入；非 TTY 环境 CLI 自身也不会做更新交互。
 */
function fetchCliModels(opts = {}) {
  const bin = opts.bin || 'doubao';
  const timeoutMs = Math.max(500, Number(opts.timeoutMs) || 15000);
  const spec = resolveSpawnSpec(bin);
  const args = [...spec.prefix, 'model', 'list', '--output-format', 'json'];
  let cwd;
  if (opts.cwd) {
    try { if (fs.statSync(opts.cwd).isDirectory()) cwd = opts.cwd; } catch { /* 目录不存在就不指定 cwd */ }
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(spec.command, args, {
        cwd,
        env: {
          ...process.env,
          NO_COLOR: '1',
          TERM: 'dumb',
          FORCE_COLOR: '0',
          DOUBAO_CLI_NO_UPDATE_CHECK: '1',
        },
        detached: !IS_WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      reject(new Error(`无法启动 doubao CLI：${e.message}`));
      return;
    }

    activeFetches.add(child);
    let out = '';
    let err = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      reject(new Error(`获取模型列表超时（${timeoutMs}ms）`));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    function cleanup() {
      clearTimeout(timer);
      activeFetches.delete(child);
    }

    function finish(fn, arg) {
      if (settled) return;
      settled = true;
      cleanup();
      fn(arg);
    }

    child.stdout.on('data', (d) => {
      if (out.length < 4 * 1024 * 1024) out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (err.length < 4 * 1024 * 1024) err += d.toString('utf8');
    });

    child.on('error', (e) => {
      finish(reject, new Error(`无法启动 doubao CLI：${e.message}`));
    });

    child.on('close', (code) => {
      try {
        const models = parseModelListOutput(out);
        finish(resolve, models);
      } catch (e) {
        const tail = err.trim().split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('[cli-chat]')).slice(-2).join(' ').slice(0, 200);
        finish(reject, new Error(`model list 失败（退出码 ${code}）：${e.message}${tail ? '；' + tail : ''}`));
      }
    });
  });
}

class ModelCatalog {
  constructor(opts = {}) {
    this.fetcher = opts.fetcher;
    this.ttlMs = Math.max(0, Number(opts.ttlMs) || 60000);
    this.models = [];
    this.updatedAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = '';
    this.inflight = null;
  }

  /** 读取目录；默认命中未过期缓存，force=true 强制重新拉取。永不因拉取失败抛错（有缓存回缓存）。 */
  async list({ force = false } = {}) {
    if (!force && this.models.length > 0 && Date.now() - this.updatedAt < this.ttlMs) {
      return { models: this.models, updatedAt: this.updatedAt, stale: false, error: null };
    }
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      this.lastAttemptAt = Date.now();
      try {
        const models = await this.fetcher();
        if (!Array.isArray(models) || models.length === 0) throw new Error('doubao CLI 未返回可用模型');
        this.models = models;
        this.updatedAt = Date.now();
        this.lastError = '';
        return { models: this.models, updatedAt: this.updatedAt, stale: false, error: null };
      } catch (e) {
        this.lastError = (e && e.message) || String(e);
        return {
          models: this.models,
          updatedAt: this.updatedAt,
          stale: this.models.length > 0,
          error: this.lastError,
        };
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

/** 校验并合并模型暴露设置；strict=false 用于从 state.json 宽容加载，strict=true 用于接口入参。 */
function normalizeModelSettings(input, base = DEFAULT_MODEL_SETTINGS, opts = {}) {
  const strict = opts.strict !== false;
  const out = {
    mode: base && MODEL_MODES.includes(base.mode) ? base.mode : 'selected',
    exposed: Array.isArray(base && base.exposed) ? base.exposed.filter((x) => typeof x === 'string') : [],
  };
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) return strict ? null : out;

  if (input.mode !== undefined) {
    if (!MODEL_MODES.includes(input.mode)) return strict ? null : out;
    out.mode = input.mode;
  }
  if (input.exposed !== undefined) {
    if (!Array.isArray(input.exposed)) return strict ? null : out;
    if (strict && input.exposed.some((x) => typeof x !== 'string')) return null;
    const seen = new Set();
    const arr = [];
    for (const raw of input.exposed) {
      if (typeof raw !== 'string') continue;
      const s = raw.trim().slice(0, MAX_EXPOSED_LEN);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      arr.push(s);
      if (arr.length >= MAX_EXPOSED) break;
    }
    out.exposed = arr;
  }
  return out;
}

/** 宽松归一化键：忽略大小写、空格、连字符、点、下划线，让 kimi-k3.2-flash 也能对上 Kimi K3.2 Flash */
function normalizeModelKey(s) {
  return String(s || '').toLowerCase().replace(/[\s_.\-]+/g, '');
}

/** 计算 /v1/models 对外暴露的模型 id 列表（静态配置项始终保留，动态项按设置追加模型稳定名称） */
function buildPublicModelIds(staticModels, modelSettings, availableModels) {
  const ids = [];
  const seen = new Set();
  const push = (id) => {
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  };
  for (const m of staticModels || []) push(m.id);

  const ms = modelSettings || DEFAULT_MODEL_SETTINGS;
  if (ms.mode === 'static') return ids;
  const exposed = new Set(Array.isArray(ms.exposed) ? ms.exposed : []);

  for (const m of availableModels || []) {
    if (!m || !m.id || !m.name) continue;
    if (ms.mode === 'all' || exposed.has(m.name) || exposed.has(m.id)) push(m.name);
  }
  return ids;
}

/** 在实时目录里解析客户端传来的 model：支持真实 ID、精确名称、唯一的小写连字符别名；歧义返回 null */
function matchCatalogModel(availableModels, requested) {
  const req = String(requested || '').trim();
  if (!req || !Array.isArray(availableModels)) return null;

  const byId = availableModels.find((m) => m.id === req);
  if (byId) return byId;
  const byName = availableModels.find((m) => m.name === req);
  if (byName) return byName;

  const lower = req.toLowerCase();
  const ci = availableModels.filter((m) => m.name.toLowerCase() === lower || m.id.toLowerCase() === lower);
  if (ci.length === 1) return ci[0];

  const k = normalizeModelKey(req);
  if (!k) return null;
  const norm = availableModels.filter((m) => normalizeModelKey(m.name) === k);
  if (norm.length === 1) return norm[0];
  return null;
}

module.exports = {
  MODEL_MODES,
  DEFAULT_MODEL_SETTINGS,
  parseModelListOutput,
  fetchCliModels,
  ModelCatalog,
  killAllModelFetches,
  normalizeModelSettings,
  normalizeModelKey,
  buildPublicModelIds,
  matchCatalogModel,
};
