/**
 * verify.js — 确定性反幻觉核验 + 多模型 Panel 结果聚合
 *
 * 1. verifyFindings: 零 LLM 成本，把裁判返回的 file / line / evidence 与真实送审或补证内容逐条对账，
 *    evidence 须命中所标行号附近（±2 行）才算 verified，防止编造行号/代码片段误导主 Agent。
 * 2. mergePanelVerdicts: 对双/多异源模型的独立审查结果去重聚类，标注 consensus / single_model。
 */

function normPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function basename(p) {
  const s = normPath(p)
  const i = s.lastIndexOf('/')
  return i >= 0 ? s.slice(i + 1) : s
}

function normSpace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

function stripEvidencePrefixes(s) {
  return String(s || '')
    .trim()
    .replace(/^\[e\]\s*/i, '')
    .replace(/^L?\d+(?:\s*[-–~:]\s*\d+)?\s*[:|]\s*/i, '')
    .trim()
}

function parseLineRange(lineStr) {
  const s = String(lineStr || '').trim()
  if (!s) return null
  const m = s.match(/(\d+)(?:\s*[-–~]\s*(\d+))?/)
  if (!m) return null
  const a = Number.parseInt(m[1], 10)
  const b = m[2] ? Number.parseInt(m[2], 10) : a
  if (!Number.isFinite(a) || a <= 0) return null
  return [a, Number.isFinite(b) && b >= a ? b : a]
}

/**
 * 建立送审/补证索引，供反幻觉核验使用。
 * @param plan 施工说明（可选）——裁判对 plan 本身的 finding 也要能核验
 */
export function buildEvidenceIndex(files = [], lookupFiles = new Map(), diffObj = null, plan = null) {
  const entries = []
  const add = (label, rawContent, absPath = '') => {
    const content = String(rawContent ?? '')
    const lines = content.split(/\r?\n/)
    const keys = new Set([normPath(label), basename(label)].filter(Boolean))
    if (absPath) keys.add(normPath(absPath))
    entries.push({
      label: normPath(label),
      absPath: normPath(absPath),
      rawContent: content,
      normContent: normSpace(content),
      normLines: lines.map(l => normSpace(l)),
      lineCount: lines.length,
      keys,
    })
  }

  for (const f of files) add(f.label, f.content, f.absPath || '')
  if (lookupFiles && typeof lookupFiles[Symbol.iterator] === 'function') {
    for (const [, lf] of lookupFiles) add(lf.label, lf.content, lf.absPath || '')
  }
  if (diffObj && !diffObj.empty && diffObj.content) {
    add(diffObj.label, diffObj.content)
  }
  if (plan && plan.content) add(plan.label || '施工说明', plan.content)
  return entries
}

function findEntry(fileLabel, entries) {
  const target = normPath(fileLabel)
  if (!target || target === '(unspecified)') return null
  const lower = target.toLowerCase()
  const base = basename(target).toLowerCase()

  for (const e of entries) if (e.keys.has(target)) return e
  for (const e of entries) {
    for (const k of e.keys) if (k.toLowerCase() === lower) return e
  }
  for (const e of entries) {
    const el = e.label.toLowerCase()
    if (el.endsWith('/' + lower) || lower.endsWith('/' + el)) return e
  }
  const baseMatches = entries.filter(e => basename(e.label).toLowerCase() === base)
  return baseMatches.length === 1 ? baseMatches[0] : null
}

const LINE_TOLERANCE = 2

/**
 * 在条目内定位 evidence 引文。
 * @returns {{ where: 'window'|'elsewhere'|'nowhere', line?: number }}
 */
function locateEvidence(evidence, entry, range) {
  const cleaned = normSpace(stripEvidencePrefixes(evidence))
  if (!cleaned) return { where: 'nowhere' }
  // 若裁判用 ... / … 省略了中间片段，拆段后要求每段都命中；只比对前缀不算命中
  const parts = cleaned.split(/\s*(?:\.{3,}|…)\s*/).map(p => p.trim()).filter(p => p.length >= 6)
  const segs = parts.length ? parts : [cleaned]
  if (!segs.every(p => entry.normContent.includes(p))) return { where: 'nowhere' }
  if (!range) return { where: 'window' }

  const lo = Math.max(1, range[0] - LINE_TOLERANCE)
  const hi = Math.min(entry.lineCount, range[1] + LINE_TOLERANCE)
  const windowText = normSpace(entry.normLines.slice(lo - 1, hi).join(' '))
  if (segs.every(p => windowText.includes(p))) return { where: 'window' }

  const head = segs[0].slice(0, 40)
  const at = entry.normLines.findIndex(l => l.includes(head))
  return { where: 'elsewhere', line: at >= 0 ? at + 1 : 0 }
}

