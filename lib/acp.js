'use strict';

/**
 * ACP 全局热进程池：
 * - 服务端维护一个所有 Key 共享的进程池，不按 Key 绑定进程或会话策略
 * - 最多 maxProcesses(n) 个进程，尽量保持 warmProcesses(m) 个预热好的待命空进程
 * - 每个进程 = 一个 doubao acp serve 聊天框：
 *     启动/握手 -> session/new 预建空会话 -> 待命空闲
 *     被请求取走 -> 忙碌 -> 请求结束（成功/失败/取消）-> session/new 复位 -> 待命空闲
 * - model / effort 若与进程当前会话配置相同则跳过 set_config_option，不同才热切
 * - 空闲超过 idleTimeoutMinutes(t) 且待命进程数多于 m 时杀进程缩容；忙碌进程永不回收
 * - 池满且全忙时请求在池内按 FIFO 排队（同时 HTTP 层 Limiter 也按 n / maxQueue 限流）
 *
 * 注意：doubao CLI 2.41.1 的上下文是账号级云端会话链，
 * 本池能保证「不冷启动」和「独立会话 ID」，但不能保证账号级历史完全不渗透。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveSpawnSpec } = require('./cli');

const IS_WIN = process.platform === 'win32';
const MAX_PROCESSES_LIMIT = 64;
const DEFAULT_MAX_PROCESSES = 4;
const DEFAULT_WARM_PROCESSES = 2;
const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;

const ACP_PERMISSION_MAP = {
	ask_always: 'default',
	ask_risky: 'auto',
	always_allow: 'bypass_permissions',
	default: 'default',
	auto: 'auto',
	plan: 'plan',
	bypass_permissions: 'bypass_permissions',
};

function killProcessTree(child) {
	if (!child || !child.pid) return;
	if (IS_WIN) {
		try { child.kill(); } catch { /* 忽略 */ }
		return;
	}
	// 进程已正常退出就不要按旧 PID 发信号，避免 PID 复用后误杀
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, 'SIGTERM');
	} catch {
		try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
	}
	const t = setTimeout(() => {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {
			try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
		}
	}, 2500);
	if (t.unref) t.unref();
	child.once('exit', () => clearTimeout(t));
}

