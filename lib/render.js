/**
 * render.js — 把审查结果排成人读的过程视图（纯函数，不调模型）
 *
 * 只做排版：第一遍盲审 → 第二遍按 plan 裁决 → 最终保留/撤销 → 执行方采纳声明。
 * 完整结构化数据仍附在视图之后，agent 读取不受影响。
 */

const SEV_LABEL = { critical: '严重', high: '高', medium: '中', low: '低' }
const VERDICT_LABEL = {
  approve: '通过',
  approve_with_changes: '通过，建议修改',
  request_changes: '需要修改',
}
const ADJ_LABEL = {
  upheld: '维持',
  downgraded: '降级',
  new: '第二遍新增',
  unadjudicated: '未裁决（按维持处理）',
}
const ACTION_LABEL = {
  fixed: '已修改',
  partially_fixed: '部分修改',
  not_fixed: '未修改',
  disputed: '有异议',
}

function where(f) {
  const file = f.file && f.file !== '(unspecified)' ? f.file : ''
  return file ? `${file}${f.line ? `:${f.line}` : ''}` : '（未定位）'
}

function passLabel(pass) {
  if (pass === true) return '满足'
  if (pass === false) return '未满足'
  return '未判定（没有 must_have）'
}

function findingLine(f) {
  const sev = SEV_LABEL[f.severity] || f.severity
  const from = f.first_severity ? `（原为${SEV_LABEL[f.first_severity] || f.first_severity}）` : ''
  const adj = f.adjudication ? ` ·${ADJ_LABEL[f.adjudication] || f.adjudication}` : ''
  const ver = f.verified === false ? ' ·引文未核验' : ''
  const agree = f.agreement === 'consensus' ? ' ·多模型共识' : ''
  const lines = [`- [${f.id || '?'}] ${sev}${from} ${where(f)}：${f.msg}${adj}${ver}${agree}`]
  if (f.hint) lines.push(`  建议：${f.hint}`)
  if (f.adjudication === 'downgraded' && f.adjudication_reason) {
    lines.push(`  降级理由：${f.adjudication_reason}`)
    if (f.plan_ref) lines.push(`  依据 plan：「${f.plan_ref}」`)
  }
  if (f.verified === false && f.verify_note) lines.push(`  核验：${f.verify_note}`)
  return lines.join('\n')
}

/** 审查结果 → Markdown 过程视图。 */
export function renderReview(r) {
  if (!r || typeof r !== 'object') return '（无审查结果）'
  if (!r.ok) {
    return [
      '## ai_review 失败',
      `原因：${r.error || '未知'}`,
      r.meta?.note ? `说明：${r.meta.note}` : '',
    ].filter(Boolean).join('\n')
  }

  const m = r.meta || {}
  const out = []
  out.push(`## ai_review ${r.review_id ? `\`${r.review_id}\`` : ''}`.trim())
  out.push(`结论：**${VERDICT_LABEL[r.verdict] || r.verdict}** · 硬性要求：${passLabel(r.pass)} · 裁判：${m.model || '?'}`)
  // 不展示裁判的自然语言总评：视图只由记录字段构成，总评仍在 JSON 里供程序使用

  if (m.review_passes === 2) {
    const fp = m.first_pass || {}
    const adj = m.plan_adjudication || {}
    out.push('')
    out.push('### 审查过程')
    out.push(`1. 第一遍盲审（不看 plan）：${VERDICT_LABEL[fp.verdict] || fp.verdict || '?'}，${fp.findings ?? '?'} 条问题`)
    if (adj.status === 'applied' || adj.status === 'partial') {
      const parts = [
        `维持 ${adj.upheld || 0}`,
        `撤销 ${adj.withdrawn || 0}`,
        `降级 ${adj.downgraded || 0}`,
        `新增 ${adj.new || 0}`,
      ]
      if (adj.unadjudicated) parts.push(`未裁决 ${adj.unadjudicated}`)
      if (adj.invalid) parts.push(`无效裁决 ${adj.invalid}（引用的 plan 原句不存在等，已按维持处理）`)
      out.push(`2. 第二遍按 plan 裁决：${parts.join('，')}`)
      if (adj.pass_locked_by_first_pass) out.push('   硬性要求未满足，已由第一遍锁定，plan 无权改变')
    } else {
      out.push(`2. 第二遍按 plan 裁决：未生效（${adj.status || '未执行'}），以第一遍结论为准`)
    }
  } else if (m.plan_provided === false) {
    out.push('')
    out.push('（未提供 plan，只做了一遍审查）')
  }

  out.push('')
  out.push(`### 保留的问题（${(r.findings || []).length}）`)
  out.push((r.findings || []).length ? r.findings.map(findingLine).join('\n') : '- 无')

  const wd = r.withdrawn_findings || []
  if (wd.length) {
    out.push('')
    out.push(`### 按 plan 撤销的问题（${wd.length}）`)
    for (const f of wd) {
      out.push(`- [${f.id || '?'}] ${SEV_LABEL[f.severity] || f.severity} ${where(f)}：${f.msg}`)
      if (f.adjudication_reason) out.push(`  撤销理由：${f.adjudication_reason}`)
      if (f.plan_ref) out.push(`  依据 plan：「${f.plan_ref}」`)
    }
  }

  const notes = [m.note].filter(Boolean)
  if (notes.length) {
    out.push('')
    out.push(`说明：${notes.join('；')}`)
  }
  if (r.review_id && (r.findings || []).length) {
    out.push('')
    out.push(`执行方处理完后，用 \`ai_review_resolve\` 按 id 逐条声明采纳情况（review_id: \`${r.review_id}\`）。`)
  }
  return out.join('\n')
}

