#!/usr/bin/env node
// 统计审查采纳情况——CLAUDE.md 里"审查采纳率"这个可量化成果的取数脚本。
//
// 读两个文件：
//   ~/.dsh/ai-review/history.jsonl    每次审查一行（指标摘要）
//   ~/.dsh/ai-review/resolutions.jsonl 每次采纳声明一行（执行方自述）
//
// 只读，不改任何东西。采纳率的分母只算"裁判提了问题、执行方声明了处理结果"的那些 finding；
// 被 plan 撤销的条目不算分母（它没被要求改）。未声明处理的 finding 单独计数，
// 因为它们既不是"已修"也不是"没修"，混进去会让采纳率失真。
//
// 用法：
//   node scripts/review-stats.mjs            # 人读格式
//   node scripts/review-stats.mjs --json     # 机读格式

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const BASE = process.env.AI_REVIEW_HOME || path.join(os.homedir(), '.dsh', 'ai-review')

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，不让一行脏数据毁掉整份统计 */ }
  }
  return out
}

const history = readJsonl(path.join(BASE, 'history.jsonl'))
const resolutions = readJsonl(path.join(BASE, 'resolutions.jsonl'))
const json = process.argv.includes('--json')

const okRuns = history.filter(h => h.ok === true)
const failedRuns = history.filter(h => h.ok === false)
const withPlan = history.filter(h => h.plan_provided === true)

// 审查轮次被 plan 裁决过的：记下第一遍提了多少、撤了多少
//
// 两个口径都从 history.jsonl 的实测值确认过：
//   - plan_adjudication 可能只有 {status,error}（裁决超时失败），那时没有 withdrawn/upheld 计数；
//   - findings_count 是**累计**值 = 第一遍的 finding + 第二遍新增的，不是"裁决后保留数"。
//     裁决后保留 = upheld + downgraded（降级条目仍在 findings 里，只是严重度降了）。
let firstPassFindings = 0
let withdrawn = 0
let upheld = 0
let downgraded = 0
let newFromPlan = 0
let adjudicatedRuns = 0
let adjudicateFailed = 0
for (const h of history) {
  const pa = h.plan_adjudication
  if (!pa) continue
  if (pa.status !== 'applied') { adjudicateFailed++; continue }
  adjudicatedRuns++
  firstPassFindings += h.first_pass_findings ?? h.findings_count ?? 0
  withdrawn += pa.withdrawn ?? 0
  upheld += pa.upheld ?? 0
  downgraded += pa.downgraded ?? 0
  newFromPlan += pa.new ?? 0
}

// 采纳统计：只统计有执行方声明的 finding。
// 同一 review 允许多次补充声明（resolve.js 语义：查看时取最后一条），
// 所以先按 review_id 去重只留最后一行，再统计——否则改一次声明就重复计数。
const latestResolutions = new Map()
for (const r of resolutions) {
  if (r && r.review_id) latestResolutions.set(r.review_id, r)
}
const effectiveResolutions = [...latestResolutions.values()]
const declared = effectiveResolutions.flatMap(r => (r.items || []).map(i => ({
  id: i.id,
  action: i.action,
  severity: i.severity ?? null,
  review_id: r.review_id,
})))
const byAction = { fixed: 0, partially_fixed: 0, not_fixed: 0, disputed: 0, missing: 0 }
for (const d of declared) {
  if (d.action in byAction) byAction[d.action]++
  else byAction.missing++
}
const needsHuman = effectiveResolutions.filter(r => r.needs_human && r.needs_human.length).length
const humanReviewed = effectiveResolutions.filter(r => r.human_reviewed === true).length

// 未声明处理的 finding：声明过的 finding 数 vs 各次审查实际保留的 finding 数。
// 口径必须覆盖所有成功审查：plan 两遍审查的保留数 = upheld+downgraded+new
// （findings_count 是累计值不能直接用）；无 plan/裁决失败的保留数 = findings_count。
const declaredCount = byAction.fixed + byAction.partially_fixed + byAction.not_fixed + byAction.disputed
let keptFindingsAll = 0
for (const h of history) {
  if (h.ok !== true) continue
  const pa = h.plan_adjudication
  if (pa && pa.status === 'applied') keptFindingsAll += (pa.upheld ?? 0) + (pa.downgraded ?? 0) + (pa.new ?? 0)
  else keptFindingsAll += h.findings_count ?? 0
}
const undeclared = Math.max(0, keptFindingsAll - declaredCount)