function toIntInRange(raw, min, max) {
	const n = typeof raw === 'number'
		? raw
		: (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
	if (!Number.isInteger(n) || n < min || n > max) return null;
	return n;
}

function poolError(code, message) {
	const e = new Error(message);
	e.code = code;
	return e;
}

class AcpSession {
	constructor(opts = {}) {
		this.workdir = opts.workdir;
		this.cliBin = opts.cliBin;
		this.permissionMode = opts.permissionMode || 'default';
		this.timeoutMs = Math.max(100, Number(opts.timeoutMs) || 600000);
		this.onDead = opts.onDead;
		this.log = opts.log;

		this.child = null;
		this.ready = false;
		this.dead = false;
		this.stopping = false;
		this.nextId = 1;
		this.pending = new Map();
		this.updateListeners = new Set();
		this.outBuf = '';
	}

	start() {
		fs.mkdirSync(this.workdir, { recursive: true });
		const spec = resolveSpawnSpec(this.cliBin);
		const args = ['acp', 'serve', '-C', this.workdir, '--permission-mode', this.permissionMode];
		this.child = spawn(spec.command, [...spec.prefix, ...args], {
			cwd: this.workdir,
			env: {
				...process.env,
				NO_COLOR: '1',
				TERM: 'dumb',
				FORCE_COLOR: '0',
				DOUBAO_CLI_NO_UPDATE_CHECK: '1',
			},
			detached: !IS_WIN,
			stdio: ['pipe', 'pipe', 'pipe'],
			shell: false,
			windowsHide: true,
		});

		this.child.stdout.setEncoding('utf8');
		this.child.stdout.on('data', (chunk) => this._onData(chunk));
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', () => { /* stderr 不进业务输出 */ });
		// 子进程先退出时写入 stdin 可能触发 EPIPE；必须有 error 监听，否则会变成未捕获异常
		if (this.child.stdin) this.child.stdin.on('error', () => { /* 退出由 exit/error 统一处理 */ });
		this.child.on('error', (e) => this._die(e));
		this.child.on('exit', (code, sig) => this._die(new Error(`ACP 进程退出（${code ?? sig ?? 'unknown'}）`)));

		return this._handshake();
	}

	_onData(chunk) {
		this.outBuf += chunk;
		let nl;
		while ((nl = this.outBuf.indexOf('\n')) >= 0) {
			const line = this.outBuf.slice(0, nl).replace(/\r$/, '').trim();
			this.outBuf = this.outBuf.slice(nl + 1);
			if (!line || line[0] !== '{') continue;
			let obj;
			try { obj = JSON.parse(line); } catch { continue; }
			this._onMessage(obj);
		}
	}

	_onMessage(obj) {
		if (obj.id !== undefined && obj.id !== null && this.pending.has(obj.id)) {
			const p = this.pending.get(obj.id);
			this.pending.delete(obj.id);
			if (p.timer) clearTimeout(p.timer);
			if (obj.error) p.reject(new Error(obj.error.message || JSON.stringify(obj.error)));
			else p.resolve(obj.result || {});
			return;
		}
		if (obj.method && obj.id !== undefined && obj.id !== null) {
			// ACP 是双向 JSON-RPC：权限请求必须用同一个 id 回 result，
			// 否则 CLI 一直等不到应答（doubao CLI 2.41.1 明确处理 outcome: cancelled）
			if (obj.method === 'session/request_permission') {
				const reply = { jsonrpc: '2.0', id: obj.id, result: { outcome: { outcome: 'cancelled' } } };
				try { this._send(reply); } catch { /* 进程已退出 */ }
			} else {
				try { this._send({ jsonrpc: '2.0', id: obj.id, error: { code: -32601, message: 'unsupported' } }); } catch { /* 进程已退出 */ }
			}
			return;
		}
		if (obj.method === 'session/update') {
			for (const fn of this.updateListeners) {
				try { fn(obj.params || {}); } catch { /* 忽略 */ }
			}
		}
	}

	_send(obj) {
		if (!this.child || !this.child.stdin || this.dead) throw new Error('ACP 进程不可用');
		this.child.stdin.write(JSON.stringify(obj) + '\n');
	}

	request(method, params, timeoutMs = 30000) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				const e = new Error(`ACP ${method} 超时`);
				e.code = 'timeout';
				reject(e);
			}, timeoutMs);
			if (timer.unref) timer.unref();
			this.pending.set(id, { resolve, reject, timer });
			try {
				this._send({ jsonrpc: '2.0', id, method, params: params || {} });
			} catch (e) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(e);
			}
		});
	}

	notify(method, params) {
		this._send({ jsonrpc: '2.0', method, params: params || {} });
	}

	async _handshake() {
		const init = await this.request('initialize', {
			protocolVersion: 1,
			clientInfo: { name: 'gw-doubao2api', version: '3.0.0' },
			clientCapabilities: {},
		}, 30000);
		this.ready = true;
		return init;
	}

	async newSession() {
		const res = await this.request('session/new', {
			cwd: this.workdir,
			mcpServers: [],
		}, 30000);
		return res.sessionId || null;
	}

	/** 返回 true 成功 / false 失败（失败只记 warn，不中断本轮请求） */
	async setConfig(sessionId, configId, value) {
		if (!value) return true;
		try {
			await this.request('session/set_config_option', { sessionId, configId, value: String(value) }, 15000);
			return true;
		} catch (e) {
			if (this.log && this.log.warn) this.log.warn('acp_set_config_failed', { configId, value, message: e.message });
			return false;
		}
	}

	_die(err, opts = {}) {
		if (this.dead) return;
		this.dead = true;
		this.ready = false;
		for (const p of this.pending.values()) {
			if (p.timer) clearTimeout(p.timer);
			p.reject(err || new Error('ACP 进程已退出'));
		}
		this.pending.clear();
		this.updateListeners.clear();
		if (!opts.silent && this.onDead) {
			try { this.onDead(this, err); } catch { /* 忽略 */ }
		}
	}

	stop() {
		this.stopping = true;
		this._die(new Error('ACP 进程已终止'), { silent: true });
		if (this.child) killProcessTree(this.child);
		this.child = null;
	}
}

class AcpPool {
	constructor(opts = {}) {
		this.cliBin = opts.cliBin || 'doubao';
		this.workdirRoot = opts.workdirRoot ? path.resolve(opts.workdirRoot) : null;
		this.workdir = opts.workdir
			? path.resolve(opts.workdir)
			: (this.workdirRoot ? path.join(this.workdirRoot, 'pool') : process.cwd());

		const maxProcesses = toIntInRange(opts.maxProcesses !== undefined ? opts.maxProcesses : DEFAULT_MAX_PROCESSES, 0, MAX_PROCESSES_LIMIT);
		this.maxProcesses = maxProcesses === null ? DEFAULT_MAX_PROCESSES : maxProcesses;
		const warmProcesses = toIntInRange(opts.warmProcesses !== undefined ? opts.warmProcesses : DEFAULT_WARM_PROCESSES, 0, MAX_PROCESSES_LIMIT);
		this.warmProcesses = warmProcesses === null ? Math.min(DEFAULT_WARM_PROCESSES, this.maxProcesses) : Math.min(warmProcesses, this.maxProcesses);
		const idleMinutes = toIntInRange(opts.idleTimeoutMinutes !== undefined ? opts.idleTimeoutMinutes : DEFAULT_IDLE_TIMEOUT_MINUTES, 1, 10080);
		this.idleTimeoutMinutes = idleMinutes === null ? DEFAULT_IDLE_TIMEOUT_MINUTES : idleMinutes;
		// 仅测试/嵌入用：允许直接传毫秒覆盖分钟级超时
		this._idleTimeoutMsOverride = Number.isFinite(Number(opts.idleTimeoutMs)) && Number(opts.idleTimeoutMs) > 0
			? Math.max(10, Math.floor(Number(opts.idleTimeoutMs)))
			: null;

		this.timeoutMs = Math.max(100, Number(opts.timeoutMs) || 600000);
		this.permissionMode = ACP_PERMISSION_MAP[opts.permissionMode] || 'default';
		this.defaultModel = opts.defaultModel || '';
		this.defaultEffort = opts.defaultEffort || '';
		this.maxQueue = opts.maxQueue === undefined ? 16 : Math.max(0, Math.floor(Number(opts.maxQueue) || 0));
		this.log = opts.log || null;
		this.fallback = opts.fallback || null;
		this.sessionFactory = typeof opts.sessionFactory === 'function'
			? opts.sessionFactory
			: (sessionOpts) => new AcpSession(sessionOpts);

		this.workers = new Set();
		this.waiters = [];
		this._workerSeq = 0;
		this._started = false;
		this.closed = false;
		this._spawnFailCount = 0;
		this._spawnBackoffUntil = 0;
		this._retryTimer = null;
		this._lastSpawnError = null;
	}

