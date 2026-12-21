/**
 * resolve.js — 审查记录存档 + 执行方采纳声明
 *
 * 数据流：
 *   review() 成功 → 给每条 finding 编号（保留项 F1..，撤销项 W1..）→ 存档 reviews/<review_id>.json
 *   执行方修完 → ai_review_resolve 按 id 声明 fixed / partially_fixed / not_fixed / disputed + 理由
 *   → 校验后追加到 resolutions.jsonl
 *
 * 为什么声明由执行方自己写、不再调模型判断：零额外模型调用，耗时可忽略。
 * 代价是声明是自述，和 plan 一样可能"说得好听"——所以本文件只做确定性校验
 * （id 存在、动作合法、不改的必须给理由、高等级问题不改要标出来），
 * 不改的/有异议的一律列入 needs_human，并在记录里标 source: 'author_claim'、human_reviewed: false。
 * 这些记录以后是 memory-domains 的原料，但入库仍须人审。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const ACTIONS = new Set(['fixed', 'partially_fixed', 'not_fixed', 'disputed'])
const NEEDS_REASON = new Set(['not_fixed', 'disputed', 'partially_fixed'])
const SERIOUS = new Set(['critical', 'high'])
const MIN_REASON_CHARS = 6

/** review_id：日期 + 随机后缀，便于人读和按日期排序。 */
export function newReviewId(now = new Date()) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '')
  return `r${d}-${crypto.randomBytes(3).toString('hex')}`
}

/** 给 findings / withdrawn_findings 编号（就地返回新对象，不改原数组）。 */
export function assignFindingIds(result) {
  if (!result?.ok) return result
  const findings = (result.findings || []).map((f, i) => ({ id: `F${i + 1}`, ...f }))
  const withdrawn = (result.withdrawn_findings || []).map((f, i) => ({ id: `W${i + 1}`, ...f }))
  return {
    ...result,
    findings,
    ...(withdrawn.length ? { withdrawn_findings: withdrawn } : {}),
  }
}

/** 存档只留 finding 摘要与引文（≤120 字），不存送审源码全文。 */
function slimFinding(f) {
  return {
    id: f.id,
    severity: f.severity,
    file: f.file,
    line: f.line,
    msg: f.msg,
    hint: f.hint,
    evidence: f.evidence,
    verified: f.verified,
    adjudication: f.adjudication,
    first_severity: f.first_severity,
    adjudication_reason: f.adjudication_reason,
    plan_ref: f.plan_ref,
  }
}