/** 采纳声明结果 → Markdown 视图。 */
export function renderResolution(res) {  if (!res || typeof res !== 'object') return '（无采纳记录）'
  if (!res.ok) return `## ai_review_resolve 失败\n原因：${res.error || '未知'}`

  const s = res.stats || {}
  const out = []
  out.push(`## 采纳情况 \`${res.review_id}\``)
  out.push(`已修改 ${s.fixed || 0} · 部分修改 ${s.partially_fixed || 0} · 未修改 ${s.not_fixed || 0} · 有异议 ${s.disputed || 0} · 未声明 ${s.missing || 0}`)
  if (res.saved === false) {
    out.push('', '⚠ 本次声明未能写入磁盘（resolutionsFile 不可写）——不会出现在记录卡片里，请检查 ai-review 配置。')
  }

  out.push('')
  for (const it of res.items || []) {
    const act = ACTION_LABEL[it.action] || '未声明'
    out.push(`- [${it.id}] ${SEV_LABEL[it.severity] || it.severity || ''} ${it.msg || ''} → **${act}**`)
    if (it.reason) out.push(`  理由：${it.reason}`)
    if (it.change) out.push(`  改动：${it.change}`)
    for (const flag of it.flags || []) out.push(`  ⚠ ${flag}`)
  }

  if ((res.needs_human || []).length) {
    const byId = new Map((res.items || []).map(it => [it.id, it]))
    out.push('')
    out.push(`### 需要人工复核（${res.needs_human.length}）`)
    out.push('以下"未修改/有异议/未声明"是执行方的自述，未经审查，不能当作结论：')
    for (const id of res.needs_human) {
      const it = byId.get(id) || {}
      out.push(`- ${id}${it.msg ? `：${it.msg}` : ''}`)
    }
  }
  if ((res.unknown_ids || []).length) {
    out.push('')
    out.push(`忽略了不存在的 id：${res.unknown_ids.join('、')}`)
  }
  return out.join('\n')
}

/* ---------------- 存档记录卡片（ai_review_record） ---------------- */

const ACTION_SHORT = { fixed: '已修改', partially_fixed: '部分修改', not_fixed: '未修改', disputed: '有异议' }

/**
 * 审查存档 + 采纳记录 → 紧凑卡片。
 * 全部由记录拼接，不经过模型；界面能看到的文字都来自这里。
 */