// 采纳率口径（严格）：fixed 占已声明条目的比例。
// 分母只算"要求处理"的条目：fixed + partially_fixed + not_fixed + disputed。
// partially_fixed 只算部分修，不计入分子——口径宁可保守，不要虚高。
const actionable = byAction.fixed + byAction.partially_fixed + byAction.not_fixed + byAction.disputed
const adoptionRate = actionable === 0 ? null : byAction.fixed / actionable

// 按严重度看已修/未修
const sev = {}
for (const d of declared) {
  const s = d.severity || 'unknown'
  sev[s] = sev[s] || { fixed: 0, partially_fixed: 0, not_fixed: 0, disputed: 0 }
  if (d.action in sev[s]) sev[s][d.action]++
}

const report = {
  base: BASE,
  reviews: {
    total: history.length,
    ok: okRuns.length,
    failed: failedRuns.length,
    with_plan: withPlan.length,
    adjudicated: adjudicatedRuns,
    adjudicate_failed: adjudicateFailed,
    first_pass_findings: firstPassFindings,
    upheld: upheld,
    downgraded: downgraded,
    withdrawn_by_plan: withdrawn,
    new_from_plan: newFromPlan,
    kept_findings: keptFindingsAll,
  },
  adoption: {
    resolutions: effectiveResolutions.length,
    resolution_rows: resolutions.length,
    declared_findings: declaredCount,
    ...byAction,
    undeclared_findings: undeclared,
    adoption_rate: adoptionRate,
    needs_human_review_runs: needsHuman,
    human_reviewed_runs: humanReviewed,
  },
  by_severity: sev,
  models: countBy(okRuns.map(h => h.model)),
}

function countBy(list) {
  const m = {}
  for (const x of list) if (x) m[x] = (m[x] || 0) + 1
  return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]))
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const r = report.reviews
  const a = report.adoption
  console.log('审查统计（' + BASE + '）')
  console.log('  审查总次数      ' + r.total + '（成功 ' + r.ok + '，失败 ' + r.failed + '）')
  console.log('  带 plan 的审查   ' + r.with_plan + '，其中 ' + r.adjudicated + ' 次完成 plan 裁决' + (r.adjudicate_failed ? '，' + r.adjudicate_failed + ' 次裁决失败' : ''))
  console.log('  第一遍提出的问题 ' + r.first_pass_findings)
  console.log('  plan 裁决后      维持 ' + r.upheld + '，降级 ' + r.downgraded + '，新增 ' + r.new_from_plan + '，撤销 ' + r.withdrawn_by_plan + ' → 保留 ' + r.kept_findings)
  console.log('')
  console.log('采纳声明')
  console.log('  声明次数         ' + a.resolutions + ' 个审查（共 ' + a.resolution_rows + ' 行声明，按 review 取最后一条），覆盖 finding ' + a.declared_findings + ' 条')
  console.log('  已修 fixed       ' + a.fixed)
  console.log('  部分修 partially ' + a.partially_fixed)
  console.log('  未修 not_fixed   ' + a.not_fixed)
  console.log('  有异议 disputed  ' + a.disputed)
  console.log('  未声明处理       ' + a.undeclared_findings)
  console.log('  采纳率           ' + (a.adoption_rate === null ? 'n/a' : (a.adoption_rate * 100).toFixed(1) + '%') + '（fixed ÷ 已声明条目；部分修不计入分子）')
  console.log('  待人工复核的审查 ' + a.needs_human_review_runs + '，已人工复核 ' + a.human_reviewed_runs)
  if (Object.keys(report.by_severity).length) {
    console.log('')
    console.log('按严重度')
    for (const [s, v] of Object.entries(report.by_severity)) {
      console.log('  ' + s.padEnd(9) + '已修 ' + v.fixed + ' / 部分修 ' + v.partially_fixed + ' / 未修 ' + v.not_fixed + ' / 异议 ' + v.disputed)
    }
  }
  if (Object.keys(report.models).length) {
    console.log('')
    console.log('裁判模型使用')
    for (const [m, n] of Object.entries(report.models)) console.log('  ' + m + '  ' + n)
  }
}