/** 存档一次审查；失败返回 false，不阻断主流程。 */
export function saveReviewRecord(reviewsDir, reviewId, result, goal) {
  if (!reviewsDir || !reviewId) return false
  try {
    fs.mkdirSync(reviewsDir, { recursive: true })
    const rec = {
      review_id: reviewId,
      ts: new Date().toISOString(),
      goal: String(goal || '').slice(0, 300),
      verdict: result.verdict,
      pass: result.pass,
      model: result.meta?.model || '',
      author_model: result.meta?.author_model || '',
      review_passes: result.meta?.review_passes || 1,
      first_pass: result.meta?.first_pass,
      plan_adjudication: result.meta?.plan_adjudication,
      findings: (result.findings || []).map(slimFinding),
      withdrawn_findings: (result.withdrawn_findings || []).map(slimFinding),
    }
    fs.writeFileSync(path.join(reviewsDir, `${reviewId}.json`), JSON.stringify(rec, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

/** review_id 只允许 r<8位日期>-<hex>，防止路径穿越。 */
function safeId(id) {
  const s = String(id || '').trim()
  return /^r\d{8}-[0-9a-f]{4,16}$/.test(s) ? s : ''
}

export function loadReviewRecord(reviewsDir, reviewId) {
  const id = safeId(reviewId)
  if (!reviewsDir || !id) return null
  try {
    return JSON.parse(fs.readFileSync(path.join(reviewsDir, `${id}.json`), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 校验并整理采纳声明（纯函数）。
 * record: 存档的审查记录；items: [{id, action, reason?, change?}]
 */
export function evaluateResolution(record, items = []) {
  const byId = new Map()
  for (const f of record.findings || []) byId.set(f.id, f)
  // 被撤销项也允许声明（比如执行方仍然改了），但不计入未声明
  const withdrawnById = new Map()
  for (const f of record.withdrawn_findings || []) withdrawnById.set(f.id, f)

  const declared = new Map()
  const unknown = []
  const invalid = []
  for (const it of Array.isArray(items) ? items : []) {
    const id = String(it?.id || '').trim().toUpperCase()
    if (!id) continue
    if (!byId.has(id) && !withdrawnById.has(id)) { unknown.push(id); continue }
    const action = String(it.action || '').toLowerCase()
    if (!ACTIONS.has(action)) { invalid.push(id); continue }
    declared.set(id, {
      action,
      reason: String(it.reason || '').trim().slice(0, 500),
      change: String(it.change || '').trim().slice(0, 300),
    })
  }

  const stats = { fixed: 0, partially_fixed: 0, not_fixed: 0, disputed: 0, missing: 0 }
  const needsHuman = []
  const out = []

  const visit = (f, isWithdrawn) => {
    const d = declared.get(f.id)
    if (!d) {
      if (isWithdrawn) return
      stats.missing++
      needsHuman.push(f.id)
      out.push({ ...f, action: null, flags: ['执行方未声明处理结果'] })
      return
    }
    stats[d.action]++
    const flags = []
    const reasonMissing = NEEDS_REASON.has(d.action) && d.reason.length < MIN_REASON_CHARS
    if (reasonMissing) flags.push('未修改/有异议/部分修改必须给出理由，此处理由缺失或过短')
    const seriousUnfixed = !isWithdrawn && SERIOUS.has(f.severity)
      && (d.action === 'not_fixed' || d.action === 'disputed')
    if (seriousUnfixed) flags.push(`${f.severity === 'critical' ? '严重' : '高'}等级问题未修改`)
    if (d.action === 'fixed' && !d.change) flags.push('声明已修改但没有说明改了什么')
    if (reasonMissing || seriousUnfixed) needsHuman.push(f.id)
    out.push({ ...f, ...d, ...(isWithdrawn ? { withdrawn: true } : {}), flags })
  }

  for (const f of record.findings || []) visit(f, false)
  for (const f of record.withdrawn_findings || []) visit(f, true)

  return {
    stats,
    items: out,
    needs_human: needsHuman,
    unknown_ids: unknown,
    invalid_ids: invalid,
  }
}

/** 追加写入采纳记录；失败返回 false。 */
export function appendResolution(resolutionsFile, row) {
  if (!resolutionsFile) return false
  try {
    fs.mkdirSync(path.dirname(resolutionsFile), { recursive: true })
    fs.appendFileSync(resolutionsFile, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * ai_review_resolve 主入口。
 * cfg 需带 reviewsDir / resolutionsFile。
 */
export function resolveReview(cfg, args = {}) {
  const reviewId = safeId(args.review_id)
  if (!reviewId) return { ok: false, error: 'review_id 缺失或格式不对（应形如 r20261203-a1b2c3）' }
  const record = loadReviewRecord(cfg.reviewsDir, reviewId)
  if (!record) return { ok: false, review_id: reviewId, error: '找不到这次审查的存档（可能关闭了 historyEnabled，或 id 写错）' }

  const ev = evaluateResolution(record, args.items)
  const row = {
    ts: new Date().toISOString(),
    review_id: reviewId,
    goal: record.goal,
    source: 'author_claim',
    human_reviewed: false,
    author_model: String(args.author_model || record.author_model || ''),
    stats: ev.stats,
    items: ev.items.map(it => ({
      id: it.id,
      severity: it.severity,
      msg: it.msg,
      file: it.file,
      adjudication: it.adjudication,
      withdrawn: it.withdrawn || undefined,
      action: it.action,
      reason: it.reason || undefined,
      change: it.change || undefined,
      flags: it.flags?.length ? it.flags : undefined,
    })),
    needs_human: ev.needs_human,
  }
  const saved = appendResolution(cfg.resolutionsFile, row)
  return { ok: true, review_id: reviewId, saved, ...ev }
}

/* ---------------- 记录查看（ai_review_record） ---------------- */

/** 最近一次审查的 id（按文件修改时间；命名里没有可靠排序）。 */
export function latestReviewId(reviewsDir) {
  try {
    let newest = ''
    let newestTime = -1
    for (const d of fs.readdirSync(reviewsDir, { withFileTypes: true })) {
      // 只认"长得像 review_id 的普通文件"：同名目录/坏条目不能毒化"最近一次"
      if (!d.isFile() || !d.name.endsWith('.json')) continue
      const id = d.name.slice(0, -5)
      if (!safeId(id)) continue
      let st
      try { st = fs.statSync(path.join(reviewsDir, d.name)) } catch { continue }
      if (st.mtimeMs > newestTime) { newestTime = st.mtimeMs; newest = id }
    }
    return safeId(newest)
  } catch {
    return ''
  }
}

/** 某次审查的最后一条采纳记录（同一 review 可以补充声明多次）。 */
export function loadResolution(resolutionsFile, reviewId) {
  try {
    const lines = fs.readFileSync(resolutionsFile, 'utf8').split(/\r?\n/).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i])
        if (row.review_id === reviewId) return row
      } catch { /* 跳过坏行 */ }
    }
  } catch { /* 文件不存在 */ }
  return null
}

/** ai_review_record 主入口：只读，返回存档与采纳记录，由渲染层拼成卡片。 */
export function recordReviewView(cfg, args = {}) {
  const id = args.review_id ? safeId(args.review_id) : latestReviewId(cfg.reviewsDir)
  if (!id) return { ok: false, error: '没有找到审查记录（reviewsDir 为空，或还没有审查过）' }
  const record = loadReviewRecord(cfg.reviewsDir, id)
  if (!record) return { ok: false, review_id: id, error: '找不到该 review_id 的记录' }
  return { ok: true, review_id: id, record, resolution: loadResolution(cfg.resolutionsFile, id) }
}

/* ---------------- 面板列表数据 ---------------- */

/** 全部采纳记录按 review_id 取最后一条（列表页一次读完，避免逐条扫文件）。 */
function loadResolutionIndex(resolutionsFile) {
  const index = new Map()
  try {
    const lines = fs.readFileSync(resolutionsFile, 'utf8').split(/\r?\n/).filter(Boolean)
    for (const ln of lines) {
      try {
        const row = JSON.parse(ln)
        if (row?.review_id) index.set(row.review_id, row)
      } catch { /* 跳过坏行 */ }
    }
  } catch { /* 文件不存在 */ }
  return index
}

/** 记录列表（面板用）：按时间倒序，只带摘要素材。 */
export function listReviewSummaries(cfg, limit = 100) {
  let files = []
  try { files = fs.readdirSync(cfg.reviewsDir).filter(f => f.endsWith('.json')) } catch { return [] }
  const resolutions = loadResolutionIndex(cfg.resolutionsFile)
  const rows = []
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(cfg.reviewsDir, f), 'utf8'))
      const res = resolutions.get(rec.review_id)
      rows.push({
        id: rec.review_id,
        ts: rec.ts || '',
        goal: String(rec.goal || '').slice(0, 120),
        verdict: rec.verdict || '',
        model: rec.model || '',
        passes: rec.review_passes || 1,
        findings: (rec.findings || []).length,
        withdrawn: (rec.withdrawn_findings || []).length,
        adopted: res ? res.stats : null,
        needs_human: res ? (res.needs_human || []).length : 0,
      })
    } catch { /* 坏文件跳过 */ }
  }
  rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
  return rows.slice(0, Math.max(1, limit))
}

/** 删除一次审查的存档（reviews/<id>.json）及其全部采纳声明行（重写 resolutions.jsonl）。 */
export function deleteReviewRecord(cfg, reviewId) {
  const id = safeId(reviewId)
  if (!id) return { ok: false, error: 'review_id 缺失或格式不对（应形如 r20261203-a1b2c3）' }
  try {
    fs.unlinkSync(path.join(cfg.reviewsDir, id + '.json'))
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, error: '找不到该 review_id 的记录' }
    return { ok: false, error: `删除存档失败：${e.message}` }
  }
  try {
    const lines = fs.readFileSync(cfg.resolutionsFile, 'utf8').split(/\r?\n/).filter(Boolean)
    const kept = lines.filter(l => { try { return JSON.parse(l).review_id !== id } catch { return true } })
    if (kept.length !== lines.length) {
      fs.writeFileSync(cfg.resolutionsFile, kept.length ? kept.join('\n') + '\n' : '', 'utf8')
    }
  } catch { /* resolutions 不存在/不可读时忽略（删存档已足够） */ }
  return { ok: true, review_id: id }
}
