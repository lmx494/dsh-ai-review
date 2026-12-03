/**
 * history.js — 审查结果轻量留痕（JSONL）与高频统计
 *
 * 目标：记录每次审查的指标与 findings 摘要（不记录源码全文），
 * 方便后续统计模型命中率、误报率（未核验比例）和常见缺陷分布，反哺 rubric。
 * 写入失败静默忽略，绝不阻断审查主流程。
 */
import fs from 'node:fs'
import path from 'node:path'

const emptyStats = () => ({
  total: 0,
  ok: 0,
  verdicts: {},
  severities: { critical: 0, high: 0, medium: 0, low: 0 },
  unverified: 0,
})

/** 将一次 review() 返回摘要追加写入 JSONL；未配置 historyFile 时跳过。 */
export function recordReview(historyFile, entry) {
  if (!historyFile) return false
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true })
    const sevCounts = { critical: 0, high: 0, medium: 0, low: 0 }
    for (const f of entry.findings || []) {
      if (Object.hasOwn(sevCounts, f.severity)) sevCounts[f.severity]++
    }
    const row = {
      ts: new Date().toISOString(),
      review_id: entry.review_id || undefined,
      ok: Boolean(entry.ok),
      goal: String(entry.goal || '').slice(0, 120),
      mode: entry.meta?.mode || 'deliverable',
      model: entry.meta?.model || '',
      author_model: entry.meta?.author_model || '',
      author_declared: Boolean(entry.meta?.author_model_declared),
      verdict: entry.verdict ?? null,
      pass: entry.pass ?? null,
      confidence: entry.confidence ?? null,
      findings_count: Array.isArray(entry.findings) ? entry.findings.length : 0,
      severities: sevCounts,
      unverified_findings: entry.meta?.unverified_findings || 0,
      lookup_calls: entry.meta?.evidence?.lookup_calls || 0,
      panel: entry.meta?.panel ? entry.meta.panel.models : undefined,
      plan_provided: entry.meta?.plan_provided,
      first_pass_findings: entry.meta?.first_pass?.findings,
      plan_adjudication: entry.meta?.plan_adjudication,
      duration_ms: entry.meta?.duration_ms ?? null,
      error: entry.ok ? undefined : String(entry.error || '').slice(0, 200),
    }
    fs.appendFileSync(historyFile, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读取历史记录聚合统计（用于自查/调试，无副作用）。 */
export function readHistoryStats(historyFile) {
  const stats = emptyStats()
  if (!historyFile || !fs.existsSync(historyFile)) return stats
  const lines = fs.readFileSync(historyFile, 'utf8').split(/\r?\n/).filter(Boolean)
  for (const ln of lines) {
    try {
      const r = JSON.parse(ln)
      stats.total++
      if (r.ok) stats.ok++
      if (r.verdict) stats.verdicts[r.verdict] = (stats.verdicts[r.verdict] || 0) + 1
      for (const k of ['critical', 'high', 'medium', 'low']) stats.severities[k] += r.severities?.[k] || 0
      stats.unverified += r.unverified_findings || 0
    } catch { /* skip malformed line */ }
  }
  return stats
}