export function renderRecordCard(record, resolution) {
  if (!record) return '（没有找到审查记录）'
  const m = record.meta || record
  const fp = record.first_pass || m.first_pass || {}
  const adj = record.plan_adjudication || m.plan_adjudication || {}
  const passes = record.review_passes ?? m.review_passes
  const model = record.model || m.model || '?'
  const byId = new Map(((resolution && resolution.items) || []).map(it => [it.id, it]))
  const out = []

  out.push(`**审查记录 ${record.review_id}** · ${VERDICT_LABEL[record.verdict] || record.verdict || '?'} · 裁判 ${model}`)
  out.push(`对象：${record.goal ? String(record.goal).slice(0, 80) : '（未记录）'}`)

  if (passes === 2) {
    const parts = [`维持 ${adj.upheld || 0}`, `撤销 ${adj.withdrawn || 0}`, `降级 ${adj.downgraded || 0}`, `新增 ${adj.new || 0}`]
    if (adj.unadjudicated) parts.push(`未裁决 ${adj.unadjudicated}`)
    out.push(`第一遍 ${fp.findings ?? '?'} 条（盲审）→ 第二遍 ${parts.join(' · ')}`)
  } else {
    out.push(`单遍审查 · ${(record.findings || []).length} 条`)
  }

  if (resolution) {
    const s = resolution.stats || {}
    const parts = [`已修改 ${s.fixed || 0}`]
    if (s.partially_fixed) parts.push(`部分 ${s.partially_fixed}`)
    if (s.not_fixed) parts.push(`未修改 ${s.not_fixed}`)
    if (s.disputed) parts.push(`异议 ${s.disputed}`)
    if (s.missing) parts.push(`未声明 ${s.missing}`)
    out.push(`采纳：${parts.join(' · ')}`)
  } else {
    out.push('采纳：尚无声明')
  }

  const kept = record.findings || []
  const withdrawn = record.withdrawn_findings || []
  const human = new Set((resolution && resolution.needs_human) || [])

  if (kept.length) {
    out.push('', '**保留**')
    for (const f of kept) {
      const r = byId.get(f.id)
      const tag = r ? ACTION_SHORT[r.action] || '未声明' : '未声明'
      const sev = SEV_LABEL[f.severity] || f.severity
      out.push(`- ${f.id} [${sev}] ${where(f)} ${f.msg} — ${tag}${human.has(f.id) ? ' · 待人工复核' : ''}`)
      if (r && r.reason) out.push(`  理由：${r.reason}`)
      if (r && r.change) out.push(`  改动：${r.change}`)
    }
  } else {
    out.push('', '没有保留的问题。')
  }

  if (withdrawn.length) {
    out.push('', '**按 plan 撤销**')
    for (const f of withdrawn) {
      out.push(`- ${f.id} [${SEV_LABEL[f.severity] || f.severity}] ${where(f)} ${f.msg}`)
      if (f.adjudication_reason) out.push(`  理由：${f.adjudication_reason}`)
      if (f.plan_ref) out.push(`  依据：「${f.plan_ref}」`)
    }
  }

  const notes = []
  if (m.note) notes.push(m.note)
  if (adj.status === 'failed' || adj.status === 'unparseable') notes.push('第二遍裁决未生效，按第一遍结论记录')
  if (notes.length) out.push('', `说明：${notes.join('；')}`)

  return out.join('\n')
}

/* ---------------- 裁决循环视图（ai_adjudicate） ---------------- */

const ADJ_STATUS_LABEL = {
  active: '进行中',
  passed: '裁决通过',
  escalated: '已升级给用户',
  accepted: '人工已采纳',
  redo_required: '打回重做',
  judge_error: '裁判调用失败',
  persist_error: '状态保存失败',
}

/** ai_adjudicate 结果 → Markdown 视图（只排版，完整 JSON 仍附后）。 */
export function renderAdjudication(r) {
  if (!r || typeof r !== 'object') return '（无裁决结果）'
  if (!r.ok) {
    return [
      '## ai_adjudicate 失败',
      `原因：${r.error || '未知'}`,
      r.run_id ? `运行：${r.run_id}（状态 ${ADJ_STATUS_LABEL[r.status] || r.status || '?'}）` : '',
    ].filter(Boolean).join('\n')
  }
  const out = [`## ai_adjudicate \`${r.run_id}\``, `状态：**${ADJ_STATUS_LABEL[r.status] || r.status}**`]
  if (r.attempt != null) out.push(`本次尝试：第 ${r.attempt} 次`)
  if (r.review_id) out.push(`审查记录：\`${r.review_id}\`（可用 ai_review_record / ai_review_resolve 跟进）`)
  if (r.verdict) out.push(`裁判结论：${VERDICT_LABEL[r.verdict] || r.verdict} · 硬性要求：${passLabel(r.pass)}`)
  if (r.summary) out.push(`总评：${r.summary}`)

  if (r.status === 'redo_required' && r.redo_brief) {
    out.push('', '### 打回要求（交给执行模型逐条修正）', r.redo_brief)
  }
  if (r.status === 'escalated') {
    out.push('', '### 已升级给用户决定')
    for (const [i, opt] of (r.options || []).entries()) out.push(`${i + 1}. ${opt}`)
    out.push('', '请把审查结论与选项如实转告用户，由用户拍板。')
  }
  const findings = r.findings || []
  if (findings.length) {
    out.push('', `### 问题（${findings.length}）`)
    out.push(findings.slice(0, 10).map((f) => {
      const sev = SEV_LABEL[f.severity] || f.severity
      const where = f.file && f.file !== '(unspecified)' ? `${f.file}${f.line ? `:${f.line}` : ''}` : '（未定位）'
      return `- ${f.id ? `[${f.id}] ` : ''}[${sev}] ${where}：${f.msg}`
    }).join('\n'))
  }
  if (r.note) out.push('', `说明：${r.note}`)
  return out.join('\n')
}