	settings() {
		return {
			maxProcesses: this.maxProcesses,
			warmProcesses: this.warmProcesses,
			idleTimeoutMinutes: this.idleTimeoutMinutes,
		};
	}

	_idleTimeoutMs() {
		if (this._idleTimeoutMsOverride) return this._idleTimeoutMsOverride;
		return Math.max(60000, Math.floor(this.idleTimeoutMinutes * 60000));
	}

	/** 启动池：立即预热 m 个待命空进程 */
	start() {
		if (this.closed) return;
		this._started = true;
		this._ensureWarm();
	}

	// ------------------------------------------------------------ 进程创建/预热

	_createEntry(direct, desired) {
		const preferred = desired
			? { model: String(desired.model || ''), effort: String(desired.effort || '') }
			: { model: String(this.defaultModel || ''), effort: String(this.defaultEffort || '') };
		return {
			id: ++this._workerSeq,
			session: null,
			state: 'starting',
			direct: !!direct,
			sessionId: null,
			configured: { model: '', effort: '' },
			preferred,
			lastUsedAt: Date.now(),
			idleTimer: null,
			busySince: 0,
			broken: false,
			dead: false,
			intentionalStop: false,
		};
	}

	/**
	 * 预留并启动一个进程。
	 * @param {boolean} direct 是否直接为某个正在等待的请求启动（预热完直接算忙碌）
	 * @param {{model:string,effort:string}|null} desired 该请求的 model/effort（direct 时预热阶段就切好）
	 * @returns {Promise<object|null>} 成功返回 entry，失败/关闭返回 null
	 */
	_spawnWorker(direct = false, desired = null) {
		if (this.closed || this.workers.size >= this.maxProcesses) return Promise.resolve(null);
		if (Date.now() < this._spawnBackoffUntil) return Promise.resolve(null);
		const entry = this._createEntry(direct, desired);
		this.workers.add(entry);
		return this._initWorker(entry, direct).then(() => {
			this._spawnFailCount = 0;
			this._spawnBackoffUntil = 0;
			return entry;
		}).catch((e) => {
			this._lastSpawnError = e || new Error('未知错误');
			this._spawnFailCount += 1;
			const delay = Math.min(30000, 500 * Math.pow(2, Math.min(this._spawnFailCount - 1, 6)));
			this._spawnBackoffUntil = Date.now() + delay;
			if (this.log && this.log.warn) {
				this.log.warn('acp_worker_spawn_failed', {
					workerId: entry.id,
					message: e && e.message ? e.message : String(e),
					retryInMs: delay,
				});
			}
			this._discardEntry(entry);
			this._scheduleSpawnRetry(delay);
			// 启动失败：如果此时已没有任何可用进程，排队的请求直接退回一次性 CLI，避免卡死
			if (this.waiters.length && this.workers.size === 0) this._drainWaitersWithNull();
			return null;
		});
	}

	_scheduleSpawnRetry(delay) {
		if (this._retryTimer || this.closed) return;
		this._retryTimer = setTimeout(() => {
			this._retryTimer = null;
			if (this.closed) return;
			this._spawnBackoffUntil = 0;
			this._pumpWaiters();
			this._ensureWarm();
		}, Math.max(10, delay));
		if (this._retryTimer.unref) this._retryTimer.unref();
	}

