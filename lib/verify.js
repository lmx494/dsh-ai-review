/**
 * verify.js — 确定性反幻觉核验
 *
 * verifyFindings: 零 LLM 成本，把裁判返回的 file / line / evidence 与真实送审或补证内容逐条对账，
 * evidence 须命中所标行号附近（±2 行）才算 verified，防止编造行号/代码片段误导主 Agent。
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
