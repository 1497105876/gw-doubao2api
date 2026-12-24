'use strict';

/**
 * 内存态监控指标：
 *   - 汇总计数（请求数、成功/失败、状态码、错误码、finish_reason、按模型统计、token 估算）
 *   - 最近 N 条请求记录（环形缓冲，最新在前）
 *   - 最近若干次耗时（用于 avg / p50 / p95 / max）
 *
 * 只保存元信息（模型、状态、耗时、token 数、错误码），
 * 不保存提示词、模型输出或 API Key。进程重启后清零。
 */

const DEFAULT_MAX_RECENT = 100;
const MAX_DURATION_SAMPLES = 500;
const MAX_RECENT_CAP = 1000;

function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

class Metrics {
  constructor(opts = {}) {
    this.startedAtMs = Number(opts.startedAtMs) || Date.now();
    const size = Number(opts.maxRecent) | 0;
    this.maxRecent = Math.min(MAX_RECENT_CAP, Math.max(1, size || DEFAULT_MAX_RECENT));

    this.total = 0;
    this.ok = 0;
    this.failed = 0;
    this.streaming = 0;
    this.toolCalls = 0;
    this.authFailures = 0;
    this.byStatus = {};
    this.byError = {};
    this.byFinish = {};
    this.byModel = {};
    this.tokens = { prompt: 0, completion: 0, total: 0 };
    this.durations = [];
    this.recent = [];
  }

  recordAuthFailure() {
    this.authFailures += 1;
  }

  /**
   * 记录一次 /v1/chat/completions 的处理结果。
   * @param {object} entry
   *   model, stream, ok, status, error, finish, toolCalls,
   *   promptTokens, completionTokens, durationMs, queueMs, id
   */
  record(entry = {}) {
    const e = {
      ts: Number(entry.ts) || Date.now(),
      id: entry.id ? String(entry.id) : null,
      model: entry.model ? String(entry.model) : null,
      stream: entry.stream === true,
      ok: entry.ok === true,
      status: Number(entry.status) || 0,
      error: entry.error ? String(entry.error) : null,
      finish: entry.finish ? String(entry.finish) : null,
      toolCalls: Math.floor(num(entry.toolCalls)),
      promptTokens: Math.floor(num(entry.promptTokens)),
      completionTokens: Math.floor(num(entry.completionTokens)),
      durationMs: Math.round(num(entry.durationMs)),
      queueMs: Math.round(num(entry.queueMs)),
    };

    this.total += 1;
    if (e.ok) this.ok += 1;
    else this.failed += 1;
    if (e.stream) this.streaming += 1;
    this.toolCalls += e.toolCalls;

    if (e.status) this.byStatus[e.status] = (this.byStatus[e.status] || 0) + 1;
    if (e.error) this.byError[e.error] = (this.byError[e.error] || 0) + 1;
    if (e.finish) this.byFinish[e.finish] = (this.byFinish[e.finish] || 0) + 1;

    if (e.model) {
      const m = this.byModel[e.model] || (this.byModel[e.model] = { requests: 0, ok: 0, failed: 0, toolCalls: 0, totalMs: 0 });
      m.requests += 1;
      if (e.ok) m.ok += 1;
      else m.failed += 1;
      m.toolCalls += e.toolCalls;
      m.totalMs += e.durationMs;
    }

    this.tokens.prompt += e.promptTokens;
    this.tokens.completion += e.completionTokens;
    this.tokens.total += e.promptTokens + e.completionTokens;

    if (e.durationMs > 0) {
      this.durations.push(e.durationMs);
      if (this.durations.length > MAX_DURATION_SAMPLES) this.durations.shift();
    }

    this.recent.unshift(e);
    if (this.recent.length > this.maxRecent) this.recent.length = this.maxRecent;

    return e;
  }

  /**
   * 生成给看板 API 的快照（纯 JSON，可直接返回给前端）。
   * @param {{service?:object, runtime?:object, system?:object}} extra 由 HTTP 层注入的运行信息
   */
  snapshot(extra = {}) {
    const sorted = this.durations.slice().sort((a, b) => a - b);
    const samples = sorted.length;
    const sum = sorted.reduce((a, b) => a + b, 0);

    const byModel = {};
    for (const [id, v] of Object.entries(this.byModel)) {
      byModel[id] = {
        requests: v.requests,
        ok: v.ok,
        failed: v.failed,
        toolCalls: v.toolCalls,
        avgMs: v.requests ? Math.round(v.totalMs / v.requests) : 0,
      };
    }

    const mem = process.memoryUsage();
    const now = Date.now();

    return {
      time: now,
      startedAt: this.startedAtMs,
      uptimeMs: Math.max(0, now - this.startedAtMs),
      service: extra.service || null,
      runtime: extra.runtime || null,
      totals: {
        requests: this.total,
        ok: this.ok,
        failed: this.failed,
        successRate: this.total ? Math.round((this.ok / this.total) * 1000) / 10 : null,
        streaming: this.streaming,
        toolCalls: this.toolCalls,
        authFailures: this.authFailures,
      },
      byStatus: { ...this.byStatus },
      byError: { ...this.byError },
      byFinish: { ...this.byFinish },
      byModel,
      latency: {
        samples,
        avgMs: samples ? Math.round(sum / samples) : 0,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: samples ? sorted[samples - 1] : 0,
      },
      tokens: { ...this.tokens },
      system: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        ...(extra.system || {}),
      },
      recent: this.recent,
    };
  }
}

module.exports = { Metrics, percentile, DEFAULT_MAX_RECENT, MAX_DURATION_SAMPLES };