	async _initWorker(entry, direct) {
		const session = this.sessionFactory({
			workdir: this.workdir,
			cliBin: this.cliBin,
			permissionMode: this.permissionMode,
			timeoutMs: this.timeoutMs,
			log: this.log,
			onDead: () => this._onWorkerDead(entry),
		});
		entry.session = session;

		await session.start();
		if (entry.dead || entry.intentionalStop || this.closed || !this.workers.has(entry)) {
			throw new Error('ACP 进程已关闭');
		}

		const sid = await session.newSession();
		if (!sid) throw new Error('ACP session/new 未返回 sessionId');
		if (entry.dead || entry.intentionalStop || this.closed || !this.workers.has(entry)) {
			throw new Error('ACP 进程已关闭');
		}

		entry.configured = await this._applyConfig(session, sid, { model: '', effort: '' }, entry.preferred);
		if (entry.dead || entry.intentionalStop || this.closed || !this.workers.has(entry)) {
			throw new Error('ACP 进程已关闭');
		}

		entry.sessionId = sid;
		entry.lastUsedAt = Date.now();

		if (direct) {
			entry.state = 'busy';
			entry.busySince = Date.now();
			if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
			if (this.log && this.log.info) {
				this.log.info('acp_worker_ready', {
					workerId: entry.id,
					pid: session.child ? session.child.pid : null,
					busy: true,
					model: entry.configured.model,
					effort: entry.configured.effort,
				});
			}
			this._pumpWaiters();
			return;
		}

		entry.state = 'idle';
		this._armIdleTimer(entry);
		if (this.log && this.log.info) {
			this.log.info('acp_worker_ready', {
				workerId: entry.id,
				pid: session.child ? session.child.pid : null,
				busy: false,
				model: entry.configured.model,
				effort: entry.configured.effort,
			});
		}
		this._enforceMax();
		this._pumpWaiters();
		this._ensureWarm();
	}

	/** 对新会话应用目标 model/effort；空值表示 CLI 默认，不调用 set_config_option */
	async _applyConfig(session, sessionId, current, desired) {
		const configured = { model: String(current && current.model || ''), effort: String(current && current.effort || '') };
		const wantModel = String(desired && desired.model || '');
		const wantEffort = String(desired && desired.effort || '');
		if (configured.model !== wantModel) {
			if (wantModel) {
				const ok = await session.setConfig(sessionId, 'model', wantModel);
				if (ok !== false) configured.model = wantModel;
			} else {
				configured.model = '';
			}
		}
		if (configured.effort !== wantEffort) {
			if (wantEffort) {
				const ok = await session.setConfig(sessionId, 'effort', wantEffort);
				if (ok !== false) configured.effort = wantEffort;
			} else {
				configured.effort = '';
			}
		}
		return configured;
	}

	// ------------------------------------------------------------ 进程回收/缩容

	_discardEntry(entry) {
		if (!entry) return false;
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		const had = this.workers.delete(entry);
		entry.intentionalStop = true;
		entry.dead = true;
		entry.state = 'dead';
		const session = entry.session;
		entry.session = null;
		entry.sessionId = null;
		if (session) {
			try { session.stop(); } catch { /* 忽略 */ }
		}
		return had;
	}

	_dropWorker(entry, reason) {
		if (!this.workers.has(entry)) {
			this._discardEntry(entry);
			return false;
		}
		const pid = entry.session && entry.session.child ? entry.session.child.pid : null;
		this._discardEntry(entry);
		if (entry.state !== 'dead') entry.state = 'dead';
		if (this.log && this.log.info) {
			this.log.info('acp_worker_stopped', {
				workerId: entry.id,
				pid,
				reason,
			});
		}
		if (!this.closed) {
			this._pumpWaiters();
			this._ensureWarm();
		}
		return true;
	}

	/** 更新某个进程的 idle 定时器（仅 idle 状态有效） */
	_armIdleTimer(worker) {
		if (worker.idleTimer) {
			clearTimeout(worker.idleTimer);
			worker.idleTimer = null;
		}
		if (this.closed || worker.state !== 'idle') return;
		worker.idleTimer = setTimeout(() => {
			worker.idleTimer = null;
			this._onIdleExpired(worker);
		}, this._idleTimeoutMs());
		if (worker.idleTimer.unref) worker.idleTimer.unref();
	}

	_onIdleExpired(worker) {
		if (this.closed || !this.workers.has(worker) || worker.state !== 'idle') return;
		const counts = this._countWorkers();
		// 只回收“超出待命目标 m”的空闲进程；待命中必需的 m 个空进程保留并顺延计时
		if (counts.idle > this.warmProcesses) {
			this._dropWorker(worker, 'idle_timeout');
			return;
		}
		worker.lastUsedAt = Date.now();
		this._armIdleTimer(worker);
	}

	/** 进程数超过 n 时，只回收空闲进程（最久未用优先）；忙碌进程永远保留到请求结束 */
	_enforceMax() {
		if (this.workers.size <= this.maxProcesses) return;
		const idle = Array.from(this.workers)
			.filter((w) => w.state === 'idle')
			.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
		for (const w of idle) {
			if (this.workers.size <= this.maxProcesses) break;
			this._dropWorker(w, 'max_processes');
		}
	}

