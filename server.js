#!/usr/bin/env node
'use strict';

/**
 * gw-doubao2api — 把 doubao CLI 封装成 OpenAI 兼容 API 的网关。
 *
 * 路由：
 *   GET  /healthz
 *   GET  /v1/models
 *   POST /v1/chat/completions   （stream: true/false，支持 tools → tool_calls）
 *   GET  <dashboard.path>            控制台静态页
 *   POST <dashboard.path>/api/login  管理密码登录
 *   GET/POST/PATCH/DELETE <dashboard.path>/api/...  管理 API（需管理令牌）
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { loadConfig, normalizePoolSettings, POOL_SETTINGS_DEFAULTS } = require('./lib/config');
const { createLogger } = require('./lib/logger');
const { extractToken } = require('./lib/auth');
const { runDoubao, killAll } = require('./lib/cli');
const { AcpPool } = require('./lib/acp');
const { KeyStore } = require('./lib/keystore');
const { SessionStore } = require('./lib/store');
const { buildPrompt } = require('./lib/prompt');
const { parseAssistantOutput, ToolCallStreamFilter } = require('./lib/toolcalls');
const { estimateUsage } = require('./lib/usage');
const { Limiter } = require('./lib/limits');
const { Metrics } = require('./lib/metrics');
const {
	MODEL_MODES,
	DEFAULT_MODEL_SETTINGS,
	fetchCliModels,
	ModelCatalog,
	killAllModelFetches,
	normalizeModelSettings,
	buildPublicModelIds,
	matchCatalogModel,
} = require('./lib/models');

let VERSION = '0.0.0';
try {
	VERSION = require('./package.json').version;
} catch {
	// ignore
}

function httpError(status, code, message) {
	const e = new Error(message);
	e.httpStatus = status;
	e.code = code;
	return e;
}

/** 读取并解析 JSON 请求体，超过 maxBytes 直接 413 */
function readJsonBody(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const declared = Number(req.headers['content-length'] || 0);
		if (declared && declared > maxBytes) {
			reject(httpError(413, 'request_too_large', `请求体超过上限（${maxBytes} 字节）`));
			req.resume();
			return;
		}

		let size = 0;
		let done = false;
		const chunks = [];

		req.on('data', (c) => {
			if (done) return;
			size += c.length;
			if (size > maxBytes) {
				done = true;
				reject(httpError(413, 'request_too_large', `请求体超过上限（${maxBytes} 字节）`));
				req.resume();
				return;
			}
			chunks.push(c);
		});

		req.on('end', () => {
			if (done) return;
			done = true;
			const text = Buffer.concat(chunks).toString('utf8');
			if (!text.trim()) {
				reject(httpError(400, 'invalid_json', '请求体为空'));
				return;
			}
			try {
				resolve(JSON.parse(text));
			} catch {
				reject(httpError(400, 'invalid_json', '请求体不是合法 JSON'));
			}
		});

		req.on('error', (e) => {
			if (done) return;
			done = true;
			if (e && (e.code === 'ECONNRESET' || e.message === 'aborted' || req.destroyed)) {
				const err = new Error('客户端已断开');
				err.code = 'client_aborted';
				return reject(err);
			}
			reject(e);
		});

		// 客户端没发完请求体就断开：必须在这里兜住，否则 Promise 悬挂或变成未处理异常
		req.on('close', () => {
			if (done) return;
			done = true;
			const err = new Error('客户端已断开');
			err.code = 'client_aborted';
			reject(err);
		});
	});
}

function clientIp(req) {
	const h = req && req.headers ? req.headers : {};
	const xff = h['x-forwarded-for'];
	if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64);
	return String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '').slice(0, 64);
}

