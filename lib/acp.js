'use strict';

/**
 * ACP 常驻进程池：
 * - 一个 Key 最多一个常驻 doubao ACP 进程，全局受 maxResident 限制（默认 1）
 * - model / effort 用 session/set_config_option 热切，不用重启进程
 * - 每次请求 session/new 建独立会话，把客户端全量 messages 拼成一条 prompt 发过去
 * - 空闲按 Key 的 sessionPolicy 释放；超限的 Key 自动退回一次性 -p - 模式
 *
 * 注意：doubao CLI 2.41.1 的上下文是账号级云端会话链，
 * 本池能保证「不冷启动」和「独立会话 ID」，但不能保证账号级历史完全不渗透。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveSpawnSpec } = require('./cli');

const IS_WIN = process.platform === 'win32';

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
	try {
		process.kill(-child.pid, 'SIGTERM');
	} catch {
		try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
	}
	// 进程已正常退出就不再安排 SIGKILL，避免 PID 复用后误杀
	if (child.exitCode !== null || child.signalCode !== null) return;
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

class AcpSession {
	constructor(opts) {
		this.keyId = opts.keyId;
		this.workdir = opts.workdir;
		this.cliBin = opts.cliBin;
		this.permissionMode = opts.permissionMode || 'default';
		this.timeoutMs = Math.max(100, Number(opts.timeoutMs) || 600000);
		this.onIdle = opts.onIdle;
		this.onDead = opts.onDead;
		this.log = opts.log;

		this.child = null;
		this.ready = false;
		this.dead = false;
		this.lastUsedAt = Date.now();
		this.idleTimer = null;
		this.nextId = 1;
		this.pending = new Map();
		this.updateListeners = new Set();
		this.outBuf = '';
		this.queue = Promise.resolve();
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
				reject(new Error(`ACP ${method} 超时`));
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
			clientInfo: { name: 'gw-doubao2api', version: '1.1.0' },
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

	async setConfig(sessionId, configId, value) {
		if (!value) return;
		try {
			await this.request('session/set_config_option', { sessionId, configId, value: String(value) }, 15000);
		} catch (e) {
			if (this.log && this.log.warn) this.log.warn('acp_set_config_failed', { configId, value, message: e.message });
		}
	}

	_die(err) {
		if (this.dead) return;
		this.dead = true;
		this.ready = false;
		for (const p of this.pending.values()) {
			if (p.timer) clearTimeout(p.timer);
			p.reject(err || new Error('ACP 进程已退出'));
		}
		this.pending.clear();
		this.updateListeners.clear();
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = null;
		if (this.onDead) this.onDead(this.keyId, this);
	}

	stop() {
		this._die(new Error('ACP 会话已释放'));
		if (this.child) killProcessTree(this.child);
		this.child = null;
	}

	touch(policy) {
		this.lastUsedAt = Date.now();
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (policy && policy.mode === 'idle') {
			const minutes = Math.max(1, Math.floor(Number(policy.idleMinutes) || 30));
			this.idleTimer = setTimeout(() => {
				if (this.onIdle) this.onIdle(this.keyId);
			}, minutes * 60 * 1000);
			if (this.idleTimer.unref) this.idleTimer.unref();
		}
	}
}

class AcpPool {
	constructor(opts = {}) {
		this.cliBin = opts.cliBin || 'doubao';
		this.workdirRoot = opts.workdirRoot ? path.resolve(opts.workdirRoot) : null;
		this.maxResident = Math.max(0, Math.floor(Number(opts.maxResident) || 0));
		this.timeoutMs = Math.max(100, Number(opts.timeoutMs) || 600000);
		this.permissionMode = ACP_PERMISSION_MAP[opts.permissionMode] || 'default';
		this.defaultModel = opts.defaultModel || '';
		this.defaultEffort = opts.defaultEffort || '';
		this.ignoreHistoryPrompt = opts.ignoreHistoryPrompt !== false;
		this.log = opts.log || null;
		this.sessions = new Map();
		this.starting = new Map();
		this.closed = false;
		this.fallback = opts.fallback || null;
	}

	async _get(keyId, policy) {
		// 进程意外退出的会话及时摘除，避免占着 maxResident 名额
		for (const [kid, sess] of this.sessions) {
			if (sess.dead) this.sessions.delete(kid);
		}
		let s = this.sessions.get(keyId);
		if (s && !s.dead) {
			s.touch(policy);
			return s;
		}
		// 同一 Key 并发启动只拉起一个进程；启动名额也计入 maxResident
		if (this.starting.has(keyId)) return this.starting.get(keyId);
		if (this.sessions.size + this.starting.size >= this.maxResident) return null;

		const p = this._start(keyId, policy);
		this.starting.set(keyId, p);
		try {
			return await p;
		} finally {
			this.starting.delete(keyId);
		}
	}

	async _start(keyId, policy) {
		const workdir = this.workdirRoot
			? path.join(this.workdirRoot, String(keyId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'default')
			: process.cwd();
		const session = new AcpSession({
			keyId,
			workdir,
			cliBin: this.cliBin,
			permissionMode: this.permissionMode,
			timeoutMs: this.timeoutMs,
			log: this.log,
			onIdle: (kid) => this.release(kid),
			onDead: (kid, s) => {
				if (this.sessions.get(kid) === s) this.sessions.delete(kid);
			},
		});
		try {
			await session.start();
			if (session.dead || this.closed) {
				session.stop();
				return null;
			}
			this.sessions.set(keyId, session);
			session.touch(policy);
			if (this.log && this.log.info) this.log.info('acp_session_started', { keyId, workdir });
			return session;
		} catch (e) {
			session.stop();
			if (this.log && this.log.warn) this.log.warn('acp_session_failed', { keyId, message: e.message });
			return null;
		}
	}

	release(keyId) {
		const s = this.sessions.get(keyId);
		if (!s) return false;
		this.sessions.delete(keyId);
		s.stop();
		if (this.log && this.log.info) this.log.info('acp_session_released', { keyId });
		return true;
	}

	status() {
		return {
			maxResident: this.maxResident,
			active: this.sessions.size,
			keys: Array.from(this.sessions.values()).map((s) => ({
				keyId: s.keyId,
				lastUsedAt: s.lastUsedAt,
				pid: s.child ? s.child.pid : null,
			})),
		};
	}

	/** 运行时调整常驻上限：调小时按最久未使用顺序释放多余会话，非法值返回 null */
	setMaxResident(n) {
		const v = typeof n === 'number' ? n : (typeof n === 'string' && n.trim() !== '' ? Number(n) : NaN);
		if (!Number.isInteger(v) || v < 0 || v > 64) return null;
		this.maxResident = v;
		while (this.sessions.size > v) {
			let oldest = null;
			for (const s of this.sessions.values()) {
				if (!oldest || s.lastUsedAt < oldest.lastUsedAt) oldest = s;
			}
			if (!oldest) break;
			this.release(oldest.keyId);
		}
		return this.maxResident;
	}

	/**
	 * 执行一次对话调用，接口与 runDoubao 一致。
	 * @returns {{kill:Function, done:Promise<object>}}
	 */
	run(opts = {}) {
		const { prompt, keyId, modelCfg, signal, sessionPolicy, onTextDelta, onThinkingDelta } = opts;
		let cancelled = false;
		let activeAcpSessionId = null;

		const done = (async () => {
			if (cancelled || signal && signal.aborted) {
				return { ok: false, code: 'aborted', message: '请求已取消', text: '', thinking: '', engine: 'acp' };
			}
			const session = await this._get(keyId, sessionPolicy);
			if (!session) {
				if (!this.fallback) {
					return { ok: false, code: 'spawn_failed', message: 'ACP 常驻进程不可用', text: '', thinking: '', engine: 'acp' };
				}
				const r = this.fallback(opts);
				const res = await r.done;
				return { ...res, engine: 'oneshot' };
			}

			// 同一进程串行化 prompt，避免 ACP 协议交叉
			const job = session.queue.then(async () => {
				try {
					if (cancelled || signal && signal.aborted) {
						return { ok: false, code: 'aborted', message: '请求已取消', text: '', thinking: '', engine: 'acp' };
					}
					const acpSid = await session.newSession();
					if (!acpSid) throw new Error('ACP session/new 未返回 sessionId');
					activeAcpSessionId = acpSid;
					await session.setConfig(acpSid, 'model', (modelCfg && modelCfg.cliModel) || this.defaultModel || '');
					await session.setConfig(acpSid, 'effort', (modelCfg && modelCfg.effort) || this.defaultEffort || '');

					let text = '';
					let thinking = '';
					const listener = (params) => {
						const u = params.update || {};
						const c = u.content || {};
						if (u.sessionUpdate === 'agent_message_chunk' && c.type === 'text' && typeof c.text === 'string') {
							text += c.text;
							if (typeof onTextDelta === 'function') onTextDelta(c.text);
						} else if (u.sessionUpdate === 'agent_thought_chunk' && c.type === 'text' && typeof c.text === 'string') {
							thinking += c.text;
							if (typeof onThinkingDelta === 'function') onThinkingDelta(c.text);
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

					const sendPrompt = this.ignoreHistoryPrompt
						? '【本轮是独立对话：只依据下方提供的完整对话内容作答，不要参考本账号其他会话或历史记忆。】\n\n' + String(prompt)
						: String(prompt);

					try {
						const res = await session.request('session/prompt', {
							sessionId: acpSid,
							prompt: [{ type: 'text', text: sendPrompt }],
						}, this.timeoutMs);
						session.touch(sessionPolicy);
						const stopReason = res && res.stopReason;
						if (stopReason === 'cancelled' || cancelled || signal && signal.aborted) {
							return { ok: false, code: 'aborted', message: '请求已取消', text, thinking, engine: 'acp', acpSessionId: acpSid };
						}
						return { ok: true, text, thinking, engine: 'acp', acpSessionId: acpSid, stopReason: stopReason || null };
					} catch (e) {
						if (cancelled || signal && signal.aborted) {
							return { ok: false, code: 'aborted', message: '请求已取消', text, thinking, engine: 'acp', acpSessionId: acpSid };
						}
						return { ok: false, code: 'cli_error', message: e.message, text, thinking, engine: 'acp', acpSessionId: acpSid };
					} finally {
						session.updateListeners.delete(listener);
						if (signal) signal.removeEventListener('abort', onAbort);
					}
				} catch (e) {
					// session/new、set_config_option 等失败必须转成结果，
					// 不能让 done reject，否则 HTTP 层 500 且不记调用统计
					const aborted = cancelled || signal && signal.aborted;
					return {
						ok: false,
						code: aborted ? 'aborted' : 'cli_error',
						message: aborted ? '请求已取消' : (e && e.message ? e.message : String(e)),
						text: '',
						thinking: '',
						engine: 'acp',
						acpSessionId: activeAcpSessionId,
					};
				}
			});
			// 队列里的任务失败不能污染后续任务
			session.queue = job.then(() => {}, () => {});
			return await job;
		})();

		return {
			kill() {
				cancelled = true;
				if (activeAcpSessionId) {
					try {
						const s = this.sessions.get(keyId);
						if (s) s.notify('session/cancel', { sessionId: activeAcpSessionId });
					} catch { /* 忽略 */ }
				}
			},
			done,
		};
	}

	close() {
		this.closed = true;
		for (const keyId of Array.from(this.sessions.keys())) this.release(keyId);
	}
}

module.exports = { AcpPool, AcpSession };
