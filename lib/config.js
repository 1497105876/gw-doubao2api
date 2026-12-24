'use strict';

/**
 * 配置加载与校验。
 * 优先级：环境变量（DOUBAO_API_* / DOUBAO_CLI_*） > config.json > 内置默认值。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSION_MODES = ['ask_always', 'ask_risky', 'always_allow'];
const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'];

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8790,
  apiKeys: [],
  cli: {
    bin: 'doubao',
    workdir: 'data/workdir',
    model: '',
    effort: '',
    permissionMode: 'ask_always',
    extraArgs: [],
    timeoutMs: 600000,
    maxConcurrent: 2,
    maxQueue: 16,
    maxOutputBytes: 4 * 1024 * 1024,
  },
  models: [],
  limits: {
    maxBodyBytes: 1024 * 1024,
    maxPromptChars: 240000,
  },
  dashboard: {
    enabled: true,
    path: '/admin',
    recentSize: 100,
  },
  adminPassword: '',
  maxProcesses: 4,
  warmProcesses: 2,
  idleTimeoutMinutes: 30,
  stateFile: 'data/state.json',
  sessionsDir: 'data/sessions',
  maxCallRecords: 5000,
  logLevel: 'info',
};

const POOL_SETTINGS_DEFAULTS = Object.freeze({
  maxProcesses: DEFAULTS.maxProcesses,
  warmProcesses: DEFAULTS.warmProcesses,
  idleTimeoutMinutes: DEFAULTS.idleTimeoutMinutes,
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toIntInRange(raw, min, max) {
  const n = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

/**
 * 校验并补齐热进程池设置（n 最大进程 / m 待命空进程 / t 空闲回收分钟）。
 * 任一字段非法或 warmProcesses > maxProcesses 时返回 null。
 */
function normalizePoolSettings(input, base = POOL_SETTINGS_DEFAULTS) {
  const src = isPlainObject(input) ? input : {};
  const fallback = isPlainObject(base) ? base : POOL_SETTINGS_DEFAULTS;
  const pick = (key, min, max) => toIntInRange(
    src[key] !== undefined ? src[key] : (fallback[key] !== undefined ? fallback[key] : POOL_SETTINGS_DEFAULTS[key]),
    min,
    max
  );
  const maxProcesses = pick('maxProcesses', 0, 64);
  const warmProcesses = pick('warmProcesses', 0, 64);
  const idleTimeoutMinutes = pick('idleTimeoutMinutes', 1, 10080);
  if (maxProcesses === null || warmProcesses === null || idleTimeoutMinutes === null) return null;
  if (warmProcesses > maxProcesses) return null;
  return { maxProcesses, warmProcesses, idleTimeoutMinutes };
}