	_countWorkers() {
		const c = { idle: 0, busy: 0, starting: 0, resetting: 0, warmStarting: 0 };
		for (const w of this.workers) {
			if (w.state === 'idle') c.idle += 1;
			else if (w.state === 'busy') c.busy += 1;
			else if (w.state === 'resetting') c.resetting += 1;
			else if (w.state === 'starting') {
				c.starting += 1;
				if (!w.direct) c.warmStarting += 1;
			}
		}
		return c;
	}

	/** 后台补足 m 个待命空进程：不阻塞请求，受 n 上限约束 */
	_ensureWarm() {
		if (!this._started || this.closed) return;
		if (this.maxProcesses <= 0 || this.warmProcesses <= 0) return;
		if (Date.now() < this._spawnBackoffUntil) return;
		const counts = this._countWorkers();
		const target = Math.min(this.warmProcesses, this.maxProcesses);
		// 启动中/复位中的非直连进程很快就会变成待命空进程，一并计入，避免重复拉起
		const soonIdle = counts.idle + counts.warmStarting + counts.resetting;
		let need = Math.min(target - soonIdle, this.maxProcesses - this.workers.size);
		while (need > 0) {
			need -= 1;
			this._spawnWorker(false);
		}
	}

	/** 运行时调整 n / m / t；返回新设置，非法值返回 null */
	configure(next = {}) {
		if (!next || typeof next !== 'object') return null;
		const maxProcesses = toIntInRange(next.maxProcesses !== undefined ? next.maxProcesses : this.maxProcesses, 0, MAX_PROCESSES_LIMIT);
		const warmProcesses = toIntInRange(next.warmProcesses !== undefined ? next.warmProcesses : this.warmProcesses, 0, MAX_PROCESSES_LIMIT);
		const idleTimeoutMinutes = toIntInRange(next.idleTimeoutMinutes !== undefined ? next.idleTimeoutMinutes : this.idleTimeoutMinutes, 1, 10080);
		if (maxProcesses === null || warmProcesses === null || idleTimeoutMinutes === null) return null;
		if (warmProcesses > maxProcesses) return null;

		const idleChanged = idleTimeoutMinutes !== this.idleTimeoutMinutes;
		this.maxProcesses = maxProcesses;
		this.warmProcesses = warmProcesses;
		this.idleTimeoutMinutes = idleTimeoutMinutes;
		if (idleChanged) this._idleTimeoutMsOverride = null;

		if (maxProcesses <= 0) {
			// 关闭进程池：只回收空闲进程，忙碌进程等请求结束后再释放；排队请求退回一次性模式
			for (const w of Array.from(this.workers)) {
				if (w.state === 'idle') this._dropWorker(w, 'pool_disabled');
			}
			this._drainWaitersWithNull();
			return this.settings();
		}

		for (const w of this.workers) {
			if (w.state === 'idle' && idleChanged) this._armIdleTimer(w);
		}
		this._enforceMax();
		this._pumpWaiters();
		this._ensureWarm();
		return this.settings();
	}

	// ------------------------------------------------------------ 请求获取/排队

	_desiredConfig(opts) {
		const modelCfg = (opts && opts.modelCfg) || {};
		return {
			model: String(modelCfg.cliModel || this.defaultModel || '').trim(),
			effort: String(modelCfg.effort || this.defaultEffort || '').trim(),
		};
	}

	_pickIdle(desired) {
		let oldest = null;
		for (const w of this.workers) {
			if (w.dead || w.state !== 'idle' || !w.sessionId) continue;
			if (!w.session || w.session.dead) continue;
			if (desired && w.configured.model === desired.model && w.configured.effort === desired.effort) {
				return w; // 配置正好匹配，直接用可省掉热切往返
			}
			if (!oldest || (w.lastUsedAt || 0) < (oldest.lastUsedAt || 0)) oldest = w;
		}
		return oldest;
	}

	_claimWorker(worker) {
		if (worker.idleTimer) {
			clearTimeout(worker.idleTimer);
			worker.idleTimer = null;
		}
		worker.state = 'busy';
		worker.busySince = Date.now();
		worker.lastUsedAt = Date.now();
	}