function verifyOne(f, entries) {
  if (!entries.length) return { ...f, verified: false, verify_note: '无送审证据可供核验' }

  const fileStr = normPath(f.file)
  if (!fileStr || fileStr === '(unspecified)') {
    const hit = Boolean(f.evidence && entries.some(e => locateEvidence(f.evidence, e, null).where === 'window'))
    return hit
      ? { ...f, verified: true }
      : { ...f, verified: false, verify_note: '未指明目标文件且未匹配到原文证据' }
  }

  const entry = findEntry(fileStr, entries)
  if (!entry) return { ...f, verified: false, verify_note: '引用的文件不在送审或只读补证范围内' }

  const range = parseLineRange(f.line)
  if (range && (range[0] > entry.lineCount || range[1] > entry.lineCount)) {
    return { ...f, verified: false, verify_note: `行号(${f.line})超出文件总行数(${entry.lineCount})` }
  }

  if (!normSpace(stripEvidencePrefixes(f.evidence))) {
    return { ...f, verified: false, verify_note: '未提供 evidence 原文，仅行号在范围内，无法核验' }
  }

  const loc = locateEvidence(f.evidence, entry, range)
  if (loc.where === 'window') return { ...f, verified: true }
  const note = loc.where === 'elsewhere'
    ? (loc.line ? `evidence 原文命中但行号不符（实际约在第 ${loc.line} 行）` : 'evidence 原文命中但行号不符')
    : 'evidence 原文未在目标文件中匹配到'
  return { ...f, verified: false, verify_note: note }
}

/** 对每条 finding 做确定性核验，返回带 verified / verify_note 的新数组及统计。 */
export function verifyFindings(findings = [], entries = []) {
  const out = findings.map(f => verifyOne(f, entries))
  const verifiedCount = out.filter(f => f.verified).length
  return { findings: out, verifiedCount, unverifiedCount: out.length - verifiedCount }
}

/* ---------------- Panel 多模型交叉聚合 ---------------- */

const VERDICT_RANK = { approve: 0, approve_with_changes: 1, request_changes: 2 }
const modelOf = r => r.model || r.meta?.model || ''

function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const tokens = new Set()
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) tokens.add(w)
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2))
  return tokens
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

function findingsMatch(a, b) {
  const fa = normPath(a.file).toLowerCase()
  const fb = normPath(b.file).toLowerCase()
  if (fa !== fb && basename(fa) !== basename(fb)) return false

  const ra = parseLineRange(a.line)
  const rb = parseLineRange(b.line)
  if (ra && rb && Math.max(0, Math.max(ra[0] - rb[1], rb[0] - ra[1])) <= 5) return true
  return jaccard(tokenize(a.msg), tokenize(b.msg)) >= 0.38
}

function clusterFindings(okResults, severityOrder) {
  const clusters = []
  for (const r of okResults) {
    const mName = modelOf(r)
    for (const f of r.findings || []) {
      const hit = clusters.find(c => !c.models.has(mName) && findingsMatch(c.rep, f))
      if (!hit) {
        clusters.push({ models: new Set([mName]), rep: { ...f } })
        continue
      }
      hit.models.add(mName)
      if (severityOrder[f.severity] < severityOrder[hit.rep.severity]) hit.rep = { ...f }
      else if (!hit.rep.line && f.line) hit.rep = { ...hit.rep, line: f.line }
      if (!hit.rep.evidence && f.evidence) hit.rep = { ...hit.rep, evidence: f.evidence }
      if (f.verified && !hit.rep.verified) hit.rep = { ...hit.rep, verified: true, verify_note: undefined }
    }
  }

  return clusters.map(c => {
    const confirmedBy = [...c.models]
    return {
      ...c.rep,
      agreement: confirmedBy.length >= 2 ? 'consensus' : 'single_model',
      confirmed_by: confirmedBy,
    }
  }).sort((a, b) => (
    severityOrder[a.severity] - severityOrder[b.severity] ||
    (a.agreement === b.agreement ? 0 : a.agreement === 'consensus' ? -1 : 1) ||
    (Boolean(a.verified) === Boolean(b.verified) ? 0 : a.verified ? -1 : 1)
  ))
}