/** 深合并普通对象；数组与标量直接覆盖 */
function merge(base, over) {
  const out = {};
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(over || {})]);
  for (const k of keys) {
    const b = base ? base[k] : undefined;
    const o = over ? over[k] : undefined;
    if (o === undefined) out[k] = b;
    else if (isPlainObject(b) && isPlainObject(o)) out[k] = merge(b, o);
    else out[k] = o;
  }
  return out;
}

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/** 应用环境变量覆盖（返回新对象） */
function applyEnv(cfg, env) {
  const e = env || {};
  const out = {
    ...cfg,
    cli: { ...cfg.cli },
    limits: { ...cfg.limits },
    dashboard: { ...(cfg.dashboard || {}) },
  };
  if (nonEmpty(e.DOUBAO_API_HOST)) out.host = e.DOUBAO_API_HOST.trim();
  if (nonEmpty(e.DOUBAO_API_PORT)) out.port = Number(e.DOUBAO_API_PORT);
  if (nonEmpty(e.DOUBAO_API_KEYS)) {
    out.apiKeys = e.DOUBAO_API_KEYS.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (nonEmpty(e.DOUBAO_API_LOG_LEVEL)) out.logLevel = e.DOUBAO_API_LOG_LEVEL.trim();
  if (nonEmpty(e.DOUBAO_API_MAX_BODY_BYTES)) out.limits.maxBodyBytes = Number(e.DOUBAO_API_MAX_BODY_BYTES);
  if (nonEmpty(e.DOUBAO_API_MAX_PROMPT_CHARS)) out.limits.maxPromptChars = Number(e.DOUBAO_API_MAX_PROMPT_CHARS);

  if (nonEmpty(e.DOUBAO_CLI_BIN)) out.cli.bin = e.DOUBAO_CLI_BIN.trim();
  if (nonEmpty(e.DOUBAO_CLI_WORKDIR)) out.cli.workdir = e.DOUBAO_CLI_WORKDIR.trim();
  if (nonEmpty(e.DOUBAO_CLI_MODEL)) out.cli.model = e.DOUBAO_CLI_MODEL.trim();
  if (nonEmpty(e.DOUBAO_CLI_EFFORT)) out.cli.effort = e.DOUBAO_CLI_EFFORT.trim();
  if (nonEmpty(e.DOUBAO_CLI_PERMISSION_MODE)) out.cli.permissionMode = e.DOUBAO_CLI_PERMISSION_MODE.trim();
  if (nonEmpty(e.DOUBAO_CLI_TIMEOUT_MS)) out.cli.timeoutMs = Number(e.DOUBAO_CLI_TIMEOUT_MS);
  if (nonEmpty(e.DOUBAO_CLI_MAX_CONCURRENT)) out.cli.maxConcurrent = Number(e.DOUBAO_CLI_MAX_CONCURRENT);
  if (nonEmpty(e.DOUBAO_CLI_MAX_QUEUE)) out.cli.maxQueue = Number(e.DOUBAO_CLI_MAX_QUEUE);
  if (nonEmpty(e.DOUBAO_CLI_MAX_OUTPUT_BYTES)) out.cli.maxOutputBytes = Number(e.DOUBAO_CLI_MAX_OUTPUT_BYTES);

  if (nonEmpty(e.DOUBAO_API_DASHBOARD_ENABLED)) {
    const v = e.DOUBAO_API_DASHBOARD_ENABLED.trim().toLowerCase();
    out.dashboard.enabled = !['0', 'false', 'off', 'no'].includes(v);
  }
  if (nonEmpty(e.DOUBAO_API_DASHBOARD_PATH)) out.dashboard.path = e.DOUBAO_API_DASHBOARD_PATH.trim();
  if (nonEmpty(e.DOUBAO_API_DASHBOARD_RECENT_SIZE)) out.dashboard.recentSize = Number(e.DOUBAO_API_DASHBOARD_RECENT_SIZE);

  if (nonEmpty(e.DOUBAO_ADMIN_PASSWORD)) out.adminPassword = e.DOUBAO_ADMIN_PASSWORD.trim();
  if (nonEmpty(e.DOUBAO_MAX_PROCESSES)) out.maxProcesses = Number(e.DOUBAO_MAX_PROCESSES);
  if (nonEmpty(e.DOUBAO_WARM_PROCESSES)) out.warmProcesses = Number(e.DOUBAO_WARM_PROCESSES);
  if (nonEmpty(e.DOUBAO_IDLE_TIMEOUT_MINUTES)) out.idleTimeoutMinutes = Number(e.DOUBAO_IDLE_TIMEOUT_MINUTES);
  if (nonEmpty(e.DOUBAO_STATE_FILE)) out.stateFile = e.DOUBAO_STATE_FILE.trim();
  if (nonEmpty(e.DOUBAO_SESSIONS_DIR)) out.sessionsDir = e.DOUBAO_SESSIONS_DIR.trim();
  if (nonEmpty(e.DOUBAO_MAX_CALL_RECORDS)) out.maxCallRecords = Number(e.DOUBAO_MAX_CALL_RECORDS);
  return out;
}

/** 校验并补齐默认值，返回规范化后的配置对象 */
function normalizeConfig(input) {
  if (!isPlainObject(input)) throw new Error('配置必须是 JSON 对象');
  const cfg = merge(DEFAULTS, input);

  const port = Number(cfg.port);
  // 0 表示交给操作系统随机分配端口（测试/临时实例用）
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`port 非法：${cfg.port}`);
  cfg.port = port;

  if (!nonEmpty(cfg.host)) throw new Error('host 不能为空');
  cfg.host = cfg.host.trim();

  if (!Array.isArray(cfg.apiKeys)) throw new Error('apiKeys 必须是字符串数组');
  const keys = [];
  for (const k of cfg.apiKeys) {
    if (typeof k !== 'string' || k.trim().length < 8) {
      throw new Error('apiKeys 里的每个 key 必须是不少于 8 个字符的字符串');
    }
    if (!keys.includes(k.trim())) keys.push(k.trim());
  }
  // Key 已改由 KeyStore 管理；config/apiKeys 只作为首次启动的迁移种子，允许为空
  cfg.apiKeys = keys;

  const c = cfg.cli;
  if (!isPlainObject(c)) throw new Error('cli 必须是对象');
  if (!nonEmpty(c.bin)) throw new Error('cli.bin 不能为空');
  c.bin = c.bin.trim();
  if (typeof c.model !== 'string') c.model = String(c.model ?? '');
  if (typeof c.effort !== 'string') c.effort = String(c.effort ?? '');
  c.effort = c.effort.trim();
  if (c.effort && !EFFORT_LEVELS.includes(c.effort)) {
    throw new Error(`cli.effort 非法：${c.effort}（可选 ${EFFORT_LEVELS.join(' / ')}）`);
  }
  if (!PERMISSION_MODES.includes(c.permissionMode)) {
    throw new Error(`cli.permissionMode 非法：${c.permissionMode}（可选 ${PERMISSION_MODES.join(' / ')}）`);
  }
  if (!Array.isArray(c.extraArgs) || c.extraArgs.some((a) => typeof a !== 'string')) {
    throw new Error('cli.extraArgs 必须是字符串数组');
  }

  const timeoutMs = Number(c.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100) throw new Error('cli.timeoutMs 必须是 >= 100 的数字');
  c.timeoutMs = Math.floor(timeoutMs);

  const maxConcurrent = Number(c.maxConcurrent);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('cli.maxConcurrent 必须是 >= 1 的整数');
  c.maxConcurrent = maxConcurrent;

  const maxQueue = Number(c.maxQueue);
  if (!Number.isInteger(maxQueue) || maxQueue < 0) throw new Error('cli.maxQueue 必须是 >= 0 的整数');
  c.maxQueue = maxQueue;

  const maxOutputBytes = Number(c.maxOutputBytes);
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 1024) throw new Error('cli.maxOutputBytes 必须是 >= 1024 的数字');
  c.maxOutputBytes = Math.floor(maxOutputBytes);

  const wd = nonEmpty(c.workdir) ? c.workdir.trim() : 'data/workdir';
  c.workdir = path.isAbsolute(wd) ? wd : path.resolve(ROOT, wd);

  if (!Array.isArray(cfg.models)) throw new Error('models 必须是数组');
  if (cfg.models.length === 0) {
    cfg.models = [{ id: 'doubao-cli', name: 'Doubao CLI', cliModel: '', effort: '' }];
  }
  const ids = new Set();
  const models = [];
  for (const m of cfg.models) {
    if (!isPlainObject(m) || !nonEmpty(m.id)) throw new Error('models 中每个模型都必须有非空 id');
    const id = m.id.trim();
    if (ids.has(id)) throw new Error(`models 中的模型 id 重复：${id}`);
    ids.add(id);
    const effort = typeof m.effort === 'string' ? m.effort.trim() : '';
    if (effort && !EFFORT_LEVELS.includes(effort)) throw new Error(`模型 ${id} 的 effort 非法：${effort}`);
    models.push({
      id,
      name: nonEmpty(m.name) ? m.name.trim() : id,
      cliModel: typeof m.cliModel === 'string' ? m.cliModel.trim() : '',
      effort,
    });
  }
  cfg.models = models;

  const maxBodyBytes = Number(cfg.limits.maxBodyBytes);
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes < 1024) throw new Error('limits.maxBodyBytes 必须是 >= 1024 的数字');
  cfg.limits.maxBodyBytes = Math.floor(maxBodyBytes);
  const maxPromptChars = Number(cfg.limits.maxPromptChars);
  if (!Number.isFinite(maxPromptChars) || maxPromptChars < 1000) throw new Error('limits.maxPromptChars 必须是 >= 1000 的数字');
  cfg.limits.maxPromptChars = Math.floor(maxPromptChars);

  if (!LOG_LEVELS.includes(cfg.logLevel)) throw new Error(`logLevel 非法：${cfg.logLevel}（可选 ${LOG_LEVELS.join(' / ')}）`);

  // ---- 监控看板
  if (!isPlainObject(cfg.dashboard)) throw new Error('dashboard 必须是对象');
  const dash = cfg.dashboard;
  if (typeof dash.enabled !== 'boolean') throw new Error('dashboard.enabled 必须是布尔值');
  let dashPath = typeof dash.path === 'string' ? dash.path.trim() : '';
  if (!dashPath) dashPath = '/admin';
  if (!dashPath.startsWith('/')) dashPath = '/' + dashPath;
  dashPath = dashPath.replace(/\/+$/, '');
  dash.path = dashPath;
  const RESERVED = ['/', '/health', '/healthz', '/v1', '/v1/models', '/v1/chat/completions'];
  if (!/^\/[A-Za-z0-9._~\-/]+$/.test(dashPath) || dashPath.includes('//') || dashPath.startsWith('/v1/') || RESERVED.includes(dashPath)) {
    throw new Error(`dashboard.path 非法：${dashPath}（不能为空、不能与 /v1/*、/healthz 等内置路由冲突，只能包含字母数字和 . _ ~ - /）`);
  }
  const recentSize = Number(dash.recentSize);
  if (!Number.isInteger(recentSize) || recentSize < 1 || recentSize > 1000) {
    throw new Error('dashboard.recentSize 必须是 1–1000 的整数');
  }
  dash.recentSize = recentSize;

  cfg.adminPassword = typeof cfg.adminPassword === 'string' ? cfg.adminPassword : '';

  // ---- 全局热进程池：n 最大进程 / m 待命空进程 / t 空闲回收分钟
  // 只给 maxProcesses 而没写 warmProcesses 时，把默认待命数夹到不超过 n（例如 n=0 自动 m=0）。
  if (input.maxProcesses !== undefined && input.warmProcesses === undefined) {
    const nRaw = toIntInRange(input.maxProcesses, 0, 64);
    if (nRaw !== null) {
      cfg.warmProcesses = Math.min(toIntInRange(cfg.warmProcesses, 0, 64) ?? DEFAULTS.warmProcesses, nRaw);
    }
  }
  const pool = normalizePoolSettings(
    {
      maxProcesses: cfg.maxProcesses,
      warmProcesses: cfg.warmProcesses,
      idleTimeoutMinutes: cfg.idleTimeoutMinutes,
    },
    POOL_SETTINGS_DEFAULTS
  );
  if (!pool) {
    throw new Error(
      `热进程池配置非法：maxProcesses 必须是 0–64 的整数，warmProcesses 必须是 0–maxProcesses 的整数，idleTimeoutMinutes 必须是 1–10080 的整数`
    );
  }
  cfg.maxProcesses = pool.maxProcesses;
  cfg.warmProcesses = pool.warmProcesses;
  cfg.idleTimeoutMinutes = pool.idleTimeoutMinutes;

  const maxCalls = Number(cfg.maxCallRecords);
  cfg.maxCallRecords = Number.isFinite(maxCalls) && maxCalls >= 100 ? Math.floor(maxCalls) : 5000;
  for (const k of ['stateFile', 'sessionsDir']) {
    const v = nonEmpty(cfg[k]) ? cfg[k].trim() : ('data/' + (k === 'stateFile' ? 'state.json' : 'sessions'));
    cfg[k] = path.isAbsolute(v) ? v : path.resolve(ROOT, v);
  }

  return cfg;
}

