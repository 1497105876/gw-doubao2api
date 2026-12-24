'use strict';

/**
 * API Key 鉴权：支持 `Authorization: Bearer <key>` 与 `x-api-key: <key>`。
 * 比较前先做 SHA-256，再使用 timingSafeEqual，避免长度/时间侧信道。
 */

const crypto = require('node:crypto');

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}

function extractToken(req) {
  const h = req && req.headers ? req.headers : {};
  const auth = h.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  const xk = h['x-api-key'];
  if (typeof xk === 'string' && xk.trim()) return xk.trim();
  return '';
}

function isAuthorized(req, apiKeys) {
  const token = extractToken(req);
  if (!token) return false;
  const th = sha256(token);
  let ok = false;
  for (const key of apiKeys || []) {
    const kh = sha256(key);
    if (crypto.timingSafeEqual(th, kh)) ok = true;
  }
  return ok;
}

module.exports = { extractToken, isAuthorized };