function constantEqual(a, b) {
	const x = Buffer.from(String(a || ''), 'utf8');
	const y = Buffer.from(String(b || ''), 'utf8');
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * 创建应用（不监听端口，便于测试直接 listen(0)）。
 */
function createApp(config, opts = {}) {
	const cfg = config;
	const log = opts.log || createLogger(cfg.logLevel);
	const limiter = new Limiter(cfg.cli.maxConcurrent, cfg.cli.maxQueue);
	const modelMap = new Map(cfg.models.map((m) => [m.id, m]));
	const startedAt = Math.floor(Date.now() / 1000);
	const dash = cfg.dashboard;
	const metrics = new Metrics({ maxRecent: dash.recentSize });

	const keyStore = opts.keyStore || new KeyStore({
		file: cfg.stateFile,
		seedKeys: cfg.apiKeys,
		maxCalls: cfg.maxCallRecords,
	});
	const sessionStore = opts.sessionStore || new SessionStore({ dir: cfg.sessionsDir });
	const savedSettings = typeof keyStore.getSettings === 'function' ? keyStore.getSettings() : {};
	const initialPool = normalizePoolSettings(savedSettings.pool, {
		maxProcesses: cfg.maxProcesses,
		warmProcesses: cfg.warmProcesses,
		idleTimeoutMinutes: cfg.idleTimeoutMinutes,
	}) || {
		maxProcesses: cfg.maxProcesses,
		warmProcesses: cfg.warmProcesses,
		idleTimeoutMinutes: cfg.idleTimeoutMinutes,
	};
	const acpPool = opts.acpPool || new AcpPool({
		cliBin: cfg.cli.bin,
		workdirRoot: cfg.cli.workdir,
		maxProcesses: initialPool.maxProcesses,
		warmProcesses: initialPool.warmProcesses,
		idleTimeoutMinutes: initialPool.idleTimeoutMinutes,
		maxQueue: cfg.cli.maxQueue,
		defaultModel: cfg.cli.model || '',
		defaultEffort: cfg.cli.effort || '',
		permissionMode: cfg.cli.permissionMode,
		timeoutMs: cfg.cli.timeoutMs,
		log,
		fallback: (o) => runDoubao(o),
	});

	/** 热进程池启用时，并发上限跟随最大进程数 n；n=0（关闭进程池）时回退 cli.maxConcurrent */
	function syncLimiterCapacity() {
		const maxProcesses = Number(acpPool && acpPool.maxProcesses) || 0;
		const cap = maxProcesses > 0 ? maxProcesses : cfg.cli.maxConcurrent;
		if (typeof limiter.setMaxConcurrent === 'function') limiter.setMaxConcurrent(cap);
		else limiter.maxConcurrent = Math.max(1, cap);
	}
	function getPoolSettings() {
		return {
			maxProcesses: acpPool.maxProcesses,
			warmProcesses: acpPool.warmProcesses,
			idleTimeoutMinutes: acpPool.idleTimeoutMinutes,
		};
	}
	syncLimiterCapacity();
	if (typeof acpPool.start === 'function') acpPool.start();

	const adminTokens = new Set();
	const modelCatalog = opts.modelCatalog || new ModelCatalog({
		fetcher: opts.modelFetcher || (() => fetchCliModels({
			bin: cfg.cli.bin,
			cwd: cfg.cli.workdir,
			timeoutMs: 15000,
		})),
		ttlMs: cfg.modelCacheTtlMs || 60000,
	});

	function getModelSettings() {
		const s = typeof keyStore.getSettings === 'function' ? keyStore.getSettings().models : null;
		return normalizeModelSettings(s, DEFAULT_MODEL_SETTINGS, { strict: false }) || DEFAULT_MODEL_SETTINGS;
	}

	/** 对外 /v1/models 暴露的模型 id 列表：静态配置项 + 按控制台设置勾选的实时模型（以稳定名称作为对外 id） */
	async function listPublicModelIds() {
		const ms = getModelSettings();
		if (ms.mode === 'static') return cfg.models.map((m) => m.id);
		const r = await modelCatalog.list();
		return buildPublicModelIds(cfg.models, ms, r.models);
	}

	/**
	 * 聊天请求的 model 解析：
	 * 1. 命中配置文件 models[].id → 用配置的 cliModel / effort；
	 * 2. 非 static 模式下按实时目录匹配（真实 ID、精确名称、唯一连字符别名）→ 转成当前真实 cliModel.id，
	 *    这样客户端传稳定名称（如 DeepSeek V4.1 Flash）时，CLI 升级改 ID 也能自动跟随；effort 留空用模型默认强度。
	 */
	async function resolveModelConfig(requested) {
		const req = String(requested || '').trim();
		if (!req) return cfg.models[0] || null;
		const staticHit = modelMap.get(req);
		if (staticHit) return staticHit;
		const ms = getModelSettings();
		if (ms.mode === 'static') return null;
		const r = await modelCatalog.list();
		const hit = matchCatalogModel(r.models, req);
		if (!hit) return null;
		return { id: hit.name, name: hit.name, cliModel: hit.id, effort: '' };
	}

	let dashboardHtml = '';
	if (dash.enabled) {
		try {
			dashboardHtml = fs.readFileSync(path.join(__dirname, 'lib', 'dashboard.html'), 'utf8');
		} catch (e) {
			log.warn('dashboard_html_missing', { message: e && e.message ? e.message : String(e) });
		}
	}

	function sendJson(res, status, payload) {
		if (res.writableEnded || res.destroyed) return;
		const body = JSON.stringify(payload);
		res.statusCode = status;
		if (!res.headersSent) {
			res.setHeader('Content-Type', 'application/json; charset=utf-8');
			res.setHeader('Content-Length', Buffer.byteLength(body));
		}
		res.end(body);
	}

	function sendHtml(res, status, html) {
		if (res.writableEnded || res.destroyed) return;
		res.statusCode = status;
		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		res.setHeader('Cache-Control', 'no-store');
		res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'");
		res.setHeader('X-Frame-Options', 'DENY');
		res.setHeader('Referrer-Policy', 'no-referrer');
		res.setHeader('Content-Length', Buffer.byteLength(html));
		res.end(html);
	}

	function sendError(res, status, code, message, type) {
		sendJson(res, status, {
			error: { message: String(message), type: type || 'invalid_request_error', code },
		});
	}

	function authorize(req, res) {
		const key = keyStore.authenticate(extractToken(req));
		if (key) return key;
		metrics.recordAuthFailure();
		res.setHeader('WWW-Authenticate', 'Bearer');
		sendError(res, 401, 'invalid_api_key', 'API Key 无效或缺失（请使用 Authorization: Bearer <key>）');
		return null;
	}

	function adminAuthorized(req) {
		if (!cfg.adminPassword) return false;
		const token = req.headers['x-admin-token'];
		return typeof token === 'string' && token.length >= 16 && adminTokens.has(token);
	}

	function requireAdmin(req, res) {
		if (adminAuthorized(req)) return true;
		sendError(res, 401, 'admin_auth_required', '请先使用管理密码登录控制台', 'invalid_request_error');
		return false;
	}

	function makeCallEntry(key, id, model, stream, ip, requestBytes) {
		return {
			ts: Date.now(),
			callId: id,
			keyId: key ? key.id : null,
			keyName: key ? key.name : null,
			ip,
			model: model ? model.id : null,
			stream,
			ok: false,
			status: 0,
			error: null,
			finish: null,
			toolCalls: 0,
			promptTokens: 0,
			completionTokens: 0,
			durationMs: 0,
			queueMs: 0,
			ttftMs: null,
			requestBytes: requestBytes || 0,
			responseBytes: 0,
			engine: null,
			acpSessionId: null,
			cliExitCode: null,
		};
	}

	function finalizeCall(entry, key, extra) {
		Object.assign(entry, extra || {});
		entry.durationMs = Math.max(0, Math.round(Date.now() - entry.ts));
		if (key) keyStore.recordUsage(key.id, entry);
		keyStore.addCall(entry);
		metrics.record({
			id: entry.callId,
			model: entry.model,
			stream: entry.stream,
			ok: entry.ok,
			status: entry.status,
			error: entry.error,
			finish: entry.finish,
			toolCalls: entry.toolCalls,
			promptTokens: entry.promptTokens,
			completionTokens: entry.completionTokens,
			durationMs: entry.durationMs,
			queueMs: entry.queueMs,
		});
	}

	async function handleChat(req, res, startedMs, key) {
		const entry = makeCallEntry(key, null, null, false, clientIp(req), Number(req.headers['content-length'] || 0));
		const id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
		entry.callId = id;

		let body;
		try {
			body = await readJsonBody(req, cfg.limits.maxBodyBytes);
		} catch (e) {
			if (e && e.code === 'client_aborted') {
				finalizeCall(entry, key, { ok: false, status: 0, error: 'client_aborted' });
				return;
			}
			if (e && e.httpStatus) {
				finalizeCall(entry, key, { ok: false, status: e.httpStatus, error: e.code || 'invalid_request' });
				return sendError(res, e.httpStatus, e.code || 'invalid_request', e.message);
			}
			throw e;
		}

		let model;
		let built;
		try {
			if (!body || typeof body !== 'object' || Array.isArray(body)) {
				throw httpError(400, 'invalid_request', '请求体必须是 JSON 对象');
			}
			if (!Array.isArray(body.messages) || body.messages.length === 0) {
				throw httpError(400, 'invalid_messages', 'messages 必须是非空数组');
			}
			if (body.tools !== undefined && body.tools !== null && !Array.isArray(body.tools)) {
				throw httpError(400, 'invalid_tools', 'tools 必须是数组');
			}
			if (Array.isArray(body.tools) && body.tools.length > 256) {
				throw httpError(400, 'invalid_tools', 'tools 数量过多（上限 256）');
			}
			const requested = typeof body.model === 'string' ? body.model.trim() : '';
			model = await resolveModelConfig(requested);
			if (!model) throw httpError(404, 'model_not_found', `模型不存在：${requested}`);
			built = buildPrompt(body, { maxPromptChars: cfg.limits.maxPromptChars });
		} catch (e) {
			if (e && e.httpStatus) {
				finalizeCall(entry, key, {
					model: model ? model.id : null,
					stream: body && body.stream === true,
					ok: false,
					status: e.httpStatus,
					error: e.code || 'invalid_request',
				});
				return sendError(res, e.httpStatus, e.code || 'invalid_request', e.message);
			}
			throw e;
		}

		const stream = body.stream === true;
		const hasTools = built.toolNames.length > 0;
		const created = Math.floor(Date.now() / 1000);
		const includeUsage = !!(body.stream_options && body.stream_options.include_usage === true);
		entry.model = model.id;
		entry.stream = stream;

		const ac = new AbortController();
		let finished = false;
		res.on('close', () => {
			if (!finished && !res.writableEnded) ac.abort();
		});

		let release = null;
		const queueStart = Date.now();
		try {
			release = await limiter.acquire(ac.signal);
		} catch (e) {
			if (e && e.code === 'queue_full') {
				finalizeCall(entry, key, { ok: false, status: 429, error: 'queue_full' });
				return sendError(res, 429, 'queue_full', '服务繁忙，请稍后重试', 'rate_limit_error');
			}
			if (e && e.code === 'client_aborted') {
				finalizeCall(entry, key, { ok: false, status: 0, error: 'client_aborted' });
				return;
			}
			throw e;
		}
		entry.queueMs = Date.now() - queueStart;
		if (ac.signal.aborted || res.destroyed) {
			finalizeCall(entry, key, { ok: false, status: 0, error: 'client_aborted' });
			release();
			return;
		}

		try {
			const runOpts = {
				prompt: built.prompt,
				cliCfg: cfg.cli,
				modelCfg: model,
				signal: ac.signal,
			};

			let responseBytes = 0;
			let firstTokenAt = null;

			if (stream) {
				res.writeHead(200, {
					'Content-Type': 'text/event-stream; charset=utf-8',
					'Cache-Control': 'no-cache, no-transform',
					'Connection': 'keep-alive',
					'X-Accel-Buffering': 'no',
				});
				if (typeof res.flushHeaders === 'function') res.flushHeaders();

				const writeSSE = (obj) => {
					if (!res.destroyed) {
						const s = 'data: ' + JSON.stringify(obj) + '\n\n';
						responseBytes += Buffer.byteLength(s);
						res.write(s);
					}
				};
				const chunk = (delta, finishReason) => ({
					id,
					object: 'chat.completion.chunk',
					created,
					model: model.id,
					choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason === undefined ? null : finishReason }],
				});

				writeSSE(chunk({ role: 'assistant', content: '' }));

				const filter = new ToolCallStreamFilter(hasTools);
				let toolCallIndex = 0;

				const emitEvents = (events) => {
					for (const ev of events) {
						if (ev.type === 'text') {
							if (firstTokenAt === null && ev.text) firstTokenAt = Date.now();
							writeSSE(chunk({ content: ev.text }));
						} else if (ev.type === 'tool_call') {
							if (firstTokenAt === null) firstTokenAt = Date.now();
							const c = ev.call;
							writeSSE(chunk({
								tool_calls: [{
									index: toolCallIndex,
									id: c.id,
									type: 'function',
									function: { name: c.function.name, arguments: c.function.arguments },
								}],
							}));
							toolCallIndex += 1;
						}
					}
				};

				const run = acpPool.run({
					...runOpts,
					onTextDelta: (d) => {
						if (firstTokenAt === null && d) firstTokenAt = Date.now();
						emitEvents(filter.feed(d));
					},
					onThinkingDelta: (d) => {
						if (firstTokenAt === null && d) firstTokenAt = Date.now();
						writeSSE(chunk({ reasoning_content: d }));
					},
				});

				const result = await run.done.catch((e) => ({
					ok: false,
					code: 'cli_error',
					message: e && e.message ? e.message : String(e),
					text: '',
					thinking: '',
					engine: 'acp',
				}));
				emitEvents(filter.finish());

				entry.ttftMs = firstTokenAt ? Math.max(0, firstTokenAt - entry.ts - entry.queueMs) : null;
				entry.engine = result.engine || null;
				entry.acpSessionId = result.acpSessionId || null;

				if (!result.ok) {
					if (result.code === 'aborted') {
						finalizeCall(entry, key, { ok: false, status: 0, error: 'aborted', responseBytes });
						finished = true;
						return;
					}
					if (!res.destroyed) {
						responseBytes += Buffer.byteLength('data: ' + JSON.stringify({ error: { message: result.message, type: 'server_error', code: result.code } }) + '\n\n');
						writeSSE({ error: { message: result.message, type: 'server_error', code: result.code } });
						responseBytes += Buffer.byteLength('data: [DONE]\n\n');
						res.write('data: [DONE]\n\n');
					}
					finalizeCall(entry, key, {
						ok: false, status: 200, error: result.code || 'cli_error', finish: 'error', responseBytes,
					});
					log.warn('chat_failed', { id, keyId: key.id, model: model.id, stream: true, code: result.code, message: result.message });
					finished = true;
					if (!res.writableEnded) res.end();
					return;
				}

				const finishReason = toolCallIndex > 0 ? 'tool_calls' : 'stop';
				const usage = estimateUsage(built.prompt, result.text + (result.thinking || ''));
				writeSSE(chunk({}, finishReason));
				if (includeUsage) {
					writeSSE({ id, object: 'chat.completion.chunk', created, model: model.id, choices: [], usage });
				}
				responseBytes += Buffer.byteLength('data: [DONE]\n\n');
				res.write('data: [DONE]\n\n');
				finished = true;
				res.end();
				finalizeCall(entry, key, {
					ok: true, status: 200, finish: finishReason, toolCalls: toolCallIndex,
					promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, responseBytes,
				});
				sessionStore.save({
					keyId: key.id, callId: id, prompt: built.prompt,
					response: result.text, thinking: result.thinking,
					meta: { model: model.id, stream: true, engine: entry.engine, finish: finishReason },
				});
				log.info('chat', { id, keyId: key.id, model: model.id, stream: true, engine: entry.engine, ttftMs: entry.ttftMs });
			} else {
				const run = acpPool.run(runOpts);
				const result = await run.done.catch((e) => ({
					ok: false,
					code: 'cli_error',
					message: e && e.message ? e.message : String(e),
					text: '',
					thinking: '',
					engine: 'acp',
				}));
				entry.engine = result.engine || null;
				entry.acpSessionId = result.acpSessionId || null;
				firstTokenAt = Date.now();
				entry.ttftMs = Math.max(0, firstTokenAt - entry.ts - entry.queueMs);

				if (result.code === 'aborted') {
					finalizeCall(entry, key, { ok: false, status: 0, error: 'aborted' });
					finished = true;
					return;
				}
				if (!result.ok) {
					let status = result.code === 'timeout' ? 504 : 502;
					if (result.code === 'queue_full') status = 429;
					finalizeCall(entry, key, {
						ok: false, status, error: result.code || 'cli_error', finish: 'error',
					});
					log.warn('chat_failed', { id, keyId: key.id, model: model.id, stream: false, code: result.code, message: result.message });
					finished = true;
					const errType = result.code === 'queue_full' ? 'rate_limit_error' : 'server_error';
					return sendError(res, status, result.code || 'cli_error', result.message, errType);
				}

				const parsed = parseAssistantOutput(result.text, { hasTools });
				const usage = estimateUsage(built.prompt, result.text + (result.thinking || ''));
				const message = { role: 'assistant', content: parsed.content };
				if (result.thinking) message.reasoning_content = result.thinking;
				if (parsed.toolCalls.length > 0) message.tool_calls = parsed.toolCalls;

				const payload = {
					id,
					object: 'chat.completion',
					created,
					model: model.id,
					choices: [{ index: 0, message, finish_reason: parsed.toolCalls.length > 0 ? 'tool_calls' : 'stop' }],
					usage,
				};
				const bodyStr = JSON.stringify(payload);
				responseBytes = Buffer.byteLength(bodyStr);
				sendJson(res, 200, payload);
				finished = true;
				finalizeCall(entry, key, {
					ok: true, status: 200, finish: payload.choices[0].finish_reason,
					toolCalls: parsed.toolCalls.length, promptTokens: usage.prompt_tokens,
					completionTokens: usage.completion_tokens, responseBytes,
				});
				sessionStore.save({
					keyId: key.id, callId: id, prompt: built.prompt,
					response: result.text, thinking: result.thinking,
					meta: { model: model.id, stream: false, engine: entry.engine, finish: payload.choices[0].finish_reason },
				});
				log.info('chat', { id, keyId: key.id, model: model.id, stream: false, engine: entry.engine, ttftMs: entry.ttftMs });
			}
		} finally {
			finished = true;
			if (release) release();
		}
	}

	// ---- 管理 API ----

	async function handleAdminApi(req, res, pathname, url) {
		const base = dash.path + '/api';
		const rest = pathname.slice(base.length); // '/login', '/keys', '/keys/k_xxx/reset' ...

		if (rest === '/login' && req.method === 'POST') {
			if (!cfg.adminPassword) return sendError(res, 403, 'admin_disabled', '未配置管理密码', 'invalid_request_error');
			let body;
			try {
				body = await readJsonBody(req, 16384);
			} catch (e) {
				return sendError(res, e.httpStatus || 400, e.code || 'invalid_json', e.message);
			}
			if (!constantEqual(body && body.password, cfg.adminPassword)) {
				return sendError(res, 401, 'invalid_admin_password', '管理密码错误');
			}
			const token = crypto.randomBytes(24).toString('hex');
			adminTokens.add(token);
			return sendJson(res, 200, { token });
		}

		if (!requireAdmin(req, res)) return;
		res.setHeader('Cache-Control', 'no-store');

		if (rest === '/logout' && req.method === 'POST') {
			adminTokens.delete(String(req.headers['x-admin-token'] || ''));
			return sendJson(res, 200, { ok: true });
		}

		if (rest === '/stats') {
			if (req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', '只支持 GET');
			return sendJson(res, 200, metrics.snapshot(statsExtra()));
		}

		if (rest === '/settings') {
			if (req.method === 'GET') {
				return sendJson(res, 200, {
					settings: { pool: getPoolSettings() },
					pool: acpPool.status(),
				});
			}
			if (req.method === 'PATCH' || req.method === 'POST') {
				let body;
				try { body = await readJsonBody(req, 4096); }
				catch (e) { return sendError(res, e.httpStatus || 400, e.code || 'invalid_json', e.message); }
				if (!body || typeof body !== 'object' || Array.isArray(body)) {
					return sendError(res, 400, 'invalid_settings', '请求体必须是 JSON 对象');
				}
				const patch = body.pool !== undefined ? body.pool : body;
				if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) {
					return sendError(res, 400, 'invalid_settings', 'pool 必须是 JSON 对象');
				}
				const current = getPoolSettings();
				const src = patch || {};
				const nextRaw = {
					maxProcesses: src.maxProcesses !== undefined ? src.maxProcesses : current.maxProcesses,
					warmProcesses: src.warmProcesses !== undefined ? src.warmProcesses : current.warmProcesses,
					idleTimeoutMinutes: src.idleTimeoutMinutes !== undefined ? src.idleTimeoutMinutes : current.idleTimeoutMinutes,
				};
				const next = normalizePoolSettings(nextRaw, current);
				if (!next) {
					return sendError(res, 400, 'invalid_settings', '进程池设置非法：maxProcesses 0–64，warmProcesses 0–maxProcesses，idleTimeoutMinutes 1–10080');
				}
				try {
					const saved = keyStore.setSettings({ pool: next });
					if (!saved) return sendError(res, 400, 'invalid_settings', '设置保存失败');
				} catch (e) {
					return sendError(res, 500, 'settings_save_failed', `设置保存失败：${e.message}`);
				}
				const applied = typeof acpPool.configure === 'function' ? acpPool.configure(next) : next;
				if (!applied) return sendError(res, 400, 'invalid_settings', '进程池设置应用失败');
				syncLimiterCapacity();
				return sendJson(res, 200, {
					settings: { pool: getPoolSettings() },
					pool: acpPool.status(),
				});
			}
			return sendError(res, 405, 'method_not_allowed', '只支持 GET / PATCH');
		}

		if (rest === '/models' || rest === '/models/refresh') {
			const wantRefresh = rest === '/models/refresh' || url.searchParams.get('refresh') === '1';
			const sendState = async () => {
				const r = await modelCatalog.list({ force: wantRefresh });
				const publicIds = await listPublicModelIds();
				return sendJson(res, 200, {
					settings: getModelSettings(),
					modes: MODEL_MODES,
					available: r.models,
					updatedAt: r.updatedAt,
					stale: r.stale,
					error: r.error,
					publicModels: publicIds,
				});
			};
			if (req.method === 'GET') return await sendState();
			if (rest === '/models/refresh' && req.method === 'POST') return await sendState();
			if (rest === '/models' && (req.method === 'PATCH' || req.method === 'POST')) {
				let body;
				try { body = await readJsonBody(req, 32768); }
				catch (e) { return sendError(res, e.httpStatus || 400, e.code || 'invalid_json', e.message); }
				if (!body || typeof body !== 'object' || Array.isArray(body)) {
					return sendError(res, 400, 'invalid_settings', '请求体必须是 JSON 对象');
				}
				const patch = {};
				if (body.mode !== undefined) patch.mode = body.mode;
				if (body.exposed !== undefined) patch.exposed = body.exposed;
				const next = normalizeModelSettings(patch, getModelSettings(), { strict: true });
				if (!next) return sendError(res, 400, 'invalid_model_settings', 'mode 必须是 selected / all / static，exposed 必须是非空字符串数组');
				try {
					const saved = keyStore.setSettings({ models: next });
					if (!saved) return sendError(res, 500, 'settings_save_failed', '设置保存失败');
				} catch (e) {
					return sendError(res, 500, 'settings_save_failed', `设置保存失败：${e.message}`);
				}
				return await sendState();
			}
			return sendError(res, 405, 'method_not_allowed', '只支持 GET / PATCH（刷新用 POST /models/refresh）');
		}

		if (rest === '/overview' && req.method === 'GET') {
			return sendJson(res, 200, {
				time: Date.now(),
				startedAt: startedAtMs,
				uptimeMs: Date.now() - startedAtMs,
				service: statsExtra().service,
				runtime: statsExtra().runtime,
				metrics: metrics.snapshot(),
				keys: keyStore.list(),
				calls: keyStore.listCalls({ limit: 20 }).items,
				pool: acpPool.status(),
				limits: {
					cliAccountScope: true,
					note: '所有 Key 共用同一个豆包账号，账号的对话历史可能互相影响（这是豆包 CLI 的限制）。建议一个 Key 固定只在一个地方使用。',
				},
			});
		}

		if (rest === '/keys' && req.method === 'GET') {
			return sendJson(res, 200, { keys: keyStore.list(), pool: acpPool.status() });
		}

		if (rest === '/keys' && req.method === 'POST') {
			let body;
			try { body = await readJsonBody(req, 32768); }
			catch (e) { return sendError(res, e.httpStatus || 400, e.code || 'invalid_json', e.message); }
			const created = keyStore.create({ name: body && body.name });
			return sendJson(res, 201, created);
		}

		let m = rest.match(/^\/keys\/([A-Za-z0-9_-]+)\/reset$/);
		if (m && req.method === 'POST') {
			const r = keyStore.reset(m[1]);
			if (!r) return sendError(res, 404, 'key_not_found', 'Key 不存在');
			return sendJson(res, 200, r);
		}

		m = rest.match(/^\/keys\/([A-Za-z0-9_-]+)$/);
		if (m) {
			if (req.method === 'PATCH') {
				let body;
				try { body = await readJsonBody(req, 32768); }
				catch (e) { return sendError(res, e.httpStatus || 400, e.code || 'invalid_json', e.message); }
				const cur = keyStore.get(m[1]);
				if (!cur) return sendError(res, 404, 'key_not_found', 'Key 不存在');
				const updated = keyStore.update(m[1], body || {});
				if (!updated) return sendError(res, 404, 'key_not_found', 'Key 不存在');
				return sendJson(res, 200, { record: updated });
			}
			if (req.method === 'DELETE') {
				if (keyStore.list().length <= 1) return sendError(res, 400, 'last_key', '至少保留一个 Key');
				if (!keyStore.remove(m[1])) return sendError(res, 404, 'key_not_found', 'Key 不存在');
				return sendJson(res, 200, { ok: true });
			}
		}

		if (rest === '/calls' && req.method === 'GET') {
			const q = {
				keyId: url.searchParams.get('keyId') || '',
				limit: url.searchParams.get('limit') || 50,
				offset: url.searchParams.get('offset') || 0,
				status: url.searchParams.get('status') || '',
				model: url.searchParams.get('model') || '',
			};
			return sendJson(res, 200, keyStore.listCalls(q));
		}

		m = rest.match(/^\/sessions\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/);
		if (m && req.method === 'GET') {
			const s = sessionStore.get(m[1], m[2]);
			if (!s) return sendError(res, 404, 'session_not_found', '会话正文不存在（可能已超出保留上限）');
			return sendJson(res, 200, s);
		}

		return sendError(res, 404, 'not_found', '接口不存在');
	}

	const startedAtMs = startedAt * 1000;

	function statsExtra() {
		return {
			service: {
				name: 'gw-doubao2api',
				version: VERSION,
				host: cfg.host,
				port: cfg.port,
				models: cfg.models.map((m) => m.id),
				cli: {
					bin: cfg.cli.bin,
					model: cfg.cli.model || null,
					effort: cfg.cli.effort || null,
					permissionMode: cfg.cli.permissionMode,
					maxConcurrent: cfg.cli.maxConcurrent,
					maxQueue: cfg.cli.maxQueue,
					timeoutMs: cfg.cli.timeoutMs,
				},
			},
			runtime: {
				active: limiter.active,
				queued: limiter.queue.length,
				maxConcurrent: limiter.maxConcurrent,
				maxQueue: limiter.maxQueue,
				pool: acpPool.status(),
			},
		};
	}

	async function handle(req, res) {
		const startedMs = Date.now();
		const url = new URL(req.url || '/', 'http://localhost');
		const pathname = url.pathname.replace(/\/+$/, '') || '/';

		res.setHeader('X-Content-Type-Options', 'nosniff');

		if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/health')) {
			return sendJson(res, 200, { status: 'ok' });
		}
		if (req.method === 'GET' && pathname === '/') {
			const endpoints = ['/v1/models', '/v1/chat/completions', '/healthz'];
			if (dash.enabled) endpoints.push(dash.path);
			return sendJson(res, 200, { name: 'gw-doubao2api', version: VERSION, endpoints });
		}
		if (dash.enabled && pathname === dash.path) {
			if (req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', '只支持 GET');
			if (!dashboardHtml) return sendError(res, 500, 'dashboard_unavailable', '看板页面文件缺失（lib/dashboard.html）', 'server_error');
			return sendHtml(res, 200, dashboardHtml);
		}
		if (dash.enabled && pathname.startsWith(dash.path + '/api/')) {
			return await handleAdminApi(req, res, pathname, url);
		}
		if (pathname === '/v1/models') {
			if (req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', '只支持 GET');
			if (!authorize(req, res)) return;
			const ids = await listPublicModelIds();
			return sendJson(res, 200, {
				object: 'list',
				data: ids.map((id) => ({ id, object: 'model', created: startedAt, owned_by: 'doubao-cli' })),
			});
		}
		if (pathname === '/v1/chat/completions') {
			if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed', '只支持 POST');
			const key = authorize(req, res);
			if (!key) return;
			return await handleChat(req, res, startedMs, key);
		}
		return sendError(res, 404, 'not_found', '接口不存在');
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch((e) => {
			log.error('unhandled_error', { message: e && e.message ? e.message : String(e) });
			if (!res.headersSent) sendError(res, 500, 'server_error', '服务器内部错误', 'server_error');
			else {
				try { res.end(); } catch { /* 忽略 */ }
			}
		});
	});
	server.requestTimeout = 0;

	function close() {
		let firstErr = null;
		try { acpPool.close(); } catch (e) { firstErr = firstErr || e; }
		try { keyStore.close(); } catch (e) { firstErr = firstErr || e; }
		try { killAll(); } catch (e) { firstErr = firstErr || e; }
		try { killAllModelFetches(); } catch (e) { firstErr = firstErr || e; }
		return new Promise((resolve, reject) => {
			server.close(() => (firstErr ? reject(firstErr) : resolve()));
			if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
		});
	}

	return { server, config: cfg, log, limiter, metrics, keyStore, sessionStore, acpPool, close };
}

