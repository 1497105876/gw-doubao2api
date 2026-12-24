'use strict';

/**
 * doubao CLI 适配层。
 *
 * - 入口解析：POSIX 可执行文件 / node 脚本（shebang）/ Windows 的 npm .cmd shim 都能启动；
 * - 提示词统一走 stdin（`-p -`），避免 argv 长度上限与转义问题；
 * - 逐行解析 `--output-format stream-json` 事件（system / stream_event / assistant / result）；
 * - 超时、外部取消（AbortSignal）、输出超限时终止整棵进程树；
 * - 不依赖 shell，不经手任何用户输入拼接命令行。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSION_MODES = ['ask_always', 'ask_risky', 'always_allow'];

/** 活跃的 CLI 子进程（优雅关闭时统一终止） */
const activeRuns = new Set();

function findOnPath(bin) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = String(pathEnv).split(path.delimiter).filter(Boolean);
  const exts = IS_WIN ? ['.cmd', '.bat', '.exe', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        // 继续找
      }
    }
  }
  return null;
}

/** 从 npm 在 Windows 生成的 .cmd shim 里解析出真正的 node 脚本入口 */
function extractNodeEntryFromShim(shimPath) {
  let text;
  try {
    text = fs.readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(shimPath);
  const re = /"([^"\r\n]+\.(?:cjs|mjs|js))"/gi;
  let m;
  while ((m = re.exec(text))) {
    const p = path.normalize(m[1].replace(/%~?dp0%~?/gi, dir));
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // 换下一个匹配
    }
  }
  return null;
}

function readHead(file, bytes = 160) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * 解析实际启动方式。
 * @returns {{command:string, prefix:string[], resolved:string|null}}
 */
function resolveSpawnSpec(bin) {
  const raw = String(bin || 'doubao').trim() || 'doubao';
  let candidate = null;

  if (raw.includes('/') || raw.includes('\\') || path.isAbsolute(raw)) {
    const abs = path.resolve(raw);
    try {
      if (fs.statSync(abs).isFile()) candidate = abs;
    } catch {
      // 不存在：交给 spawn 报 ENOENT
    }
  } else {
    candidate = findOnPath(raw);
  }
  if (!candidate) return { command: raw, prefix: [], resolved: null };

  const lower = candidate.toLowerCase();
  if (IS_WIN && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const script = extractNodeEntryFromShim(candidate);
    if (script) return { command: process.execPath, prefix: [script], resolved: candidate };
    return { command: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/s', '/c', candidate], resolved: candidate };
  }

  const head = readHead(candidate);
  if (/^#![^\n]*\bnode(?:js)?\b/.test(head)) {
    return { command: process.execPath, prefix: [candidate], resolved: candidate };
  }
  return { command: candidate, prefix: [], resolved: candidate };
}

/**
 * 组装 doubao CLI 参数。
 * 注意 CLI 约定：Native 选项必须前置，`-p` 是业务命令放最后；`-C` 可放最前。
 */
function buildArgs(cliCfg, modelCfg) {
  const args = [];
  if (cliCfg.workdir) args.push('-C', String(cliCfg.workdir));
  args.push('--output-format', 'stream-json');

  const model = (modelCfg && modelCfg.cliModel) || cliCfg.model || '';
  if (model) args.push('--model', String(model));

  const effort = (modelCfg && modelCfg.effort) || cliCfg.effort || '';
  if (effort && EFFORT_LEVELS.includes(effort)) args.push('--effort', effort);

  if (cliCfg.permissionMode && PERMISSION_MODES.includes(cliCfg.permissionMode)) {
    args.push('--permission-mode', cliCfg.permissionMode);
  }
  for (const a of cliCfg.extraArgs || []) args.push(String(a));

  // 始终用 stdin 传提示词（`-p -`），不受 Windows 命令行长度限制
  args.push('-p', '-');
  return args;
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (IS_WIN) {
    try {
      child.kill();
    } catch {
      // 忽略
    }
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // 忽略
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // 忽略
    }
  }
  // 进程已正常退出就不再安排 SIGKILL，避免 PID 复用后误杀
  if (child.exitCode !== null || child.signalCode !== null) return;
  const t = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略
      }
    }
  }, 2500);
  if (t.unref) t.unref();
  child.once('exit', () => clearTimeout(t));
}