/** 聚合多个独立审查模型的判定结果。 */
export function mergePanelVerdicts(results, severityOrder) {
  const okResults = results.filter(r => r.ok)
  const failedResults = results.filter(r => !r.ok)

  if (!okResults.length) {
    return {
      ok: false,
      error: failedResults.map(r => `${modelOf(r)}: ${r.error}`).join('；') || 'Panel 全部审查模型均调用失败',
      meta: { panel: { models: results.map(modelOf), succeeded: 0, failed: failedResults.length } },
    }
  }

  if (okResults.length === 1) {
    const sole = okResults[0]
    const failNote = failedResults.length ? `Panel 其余模型失败(${failedResults.map(modelOf).join(',')})，仅采信 ${modelOf(sole)}` : ''
    return {
      ...sole,
      meta: {
        ...sole.meta,
        note: [sole.meta?.note, failNote].filter(Boolean).join('；') || undefined,
        panel: { models: results.map(modelOf), succeeded: 1, failed: failedResults.length, degraded: failedResults.length > 0 },
      },
    }
  }

  const mergedFindings = clusterFindings(okResults, severityOrder)
  let verdict = null
  for (const r of okResults) {
    if (r.verdict && (!verdict || VERDICT_RANK[r.verdict] > VERDICT_RANK[verdict])) verdict = r.verdict
  }
  const passes = okResults.map(r => r.pass).filter(p => typeof p === 'boolean')
  const pass = passes.length ? !passes.some(p => p === false) : null
  const confs = okResults.map(r => r.confidence).filter(c => typeof c === 'number')
  const confidence = confs.length ? Number((confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(2)) : null

  const consensusCount = mergedFindings.filter(f => f.agreement === 'consensus').length
  const unverifiedCount = mergedFindings.filter(f => f.verified === false).length
  const totalLookupCalls = okResults.reduce((acc, r) => acc + (r.meta?.evidence?.lookup_calls || 0), 0)
  // 第二遍裁决的撤销记录按模型汇总（各模型独立裁决，不去重）
  const withdrawn = okResults.flatMap(r => r.withdrawn_findings || [])
  const adjStats = okResults.map(r => r.meta?.plan_adjudication).filter(Boolean)
  const sumAdj = adjStats.length
    ? adjStats.reduce((acc, s) => {
      for (const k of ['upheld', 'withdrawn', 'downgraded', 'new', 'unadjudicated', 'invalid']) {
        if (typeof s[k] === 'number') acc[k] = (acc[k] || 0) + s[k]
      }
      return acc
    }, {})
    : undefined

  return {
    ok: true,
    verdict,
    confidence,
    pass,
    summary: okResults.map(r => `[${modelOf(r)}] ${r.summary}`).filter(Boolean).join(' | ').slice(0, 320),
    findings: mergedFindings,
    ...(withdrawn.length ? { withdrawn_findings: withdrawn } : {}),
    meta: {
      model: okResults.map(modelOf).join('+'),
      mode: okResults[0].meta?.mode,
      verdict_derived: okResults.some(r => r.meta?.verdict_derived) || undefined,
      author_model_declared: okResults[0].meta?.author_model_declared,
      author_model: okResults[0].meta?.author_model,
      plan_provided: okResults.some(r => r.meta?.plan_provided) || undefined,
      plan_blind_first_pass: okResults.some(r => r.meta?.plan_blind_first_pass) || undefined,
      ...(sumAdj ? {
        plan_adjudication: {
          status: adjStats.every(s => s.status === 'applied') ? 'applied' : 'partial',
          models: adjStats.length,
          ...sumAdj,
        },
      } : {}),
      evidence: {
        ...okResults[0].meta?.evidence,
        ...(totalLookupCalls > 0 ? { lookup_calls: totalLookupCalls } : {}),
      },
      unverified_findings: unverifiedCount || undefined,
      panel: {
        models: results.map(modelOf),
        succeeded: okResults.length,
        failed: failedResults.length,
        consensus_findings: consensusCount,
        single_model_findings: mergedFindings.length - consensusCount,
        disagreement: new Set(okResults.map(r => r.verdict).filter(Boolean)).size > 1 || new Set(passes).size > 1,
      },
    },
  }
}
