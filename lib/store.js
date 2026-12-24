'use strict';

/**
 * 会话正文单独存储：每次调用一个 .jsonl 文件（提示词 + 回复正文 + 思考），
 * 不混进统计与调用记录里，方便按调用 ID 回看排查。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_PER_KEY_SESSIONS = 50;
const MAX_BODY_CHARS = 32768;

function safeId(s) {
	return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

function clip(s, max = MAX_BODY_CHARS) {
	const str = String(s == null ? '' : s);
	if (str.length <= max) return str;
	// 按 Unicode 码点截断，避免把代理对（emoji 等）切成半个字符
	const chars = Array.from(str);
	return chars.length > max ? chars.slice(0, max).join('') + '\n…[已截断]' : str;
}

class SessionStore {
	constructor(opts = {}) {
		this.dir = opts.dir ? path.resolve(opts.dir) : null;
		this.maxPerKey = Math.max(1, Math.floor(Number(opts.maxPerKey) || MAX_PER_KEY_SESSIONS));
		this.maxBodyChars = Math.max(1024, Math.floor(Number(opts.maxBodyChars) || MAX_BODY_CHARS));
	}

	_keyDir(keyId) {
		if (!this.dir) return null;
		const id = safeId(keyId);
		if (!id) return null;
		return path.join(this.dir, id);
	}

	save({ keyId, callId, prompt, response, thinking, meta }) {
		const dir = this._keyDir(keyId);
		const cid = safeId(callId);
		if (!dir || !cid) return false;
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const lines = [
				JSON.stringify({ type: 'meta', ts: Date.now(), keyId: safeId(keyId), callId: cid, ...(meta || {}) }),
				JSON.stringify({ type: 'prompt', content: clip(prompt, this.maxBodyChars) }),
				JSON.stringify({ type: 'response', content: clip(response, this.maxBodyChars) }),
			];
			if (thinking) lines.push(JSON.stringify({ type: 'thinking', content: clip(thinking, this.maxBodyChars) }));
			const file = path.join(dir, cid + '.jsonl');
			fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600, encoding: 'utf8' });
			this._prune(dir);
			return true;
		} catch {
			return false;
		}
	}

	_prune(dir) {
		try {
			const files = fs.readdirSync(dir)
				.filter((f) => f.endsWith('.jsonl'))
				.map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
				.sort((a, b) => b.mtime - a.mtime);
			for (const item of files.slice(this.maxPerKey)) {
				try {
					fs.unlinkSync(path.join(dir, item.f));
				} catch {
					// 忽略
				}
			}
		} catch {
			// 忽略
		}
	}

	get(keyId, callId) {
		const dir = this._keyDir(keyId);
		const cid = safeId(callId);
		if (!dir || !cid) return null;
		const file = path.join(dir, cid + '.jsonl');
		try {
			const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
			const out = { meta: null, prompt: '', response: '', thinking: '' };
			for (const line of lines) {
				let obj;
				try {
					obj = JSON.parse(line);
				} catch {
					continue;
				}
				if (obj.type === 'meta') out.meta = obj;
				else if (obj.type === 'prompt') out.prompt = obj.content;
				else if (obj.type === 'response') out.response = obj.content;
				else if (obj.type === 'thinking') out.thinking = obj.content;
			}
			return out;
		} catch {
			return null;
		}
	}

	list(keyId) {
		const dir = this._keyDir(keyId);
		if (!dir) return [];
		try {
			return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().reverse();
		} catch {
			return [];
		}
	}
}

module.exports = { SessionStore, safeId, clip };