/**
 * 从磁盘读取配置。
 * @param {{configPath?:string, env?:object, allowMissing?:boolean}} opts
 */
function loadConfig(opts = {}) {
  const env = opts.env || process.env;
  const explicit = opts.configPath || env.DOUBAO_API_CONFIG || '';
  const configPath = explicit ? path.resolve(explicit) : path.join(ROOT, 'config.json');

  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, 'utf8');
    try {
      fileCfg = JSON.parse(text);
    } catch (e) {
      throw new Error(`配置文件不是合法 JSON（${configPath}）：${e.message}`);
    }
  } else if (!opts.allowMissing) {
    throw new Error(`找不到配置文件：${configPath}。请复制 config.example.json 为配置文件；API Key 由控制台管理，也可用 DOUBAO_API_KEYS 首次迁移。`);
  }

  const merged = merge(DEFAULTS, fileCfg);
  let withEnv = applyEnv(merged, env);
  // 文件/环境变量只指定了 n、没显式指定 m 时，把默认 m 夹到不超过 n，避免 n=0 被默认 m=2 判为非法
  const specifiedWarm = fileCfg.warmProcesses !== undefined || nonEmpty(env.DOUBAO_WARM_PROCESSES);
  const specifiedMax = fileCfg.maxProcesses !== undefined || nonEmpty(env.DOUBAO_MAX_PROCESSES);
  if (!specifiedWarm && specifiedMax) {
    const n = toIntInRange(withEnv.maxProcesses, 0, 64);
    if (n !== null) withEnv = { ...withEnv, warmProcesses: Math.min(DEFAULTS.warmProcesses, n) };
  }
  const cfg = normalizeConfig(withEnv);
  Object.defineProperty(cfg, '_configPath', { value: configPath, enumerable: false });
  return cfg;
}

module.exports = {
  ROOT,
  DEFAULTS,
  POOL_SETTINGS_DEFAULTS,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  LOG_LEVELS,
  merge,
  applyEnv,
  normalizePoolSettings,
  normalizeConfig,
  loadConfig,
};