if (require.main === module) {
	let cfg;
	try {
		cfg = loadConfig();
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}

	const log = createLogger(cfg.logLevel);
	const app = createApp(cfg, { log });

	app.server.on('error', (e) => {
		log.error('listen_failed', { message: e.message, host: cfg.host, port: cfg.port });
		process.exit(1);
	});

	app.server.listen(cfg.port, cfg.host, () => {
		log.info('listening', {
			host: cfg.host, port: cfg.port, models: cfg.models.map((m) => m.id),
			dashboard: cfg.dashboard.enabled ? cfg.dashboard.path : null,
			adminAuth: cfg.adminPassword ? 'enabled' : 'disabled',
			maxProcesses: app.acpPool.maxProcesses,
			warmProcesses: app.acpPool.warmProcesses,
			idleTimeoutMinutes: app.acpPool.idleTimeoutMinutes,
		});
		process.stdout.write(`gw-doubao2api ${VERSION} listening on http://${cfg.host}:${cfg.port}\n`);
		if (cfg.dashboard.enabled) process.stdout.write(`dashboard: http://${cfg.host}:${cfg.port}${cfg.dashboard.path}\n`);
		if (app.keyStore.list().length === 0) log.warn('no_api_keys', { message: '当前没有 API Key，请登录控制台创建' });
	});

	let closing = false;
	const shutdown = (signal) => {
		if (closing) return;
		closing = true;
		log.info('shutdown', { signal });
		const force = setTimeout(() => process.exit(0), 5000);
		if (force.unref) force.unref();
		app.close().finally(() => process.exit(0)).catch(() => {});
	};
	process.on('SIGINT', () => shutdown('SIGINT'));
	process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { createApp, readJsonBody };
