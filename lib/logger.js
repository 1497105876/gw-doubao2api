'use strict';

/**
 * 极简结构化日志：每行一个 JSON 对象。
 * 只记录元信息（模型、耗时、状态、错误消息），不记录提示词、响应内容与 API Key。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function createLogger(level = 'info') {
  const min = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, fields) {
    if ((LEVELS[lvl] ?? 10) < min) return;
    let rec;
    try {
      rec = { ts: new Date().toISOString(), level: lvl, msg, ...(fields || {}) };
      const line = JSON.stringify(rec);
      if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
      else process.stdout.write(line + '\n');
    } catch {
      // 序列化失败时不要影响主流程
    }
  }

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}

module.exports = { createLogger, LEVELS };