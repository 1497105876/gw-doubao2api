'use strict';

/**
 * Key 管理：只存 SHA-256 哈希，明文只在创建/重置时返回一次。
 * 状态落盘用「临时文件 + rename」原子写，避免半截 JSON 把配置搞坏。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { normalizeModelSettings, DEFAULT_MODEL_SETTINGS } = require('./models');

const VALID_POLICY_MODES = ['always', 'idle'];
const DEFAULT_IDLE_MINUTES = 30;

function hashKey(plain) {
	return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

function generateKey() {
	return 'sk-' + crypto.randomBytes(24).toString('hex');
}

function makeId(prefix) {
	return prefix + '_' + crypto.randomBytes(6).toString('hex');
}

function normalizePolicy(input) {
	if (!input || typeof input !== 'object') return { mode: 'always', idleMinutes: DEFAULT_IDLE_MINUTES };
	const mode = VALID_POLICY_MODES.includes(input.mode) ? input.mode : 'always';
	const minutes = Number(input.idleMinutes);
	const idleMinutes = Number.isFinite(minutes) && minutes >= 1 && minutes <= 10080
		? Math.floor(minutes)
		: DEFAULT_IDLE_MINUTES;
	return { mode, idleMinutes };
}

function normalizeName(name, fallback) {
	const s = String(name == null ? '' : name).trim().replace(/[\r\n\t]/g, ' ');
	return (s || fallback || '未命名 Key').slice(0, 80);
}

class KeyStore {
	constructor(opts = {}) {
		this.file = opts.file ? path.resolve(opts.file) : null;
		this.seedKeys = Array.isArray(opts.seedKeys) ? opts.seedKeys.filter((k) => typeof k === 'string' && k.trim().length >= 8) : [];
		this.flushDelayMs = Math.max(0, Number(opts.flushDelayMs) || 1500);
		this.keys = [];
		this.calls = [];
		this.settings = {};
		this.maxCalls = Math.max(100, Math.floor(Number(opts.maxCalls) || 5000));
		this._dirty = false;
		this._timer = null;
		this._load();
	}

	_load() {
		let data = null;
		if (this.file && fs.existsSync(this.file)) {
			try {
				data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
			} catch (e) {
				// 文件坏了不覆盖，先让它报错，避免把已有 Key 洗掉
				throw new Error(`Key 状态文件不是合法 JSON（${this.file}）：${e.message}`);
			}
		}

		if (data && Array.isArray(data.keys)) {
			this.keys = data.keys.map((k) => ({
				id: String(k.id || makeId('k')),
				name: normalizeName(k.name, 'Key'),
				hash: String(k.hash || ''),
				enabled: k.enabled !== false,
				sessionPolicy: normalizePolicy(k.sessionPolicy),
				createdAt: Number(k.createdAt) || Date.now(),
				lastUsedAt: Number(k.lastUsedAt) || null,
				stats: {
					requests: Math.max(0, Math.floor(Number(k.stats && k.stats.requests) || 0)),
					ok: Math.max(0, Math.floor(Number(k.stats && k.stats.ok) || 0)),
					failed: Math.max(0, Math.floor(Number(k.stats && k.stats.failed) || 0)),
					promptTokens: Math.max(0, Math.floor(Number(k.stats && k.stats.promptTokens) || 0)),
					completionTokens: Math.max(0, Math.floor(Number(k.stats && k.stats.completionTokens) || 0)),
					ttftMs: Math.max(0, Math.floor(Number(k.stats && k.stats.ttftMs) || 0)),
					ttftSamples: Math.max(0, Math.floor(Number(k.stats && k.stats.ttftSamples) || 0)),
					durationMs: Math.max(0, Math.floor(Number(k.stats && k.stats.durationMs) || 0)),
				},
			})).filter((k) => k.hash);
		}

		// 首次启动：把 env 里配的 Key 迁移成第一个 Key；之后一律以磁盘为准
		if (this.keys.length === 0 && this.seedKeys.length > 0) {
			for (let i = 0; i < this.seedKeys.length; i++) {
				this.keys.push({
					id: makeId('k'),
					name: i === 0 ? '默认 Key' : `迁移 Key ${i + 1}`,
					hash: hashKey(this.seedKeys[i]),
					enabled: true,
					sessionPolicy: { mode: 'always', idleMinutes: DEFAULT_IDLE_MINUTES },
					createdAt: Date.now(),
					lastUsedAt: null,
					stats: { requests: 0, ok: 0, failed: 0, promptTokens: 0, completionTokens: 0, ttftMs: 0, ttftSamples: 0, durationMs: 0 },
				});
			}
			this.markDirty(true);
		}

		if (data && Array.isArray(data.calls)) {
			// addCall 用 unshift，落盘按「最新在前」；slice(-N).reverse() 会留最旧的一批并颠倒顺序
			this.calls = data.calls.slice(0, this.maxCalls);
		}

		// 运行时设置（控制台修改），优先级高于 config/env 初始值
		if (data && data.settings && typeof data.settings === 'object') {
			const n = data.settings.maxResidentSessions;
			if (Number.isInteger(n) && n >= 0 && n <= 64) this.settings.maxResidentSessions = n;
			if (data.settings.models && typeof data.settings.models === 'object') {
				const ms = normalizeModelSettings(data.settings.models, DEFAULT_MODEL_SETTINGS, { strict: false });
				if (ms) this.settings.models = ms;
			}
		}
	}

	markDirty(immediate = false) {
		if (!this.file) return;
		this._dirty = true;
		if (immediate) return this.flush();
		if (this._timer) return;
		this._timer = setTimeout(() => {
			this._timer = null;
			this.flush();
		}, this.flushDelayMs);
		if (this._timer.unref) this._timer.unref();
	}

	flush() {
		if (!this.file || !this._dirty) return;
		if (this._timer) {
			clearTimeout(this._timer);
			this._timer = null;
		}
		const dir = path.dirname(this.file);
		let tmp = null;
		try {
			fs.mkdirSync(dir, { recursive: true });
			tmp = this.file + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
			const payload = {
				version: 2,
				keys: this.keys,
				calls: this.calls.slice(0, this.maxCalls),
				settings: this.settings,
			};
			fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600, encoding: 'utf8' });
			fs.renameSync(tmp, this.file);
			tmp = null;
			this._dirty = false;
		} catch (e) {
			if (tmp) {
				try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
			}
			// 落盘失败不静默，交给日志层
			throw e;
		}
	}

	/** 统计「启用且策略为一直活动」的 Key 数量（可排除某个 Key） */
	countAlways(excludeId = null) {
		return this.keys.filter((k) => k.id !== excludeId && k.enabled !== false && k.sessionPolicy.mode === 'always').length;
	}

	/** 把超出 max 的「一直活动」Key 降为空闲释放（优先动最久没用的），返回被改名的列表 */
	demoteExcessAlways(max) {
		const arr = this.keys
			.filter((k) => k.enabled !== false && k.sessionPolicy.mode === 'always')
			.sort((a, b) => (Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0));
		if (arr.length <= max) return [];
		const excess = arr.slice(0, arr.length - max);
		const names = [];
		for (const k of excess) {
			k.sessionPolicy = { mode: 'idle', idleMinutes: k.sessionPolicy.idleMinutes || DEFAULT_IDLE_MINUTES };
			names.push(k.name);
		}
		this.markDirty(true);
		return names;
	}

	getSettings() {
		return { ...this.settings };
	}

	/** 修改运行时设置；非法值返回 null（不落盘） */
	setSettings(patch = {}) {
		if (!patch || typeof patch !== 'object') return null;
		if (patch.maxResidentSessions !== undefined) {
			const raw = patch.maxResidentSessions;
			const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
			if (!Number.isInteger(n) || n < 0 || n > 64) return null;
			this.settings.maxResidentSessions = n;
		}
		if (patch.models !== undefined) {
			const ms = normalizeModelSettings(patch.models, this.settings.models || DEFAULT_MODEL_SETTINGS, { strict: true });
			if (!ms) return null;
			this.settings.models = ms;
		}
		this.markDirty(true);
		return this.getSettings();
	}

	_public(k) {
		if (!k) return null;
		return {
			id: k.id,
			name: k.name,
			enabled: k.enabled,
			sessionPolicy: { ...k.sessionPolicy },
			createdAt: k.createdAt,
			lastUsedAt: k.lastUsedAt,
			stats: {
				...k.stats,
				totalTokens: k.stats.promptTokens + k.stats.completionTokens,
				avgMs: k.stats.requests ? Math.round(k.stats.durationMs / k.stats.requests) : 0,
				avgTtftMs: k.stats.ttftSamples ? Math.round(k.stats.ttftMs / k.stats.ttftSamples) : 0,
			},
		};
	}

	list() {
		return this.keys.map((k) => this._public(k));
	}

	get(id) {
		return this._public(this.keys.find((k) => k.id === id));
	}

	_find(id) {
		return this.keys.find((k) => k.id === id) || null;
	}

	authenticate(plain) {
		if (typeof plain !== 'string' || !plain) return null;
		const th = hashKey(plain);
		const buf = Buffer.from(th, 'hex');
		let hit = null;
		for (const k of this.keys) {
			if (!k.enabled) continue;
			const kh = Buffer.from(k.hash, 'hex');
			if (kh.length === buf.length && crypto.timingSafeEqual(buf, kh)) {
				hit = k;
			}
		}
		if (!hit) return null;
		hit.lastUsedAt = Date.now();
		this.markDirty();
		return this._public(hit);
	}

	create({ name, sessionPolicy } = {}) {
		const plain = generateKey();
		const rec = {
			id: makeId('k'),
			name: normalizeName(name, '新 Key'),
			hash: hashKey(plain),
			enabled: true,
			sessionPolicy: normalizePolicy(sessionPolicy),
			createdAt: Date.now(),
			lastUsedAt: null,
			stats: { requests: 0, ok: 0, failed: 0, promptTokens: 0, completionTokens: 0, ttftMs: 0, ttftSamples: 0, durationMs: 0 },
		};
		this.keys.push(rec);
		this.markDirty(true);
		return { key: plain, record: this._public(rec) };
	}

	reset(id) {
		const rec = this._find(id);
		if (!rec) return null;
		const plain = generateKey();
		rec.hash = hashKey(plain);
		this.markDirty(true);
		return { key: plain, record: this._public(rec) };
	}

	update(id, patch = {}) {
		const rec = this._find(id);
		if (!rec) return null;
		if (patch.name !== undefined) rec.name = normalizeName(patch.name, rec.name);
		if (patch.enabled !== undefined) {
			// 宽容常见布尔写法，避免 "true" 被当成 false 把 Key 误停用
			rec.enabled = patch.enabled === true || patch.enabled === 'true' || patch.enabled === 1 || patch.enabled === '1';
		}
		if (patch.sessionPolicy !== undefined) rec.sessionPolicy = normalizePolicy(patch.sessionPolicy);
		this.markDirty(true);
		return this._public(rec);
	}

	remove(id) {
		const idx = this.keys.findIndex((k) => k.id === id);
		if (idx < 0) return false;
		this.keys.splice(idx, 1);
		this.markDirty(true);
		return true;
	}

	recordUsage(keyId, entry = {}) {
		const rec = this._find(keyId);
		if (!rec) return;
		const s = rec.stats;
		s.requests += 1;
		if (entry.ok) s.ok += 1;
		else s.failed += 1;
		s.promptTokens += Math.max(0, Math.floor(Number(entry.promptTokens) || 0));
		s.completionTokens += Math.max(0, Math.floor(Number(entry.completionTokens) || 0));
		s.durationMs += Math.max(0, Math.floor(Number(entry.durationMs) || 0));
		const ttft = Number(entry.ttftMs);
		if (Number.isFinite(ttft) && ttft > 0) {
			s.ttftMs += Math.round(ttft);
			s.ttftSamples += 1;
		}
		rec.lastUsedAt = Date.now();
		this.markDirty();
	}

	addCall(entry) {
		this.calls.unshift(entry);
		if (this.calls.length > this.maxCalls) this.calls.length = this.maxCalls;
		this.markDirty();
	}

	listCalls({ keyId = '', limit = 50, offset = 0, status = '', model = '' } = {}) {
		let arr = this.calls;
		if (keyId) arr = arr.filter((c) => c.keyId === keyId);
		if (status) {
			const s = String(status).toLowerCase();
			if (s === 'ok') arr = arr.filter((c) => c.ok === true);
			else if (s === 'fail' || s === 'err') arr = arr.filter((c) => !c.ok);
			else arr = arr.filter((c) => String(c.status || 0) === String(status));
		}
		if (model) {
			const kw = String(model).toLowerCase();
			arr = arr.filter((c) => String(c.model || '').toLowerCase().includes(kw));
		}
		const off = Math.max(0, Math.floor(Number(offset) || 0));
		const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
		return { total: arr.length, offset: off, limit: lim, items: arr.slice(off, off + lim) };
	}

	close() {
		if (this._dirty) this.flush();
	}
}

module.exports = { KeyStore, hashKey, generateKey, normalizePolicy, VALID_POLICY_MODES };