	_acquire(opts, signal) {
		if (this.closed) return Promise.reject(poolError('pool_closed', 'ACP 进程池已关闭'));
		if (signal && signal.aborted) return Promise.reject(poolError('client_aborted', '客户端已断开'));
		const desired = this._desiredConfig(opts);

		// 没有排队者时，优先直接拿空闲进程
		if (this.waiters.length === 0) {
			const idle = this._pickIdle(desired);
			if (idle) {
				this._claimWorker(idle);
				this._ensureWarm();
				return Promise.resolve(idle);
			}
			// 无空闲但总进程数 < n：直接为当前请求拉一个新进程（预热阶段就切好模型）
			if (this.workers.size < this.maxProcesses) {
				if (Date.now() >= this._spawnBackoffUntil) {
					return this._spawnWorker(true, desired).then((entry) => {
						if (signal && signal.aborted) {
							if (entry) this._releaseWorker(entry);
							throw poolError('client_aborted', '客户端已断开');
						}
						if (!entry) return null;
						if (!this.workers.has(entry) || entry.dead) return null;
						this._pumpWaiters();
						this._ensureWarm();
						return entry;
					});
				}
				// 正在启动退避中且没有任何已有进程：直接回退一次性模式，不把请求卡在这里
				const counts = this._countWorkers();
				if (counts.idle + counts.busy + counts.resetting + counts.warmStarting + counts.starting === 0) {
					return Promise.resolve(null);
				}
			}
		}

		// 池满（或已有排队）→ FIFO 排队；等待期间可被客户端断开取消
		if (this.waiters.length >= this.maxQueue) {
			return Promise.reject(poolError('queue_full', '服务繁忙，请稍后重试'));
		}
		return new Promise((resolve, reject) => {
			const waiter = {
				desired,
				resolve,
				reject,
				signal: signal || null,
				done: false,
				cleanup: null,
				onAbort: null,
			};
			waiter.cleanup = () => {
				if (signal && waiter.onAbort) signal.removeEventListener('abort', waiter.onAbort);
			};
			if (signal) {
				waiter.onAbort = () => {
					if (waiter.done) return;
					waiter.done = true;
					const i = this.waiters.indexOf(waiter);
					if (i >= 0) this.waiters.splice(i, 1);
					waiter.cleanup();
					reject(poolError('client_aborted', '客户端已断开'));
				};
				if (signal.aborted) {
					waiter.onAbort();
					return;
				}
				signal.addEventListener('abort', waiter.onAbort, { once: true });
			}
			this.waiters.push(waiter);
			this._pumpWaiters();
		});
	}

	_pumpWaiters() {
		if (this.closed) {
			while (this.waiters.length) {
				const w = this.waiters.shift();
				if (w.done) continue;
				w.done = true;
				w.cleanup();
				w.reject(poolError('pool_closed', 'ACP 进程池已关闭'));
			}
			return;
		}
		// 先把已就绪的空闲进程按 FIFO 分给排队请求
		while (this.waiters.length) {
			const waiter = this.waiters[0];
			if (waiter.done) { this.waiters.shift(); continue; }
			const idle = this._pickIdle(waiter.desired);
			if (!idle) break;
			this.waiters.shift();
			waiter.done = true;
			waiter.cleanup();
			this._claimWorker(idle);
			waiter.resolve(idle);
			this._ensureWarm();
		}
		// 有排队请求且还有名额：为它们并行补进程（每个新进程就绪后会再触发 pump 分配）
		if (this.waiters.length && Date.now() >= this._spawnBackoffUntil) {
			const capacity = this.maxProcesses - this.workers.size;
			if (capacity > 0) {
				// 只有非直连的启动中进程会变成待命空进程可服务排队者；直连进程就绪后算忙碌
				const warmSpawning = this._countWorkers().warmStarting;
				const want = Math.min(capacity, Math.max(0, this.waiters.length - warmSpawning));
				for (let i = 0; i < want; i++) this._spawnWorker(false);
			}
		}
	}

	_drainWaitersWithNull() {
		while (this.waiters.length) {
			const w = this.waiters.shift();
			if (w.done) continue;
			w.done = true;
			w.cleanup();
			w.resolve(null);
		}
	}

	// ------------------------------------------------------------ 进程死亡/请求结束复位

	_onWorkerDead(entry) {
		if (!this.workers.has(entry)) return;
		const wasStarting = entry.state === 'starting';
		const pid = entry.session && entry.session.child ? entry.session.child.pid : null;
		entry.dead = true;
		entry.state = 'dead';
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		this.workers.delete(entry);
		entry.session = null;
		entry.sessionId = null;
		if (this.log && this.log.warn) {
			this.log.warn('acp_worker_died', { workerId: entry.id, pid, wasStarting });
		}
		if (!this.closed) {
			if (!wasStarting) this._ensureWarm();
			this._pumpWaiters();
		}
	}

	/** 请求结束（成功/失败/取消）后归还进程：做 /new 复位；池被关闭或超额则释放 */
	_releaseWorker(worker) {
		if (!worker) return;
		if (this.closed || !this.workers.has(worker) || worker.dead || worker.state === 'dead') {
			// 进程已经意外退出（_onWorkerDead 已摘除并补位），或池正在关闭
			if (worker.session) {
				try { worker.session.stop(); } catch { /* 忽略 */ }
			}
			return;
		}
		if (this.maxProcesses <= 0) {
			this._dropWorker(worker, 'pool_disabled');
			return;
		}
		if (worker.broken) {
			this._dropWorker(worker, 'worker_broken');
			return;
		}
		worker.state = 'resetting';
		worker.busySince = 0;
		worker.lastUsedAt = Date.now();
		this._resetWorker(worker);
	}