function extractResultError(re) {
  try {
    const r = re.result;
    let msg = '';
    if (typeof r === 'string') msg = r;
    else if (r && typeof r === 'object') msg = r.message || r.error || r.content || JSON.stringify(r);
    if (!msg && re.error) msg = typeof re.error === 'string' ? re.error : JSON.stringify(re.error);
    return msg || `doubao CLI 返回错误（subtype=${re.subtype || 'error'}）`;
  } catch {
    return 'doubao CLI 返回错误';
  }
}

/**
 * 执行一次 doubao CLI 对话调用。
 *
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {object} opts.cliCfg  config.cli
 * @param {object} opts.modelCfg 命中的 models[] 项（可空）
 * @param {(text:string)=>void} [opts.onTextDelta]
 * @param {(text:string)=>void} [opts.onThinkingDelta]
 * @param {AbortSignal} [opts.signal]
 * @returns {{kill:Function, done:Promise<object>}}
 */
function runDoubao(opts) {
  const {
    prompt, cliCfg, modelCfg = null,
    onTextDelta, onThinkingDelta, signal,
  } = opts || {};

  const workdir = cliCfg.workdir;
  try {
    fs.mkdirSync(workdir, { recursive: true });
  } catch {
    // 目录建不出来时让 spawn 报清晰错误
  }

  const args = buildArgs(cliCfg, modelCfg);
  const spec = resolveSpawnSpec(cliCfg.bin);
  const timeoutMs = Math.max(100, Number(cliCfg.timeoutMs) || 600000);
  const maxOutput = Math.max(1024, Number(cliCfg.maxOutputBytes) || 4 * 1024 * 1024);

  const state = {
    text: '',
    thinking: '',
    sessionId: null,
    resultEvent: null,
    assistantText: '',
    assistantThinking: '',
    sawStreamText: false,
    sawStreamThinking: false,
    stderrTail: '',
    outputBytes: 0,
    killed: false,
    timedOut: false,
    aborted: false,
    outputExceeded: false,
  };

  let child;
  try {
    child = spawn(spec.command, [...spec.prefix, ...args], {
      cwd: workdir,
      env: {
        ...process.env,
        NO_COLOR: '1',
        TERM: 'dumb',
        FORCE_COLOR: '0',
        DOUBAO_CLI_NO_UPDATE_CHECK: '1',
      },
      detached: !IS_WIN, // POSIX：独立进程组，便于连同孙进程一起终止
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
  } catch (e) {
    return {
      kill() {},
      done: Promise.resolve({
        ok: false,
        code: 'spawn_failed',
        message: `无法启动 doubao CLI（${spec.command}）：${e.message}`,
        text: '',
        thinking: '',
        sessionId: null,
      }),
    };
  }

  let exited = false;
  let settled = false;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  let timer = null;
  let onAbort = null;

  function stop(kind) {
    if (state.killed || exited) return;
    state.killed = true;
    if (kind === 'timeout') state.timedOut = true;
    else if (kind === 'aborted') state.aborted = true;
    else if (kind === 'output') state.outputExceeded = true;
    killTree(child);
  }

  const handle = {
    pid: child.pid,
    kill: () => stop('killed'),
    done,
  };
  activeRuns.add(handle);

  child.stdin.on('error', () => { /* EPIPE 等，忽略 */ });
  child.stdin.end(String(prompt ?? ''), 'utf8');

  if (signal) {
    if (signal.aborted) stop('aborted');
    else {
      onAbort = () => stop('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  timer = setTimeout(() => stop('timeout'), timeoutMs);
  if (timer.unref) timer.unref();

  // ------------------------------------------------------------ stdout 解析
  let outBuf = '';

  function handleLine(line) {
    const t = line.trim();
    if (!t || t[0] !== '{') return; // 忽略非 JSON 噪声
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;

    if (obj.session_id && !state.sessionId) state.sessionId = String(obj.session_id);

    if (obj.type === 'stream_event') {
      const ev = obj.event || {};
      const d = ev.delta || {};
      if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
        state.sawStreamText = true;
        state.text += d.text;
        if (typeof onTextDelta === 'function') onTextDelta(d.text);
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
        state.sawStreamThinking = true;
        state.thinking += d.thinking;
        if (typeof onThinkingDelta === 'function') onThinkingDelta(d.thinking);
      }
      return;
    }

    if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
      const texts = [];
      const thinks = [];
      for (const c of obj.message.content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
        else if (c.type === 'thinking' && typeof c.thinking === 'string') thinks.push(c.thinking);
      }
      if (texts.length > 0) state.assistantText = texts.join('');
      if (thinks.length > 0) state.assistantThinking = thinks.join('');
      return;
    }

    if (obj.type === 'result') state.resultEvent = obj;
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    state.outputBytes += Buffer.byteLength(chunk, 'utf8');
    if (state.outputBytes > maxOutput) {
      stop('output');
      return;
    }
    outBuf += chunk;
    let nl;
    while ((nl = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, nl).replace(/\r$/, '');
      outBuf = outBuf.slice(nl + 1);
      handleLine(line);
    }
    if (Buffer.byteLength(outBuf, 'utf8') > maxOutput) stop('output');
  });
  child.stdout.on('end', () => {
    if (outBuf) {
      handleLine(outBuf);
      outBuf = '';
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    state.stderrTail = (state.stderrTail + chunk).slice(-8000);
  });

  function cleanup() {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    activeRuns.delete(handle);
  }

  function finalize(code, sig) {
    let text = state.sawStreamText ? state.text : state.assistantText;
    let thinking = state.sawStreamThinking ? state.thinking : state.assistantThinking;
    const re = state.resultEvent;

    if (!text && re) {
      const r = re.result;
      if (typeof r === 'string') text = r;
      else if (r && typeof r === 'object') {
        if (typeof r.content === 'string') text = r.content;
        else if (typeof r.text === 'string') text = r.text;
      }
    }

    let errCode = null;
    let errMsg = null;
    if (state.timedOut) {
      errCode = 'timeout';
      errMsg = `doubao CLI 执行超时（${Math.round(timeoutMs / 1000)}s），已终止`;
    } else if (state.aborted) {
      errCode = 'aborted';
      errMsg = '请求已取消';
    } else if (state.outputExceeded) {
      errCode = 'output_too_large';
      errMsg = 'doubao CLI 输出超过上限，已终止';
    } else if (state.killed) {
      errCode = 'killed';
      errMsg = 'doubao CLI 已被终止';
    } else if (re && (re.is_error === true || (re.subtype && re.subtype !== 'success'))) {
      errCode = 'cli_error';
      errMsg = extractResultError(re);
    } else if (code !== 0) {
      errCode = 'cli_error';
      const tail = state.stderrTail
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('[cli-chat]'))
        .slice(-3)
        .join('\n');
      errMsg = tail || `doubao CLI 退出码 ${code ?? sig ?? 'unknown'}`;
    }

    if (errCode) {
      return {
        ok: false,
        code: errCode,
        message: String(errMsg).slice(0, 1000),
        text,
        thinking,
        sessionId: state.sessionId,
        exitCode: code ?? null,
      };
    }
    return { ok: true, text, thinking, sessionId: state.sessionId, exitCode: 0 };
  }

  function settle(result) {
    if (settled) return;
    settled = true;
    cleanup();
    resolveDone(result);
  }

  child.on('error', (e) => {
    exited = true;
    settle({
      ok: false,
      code: 'spawn_failed',
      message: `无法启动 doubao CLI（${spec.command}）：${e.message}`,
      text: state.text,
      thinking: state.thinking,
      sessionId: state.sessionId,
      exitCode: null,
    });
  });

  child.on('close', (code, sig) => {
    exited = true;
    settle(finalize(code, sig));
  });

  return { kill: () => stop('killed'), done, pid: child.pid };
}

/** 终止所有活跃任务（服务关闭时调用） */
function killAll() {
  for (const h of activeRuns) {
    try {
      h.kill();
    } catch {
      // 忽略
    }
  }
}

module.exports = {
  runDoubao,
  buildArgs,
  resolveSpawnSpec,
  killTree,
  killAll,
  EFFORT_LEVELS,
  PERMISSION_MODES,
};