	async _resetWorker(worker) {
		const session = worker.session;
		try {
			if (!session || session.dead) throw new Error('ACP 进程已退出');
			const sid = await session.newSession();
			if (!sid) throw new Error('ACP session/new 未返回 sessionId');
			if (!this.workers.has(worker) || worker.dead || this.closed) throw new Error('ACP 进程已关闭');
			const desired = worker.preferred || { model: '', effort: '' };
			const configured = await this._applyConfig(session, sid, { model: '', effort: '' }, desired);
			if (!this.workers.has(worker) || worker.dead || this.closed) throw new Error('ACP 进程已关闭');
			worker.sessionId = sid;
			worker.configured = configured;
			worker.lastUsedAt = Date.now();
			worker.state = 'idle';
			this._armIdleTimer(worker);
			if (this.log && this.log.info) {
				this.log.info('acp_worker_ready', {
					workerId: worker.id,
					pid: session.child ? session.child.pid : null,
					busy: false,
					model: worker.configured.model,
					effort: worker.configured.effort,
				});
			}
			this._enforceMax();
			this._pumpWaiters();
			this._ensureWarm();
		} catch (e) {
			if (this.closed || !this.workers.has(worker)) return;
			if (this.log && this.log.warn) {
				this.log.warn('acp_worker_reset_failed', {
					workerId: worker.id,
					message: e && e.message ? e.message : String(e),
				});
			}
			this._dropWorker(worker, 'reset_failed');
		}
	}

	// ------------------------------------------------------------ 执行一次请求

	async _runFallback(opts, signal) {
		if (!this.fallback) {
			const detail = this._lastSpawnError && this._lastSpawnError.message
				? `：${this._lastSpawnError.message}`
				: '';
			return { ok: false, code: 'cli_error', message: 'ACP 常驻进程不可用' + detail, text: '', thinking: '', engine: 'acp' };
		}
		const r = await this.fallback({ ...opts, signal });
		const res = await r.done;
		return { ...res, engine: 'oneshot' };
	}

	async _executeOnWorker(worker, opts, signal, setActiveSessionId) {
		const session = worker.session;
		const desired = this._desiredConfig(opts);
		worker.preferred = { ...desired };

		if (!session || session.dead) {
			return { ok: false, code: 'cli_error', message: 'ACP 进程已退出', text: '', thinking: '', engine: 'acp' };
		}
		let acpSid = worker.sessionId;
		worker.sessionId = null;
		if (!acpSid) {
			return { ok: false, code: 'cli_error', message: 'ACP session/new 未返回 sessionId', text: '', thinking: '', engine: 'acp' };
		}
		setActiveSessionId(acpSid);

		try {
			// 旧会话切不回“空 model/effort”默认值时，直接新建干净会话，语义与旧版每请求 session/new 一致
			const wantModel = desired.model;
			const wantEffort = desired.effort;
			const needFresh = (wantModel === '' && worker.configured.model !== '')
				|| (wantEffort === '' && worker.configured.effort !== '');
			if (needFresh) {
				const freshSid = await session.newSession();
				if (!freshSid) throw new Error('ACP session/new 未返回 sessionId');
				acpSid = freshSid;
				worker.configured = { model: '', effort: '' };
				setActiveSessionId(acpSid);
			}

			worker.configured = await this._applyConfig(session, acpSid, worker.configured, desired);

			let text = '';
			let thinking = '';
			const listener = (params) => {
				const u = params.update || {};
				const c = u.content || {};
				if (u.sessionUpdate === 'agent_message_chunk' && c.type === 'text' && typeof c.text === 'string') {
					text += c.text;
					if (typeof opts.onTextDelta === 'function') opts.onTextDelta(c.text);
				} else if (u.sessionUpdate === 'agent_thought_chunk' && c.type === 'text' && typeof c.text === 'string') {
					thinking += c.text;
					if (typeof opts.onThinkingDelta === 'function') opts.onThinkingDelta(c.text);
				}
			};
			session.updateListeners.add(listener);

			const onAbort = () => {
				try { session.notify('session/cancel', { sessionId: acpSid }); } catch { /* 忽略 */ }
			};
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener('abort', onAbort, { once: true });
			}

			// 不追加任何网关自己的提示词，原样把拼好的对话文本发给 CLI
			const sendPrompt = String(opts.prompt ?? '');

			try {
				const res = await session.request('session/prompt', {
					sessionId: acpSid,
					prompt: [{ type: 'text', text: sendPrompt }],
				}, this.timeoutMs);
				const stopReason = res && res.stopReason;
				if (stopReason === 'cancelled' || signal && signal.aborted) {
					return { ok: false, code: 'aborted', message: '请求已取消', text, thinking, engine: 'acp', acpSessionId: acpSid };
				}
				return { ok: true, text, thinking, engine: 'acp', acpSessionId: acpSid, stopReason: stopReason || null };
			} catch (e) {
				if (signal && signal.aborted) {
					return { ok: false, code: 'aborted', message: '请求已取消', text, thinking, engine: 'acp', acpSessionId: acpSid };
				}
				const timedOut = !!(e && e.code === 'timeout');
				// 超时的进程可能仍卡在上一轮对话里，归还时直接杀掉换新，不复用坏会话
				if (timedOut) worker.broken = true;
				return { ok: false, code: timedOut ? 'timeout' : 'cli_error', message: e.message, text, thinking, engine: 'acp', acpSessionId: acpSid };
			} finally {
				session.updateListeners.delete(listener);
				if (signal) signal.removeEventListener('abort', onAbort);
			}
		} catch (e) {
			const aborted = signal && signal.aborted;
			const timedOut = !aborted && !!(e && e.code === 'timeout');
			if (timedOut) worker.broken = true;
			return {
				ok: false,
				code: aborted ? 'aborted' : (timedOut ? 'timeout' : 'cli_error'),
				message: aborted ? '请求已取消' : (e && e.message ? e.message : String(e)),
				text: '',
				thinking: '',
				engine: 'acp',
				acpSessionId: acpSid,
			};
		}
	}

	/**
	 * 执行一次对话调用，接口与 runDoubao 一致。
	 * @returns {{kill:Function, done:Promise<object>}}
	 */
	run(opts = {}) {
		let cancelled = false;
		let activeSession = null;
		let activeAcpSessionId = null;
		const ac = new AbortController();
		const externalSignal = opts.signal || null;
		const onExternalAbort = () => { ac.abort(); };
		if (externalSignal) {
			if (externalSignal.aborted) ac.abort();
			else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}

		const abortedResult = () => ({
			ok: false, code: 'aborted', message: '请求已取消', text: '', thinking: '', engine: 'acp',
		});

		const done = (async () => {
			try {
				if (cancelled || ac.signal.aborted) return abortedResult();
				if (this.closed) {
					return { ok: false, code: 'cli_error', message: 'ACP 进程池已关闭', text: '', thinking: '', engine: 'acp' };
				}
				if (this.maxProcesses <= 0) {
					return await this._runFallback(opts, ac.signal);
				}
				if (!this._started) this.start();

				let worker;
				try {
					worker = await this._acquire(opts, ac.signal);
				} catch (e) {
					if (cancelled || ac.signal.aborted || (e && e.code === 'client_aborted')) return abortedResult();
					if (e && e.code === 'queue_full') {
						return { ok: false, code: 'queue_full', message: e.message, text: '', thinking: '', engine: 'acp' };
					}
					return {
						ok: false,
						code: 'cli_error',
						message: e && e.message ? e.message : String(e),
						text: '',
						thinking: '',
						engine: 'acp',
					};
				}

				if (!worker) {
					if (cancelled || ac.signal.aborted) return abortedResult();
					return await this._runFallback(opts, ac.signal);
				}

				activeSession = worker.session;
				try {
					if (cancelled || ac.signal.aborted) return abortedResult();
					return await this._executeOnWorker(worker, opts, ac.signal, (sid) => { activeAcpSessionId = sid; });
				} finally {
					activeSession = null;
					activeAcpSessionId = null;
					this._releaseWorker(worker);
				}
			} finally {
				if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
			}
		})();

		return {
			kill() {
				cancelled = true;
				ac.abort();
				if (activeSession && activeAcpSessionId) {
					try { activeSession.notify('session/cancel', { sessionId: activeAcpSessionId }); } catch { /* 忽略 */ }
				}
			},
			done,
		};
	}

	status() {
		const counts = this._countWorkers();
		const processes = Array.from(this.workers)
			.sort((a, b) => a.id - b.id)
			.map((w) => ({
				id: w.id,
				pid: w.session && w.session.child ? w.session.child.pid : null,
				state: w.state,
				model: w.configured ? w.configured.model : '',
				effort: w.configured ? w.configured.effort : '',
				lastUsedAt: w.lastUsedAt || null,
				busyMs: w.state === 'busy' && w.busySince ? Math.max(0, Date.now() - w.busySince) : 0,
			}));
		return {
			maxProcesses: this.maxProcesses,
			warmProcesses: this.warmProcesses,
			idleTimeoutMinutes: this.idleTimeoutMinutes,
			total: this.workers.size,
			idle: counts.idle,
			busy: counts.busy,
			starting: counts.starting,
			resetting: counts.resetting,
			queued: this.waiters.length,
			processes,
		};
	}

	close() {
		this.closed = true;
		this._started = false;
		if (this._retryTimer) {
			clearTimeout(this._retryTimer);
			this._retryTimer = null;
		}
		while (this.waiters.length) {
			const w = this.waiters.shift();
			if (w.done) continue;
			w.done = true;
			w.cleanup();
			w.reject(poolError('pool_closed', 'ACP 进程池已关闭'));
		}
		for (const w of Array.from(this.workers)) {
			w.intentionalStop = true;
			if (w.idleTimer) {
				clearTimeout(w.idleTimer);
				w.idleTimer = null;
			}
			this.workers.delete(w);
			w.state = 'dead';
			const session = w.session;
			w.session = null;
			w.sessionId = null;
			if (session) {
				try { session.stop(); } catch { /* 忽略 */ }
			}
		}
	}
}

module.exports = { AcpPool, AcpSession };