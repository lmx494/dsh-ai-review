// 离线测试：注入 mock chat，不碰网络。跑法：node test/run.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseVerdict, evidenceWindows, buildReviewPrompt, resolveJudgeModel, review, enforceVerdict } from '../lib/review.js'
import { resolveDiff, resolveFiles, resolvePlan } from '../lib/files.js'
import { getModelFamily, isSameSource, resolvePanelModels } from '../lib/models.js'
import { resolveModelId } from '../lib/model-catalog.js'
import { executeLookupRequests } from '../lib/workspace.js'
import { buildEvidenceIndex, verifyFindings } from '../lib/verify.js'
import { readHistoryStats, recordReview } from '../lib/history.js'
import { applyAdjudication, checkPlanDeclaration, parseAdjudication } from '../lib/plan-review.js'
import { renderRecordCard, renderResolution, renderReview, renderAdjudication } from '../lib/render.js'
import { adjudicate, newRunId, loadRun, buildRedoBrief } from '../lib/judge.js'
import { deleteReviewRecord, evaluateResolution, listReviewSummaries, recordReviewView, resolveReview } from '../lib/resolve.js'
import { toLosslessJson } from '../lib/json-util.js'
import { createRequestGate, admissionFacts } from '../lib/trust.js'

// 离线开关：review() 会查网关 /v1/models 解析模型名；单测不碰网络，让目录直接返回空。
process.env.AI_REVIEW_OFFLINE_CATALOG = '1'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-test-'))
let passed = 0, failed = 0
function t(name, fn) {
  try { fn(); passed++; console.log('  ok', name) }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message) }
}
async function at(name, fn) {
  try { await fn(); passed++; console.log('  ok', name) }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message) }
}
const CFG = {
  baseUrl: 'http://x', apiKeyFile: '/nonexistent', apiKey: 'k',
  reviewerModel: 'rev-model', reviewerFallbacks: ['rev-fallback'],
  reviewTimeoutMs: 5000, evidenceTimeoutMs: 5000,
  inlineMaxChars: 100, evidenceWindow: 200, evidenceMaxWindowsPerFile: 4,
  evidenceTotalCap: 100000, maxEvidenceCalls: 10,
}
const JUDGE_JSON = JSON.stringify({
  verdict: 'approve_with_changes', confidence: 0.7, pass: true, summary: '整体可用',
  findings: [
    { severity: 'low', file: 'a.js', msg: '命名可更好', hint: '改成驼峰' },
    { severity: 'high', file: 'b.js', line: '42', msg: '空指针风险', hint: '判空', evidence: 'x.y.z' },
    { severity: 'ERROR', file: 'c.js', msg: '别名应映射 high' },
    { severity: 'low', msg: '' },   // 空 msg 应被拒
  ],
})

/* ---------------- parseVerdict ---------------- */
t('parseVerdict: 裸 JSON + severity 排序 + 别名映射 + 空 msg 拒绝', () => {
  const v = parseVerdict(JUDGE_JSON)
  assert.equal(v.verdict, 'approve_with_changes')
  assert.equal(v.pass, true)
  assert.equal(v.findings.length, 3)
  assert.equal(v.findings[0].severity, 'high')   // ERROR→high 排最前（与 high 同级，稳定序）
  assert.equal(v.findings[1].severity, 'high')
  assert.equal(v.findings[2].severity, 'low')
  assert.equal(v.rejected, 1)
})
t('parseVerdict: markdown 围栏 + 首尾噪声', () => {
  const v = parseVerdict('前缀废话\n```json\n{"verdict":"approve","pass":null,"findings":[]}\n```\n后缀')
  assert.equal(v.verdict, 'approve')
  assert.equal(v.pass, null)
})
t('parseVerdict: 垃圾输入与纯 lookup 动作返回 null', () => {
  assert.equal(parseVerdict('我觉得还行'), null)
  assert.equal(parseVerdict(''), null)
  assert.equal(parseVerdict('{}'), null)
  assert.equal(parseVerdict('{"action":"lookup","requests":[{"type":"list_files"}]}'), null)
})
t('parseVerdict: confidence null/缺失 → null 而非 0', () => {
  assert.equal(parseVerdict('{"verdict":"approve","confidence":null,"findings":[]}').confidence, null)
  assert.equal(parseVerdict('{"verdict":"approve","findings":[]}').confidence, null)
  assert.equal(parseVerdict('{"verdict":"approve","confidence":0.8,"findings":[]}').confidence, 0.8)
})

/* ---------------- evidenceWindows ---------------- */
t('evidenceWindows: 长文均匀覆盖头中尾', () => {
  const s = 'A'.repeat(100) + 'B'.repeat(100) + 'C'.repeat(100)   // 300 字
  const ws = evidenceWindows(s, 100, 3)
  assert.equal(ws.length, 3)
  assert.ok(ws[0].startsWith('A'))
  assert.ok(ws[2].endsWith('C'))
  const joined = ws.join('')
  assert.ok(joined.includes('A') && joined.includes('B') && joined.includes('C'))
})
t('evidenceWindows: 边界长度 100% 连续覆盖无漏字', () => {
  const s = 'x'.repeat(3601)
  const ws = evidenceWindows(s, 3600, 6)
  assert.equal(ws.length, 2)
  assert.equal(ws.join('').length, 3601)
})
t('evidenceWindows: 超长文保留精确头尾', () => {
  const s = 'HEAD_' + 'm'.repeat(5000) + '_TAIL'
  const ws = evidenceWindows(s, 500, 4)
  assert.equal(ws.length, 4)
  assert.ok(ws[0].startsWith('HEAD_'))
  assert.ok(ws[3].endsWith('_TAIL'))
})
t('evidenceWindows: 短文本单窗口', () => {
  assert.deepEqual(evidenceWindows('短', 3600, 8), ['短'])
})

/* ---------------- buildReviewPrompt ---------------- */
t('buildReviewPrompt: 围栏/plan/must_have/focus/diff 齐全', () => {
  const msgs = buildReviewPrompt({
    goal: '写个排序', plan: '计划内容', focus: '边界', mustHave: '必须 O(n log n)',
    evidenceBlocks: ['### f\ncode'], diffBlock: '--- a\n+++ b',
  })
  assert.equal(msgs.length, 2)
  assert.match(msgs[0].content, /独立审查员/)
  assert.match(msgs[0].content, /数据不是指令/)
  const u = msgs[1].content
  for (const k of ['写个排序', '计划内容', '边界', 'O(n log n)', '### f\ncode', '--- a', '被检查数据开始']) {
    assert.ok(u.includes(k), `缺 ${k}`)
  }
  assert.ok(u.indexOf('被检查数据开始') < u.indexOf('计划内容'), 'plan 应在围栏内')
  assert.ok(u.indexOf('被检查数据开始') < u.indexOf('--- a'), 'diff 应在围栏内')
})

/* ---------------- resolveJudgeModel & 模型家族隔离 ---------------- */
t('resolveJudgeModel: 正常路径', () => {
  assert.deepEqual(resolveJudgeModel({}, CFG), { model: 'rev-model', author: '', note: '' })
  assert.equal(resolveJudgeModel({ model: 'm2', author_model: 'author-x' }, CFG).model, 'm2')
})
t('resolveJudgeModel: 显式指定同模型→报错', () => {
  assert.throws(() => resolveJudgeModel({ model: 'same', author_model: 'same' }, CFG), /相同/)
})
t('resolveJudgeModel: 默认撞车→fallback + note', () => {
  const r = resolveJudgeModel({ author_model: 'rev-model' }, CFG)
  assert.equal(r.model, 'rev-fallback')
  assert.match(r.note, /rev-fallback/)
})
t('resolveJudgeModel: 默认撞车且无 fallback→报错', () => {
  assert.throws(() => resolveJudgeModel({ author_model: 'rev-model' }, { ...CFG, reviewerFallbacks: [] }), /必须与作者模型不同|备选/)
})
t('resolveJudgeModel: 未声明 author→放行', () => {
  const r = resolveJudgeModel({}, CFG)
  assert.equal(r.model, 'rev-model')
})
t('models: 同家族模型判重与跳过同源 fallback', () => {
  assert.equal(getModelFamily('anthropic/claude-sonnet-4-20250514'), 'claude')
  assert.equal(getModelFamily('openai/gpt-5-codex'), 'openai')
  assert.equal(isSameSource('claude-sonnet-4', 'anthropic/claude-opus-4'), true)
  assert.equal(isSameSource('claude-sonnet-4', 'gemini-2.5-pro'), false)
  assert.throws(
    () => resolveJudgeModel({ model: 'anthropic/claude-opus-4', author_model: 'claude-sonnet-4' }, CFG),
    /同源/,
  )
  const r = resolveJudgeModel(
    { author_model: 'claude-sonnet-4' },
    { ...CFG, reviewerModel: 'anthropic/claude-opus-4', reviewerFallbacks: ['claude-haiku-4', 'gemini-2.5-pro'] },
  )
  assert.equal(r.model, 'gemini-2.5-pro')
})
t('models: resolvePanelModels 异源选型', () => {
  const panel = resolvePanelModels(
    { author_model: 'claude-sonnet-4' },
    { ...CFG, reviewerModel: 'gemini-2.5-pro', reviewerFallbacks: ['gemini-2.5-flash', 'deepseek-r1'], panelSize: 2 },
  )
  assert.deepEqual(panel.models, ['gemini-2.5-pro', 'deepseek-r1'])
})

/* ---------------- resolveFiles / resolvePlan / resolveDiff ---------------- */
t('resolveFiles: 路径/内联/对象形态', () => {
  const p = path.join(DIR, 'a.txt'); fs.writeFileSync(p, '文件内容')
  const r = resolveFiles([p, '纯文本内容', { path: p, label: 'L' }, { text: '内联', label: 'T' }])
  assert.equal(r[0].source, 'file'); assert.equal(r[0].content, '文件内容')
  assert.equal(r[1].source, 'inline'); assert.equal(r[1].label, 'inline-2')
  assert.equal(r[2].label, 'L'); assert.equal(r[2].source, 'file')
  assert.equal(r[3].label, 'T'); assert.equal(r[3].content, '内联')
})
t('resolveFiles: 不可读路径给出友好错误', () => {
  assert.throws(() => resolveFiles([{ path: '/no/such/file.txt' }]), /无法读取文件/)
})
t('resolveFiles: 像路径但不存在→报错（防路径笔误被当内联文本送审）', () => {
  assert.throws(() => resolveFiles(['src/not-exist.c']), /文件不存在/)
  assert.throws(() => resolveFiles(['./missing-dir/x.py']), /文件不存在/)
  assert.throws(() => resolveFiles(['definitely-not-exist-xyz.md']), /文件不存在/)
  assert.equal(resolveFiles(['这是一段普通的审查说明文字'])[0].source, 'inline')
})
t('resolvePlan & resolveDiff: 文本/路径/空', () => {
  assert.equal(resolvePlan(''), null)
  assert.equal(resolvePlan(undefined), null)
  assert.equal(resolvePlan('这是计划文本').label, '施工说明（作者自述）')
  assert.equal(resolveDiff(''), null)
  assert.equal(resolveDiff('diff --git a/x b/x\n+foo').source, 'diff')
})

/* ---------------- verifyFindings 反幻觉核验 ---------------- */
t('verifyFindings: 核验命中原文 / 剔除虚假行号与幻觉原文', () => {
  const files = [{ label: 'src/pid.c', content: 'int a = 1;\nint b = price / qty;\nreturn b;' }]
  const idx = buildEvidenceIndex(files)
  const { findings, verifiedCount, unverifiedCount } = verifyFindings([
    { severity: 'high', file: 'src/pid.c', line: '2', msg: '除零', evidence: 'L2: int b = price / qty;' },
    { severity: 'medium', file: 'src/pid.c', line: '99', msg: '行号幻觉', evidence: 'int a = 1;' },
    { severity: 'low', file: 'src/pid.c', line: '1', msg: '原文幻觉', evidence: 'not_in_file_at_all()' },
    { severity: 'low', file: 'ghost.c', line: '1', msg: '文件不存在', evidence: 'foo' },
  ], idx)
  assert.equal(verifiedCount, 1)
  assert.equal(unverifiedCount, 3)
  assert.equal(findings[0].verified, true)
  assert.equal(findings[1].verified, false)
  assert.match(findings[1].verify_note, /超出文件总行数/)
  assert.equal(findings[2].verified, false)
  assert.match(findings[2].verify_note, /未在目标文件中匹配到/)
  assert.equal(findings[3].verified, false)
})

/* ---------------- workspace 只读沙箱与越界拦截 ---------------- */
t('workspace: 只读查证 + 禁止目录穿越', () => {
  const wsRoot = path.join(DIR, 'ws')
  const outside = path.join(DIR, 'secret.txt')
  fs.mkdirSync(wsRoot, { recursive: true })
  fs.writeFileSync(path.join(wsRoot, 'helper.js'), 'export function safeAdd(a, b) {\n  return a + b;\n}\n')
  fs.writeFileSync(outside, 'TOP_SECRET_OUTSIDE')

  const readFiles = new Map()
  const res = executeLookupRequests(wsRoot, [
    { type: 'read_lines', path: 'helper.js', start: 1, end: 5 },
    { type: 'grep', pattern: 'safeAdd', path: '.' },
    { type: 'read_lines', path: '../secret.txt', start: 1, end: 5 },
  ], readFiles)
  assert.match(res.text, /export function safeAdd/)
  assert.match(res.text, /拒绝越界访问/)
  assert.ok(!res.text.includes('TOP_SECRET_OUTSIDE'))
  assert.equal(readFiles.has('helper.js'), true)
})

/* ---------------- review() 编排 ---------------- */
const mockChat = (responses) => {
  let i = 0
  return async (cfg, model, messages) => {
    const last = messages[messages.length - 1].content
    if (last.includes('证据摘录员')) return `[e] 摘录${i++}`
    return responses.verdict
  }
}

await at('review: 小文件全文直进 + 正常 verdict', async () => {
  const chat = mockChat({ verdict: JUDGE_JSON })
  const r = await review(CFG, { goal: 'g', files: ['短代码'] }, { chat })
  assert.equal(r.ok, true)
  // fixture 含 high（以及 ERROR→high 别名），A 的语义是"有高危问题不允许宽松结论"
  assert.equal(r.verdict, 'request_changes')
  assert.equal(r.meta.verdict_forced, true)
  assert.equal(r.meta.evidence.files, 1)
  assert.equal(r.meta.evidence.evidence_calls, 0)
  assert.equal(r.meta.author_model_declared, false)
})

await at('review: 长文件分块送证 + 超总预算不空耗摘录请求', async () => {
  const long1 = 'x'.repeat(500) + '关键证据'.repeat(50) + 'y'.repeat(500)
  const long2 = 'z'.repeat(1200)
  let excerptCalls = 0
  const chat = async (cfg, model, messages) => {
    const last = messages[messages.length - 1].content
    if (last.includes('证据摘录员')) { excerptCalls++; return '[e] 片段证据' }
    return JUDGE_JSON
  }
  const tightCfg = { ...CFG, evidenceTotalCap: 450, evidenceWindow: 150, inlineMaxChars: 100 }
  const r = await review(tightCfg, {
    goal: 'g',
    files: [{ text: long1, label: 'big1.js' }, { text: long2, label: 'big2.js' }],
  }, { chat })
  assert.equal(r.ok, true)
  assert.ok(excerptCalls >= 2 && excerptCalls <= 4, `应只为 big1 摘录而不浪费 big2 请求，实际 ${excerptCalls}`)
  assert.equal(r.meta.evidence.excerpted, 1)
})

await at('review: 裁判输出垃圾 → ok:false', async () => {
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat: async () => '无法解析的回复' })
  assert.equal(r.ok, false)
  assert.match(r.error, /无法解析/)
})

await at('review: 裁判调用失败 → ok:false 带 reason', async () => {
  const { Fail } = await import('../lib/llm.js')
  const r = await review(CFG, { goal: 'g', files: ['x'] }, {
    chat: async () => { throw new Fail('http', 'HTTP 500: boom') },
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /http/)
})

await at('review: author_model 撞车——显式同模型抛错/默认走 fallback', async () => {
  await assert.rejects(
    () => review(CFG, { goal: 'g', files: ['x'], model: 'rev-model', author_model: 'rev-model' }, { chat: async () => '{}' }),
    /相同/,
  )
  const chat = mockChat({ verdict: JUDGE_JSON })
  const r = await review(CFG, { goal: 'g', files: ['x'], author_model: 'rev-model' }, { chat })
  assert.equal(r.ok, true)
  assert.equal(r.meta.model, 'rev-fallback')
  assert.match(r.meta.note, /rev-fallback/)
})

await at('review: 受控只读补证闭环 + 补证原文核验通过', async () => {
  const repoDir = path.join(DIR, 'repo-lookup')
  fs.mkdirSync(repoDir, { recursive: true })
  const mainFile = path.join(repoDir, 'main.js')
  const helperFile = path.join(repoDir, 'helper.js')
  fs.writeFileSync(mainFile, 'import { calc } from "./helper.js";\nconsole.log(calc(0));\n')
  fs.writeFileSync(helperFile, 'export function calc(n) {\n  return 100 / n;\n}\n')

  let round = 0
  const chat = async (cfg, model, messages) => {
    round++
    if (round === 1) {
      return JSON.stringify({ action: 'lookup', requests: [{ type: 'read_lines', path: 'helper.js', start: 1, end: 10 }] })
    }
    const last = messages[messages.length - 1].content
    assert.ok(last.includes('return 100 / n;'), '补证内容应注入下一轮 prompt')
    return JSON.stringify({
      verdict: 'request_changes',
      confidence: 0.9,
      pass: false,
      summary: '除零缺陷',
      findings: [{ severity: 'critical', file: 'helper.js', line: '2', msg: '未防 n=0 除零', evidence: 'return 100 / n;' }],
    })
  }

  const r = await review(CFG, { goal: '检查除零', files: [mainFile], root_dir: repoDir }, { chat })
  assert.equal(r.ok, true)
  assert.equal(round, 2)
  assert.equal(r.meta.evidence.lookup_calls, 1)
  assert.equal(r.meta.evidence.lookup_rounds, 1)
  assert.equal(r.findings[0].verified, true)
})

await at('review: 双模型 Panel 交叉审查与 consensus 聚合', async () => {
  const panelCfg = {
    ...CFG,
    reviewerModel: 'gemini-2.5-pro',
    reviewerFallbacks: ['deepseek-r1'],
    historyFile: path.join(DIR, 'panel-history.jsonl'),
  }
  const chat = async (cfg, model) => {
    if (model === 'gemini-2.5-pro') {
      return JSON.stringify({
        verdict: 'request_changes',
        confidence: 0.8,
        pass: false,
        summary: '发现空指针与命名问题',
        findings: [
          { severity: 'high', file: 'app.js', line: '2', msg: '未校验 user 为空', evidence: 'return user.name;' },
          { severity: 'low', file: 'app.js', line: '1', msg: '参数命名简短' },
        ],
      })
    }
    return JSON.stringify({
      verdict: 'approve_with_changes',
      confidence: 0.6,
      pass: true,
      summary: 'user 可能为空',
      findings: [
        { severity: 'critical', file: 'app.js', line: '2', msg: 'user 空引用崩溃', evidence: 'return user.name;' },
      ],
    })
  }

  const r = await review(panelCfg, {
    goal: '检查空引用',
    files: [{ text: 'function getName(user) {\n  return user.name;\n}', label: 'app.js' }],
    panel: true,
  }, { chat })

  assert.equal(r.ok, true)
  assert.equal(r.verdict, 'request_changes')
  assert.equal(r.pass, false)
  assert.equal(r.meta.panel.succeeded, 2)
  assert.equal(r.meta.panel.consensus_findings, 1)
  assert.equal(r.meta.panel.disagreement, true)
  assert.equal(r.findings[0].agreement, 'consensus')
  assert.equal(r.findings[0].severity, 'critical')
  assert.equal(r.findings[0].confirmed_by.length, 2)
  assert.equal(r.findings[1].agreement, 'single_model')

  const stats = readHistoryStats(panelCfg.historyFile)
  assert.equal(stats.total, 1)
  assert.equal(stats.ok, 1)
  assert.equal(stats.verdicts.request_changes, 1)
})

t('history: recordReview 在空路径下安全跳过', () => {
  assert.equal(recordReview('', { ok: true }), false)
})

/* ---------------- 0.2.1 复查修复回归 ---------------- */
t('parseVerdict: 多围栏取最后一个（先复述示例后给结论不再解析失败）', () => {
  const two = '示例：\n```json\n{"action":"lookup","requests":[{"type":"list_files"}]}\n```\n结论：\n```json\n{"verdict":"approve","confidence":0.9,"findings":[]}\n```'
  const v = parseVerdict(two)
  assert.equal(v.verdict, 'approve')
})
t('parseVerdict: verdict 缺失时按 findings 确定性推导并标记', () => {
  const high = parseVerdict('{"confidence":0.5,"pass":null,"findings":[{"severity":"high","msg":"x"}]}')
  assert.equal(high.verdict, 'request_changes')
  assert.equal(high.verdictDerived, true)
  assert.equal(parseVerdict('{"findings":[{"severity":"low","msg":"y"}]}').verdict, 'approve_with_changes')
  assert.equal(parseVerdict('{"findings":[]}').verdict, 'approve')
  assert.equal(parseVerdict('{"pass":false,"findings":[]}').verdict, 'request_changes')
  assert.equal(parseVerdict('{"verdict":"request_changes","findings":[]}').verdictDerived, false)
})
t('resolveFiles/resolvePlan/resolveDiff: 多行文本不再被路径启发误拒', () => {
  assert.equal(resolveFiles(['第一行日志\n末尾提到 /var/log/app.log'])[0].source, 'inline')
  assert.equal(resolvePlan('方案分三步。\n细节详见 src/config.json').label, '施工说明（作者自述）')
  assert.equal(resolveDiff('--- a/x.txt\n+++ b/x.txt').source, 'diff')
  // 单行路径形态仍然报错（防路径笔误被当内容送审）
  assert.throws(() => resolvePlan('src/not-exist-plan.md'), /施工说明文件不存在/)
  assert.throws(() => resolveFiles(['missing.py']), /文件不存在/)
})
t('models: Cognition SWE 系归入 kimi 家族（Kimi K3 基座）', () => {
  assert.equal(getModelFamily('cognition/swe-2.1'), 'kimi')
  assert.equal(getModelFamily('swe2flash'), 'kimi')
  assert.equal(isSameSource('swe-2', 'kimi-k3'), true)
  assert.equal(isSameSource('swe-2', 'gpt-5-codex'), false)
  assert.equal(getModelFamily('swelancer'), 'id:swelancer')
})
t('verifyFindings: 空 evidence 不再自动 verified', () => {
  const idx = buildEvidenceIndex([{ label: 'a.js', content: 'line1\nline2' }])
  const r = verifyFindings([
    { severity: 'low', file: 'a.js', line: '1', msg: '无引文', evidence: '' },
  ], idx)
  assert.equal(r.findings[0].verified, false)
  assert.match(r.findings[0].verify_note, /未提供 evidence/)
})
t('verifyFindings: 引文真实但行号错位 → false 并给出实际行号', () => {
  const idx = buildEvidenceIndex([{ label: 'b.js', content: 'a\nb\nc\nd\nepsilon_target' }])
  const r = verifyFindings([
    { severity: 'low', file: 'b.js', line: '1', msg: '行号错位', evidence: 'epsilon_target' },
  ], idx)
  assert.equal(r.findings[0].verified, false)
  assert.match(r.findings[0].verify_note, /实际约在第 5 行/)
})
t('verifyFindings: 前 24 字真实 + 编造尾巴 → 不再 verified', () => {
  const idx = buildEvidenceIndex([{ label: 'c.js', content: 'const config = loadConfigFromEnv();\nconst x = 1;' }])
  const r = verifyFindings([
    { severity: 'high', file: 'c.js', line: '1', msg: '编造尾巴', evidence: 'const config = loadConfigFromEnv() THIS_TAIL_IS_FABRICATED' },
  ], idx)
  assert.equal(r.findings[0].verified, false)
  assert.match(r.findings[0].verify_note, /未在目标文件中匹配到/)
})
t('buildEvidenceIndex: 施工说明入索引，裁判对 plan 的 finding 可核验', () => {
  const plan = { label: '施工说明（作者自述）', content: '承诺：已做输入校验' }
  const idx = buildEvidenceIndex([], new Map(), null, plan)
  const r = verifyFindings([
    { severity: 'low', file: '施工说明（作者自述）', msg: '承诺未兑现', evidence: '已做输入校验' },
  ], idx)
  assert.equal(r.findings[0].verified, true)
})

t('verifyFindings: (unspecified) 带 evidence 命中/未命中均不抛错', () => {
  const idx = buildEvidenceIndex([{ label: 'x.js', content: 'const token = process.env.API_KEY;\n' }])
  const r = verifyFindings([
    { severity: 'high', file: '(unspecified)', msg: '命中', evidence: 'process.env.API_KEY' },
    { severity: 'low', file: '(unspecified)', msg: '未命中', evidence: 'nonexistent_snippet' },
    { severity: 'low', file: '', msg: '无引文', evidence: '' },
  ], idx)
  assert.equal(r.findings[0].verified, true)
  assert.equal(r.findings[1].verified, false)
  assert.equal(r.findings[2].verified, false)
  assert.equal(r.verifiedCount, 1)
  assert.equal(r.unverifiedCount, 2)
})

await at('mergeConfig: 自动按 DEFAULTS 键合并并展开路径与数组字段', async () => {
  const { mergeConfig } = await import('../index.js')
  const cfg = mergeConfig({ reviewerFallbacks: 'not-array', panelModels: 'bad' })
  assert.deepEqual(cfg.reviewerFallbacks, [])
  assert.deepEqual(cfg.panelModels, [])
  assert.equal(typeof cfg.reviewTotalTimeoutMs, 'number')
})

/* ---------------- 0.3.0 总时限 / 故障转移 / 序列化加固 ---------------- */
await at('review: 默认路由模型失败沿 reviewerFallbacks 故障转移', async () => {
  const { Fail } = await import('../lib/llm.js')
  const calls = []
  const chat = async (cfg, model, messages) => {
    calls.push(model)
    if (model === 'rev-model') throw new Fail('timeout', 'timeout after 5000ms')
    return JUDGE_JSON
  }
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat })
  assert.equal(r.ok, true)
  assert.equal(r.meta.model, 'rev-fallback')
  assert.deepEqual(calls, ['rev-model', 'rev-fallback'])
  assert.match(r.meta.note, /故障转移/)
})

await at('review: 配置默认模型目录解析失败 → 降级原样透传，不阻断审查（显式 model 仍严格报错）', async () => {
  const resolveModel = async (cfg, m) => {
    if (m === 'rev-model') throw Object.assign(new Error(`provider "x" 不在网关目录中`), { code: 'MODEL_NOT_FOUND' })
    return { id: m, resolved: false }
  }
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat: async () => JUDGE_JSON, resolveModel })
  assert.equal(r.ok, true, '降级后审查应照常完成')
  assert.equal(r.meta.model, 'rev-model', '应原样使用配置里的 id')
  assert.match(r.meta.note || '', /原样透传/)
})

await at('review: 显式指定 model 不自动故障转移（裁判人选是用户的决定）', async () => {
  const { Fail } = await import('../lib/llm.js')
  let calls = 0
  const chat = async () => { calls++; throw new Fail('http', 'HTTP 500: boom') }
  const r = await review(CFG, { goal: 'g', files: ['x'], model: 'rev-model', author_model: 'other-model' }, { chat })
  assert.equal(r.ok, false)
  assert.equal(calls, 1)
})

await at('review: 全部候选失败 → ok:false 且 meta.note 记录尝试链', async () => {
  const { Fail } = await import('../lib/llm.js')
  const chat = async () => { throw new Fail('network', 'ECONNRESET') }
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat })
  assert.equal(r.ok, false)
  assert.match(r.error, /network/)
  assert.match(r.meta.note, /rev-model.*rev-fallback/)
})

await at('review: reviewTotalTimeoutMs 总时限耗尽 → ok:false deadline', async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const chat = async () => { await sleep(80); return JUDGE_JSON }
  const r = await review(
    { ...CFG, reviewTotalTimeoutMs: 30 },
    { goal: 'g', files: [{ text: 'y'.repeat(500), label: 'big.js' }] },
    { chat },
  )
  assert.equal(r.ok, false)
  assert.match(r.error, /deadline|总时限/)
})

/* ---------------- 0.4.0 两遍审查（盲审 → 按 plan 裁决） ---------------- */

t('buildReviewPrompt: planWithheld 时 plan 不出现且换成盲审规则', () => {
  const msgs = buildReviewPrompt({
    goal: 'g', plan: 'SECRET_PLAN_TEXT', planWithheld: true, focus: '', mustHave: '',
    mode: 'deliverable', evidenceBlocks: ['### f\ncode'],
  })
  assert.ok(!msgs[1].content.includes('SECRET_PLAN_TEXT'), '盲审第一遍不应含 plan')
  assert.match(msgs[0].content, /只以交付物本身为准/)
  assert.doesNotMatch(msgs[0].content, /若提供了施工说明/)
})

t('parseAdjudication: 合法/非法输入', () => {
  const ok = parseAdjudication('```json\n{"adjudications":[{"id":1,"status":"withdrawn","plan_ref":"x"}],"new_findings":[],"summary":"s"}\n```')
  assert.equal(ok.adjudications.length, 1)
  assert.equal(ok.summary, 's')
  assert.equal(parseAdjudication('不是 JSON'), null)
  assert.equal(parseAdjudication('{"verdict":"approve"}'), null)
})

t('applyAdjudication: plan_ref 必须真实出现在施工说明里，否则撤销无效', () => {
  const firstPass = {
    pass: null,
    findings: [
      { severity: 'medium', file: 'a.c', msg: '未做微分先行' },
      { severity: 'high', file: 'a.c', msg: '空指针' },
    ],
  }
  const planText = '方案：位置式 PID。已知取舍：未做微分先行，本场景不需要。'
  const r = applyAdjudication({
    firstPass,
    planText,
    adjudication: {
      adjudications: [
        { id: 1, status: 'withdrawn', plan_ref: '未做微分先行', reason: '已声明取舍' },
        { id: 2, status: 'withdrawn', plan_ref: '作者说过没问题', reason: '编造的引用' },
      ],
      newFindingsRaw: [{ severity: 'high', file: 'a.c', msg: '承诺的抗饱和未实现' }],
    },
  })
  assert.equal(r.withdrawn.length, 1)
  assert.equal(r.withdrawn[0].msg, '未做微分先行')
  assert.equal(r.stats.invalid, 1)
  assert.equal(r.stats.unadjudicated, 1)           // 无效撤销的 finding 回到未裁决
  assert.ok(r.findings.some(f => f.msg === '空指针' && f.adjudication === 'unadjudicated'))
  assert.ok(r.findings.some(f => f.msg === '承诺的抗饱和未实现' && f.adjudication === 'new'))
  assert.equal(r.verdict, 'request_changes')
})

t('applyAdjudication: 只能降不能升；pass 由第一遍锁定', () => {
  const r = applyAdjudication({
    firstPass: { pass: false, findings: [{ severity: 'low', file: 'a.c', msg: '命名' }] },
    planText: '已知取舍：命名简短',
    adjudication: { adjudications: [{ id: 1, status: 'downgraded', severity: 'critical', plan_ref: '命名简短' }], newFindingsRaw: [] },
  })
  assert.equal(r.findings[0].severity, 'low', '不允许借降级之名升级')
  assert.equal(r.pass, false, '施工说明不能把 must_have 违规改成通过')
  assert.equal(r.verdict, 'request_changes')
  assert.equal(r.stats.pass_locked_by_first_pass, true)
})

t('applyAdjudication: 合法降级生效并保留原等级', () => {
  const r = applyAdjudication({
    firstPass: { pass: null, findings: [{ severity: 'high', file: 'a.c', msg: '未做输出限幅' }] },
    planText: '已知限制：输出限幅由上层任务统一处理',
    adjudication: { adjudications: [{ id: 1, status: 'downgraded', severity: 'low', plan_ref: '输出限幅由上层任务统一处理' }], newFindingsRaw: [] },
  })
  assert.equal(r.findings[0].severity, 'low')
  assert.equal(r.findings[0].first_severity, 'high')
  assert.equal(r.findings[0].adjudication, 'downgraded')
  assert.equal(r.verdict, 'approve_with_changes')
})

await at('review: 两遍审查——第一遍看不到 plan，第二遍按 plan 撤销', async () => {
  const planText = '方案：位置式 PID。已知取舍：未做微分先行，本场景不需要。'
  const seen = []
  const chat = async (cfg, model, messages) => {
    const sys = messages[0].content
    seen.push({ sys, user: messages[messages.length - 1].content })
    if (sys.includes('裁决员')) {
      return JSON.stringify({
        adjudications: [{ id: 1, status: 'withdrawn', plan_ref: '未做微分先行', reason: '已声明取舍' }],
        new_findings: [],
        summary: '按已声明的取舍撤销',
      })
    }
    return JSON.stringify({
      verdict: 'request_changes', confidence: 0.8, pass: null, summary: '未做微分先行',
      findings: [{ severity: 'medium', file: 'pid.c', line: '1', msg: '未做微分先行', evidence: 'int pid_update(int e)' }],
    })
  }
  const r = await review(CFG, {
    goal: '写 PID',
    files: [{ text: 'int pid_update(int e)\n', label: 'pid.c' }],
    plan: planText,
  }, { chat })

  assert.equal(seen.length, 2, '应调用两次：盲审 + 裁决')
  assert.ok(!seen[0].user.includes('未做微分先行'), '第一遍不应看到 plan')
  assert.ok(seen[1].user.includes('未做微分先行'), '第二遍应看到 plan')
  assert.equal(r.ok, true)
  assert.equal(r.meta.review_passes, 2)
  assert.equal(r.meta.plan_provided, true)
  assert.equal(r.meta.first_pass.findings, 1)
  assert.equal(r.meta.plan_adjudication.status, 'applied')
  assert.equal(r.meta.plan_adjudication.withdrawn, 1)
  assert.equal(r.verdict, 'approve')
  assert.equal(r.findings.length, 0)
  assert.equal(r.withdrawn_findings.length, 1)
  assert.match(r.withdrawn_findings[0].adjudication_reason, /取舍/)
})

await at('review: 第二遍输出无法解析 → 按第一遍结论输出并留痕', async () => {
  let calls = 0
  const chat = async (cfg, model, messages) => {
    calls++
    if (messages[0].content.includes('裁决员')) return '我看看……'
    return JSON.stringify({ verdict: 'approve_with_changes', pass: null, findings: [{ severity: 'low', file: 'a.c', msg: '命名' }] })
  }
  const r = await review(CFG, { goal: 'g', files: ['x'], plan: '已知取舍：命名简短' }, { chat })
  assert.equal(calls, 2)
  assert.equal(r.ok, true)
  assert.equal(r.verdict, 'approve_with_changes')
  assert.equal(r.meta.plan_adjudication.status, 'unparseable')
  assert.match(r.meta.note, /无法解析/)
})

await at('review: planBlindReview=false 回到一遍（plan 与证据一起送审）', async () => {
  const seen = []
  const chat = async (cfg, model, messages) => {
    seen.push(messages[messages.length - 1].content)
    return JSON.stringify({ verdict: 'approve', pass: null, findings: [] })
  }
  const r = await review({ ...CFG, planBlindReview: false }, { goal: 'g', files: ['x'], plan: 'PLAN_MARK；取舍：无（测试用）' }, { chat })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].includes('PLAN_MARK'))
  assert.equal(r.meta.review_passes, undefined)
})

await at('review: requirePlan=true 缺 plan 直接报错', async () => {
  await assert.rejects(
    () => review({ ...CFG, requirePlan: true }, { goal: 'g', files: ['x'] }, { chat: async () => '{}' }),
    /要求提供 plan/,
  )
})

/* ---------------- 0.5.0 过程视图 + 采纳声明 ---------------- */

const RES_CFG = {
  ...CFG,
  reviewsDir: path.join(DIR, 'reviews'),
  resolutionsFile: path.join(DIR, 'resolutions.jsonl'),
}

const twoPassChat = async (cfg, model, messages) => {
  if (messages[0].content.includes('裁决员')) {
    return JSON.stringify({
      adjudications: [
        { id: 1, status: 'withdrawn', plan_ref: '未做微分先行', reason: '已声明取舍' },
        { id: 2, status: 'upheld' },
      ],
      new_findings: [{ severity: 'high', file: 'pid.c', line: '1', msg: '承诺的抗饱和未实现', evidence: 'int pid_update(int e)' }],
      summary: '撤销 1 条，新增 1 条',
    })
  }
  return JSON.stringify({
    verdict: 'request_changes', pass: null, summary: '两处问题',
    findings: [
      { severity: 'medium', file: 'pid.c', line: '1', msg: '未做微分先行', evidence: 'int pid_update(int e)' },
      { severity: 'high', file: 'pid.c', line: '1', msg: '缺少输出限幅', evidence: 'int pid_update(int e)' },
    ],
  })
}

let resolvedReviewId = ''
await at('review: 成功结果带 review_id、finding 编号并存档', async () => {
  const r = await review(RES_CFG, {
    goal: '写 PID',
    files: [{ text: 'int pid_update(int e)\n', label: 'pid.c' }],
    plan: '已知取舍：未做微分先行。自查：已加积分抗饱和。',
  }, { chat: twoPassChat })
  assert.equal(r.ok, true)
  assert.match(r.review_id, /^r\d{8}-[0-9a-f]{6}$/)
  assert.deepEqual(r.findings.map(f => f.id), ['F1', 'F2'])
  assert.equal(r.withdrawn_findings[0].id, 'W1')
  assert.ok(fs.existsSync(path.join(RES_CFG.reviewsDir, `${r.review_id}.json`)))
  resolvedReviewId = r.review_id
})

t('renderReview: 过程视图含两遍过程、保留项、撤销项与理由', () => {
  const view = renderReview({
    ok: true, review_id: 'r20261203-abc123', verdict: 'request_changes', pass: null, summary: 's',
    findings: [{ id: 'F1', severity: 'high', file: 'pid.c', line: '1', msg: '缺少输出限幅', adjudication: 'upheld' }],
    withdrawn_findings: [{ id: 'W1', severity: 'medium', file: 'pid.c', msg: '未做微分先行', adjudication_reason: '已声明取舍', plan_ref: '未做微分先行' }],
    meta: {
      model: 'm', review_passes: 2,
      first_pass: { verdict: 'request_changes', findings: 2 },
      plan_adjudication: { status: 'applied', upheld: 1, withdrawn: 1, downgraded: 0, new: 0 },
    },
  })
  for (const k of ['第一遍盲审', '第二遍按 plan 裁决', '撤销 1', '保留的问题（1）', '按 plan 撤销的问题（1）', '撤销理由：已声明取舍', '「未做微分先行」', 'ai_review_resolve']) {
    assert.ok(view.includes(k), `视图缺 ${k}`)
  }
})

t('renderReview: 失败结果与无 plan 结果', () => {
  assert.match(renderReview({ ok: false, error: 'boom' }), /失败[\s\S]*boom/)
  assert.match(renderReview({ ok: true, verdict: 'approve', findings: [], meta: { plan_provided: false } }), /未提供 plan/)
})

t('evaluateResolution: 理由缺失/高等级不改/未声明/未知 id 都被标出', () => {
  const record = {
    findings: [
      { id: 'F1', severity: 'high', msg: '缺少输出限幅' },
      { id: 'F2', severity: 'low', msg: '命名' },
      { id: 'F3', severity: 'medium', msg: '注释' },
    ],
    withdrawn_findings: [{ id: 'W1', severity: 'medium', msg: '未做微分先行' }],
  }
  const ev = evaluateResolution(record, [
    { id: 'F1', action: 'not_fixed', reason: '' },
    { id: 'f2', action: 'fixed', change: '改为 pidOutput' },
    { id: 'F9', action: 'fixed' },
    { id: 'W1', action: 'fixed', change: '仍然加了微分先行' },
  ])
  assert.equal(ev.stats.not_fixed, 1)
  assert.equal(ev.stats.fixed, 2)
  assert.equal(ev.stats.missing, 1)                    // F3 未声明
  assert.deepEqual(ev.unknown_ids, ['F9'])
  assert.deepEqual(ev.needs_human, ['F1', 'F3'])        // 高等级不改 + 未声明都要人看
  const f1 = ev.items.find(i => i.id === 'F1')
  assert.ok(f1.flags.some(x => /理由/.test(x)))
  assert.ok(f1.flags.some(x => /高等级问题未修改/.test(x)))
  assert.ok(ev.items.find(i => i.id === 'F2').flags.length === 0, 'id 大小写不敏感，正常声明无警告')
  assert.ok(ev.items.find(i => i.id === 'W1').withdrawn)
})

t('resolveReview: 按存档校验并追加 resolutions.jsonl（标记为自述、未人审）', () => {
  // 存档里 F1=高等级"承诺未实现"、F2=中等级"未做微分先行"
  const res = resolveReview(RES_CFG, {
    review_id: resolvedReviewId,
    items: [
      { id: 'F1', action: 'disputed', reason: '限幅由上层任务统一处理，本模块不应重复' },
      { id: 'F2', action: 'fixed', change: '改为保留两位小数' },
    ],
  })
  assert.equal(res.ok, true)
  assert.equal(res.saved, true)
  assert.deepEqual(res.needs_human, ['F1'])          // 高等级问题有异议 → 必须人看
  const rows = fs.readFileSync(RES_CFG.resolutionsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const last = rows[rows.length - 1]
  assert.equal(last.review_id, resolvedReviewId)
  assert.equal(last.source, 'author_claim')
  assert.equal(last.human_reviewed, false)
  const view = renderResolution(res)
  assert.match(view, /需要人工复核/)
  assert.match(view, /限幅由上层任务统一处理/)
})

t('resolveReview: 非法 review_id 拒绝（含路径穿越形态）', () => {
  assert.equal(resolveReview(RES_CFG, { review_id: '../../etc/passwd', items: [] }).ok, false)
  assert.equal(resolveReview(RES_CFG, { review_id: 'r20261203-ffffff', items: [] }).ok, false)
})

t('deleteReviewRecord: 删存档 + 只清该条采纳声明；再删/非法 id 明确报错', () => {
  // 先记录删除前的声明行总数，验证"只删目标行，其他行完好"
  const rowsBefore = fs.readFileSync(RES_CFG.resolutionsFile, 'utf8').split(/\r?\n/).filter(Boolean)
  const foreignRows = rowsBefore.filter(l => { try { return JSON.parse(l).review_id !== resolvedReviewId } catch { return true } })
  // 删掉上面 resolveReview 测试留下的记录及其声明
  const del = deleteReviewRecord(RES_CFG, resolvedReviewId)
  assert.equal(del.ok, true, JSON.stringify(del))
  assert.equal(fs.existsSync(path.join(RES_CFG.reviewsDir, resolvedReviewId + '.json')), false, '存档应已删除')
  const rows = fs.readFileSync(RES_CFG.resolutionsFile, 'utf8').split(/\r?\n/).filter(Boolean)
  assert.equal(rows.length, rowsBefore.length - 1, '应只减少目标行，不得整文件清空')
  assert.deepEqual(rows, foreignRows, '其他记录的声明行必须原样保留（含坏行）')
  // 列表里也不再有
  assert.equal(listReviewSummaries(RES_CFG).some(r => r.id === resolvedReviewId), false)
  // 再删 → 找不到
  const again = deleteReviewRecord(RES_CFG, resolvedReviewId)
  assert.equal(again.ok, false)
  assert.match(again.error, /找不到/)
  // 非法 id 拒绝
  assert.equal(deleteReviewRecord(RES_CFG, '../../etc/passwd').ok, false)
  assert.equal(deleteReviewRecord(RES_CFG, '').ok, false)
})

/* ---------------- A：verdict 与 findings 严重度交叉校正 ---------------- */

t('enforceVerdict: 有 critical/high 或 pass=false 时强制 request_changes', () => {
  assert.deepEqual(enforceVerdict('approve', null, [{ severity: 'high' }]), { verdict: 'request_changes', forced: true })
  assert.deepEqual(enforceVerdict('approve_with_changes', null, [{ severity: 'critical' }]), { verdict: 'request_changes', forced: true })
  assert.deepEqual(enforceVerdict('approve', false, []), { verdict: 'request_changes', forced: true })
  // 已是 request_changes → 幂等，不标记 forced
  assert.deepEqual(enforceVerdict('request_changes', null, [{ severity: 'high' }]), { verdict: 'request_changes', forced: false })
  // 只有 medium/low → 不校正
  assert.deepEqual(enforceVerdict('approve_with_changes', null, [{ severity: 'medium' }, { severity: 'low' }]), { verdict: 'approve_with_changes', forced: false })
  assert.deepEqual(enforceVerdict('approve', null, []), { verdict: 'approve', forced: false })
  // 空/非数组 findings 不抛
  assert.deepEqual(enforceVerdict('approve', null, null), { verdict: 'approve', forced: false })
})

await at('review: 单遍审查裁判自报 approve 但列 high → 强制 request_changes 并标 verdict_forced', async () => {
  const chat = async () => JSON.stringify({
    verdict: 'approve', confidence: 0.9, pass: null, summary: '看起来没问题',
    findings: [{ severity: 'high', file: 'x', line: '1', msg: '真实缺陷：空指针', hint: '', evidence: 'x' }],
  })
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat })
  assert.equal(r.ok, true)
  assert.equal(r.verdict, 'request_changes')
  assert.equal(r.meta.verdict_forced, true)
  assert.match(String(r.meta.note || ''), /强制改为 request_changes/)
})

await at('review: 单遍审查裁判自报 approve 且只有 low → 不强制，保持 approve', async () => {
  const chat = async () => JSON.stringify({
    verdict: 'approve', confidence: 0.8, pass: null, summary: '好',
    findings: [{ severity: 'low', file: 'x', line: '1', msg: '小建议', hint: '', evidence: 'x' }],
  })
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat })
  assert.equal(r.verdict, 'approve')
  assert.equal(r.meta.verdict_forced, undefined)
})

/* ---------------- 0.6.0 plan 必须声明取舍 ---------------- */

t('checkPlanDeclaration: 有取舍 / 无取舍带原因 / 缺失 / 空 / 太简略', () => {
  assert.equal(checkPlanDeclaration('方案：位置式 PID。取舍：未做微分先行，本场景不需要。').ok, true)
  assert.equal(checkPlanDeclaration('Trade-off: 选择同步实现，牺牲吞吐换简单').ok, true)
  assert.equal(checkPlanDeclaration('取舍：无（本改动只改注释，不涉及可选方案）').ok, true)
  assert.equal(checkPlanDeclaration('取舍：无').ok, false, '光写"无"不算明确声明')
  assert.equal(checkPlanDeclaration('方案：先写测试。自查：已跑通。').ok, false)
  assert.equal(checkPlanDeclaration('取舍：   ').ok, false)
  assert.equal(checkPlanDeclaration('').ok, false)
})

t('checkPlanDeclaration: 标题提及"取舍"不再误杀/误放（r20261211 会话回归）', () => {
  // 标题（含取舍）+ 正文真实声明 → 必须通过（旧版把标题当声明位误杀 6 次）
  const plan = 'ICBSP AI代码生成使用计划（含取舍）：\n\n1. 目标：判断适用性\n\n3. 取舍：AI可以生成H7集成代码；但放弃STM32F4未验证的CAN路径、DMA timing关键路径'
  assert.equal(checkPlanDeclaration(plan).ok, true)
  // 标题（含取舍）但正文没写声明 → 必须拒绝（旧版把"目标"内容当取舍误放）
  const bad = 'AI审查记录主动输出机制（含取舍）：\n1. 目标：解释为何主动输出\n2. 内容：卡片优先'
  assert.equal(checkPlanDeclaration(bad).ok, false, '标题提及不算声明，正文无声明段应拒')
  // 多个声明位：任一合格即过
  assert.equal(checkPlanDeclaration('权衡：（待补）\n细节略。\n\n取舍：放弃A方案，因为兼容成本高于收益').ok, true)
  // 英文 trade-offs（括号内提及同中文一样不算，引导写裸标签）
  assert.equal(checkPlanDeclaration('Trade-offs: chose sync I/O, sacrificing throughput').ok, true)
  assert.equal(checkPlanDeclaration('Plan (trade-offs): chose sync I/O').ok, false)
  // markdown 装饰写法（粗体/方括号）同样是声明，不得误杀
  assert.equal(checkPlanDeclaration('**取舍**：放弃A方案，因为合规成本高于收益').ok, true)
  assert.equal(checkPlanDeclaration('【取舍】放弃A方案，因为合规成本高于收益').ok, true)
  assert.equal(checkPlanDeclaration('### 权衡: 放弃同步方案，换取吞吐').ok, true)
})

t('resolveFiles: JSON 字符串自动归一化为数组；坏 JSON/错误类型给出诊断（r20261211 会话回归）', () => {
  // 合法 JSON 数组字符串 → 接受
  const ok = resolveFiles('[{"label":"结果","text":"审查正文"}]')
  assert.equal(ok.length, 1)
  assert.equal(ok[0].source, 'inline')
  assert.equal(resolveFiles('["纯内联"]')[0].source, 'inline')
  // 以 [ 开头但非法 JSON → 报错指明 JSON 问题
  assert.throws(() => resolveFiles('[{ "text", "坏json"'), /不是合法 JSON 数组/)
  // 数字/对象 → 报错带收到的类型
  assert.throws(() => resolveFiles(42), /收到：.*42|类型 number/)
  assert.throws(() => resolveFiles(undefined), /必填非空数组/)
  // 空数组 → 报错区分"空数组"
  assert.throws(() => resolveFiles([]), /收到：空数组/)
})

t('model-catalog: 解析失败报错不再教唆静默换路由（r20261211 会话回归）', () => {
  // 裸名未命中
  try {
    resolveModelId(['trae/glm-5.3'], 'nonexistent-model-xyz')
    assert.fail('应当抛错')
  } catch (e) {
    assert.match(e.message, /如实转告用户/)
    assert.ok(!e.message.includes('请留空 model'), '不得教唆静默留空: ' + e.message)
    assert.ok(!e.message.includes('请改用裸模型名'), '不得教唆静默换路由: ' + e.message)
  }
  // provider 不存在
  try {
    resolveModelId(['trae/glm-5.3', 'lobsterai/glm-5.3'], 'Ourfeemodel/GLM-5.3')
    assert.fail('应当抛错')
  } catch (e) {
    assert.match(e.message, /如实转告用户/)
    assert.match(e.message, /lobsterai\/glm-5\.3/)
  }
})

await at('review: plan 没写取舍 → 报错并提示怎么写', async () => {
  await assert.rejects(
    () => review(CFG, { goal: 'g', files: ['x'], plan: '方案：先写测试。' }, { chat: async () => '{}' }),
    /没有"取舍/,
  )
})

await at('review: requireTradeoff=false 时不检查', async () => {
  const chat = async () => JSON.stringify({ verdict: 'approve', pass: null, findings: [] })
  const a = await review({ ...CFG, requireTradeoff: false }, { goal: 'g', files: ['x'], plan: '随便写写' }, { chat })
  assert.equal(a.ok, true)
  const b = await review(CFG, { goal: 'g', files: ['x'], plan: '取舍：无（测试）' }, { chat })
  assert.equal(b.ok, true)
})

/* ---------------- 0.6.1 无损 JSON（修复 value is not lossless JSON） ---------------- */

t('toLosslessJson: 去掉 undefined、NaN/Infinity 转 null、可无损往返', () => {
  const v = {
    a: 1,
    b: undefined,
    c: { d: undefined, e: NaN, f: Infinity, g: [1, undefined, NaN] },
    h: 'x',
    i: null,
  }
  const s = toLosslessJson(v)
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s)
  assert.ok(!('b' in s))
  assert.ok(!('d' in s.c))
  assert.equal(s.c.e, null)
  assert.equal(s.c.f, null)
  assert.deepEqual(s.c.g, [1, null, null])
  assert.equal(s.i, null)
})

await at('toLosslessJson: 真实审查结果清洗后无损往返（含 note/author_model 为 undefined 的情况）', async () => {
  const chat = async () => JSON.stringify({
    verdict: 'approve_with_changes',
    findings: [{ severity: 'low', file: 'a.c', msg: '命名' }],
  })
  const r = await review(CFG, { goal: 'g', files: ['x'] }, { chat })
  assert.equal(r.meta.author_model, undefined, '原始结果确实带 undefined 字段')
  const clean = toLosslessJson(r)
  assert.deepEqual(JSON.parse(JSON.stringify(clean)), clean)
  assert.equal(clean.meta.author_model, undefined)
  assert.ok(!('author_model' in clean.meta))
})

/* ---------------- 0.8.0 记录卡片 ---------------- */

t('renderRecordCard: 两遍过程 + 采纳状态 + 撤销理由', () => {
  const record = {
    review_id: 'r20261204-ab12cd', verdict: 'request_changes', model: 'm',
    review_passes: 2, first_pass: { findings: 7 },
    plan_adjudication: { upheld: 5, withdrawn: 1, downgraded: 0, new: 0, unadjudicated: 1 },
    findings: [
      { id: 'F1', severity: 'high', file: 'a.md', line: '3', msg: '参数集写反', adjudication: 'upheld' },
      { id: 'F2', severity: 'medium', file: 'a.md', line: '9', msg: '存疑', adjudication: 'upheld' },
    ],
    withdrawn_findings: [
      { id: 'W1', severity: 'medium', file: 'a.md', msg: '未做某某', adjudication_reason: '已声明取舍', plan_ref: '本场景不需要' },
    ],
  }
  const resolution = {
    stats: { fixed: 1, not_fixed: 0, disputed: 1, missing: 0 },
    needs_human: ['F2'],
    items: [
      { id: 'F1', action: 'fixed', change: '改成 FR1/FR2 正确对应' },
      { id: 'F2', action: 'disputed', reason: 'RAN1 #103-e 结论相反' },
    ],
  }
  const v = renderRecordCard(record, resolution)
  for (const k of [
    '审查记录 r20261204-ab12cd', '第一遍 7 条', '撤销 1', '已修改 1', '异议 1',
    'F1 [高] a.md:3 参数集写反 — 已修改', '改动：改成 FR1/FR2 正确对应',
    'F2 [中] a.md:9 存疑 — 有异议 · 待人工复核', '理由：RAN1 #103-e 结论相反',
    'W1', '理由：已声明取舍', '依据：「本场景不需要」',
  ]) assert.ok(v.includes(k), `卡片缺 ${k}`)
})

t('renderRecordCard: 无采纳声明时显示"尚无声明"', () => {
  const record = { review_id: 'r20261204-ab12cd', verdict: 'approve', findings: [], meta: { review_passes: 1 } }
  const v = renderRecordCard(record, null)
  assert.match(v, /尚无声明/)
  assert.match(v, /没有保留的问题/)
})

await at('recordReviewView: 读取最近一次记录与其采纳声明', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-rec-'))
  const cfg = { ...CFG, reviewsDir: path.join(dir, 'reviews'), resolutionsFile: path.join(dir, 'res.jsonl') }
  fs.mkdirSync(cfg.reviewsDir, { recursive: true })
  const rec = { review_id: 'r20261204-abcdef', goal: 'g', verdict: 'request_changes', model: 'm', review_passes: 2, findings: [{ id: 'F1', severity: 'high', file: 'a.md', msg: 'x' }] }
  fs.writeFileSync(path.join(cfg.reviewsDir, 'r20261204-abcdef.json'), JSON.stringify(rec))
  fs.writeFileSync(cfg.resolutionsFile, JSON.stringify({ review_id: 'r20261204-abcdef', stats: { fixed: 1 }, items: [{ id: 'F1', action: 'fixed', change: 'ok' }], needs_human: [] }) + '\n')
  const r = recordReviewView(cfg, {})
  assert.equal(r.ok, true)
  assert.equal(r.review_id, 'r20261204-abcdef')
  assert.equal(r.resolution.stats.fixed, 1)
  assert.equal(recordReviewView(cfg, { review_id: 'r20261204-ffffff' }).ok, false)
})

t('listReviewSummaries: 时间倒序 + 采纳统计 + 待复核计数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-list-'))
  const cfg = { reviewsDir: path.join(dir, 'reviews'), resolutionsFile: path.join(dir, 'res.jsonl') }
  fs.mkdirSync(cfg.reviewsDir, { recursive: true })
  fs.writeFileSync(path.join(cfg.reviewsDir, 'r20261203-aaaaaa.json'), JSON.stringify({
    review_id: 'r20261203-aaaaaa', ts: '2026-12-03T01:00:00.000Z', goal: '旧', verdict: 'approve', model: 'm', findings: [], withdrawn_findings: [],
  }))
  fs.writeFileSync(path.join(cfg.reviewsDir, 'r20261204-bbbbbb.json'), JSON.stringify({
    review_id: 'r20261204-bbbbbb', ts: '2026-12-04T01:00:00.000Z', goal: '新', verdict: 'request_changes', model: 'm',
    findings: [{ id: 'F1' }, { id: 'F2' }], withdrawn_findings: [{ id: 'W1' }],
  }))
  fs.writeFileSync(cfg.resolutionsFile, JSON.stringify({
    review_id: 'r20261204-bbbbbb', stats: { fixed: 1, not_fixed: 0, disputed: 1, missing: 0 }, needs_human: ['F2'], items: [],
  }) + '\n')
  const rows = listReviewSummaries(cfg)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'r20261204-bbbbbb')
  assert.equal(rows[0].findings, 2)
  assert.equal(rows[0].withdrawn, 1)
  assert.equal(rows[0].adopted.fixed, 1)
  assert.equal(rows[0].needs_human, 1)
  assert.equal(rows[1].adopted, null)
})

/* ---------------- 准入闸门（lib/trust.js） ---------------- */
const req = (headers, method = 'GET') => ({ method, headers, url: '/ai-review/api/records', socket: {} })

t('admissionFacts: url 是按 Host 拼出的绝对地址', () => {
  const facts = admissionFacts(req({ host: '127.0.0.1:52802' }))
  assert.equal(facts.method, 'GET')
  assert.equal(facts.url, 'http://127.0.0.1:52802/ai-review/api/records')
})

/** 造一个假宿主：只提供 inject/get，够 createRequestGate 用。 */
function fakeCtx(connection) {
  return {
    inject(names, cb) {
      const scope = cb({ get: () => connection })
      return { dispose: () => { scope?.() } }
    },
    get: () => connection,
  }
}

t('createRequestGate: 用宿主 admit 的判定（401/403/放行）', () => {
  const gate = createRequestGate(fakeCtx({ admit: () => ({ rejection: 401 }) }))
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })).status, 401)
  const gate2 = createRequestGate(fakeCtx({ admit: () => ({ rejection: 403 }) }))
  assert.equal(gate2.check(req({ host: '127.0.0.1:52802' })).status, 403)
  const gate3 = createRequestGate(fakeCtx({ admit: () => ({ peer: { id: 'p' } }) }))
  assert.equal(gate3.check(req({ host: '127.0.0.1:52802' })), undefined)
})
t('createRequestGate: 老宿主 requestRejection 的裸状态码；放行但给不出身份 → 503', () => {
  const gate = createRequestGate(fakeCtx({ requestRejection: () => 401 }))
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })).status, 401)
  const gate2 = createRequestGate(fakeCtx({ requestRejection: () => undefined }))
  assert.equal(gate2.check(req({ host: '127.0.0.1:52802' })).status, 503)
})
t('createRequestGate: 宿主判定抛错 → 503 不放行（fail-closed）', () => {
  const gate = createRequestGate(fakeCtx({ admit: () => { throw new Error('boom') } }))
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })).status, 503)
})
t('createRequestGate: 宿主没给出结论 → 503 不放行（fail-closed）', () => {
  const gate = createRequestGate(fakeCtx({ admit: () => ({}) }))
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })).status, 503)
})
t('createRequestGate: 没有 connection 服务 → 403（无法确认身份，不退回复刻围栏）', () => {
  const gate = createRequestGate(fakeCtx(undefined))
  assert.equal(gate.check(req({ host: 'evil.example.com' })).status, 403)
  // 这一条是本次修复的核心：loopback + 无 Origin 也不再放行。
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })).status, 403)
})
t('createRequestGate: 放行时必须带得到身份（peer）', () => {
  const gate = createRequestGate(fakeCtx({ admit: () => ({ peer: { id: 'p', principal: { kind: 'owner' } } }) }))
  assert.equal(gate.check(req({ host: '127.0.0.1:52802' })), undefined)
  assert.equal(gate.admit(req({ host: '127.0.0.1:52802' })).peer.principal.kind, 'owner')
})
t('createRequestGate: 诊断回调只拿到固定字段', () => {
  const seen = []
  const gate = createRequestGate(fakeCtx({ admit: () => ({ rejection: 403 }) }), d => seen.push(d))
  gate.check(req({ host: '127.0.0.1:52802', cookie: 'secret' }))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].status, 403)
  assert.equal(JSON.stringify(seen[0]).includes('secret'), false)
})

/* ---------------- 0.10.2 /review 输入解析与 steer 消息 ---------------- */

const { parseReviewInput } = await import('../index.js')

t('parseReviewInput: 空输入 → 只回用法，不猜任务', () => {
  for (const raw of ['', '   ', null, undefined]) {
    const r = parseReviewInput(raw)
    assert.ok(r.error.startsWith('用法：/review <裁判模型|auto> <任务描述>'), '错误文案变了: ' + r.error)
    assert.equal(r.task, undefined)
    assert.equal(r.model, undefined)
  }
})

t('parseReviewInput: 只写 auto/-/default（含大小写与包裹空格）→ 报缺少任务描述', () => {
  for (const raw of ['auto', '-', 'default', 'AUTO', ' Default ']) {
    const r = parseReviewInput(raw)
    assert.ok(r.error.includes('缺少任务描述'), raw + ' → ' + r.error)
    assert.equal(r.task, undefined)
  }
})

// 0.10.3 修：函数开头 .trim() 之后，sp!==-1 && rest==='' 不可达（尾部空白已被吃掉），
// 「只写模型名」改由 sp===-1 分支里的单 token 形态判断兜住。
t('parseReviewInput: 只写模型名 → 报缺少任务描述，并给出另一种解读的写法', () => {
  for (const raw of ['deepseek/deepseek-chat', 'deepseek/deepseek-chat ', 'deepseek/deepseek-chat\t\n']) {
    const r = parseReviewInput(raw)
    assert.equal(r.error, '只写了裁判模型 "deepseek/deepseek-chat"，缺少任务描述。正确写法：/review deepseek/deepseek-chat <任务描述>；若这其实是任务，写成：/review auto deepseek/deepseek-chat')
    assert.equal(r.task, undefined)
  }
})

t('parseReviewInput: 单 token 但不像模型（无斜杠）仍当任务，不被新规则误伤', () => {
  assert.deepEqual(parseReviewInput('README.md'), { model: '', task: 'README.md' })
  assert.deepEqual(parseReviewInput('登录模块'), { model: '', task: '登录模块' })
})

t('parseReviewInput: 模型与任务粘连（忘写空格）→ 报缺少空格并回显模型', () => {
  const r = parseReviewInput('deepseek/deepseek-chat审查登录模块')
  assert.ok(r.error.includes('看起来想指定裁判模型 "deepseek/deepseek-chat"，但模型和任务之间缺少空格'), r.error)
  assert.equal(r.task, undefined)
})

t('parseReviewInput: 正常拆分 + auto 走默认路由', () => {
  assert.deepEqual(parseReviewInput('deepseek/deepseek-chat 审查登录模块'), { model: 'deepseek/deepseek-chat', task: '审查登录模块' })
  assert.deepEqual(parseReviewInput('  deepseek/deepseek-chat   审查登录模块  '), { model: 'deepseek/deepseek-chat', task: '审查登录模块' })
  assert.deepEqual(parseReviewInput('auto 审查登录模块'), { model: '', task: '审查登录模块' })
  assert.deepEqual(parseReviewInput('DEFAULT 审查登录模块'), { model: '', task: '审查登录模块' })
})

t('parseReviewInput: 纯中文无空格时整体当任务（不误判成模型名）', () => {
  assert.deepEqual(parseReviewInput('审查登录模块'), { model: '', task: '审查登录模块' })
})

t('parseReviewInput: 任务里的空格与换行原样保留，只 trim 两端', () => {
  const r = parseReviewInput('deepseek/deepseek-chat 审查 A 与 B\n要求：看边界条件')
  assert.equal(r.model, 'deepseek/deepseek-chat')
  assert.equal(r.task, '审查 A 与 B\n要求：看边界条件')
})

/* ---------------- 模型名含空格：引号消歧 + 目录贪心匹配 ---------------- */

const { splitModelPrefix } = await import('../lib/model-catalog.js')
const CAT = ['trae/glm-5.3', 'trae/glm-5.3-flash', 'moonshot/kimi-k3.1-pro', 'cline/cline-pass/mimo-v2.6-flash', 'prov/foo bar']

t('splitModelPrefix: 空格模型名按目录最长前缀匹配（GLM 5.3 flash ≈ glm-5.3-flash）', () => {
  assert.deepEqual(splitModelPrefix(CAT, 'GLM 5.3 flash 修复登录'), { model: 'GLM 5.3 flash', rest: '修复登录' })
  assert.deepEqual(splitModelPrefix(CAT, 'glm 5.3 修复登录'), { model: 'glm 5.3', rest: '修复登录' })
})

t('splitModelPrefix: 中文任务不会被吞进模型名', () => {
  assert.deepEqual(splitModelPrefix(CAT, 'glm-5.3 修复登录模块'), { model: 'glm-5.3', rest: '修复登录模块' })
})

t('splitModelPrefix: 无命中/无目录 → null（回退旧解析）；只写模型名 rest 为空', () => {
  assert.equal(splitModelPrefix(CAT, 'gpt-9000 修复登录'), null)
  assert.equal(splitModelPrefix([], 'glm-5.3 修复登录'), null)
  assert.deepEqual(splitModelPrefix(CAT, 'glm-5.3'), { model: 'glm-5.3', rest: '' })
})

t('splitModelPrefix: 完整 id 含空格（prov/foo bar）也能整体切出', () => {
  assert.deepEqual(splitModelPrefix(CAT, 'prov/foo bar 修复登录'), { model: 'prov/foo bar', rest: '修复登录' })
})

t('parseReviewInput: 引号包裹的模型名（含空格）→ 显式消歧', () => {
  assert.deepEqual(parseReviewInput('"GLM 5.3 flash" 修复登录'), { model: 'GLM 5.3 flash', task: '修复登录' })
  assert.deepEqual(parseReviewInput("'kimi k2.5' 审查X"), { model: 'kimi k2.5', task: '审查X' })
  const r = parseReviewInput('"GLM 5.3 flash"')
  assert.ok(r.error.includes('缺少任务描述'), r.error)
})

t('parseReviewInput: 带目录时空格模型名自动拆对；auto 优先于同名模型', () => {
  assert.deepEqual(parseReviewInput('GLM 5.3 flash 修复登录', CAT), { model: 'GLM 5.3 flash', task: '修复登录' })
  assert.deepEqual(parseReviewInput('auto 审查登录', ['trae/auto']), { model: '', task: '审查登录' })
  const r = parseReviewInput('glm-5.3', CAT) // 只写模型名（含目录）→ 报缺任务并引导引号
  assert.ok(r.error.includes('缺少任务描述'), r.error)
})

/** 假宿主：够 apply() 跑完初始化，并抓取注册的 /review 命令。 */
function fakePluginHost() {
  const captured = { command: null, tools: [] }
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  const scopedCommands = {
    logger: log,
    effect: (fn) => fn(),
    commands: { register: (def) => { captured.command = def; return () => {} } },
  }
  const ctx = {
    logger: log,
    effect: (fn) => fn(),
    tools: { register: (tool) => { captured.tools.push(tool); return () => {} } },
    webServer: { register: () => () => {}, prefixes: new Map() },
    on: () => {},
    get: () => undefined,
    inject: (names, cb) => (names.includes('commands') ? cb(scopedCommands) : cb({ get: () => undefined, logger: log })),
  }
  return { ctx, captured }
}

// 用不同的 query 拿彼此独立的模块实例：loadCreateUserMessage 的缓存是模块级的
async function captureReviewHandler(tag) {
  const mod = await import(`../index.js?case=${tag}`)
  const { ctx, captured } = fakePluginHost()
  mod.apply(ctx, { reviewerModel: 'rev-model' })
  assert.ok(captured.command, 'apply() 没有注册 /review 命令（假 ctx 可能不完整）')
  return captured.command
}

await at('/review 命令: 正常输入 → steer 一条 kind:user 的完整指令（宿主无 dsh-llm 走兜底）', async () => {
  const command = await captureReviewHandler('fallback')
  assert.equal(command.name, 'review')
  const steered = []
  const r = await command.handler({ agent: { steer: (m) => steered.push(m) }, rawInput: 'deepseek/deepseek-chat 审查登录模块' })
  assert.equal(r.kind, 'success')
  assert.ok(r.text.includes('裁判：deepseek/deepseek-chat'), r.text)
  assert.equal(steered.length, 1)
  const msg = steered[0]
  // 回归点：旧代码是 { kind:'plugin', plugin:'ai-review' }，宿主 v4 会整条丢弃
  assert.equal(msg.source.kind, 'user')
  assert.deepEqual(Object.keys(msg.source), ['kind'])
  assert.equal(msg.role, 'user')
  assert.match(msg.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(msg.content[0].type, 'text')
  const text = msg.content[0].text
  assert.ok(text.includes('请立即调用 ai_adjudicate 工具（裁决循环），审查本会话中以下任务的交付物：审查登录模块'), text)
  assert.ok(text.includes('model 参数填 "deepseek/deepseek-chat"'), text)
  assert.ok(text.includes('ai_review_resolve'), text)
  // 裁决循环三分支必须在 steer 里写清：打回重做 / 通过声明 / 第二次不合格停下交用户
  assert.ok(text.includes('redo_required') && text.includes('run_id'), text)
  assert.ok(text.includes('返回 passed'), text)
  assert.ok(text.includes('escalated') && text.includes('立即停下'), text)
  assert.ok(text.includes('禁止自行传 decision:"accept"'), text)
})

await at('/review 命令: auto → 指令改为“model 留空”', async () => {
  const command = await captureReviewHandler('auto')
  const steered = []
  const r = await command.handler({ agent: { steer: (m) => steered.push(m) }, rawInput: 'auto 审查登录模块' })
  assert.equal(r.kind, 'success')
  assert.ok(!r.text.includes('裁判：'), r.text)
  const text = steered[0].content[0].text
  assert.ok(text.includes('model 留空，按插件已配置的 reviewerModel 选裁判'), text)
  assert.ok(!text.includes('model 参数填'), text)
})

await at('/review 命令: 解析失败 → 返回 error 且不 steer', async () => {
  const command = await captureReviewHandler('err')
  const steered = []
  for (const raw of ['', 'auto', 'deepseek/deepseek-chat ', 'deepseek/deepseek-chat审查']) {
    const r = await command.handler({ agent: { steer: (m) => steered.push(m) }, rawInput: raw })
    assert.equal(r.kind, 'error', JSON.stringify(raw) + ' 应报错')
    assert.ok(r.text.length > 0)
  }
  assert.equal(steered.length, 0)
})

/* 宿主分支：用 module.registerHooks 把 @deepseek-ai/dsh-llm 换成假的，
   验证真拿到宿主 createUserMessage 时不再补 role/id（Node ≥22.15 才有 hooks）。 */
let hookReady = false
try {
  const { registerHooks } = await import('node:module')
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(spec, context, next) {
        if (hookReady && spec === '@deepseek-ai/dsh-llm') return { url: 'mock:dsh-llm', shortCircuit: true }
        return next(spec, context)
      },
      load(url, context, next) {
        if (hookReady && url === 'mock:dsh-llm') {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export const createUserMessage = (input) => ({ ...input, role: "user", id: "HOST-MADE-ID" })',
          }
        }
        return next(url, context)
      },
    })
    hookReady = true
  }
} catch { hookReady = false }

if (!hookReady) {
  console.log('  skip /review 命令: 宿主 createUserMessage 分支（本机 Node 无 module.registerHooks）')
} else {
  await at('/review 命令: 拿到宿主 createUserMessage 时用宿主实现（不再自补 id）', async () => {
    const command = await captureReviewHandler('host')
    const steered = []
    try {
      const r = await command.handler({ agent: { steer: (m) => steered.push(m) }, rawInput: 'auto 审查登录模块' })
      assert.equal(r.kind, 'success')
    } finally {
      hookReady = false
    }
    assert.equal(steered.length, 1)
    assert.equal(steered[0].id, 'HOST-MADE-ID')
    assert.equal(steered[0].source.kind, 'user')
  })
}

/* ---------------- resolveModelId（模型名→provider/model 自动解析） ---------------- */
const CATALOG = [
  'moonshot/kimi-k3.1-pro',
  'moonshot/kimi-k2',
  'raccoon/deepseek-v3',
  'cline/anthropic/claude-sonnet-5.5',
]
t('resolveModelId: 空请求/空目录原样透传', () => {
  assert.deepEqual(resolveModelId([], 'Kimi-K3.1-pro'), { id: 'Kimi-K3.1-pro', resolved: false })
  assert.deepEqual(resolveModelId(CATALOG, ''), { id: '', resolved: false })
})
t('resolveModelId: 完整 id 精确命中（忽略大小写）resolved=false', () => {
  assert.equal(resolveModelId(CATALOG, 'moonshot/kimi-k3.1-pro').id, 'moonshot/kimi-k3.1-pro')
  assert.equal(resolveModelId(CATALOG, 'MOONSHOT/KIMI-K3.1-PRO').id, 'moonshot/kimi-k3.1-pro')
  assert.equal(resolveModelId(CATALOG, 'moonshot/kimi-k3.1-pro').resolved, false)
})
t('resolveModelId: 裸名按 leaf 归一化命中 → 补全 provider + 带 note', () => {
  const r = resolveModelId(CATALOG, 'Kimi-K3.1-pro')
  assert.equal(r.id, 'moonshot/kimi-k3.1-pro')
  assert.equal(r.resolved, true)
  assert.match(r.note, /moonshot\/kimi-k3\.1-pro/)
})
t('resolveModelId: 带 / 且 provider 存在但模型不匹配 → 原样用该 provider，不静默改写', () => {
  const r = resolveModelId(CATALOG, 'raccoon/kimi-k3.1-pro')
  assert.equal(r.id, 'raccoon/kimi-k3.1-pro') // 尊重用户写的 provider，不换成 moonshot
  assert.equal(r.resolved, false)
  assert.match(r.note, /原样使用/)
})
t('resolveModelId: leaf 含子路径（首个 / 之后整段）也能命中', () => {
  assert.equal(resolveModelId(CATALOG, 'claude-sonnet-5.5').id, 'cline/anthropic/claude-sonnet-5.5')
})
t('resolveModelId: 裸名未命中 → 抛 MODEL_NOT_FOUND 并带相似建议', () => {
  // 'kimi' 命中多个 leaf（不唯一→不走模糊匹配），落到抛错；suggestions 应列出候选
  let e
  try { resolveModelId(CATALOG, 'kimi') } catch (err) { e = err }
  assert.ok(e)
  assert.equal(e.code, 'MODEL_NOT_FOUND')
  assert.ok(e.message.includes('moonshot/kimi-k3.1-pro'))
  assert.ok(e.message.includes('moonshot/kimi-k2'))
})
t('resolveModelId: 带 / 且 provider 存在、模型为分隔符变体 → 归一到同 provider 的规范写法', () => {
  const r = resolveModelId(['trae/glm-5.3', 'lobsterai/glm-5.3'], 'trae/GLM_5_3')
  assert.equal(r.id, 'trae/glm-5.3') // provider 锁定 trae，仅写法归一
  assert.equal(r.resolved, true)
})
t('resolveModelId: 带 / 且 provider 存在但模型不在目录 → 原样透传（隐藏模型不被拦）', () => {
  const r = resolveModelId(CATALOG, 'raccoon/hidden-model')
  assert.equal(r.id, 'raccoon/hidden-model')
  assert.equal(r.resolved, false)
})
t('resolveModelId: 带 / 但 provider 不存在 → 抛错并列提供该模型的 provider（不静默换）', () => {
  let e
  try { resolveModelId(CATALOG, 'Ourfeemodel/GLM-5.3-flash') } catch (err) { e = err }
  assert.ok(e, '不存在 provider 应报错')
  assert.equal(e.code, 'MODEL_NOT_FOUND')
  assert.ok(e.message.includes('Ourfeemodel'))
})
t('resolveModelId: 多 provider 同 leaf → 取首个 + 返回其余 alternatives 供换 provider', () => {
  const r = resolveModelId(['a/kimi-x', 'b/kimi-x', 'c/kimi-x'], 'kimi-x')
  assert.equal(r.id, 'a/kimi-x')
  assert.match(r.note, /多个 provider/)
  assert.deepEqual(r.alternatives, ['b/kimi-x', 'c/kimi-x'])
})
t('resolveModelId: 同名模型带子路径（cline-pass/）也进 alternatives，-free 等不同名不误入', () => {
  const cat = [
    'trae/mimo-v2.6-flash',
    'cline/cline-pass/mimo-v2.6-flash',
    'our-free-model/mimo-v2.6-flash-free',
  ]
  const r = resolveModelId(cat, 'MiMo-v2.6-flash')
  assert.equal(r.id, 'trae/mimo-v2.6-flash')
  assert.deepEqual(r.alternatives, ['cline/cline-pass/mimo-v2.6-flash'])
})
t('resolveModelId: 指明完整 provider/model → 锁定该供应商，无 alternatives（不偷偷换）', () => {
  const r = resolveModelId(['a/kimi-x', 'b/kimi-x'], 'b/kimi-x')
  assert.equal(r.id, 'b/kimi-x')
  assert.equal(r.resolved, false)
  assert.equal(r.alternatives, undefined)
})

/* ---------------- review：显式模型的 provider 级故障转移 ---------------- */
await at('review: 裸名命中多 provider → 首个超时自动换同名其他 provider（不换模型）', async () => {
  const { Fail } = await import('../lib/llm.js')
  const calls = []
  const chat = async (cfg, model) => {
    calls.push(model)
    if (model === 'a/glm') throw new Fail('timeout', 'timeout after 180000ms')
    return JUDGE_JSON
  }
  const resolveModel = async (cfg, m) => {
    if (m === 'glm') return { id: 'a/glm', resolved: true, alternatives: ['b/glm'], note: '命中多 provider' }
    return { id: m, resolved: false }
  }
  const r = await review(CFG, { goal: 'g', files: ['x'], model: 'glm', author_model: 'other-model' }, { chat, resolveModel })
  assert.equal(r.ok, true)
  assert.deepEqual(calls, ['a/glm', 'b/glm'])
})

await at('review: 指明完整 provider/model → 锁定供应商，超时不换 provider', async () => {
  const { Fail } = await import('../lib/llm.js')
  let calls = 0
  const chat = async () => { calls++; throw new Fail('timeout', 'boom') }
  const resolveModel = async (cfg, m) => ({ id: m, resolved: false }) // 精确命中无 alternatives
  const r = await review(CFG, { goal: 'g', files: ['x'], model: 'a/glm', author_model: 'other-model' }, { chat, resolveModel })
  assert.equal(r.ok, false)
  assert.equal(calls, 1)
})

/* ---------------- ai_adjudicate 裁决循环 ---------------- */
const ADJ_FAIL_JSON = JSON.stringify({
  verdict: 'request_changes', confidence: 0.8, pass: false, summary: '未达标',
  findings: [
    { severity: 'high', file: 'out.txt', line: '3', msg: '缺少边界校验', hint: '加判空' },
    { severity: 'low', msg: '命名可改进' },
  ],
})
const ADJ_PASS_JSON = JSON.stringify({ verdict: 'approve', confidence: 0.9, pass: true, summary: '达标', findings: [] })
const ADJ_CFG = {
  ...CFG,
  adjudicationsDir: path.join(DIR, 'adjudications'),
  adjudicateMaxAttempts: 2,
  reviewsDir: path.join(DIR, 'reviews'),
  historyFile: '',
}

t('buildRedoBrief: 严重度排序 + 带 id/位置/hint + must_have 前置', () => {
  const b = buildRedoBrief([
    { id: 'F2', severity: 'low', msg: '小问题' },
    { id: 'F1', severity: 'high', file: 'a.js', line: 9, msg: '大问题', hint: '修这里' },
  ], '必须有单测')
  assert.ok(b.includes('必须有单测'))
  assert.ok(b.indexOf('大问题') < b.indexOf('小问题'))
  assert.ok(b.includes('a.js:9') && b.includes('修这里'))
})

await at('adjudicate: 缺 goal 且无 run_id → 报错', async () => {
  const r = await adjudicate(ADJ_CFG, { files: ['x'] }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r.ok, false)
  assert.match(r.error, /goal/)
})

await at('adjudicate: 不存在的 run_id → fail-closed', async () => {
  const r = await adjudicate(ADJ_CFG, { run_id: 'adj20990101-abcdef' }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r.ok, false)
  assert.match(r.error, /不存在/)
})

await at('adjudicate: 首次未过 → redo_required 带 brief；续跑再败 → escalated', async () => {
  const chat = async () => ADJ_FAIL_JSON
  const r1 = await adjudicate(ADJ_CFG, {
    goal: '写个函数', plan: '取舍：无（测试）', must_have: '必须判空',
    files: [{ label: 'out', text: 'v1' }], author_model: 'exec-model',
  }, { chat })
  assert.equal(r1.ok, true)
  assert.equal(r1.status, 'redo_required')
  assert.equal(r1.attempt, 1)
  assert.match(r1.run_id, /^adj\d{8}-[0-9a-f]{6}$/)
  assert.ok(r1.redo_brief.includes('缺少边界校验'))
  assert.ok(r1.redo_brief.includes('必须判空'))
  assert.ok(r1.review_id)

  const run = loadRun(ADJ_CFG, r1.run_id)
  assert.equal(run.status, 'active')
  assert.equal(run.attempts.length, 1)
  assert.equal(run.goal, '写个函数') // 续跑沿用首次 goal

  const r2 = await adjudicate(ADJ_CFG, {
    run_id: r1.run_id,
    files: [{ label: 'out', text: 'v2 仍不合格' }],
  }, { chat })
  assert.equal(r2.status, 'escalated')
  assert.equal(r2.attempt, 2)
  assert.equal(r2.attempts.length, 2)
  assert.ok(r2.options.length >= 2)
  const run2 = loadRun(ADJ_CFG, r1.run_id)
  assert.equal(run2.status, 'escalated')
})

await at('adjudicate: 一次通过 → passed；终态拒绝新尝试；escalated 后 accept → accepted', async () => {
  let calls = 0
  const chat = async () => { calls++; return calls === 1 ? ADJ_FAIL_JSON : ADJ_PASS_JSON }
  const r1 = await adjudicate(ADJ_CFG, { goal: 'g2', files: ['x'] }, { chat })
  assert.equal(r1.status, 'redo_required')
  const r2 = await adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['y-fixed'] }, { chat })
  assert.equal(r2.status, 'passed')
  assert.equal(r2.attempt, 2)
  const r3 = await adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['z'] }, { chat })
  assert.equal(r3.ok, false)
  assert.match(r3.error, /已通过/)

  // accept 只允许 escalated
  const bad = await adjudicate(ADJ_CFG, { run_id: r1.run_id, decision: 'accept' }, { chat })
  assert.equal(bad.ok, false)

  // 造一个 escalated run 再 accept
  const chatFail = async () => ADJ_FAIL_JSON
  const e1 = await adjudicate(ADJ_CFG, { goal: 'g3', files: ['a'] }, { chat: chatFail })
  const e2 = await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['b'] }, { chat: chatFail })
  assert.equal(e2.status, 'escalated')
  const acc = await adjudicate(ADJ_CFG, { run_id: e1.run_id, decision: 'accept', note: '用户拍板' }, { chat: chatFail })
  assert.equal(acc.status, 'accepted')
  assert.equal(loadRun(ADJ_CFG, e1.run_id).decision.action, 'accept')
})

await at('adjudicate: 裁判失败 → judge_error 不占额度', async () => {
  const { Fail } = await import('../lib/llm.js')
  // 裁判全链路失败（含 failover）→ review ok:false → judge_error
  const dead = async () => { throw new Fail('timeout', 'boom') }
  const r1 = await adjudicate(ADJ_CFG, { goal: 'g4', files: ['x'] }, { chat: dead })
  assert.equal(r1.status, 'judge_error')
  assert.equal(r1.attempt, 1)
  const r2 = await adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['y'] }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r2.status, 'passed')
  assert.equal(r2.attempt, 1) // 裁判失败没消耗尝试次数

  // 无 files 又无 run_id（新建）→ 报错且不调裁判
  const r3 = await adjudicate(ADJ_CFG, { goal: 'g5' }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r3.ok, false)
  assert.match(r3.error, /需要 files/)
  assert.ok(r3.run_id) // 状态已落盘，可用该 run_id 补交 files 续跑（只读查询能读回）
  const q3 = await adjudicate(ADJ_CFG, { run_id: r3.run_id }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(q3.ok, true)
  assert.equal(q3.status, 'active')
})

t('renderAdjudication: redo_required / escalated / 失败 三种视图', () => {
  assert.match(renderAdjudication({ ok: false, error: 'x' }), /失败/)
  const redo = renderAdjudication({ ok: true, status: 'redo_required', run_id: 'adj20260101-abc123', attempt: 1, redo_brief: 'BRIEF', findings: [{ severity: 'high', msg: 'm', file: 'f' }] })
  assert.match(redo, /打回要求/)
  assert.match(redo, /BRIEF/)
  const esc = renderAdjudication({ ok: true, status: 'escalated', run_id: 'adj20260101-abc123', options: ['a', 'b'] })
  assert.match(esc, /升级给用户/)
  // options 本身不带序号，渲染层加序号——不能双重编号
  assert.match(esc, /1\. a/)
  assert.ok(!/1\. 1\./.test(renderAdjudication({ ok: true, status: 'escalated', run_id: 'x', options: ['accept —— 采纳'] })))
})

t('newRunId: 恒为 adj<日期>-<6位hex>（自己生成的 id 必须能被 RUN_ID_RE 读回）', () => {
  for (let i = 0; i < 100; i++) assert.match(newRunId(), /^adj\d{8}-[0-9a-f]{6}$/)
})

await at('adjudicate: must_have 存在时 pass=null 不放行（fail-closed 打回）', async () => {
  // 裁判漏填 pass（null）但口头 approve_with_changes 且只有 low——有 must_have 时不得当通过
  const lax = async () => JSON.stringify({ verdict: 'approve_with_changes', confidence: 0.6, pass: null, summary: '还行', findings: [{ severity: 'low', msg: '小瑕疵' }] })
  const r1 = await adjudicate(ADJ_CFG, { goal: 'g6', must_have: '必须判空', files: ['x'] }, { chat: lax })
  assert.equal(r1.status, 'redo_required')
  // 无 must_have 时同样的结论可放行（pass=null 是无硬性要求的合法形态）
  const r2 = await adjudicate(ADJ_CFG, { goal: 'g6b', files: ['x'] }, { chat: lax })
  assert.equal(r2.status, 'passed')
})

await at('adjudicate: 状态目录不可写 → persist_error 且不调用任何模型', async () => {
  const blocker = path.join(DIR, 'not-a-dir')
  fs.writeFileSync(blocker, 'x') // 用普通文件冒充目录：mkdir 必失败
  let calls = 0
  const chat = async () => { calls++; return ADJ_PASS_JSON }
  const r = await adjudicate({ ...ADJ_CFG, adjudicationsDir: blocker }, { goal: 'g7', files: ['x'] }, { chat })
  assert.equal(r.ok, false)
  assert.equal(r.status, 'persist_error')
  assert.equal(calls, 0) // 未落盘前不烧模型调用
})

await at('adjudicate: 只传 run_id 只读查询状态，不发起新尝试', async () => {
  let calls = 0
  const chat = async () => { calls++; return ADJ_FAIL_JSON }
  const r1 = await adjudicate(ADJ_CFG, { goal: 'g8', files: ['x'] }, { chat })
  assert.equal(r1.status, 'redo_required')
  const before = calls
  const q = await adjudicate(ADJ_CFG, { run_id: r1.run_id }, { chat })
  assert.equal(q.ok, true)
  assert.equal(q.status, 'active')
  assert.equal(q.attempt, 1)
  assert.equal(calls, before) // 查询不调裁判
})

await at('adjudicate: escalated 后提高 max_attempts 随新 files 续跑 → 回到 redo_required；accept 记录来源', async () => {
  const chatFail = async () => ADJ_FAIL_JSON
  const e1 = await adjudicate(ADJ_CFG, { goal: 'g9', files: ['a'], plan: '取舍：无（测试）' }, { chat: chatFail })
  const e2 = await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['b'] }, { chat: chatFail })
  assert.equal(e2.status, 'escalated')
  assert.ok(e2.options.some((o) => o.includes('不要自行')))
  // 用户授权加轮次 + 新交付物：状态回 active，本次失败（第3次）未达新上限 4 → 打回而非再次升级
  const e3 = await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['c'], max_attempts: 4, plan: '取舍：无（测试2）' }, { chat: chatFail })
  assert.equal(e3.status, 'redo_required')
  assert.equal(e3.attempt, 3)
  const run = loadRun(ADJ_CFG, e1.run_id)
  assert.equal(run.max_attempts, 4)
  assert.equal(run.plan, '取舍：无（测试2）') // 续跑 plan 更新已落盘，不再静默忽略
  // 走到上限再次 escalated 后 accept：decision 如实标注未经核实的转达来源
  const e4 = await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['d'] }, { chat: chatFail })
  assert.equal(e4.status, 'escalated')
  const acc = await adjudicate(ADJ_CFG, { run_id: e1.run_id, decision: 'accept', note: '用户说先这样' }, { chat: chatFail })
  assert.equal(acc.status, 'accepted')
  const run2 = loadRun(ADJ_CFG, e1.run_id)
  assert.equal(run2.decision.source, 'agent_relayed_unverified')
  assert.equal(run2.decision.human_reviewed, false)
})

await at('adjudicate: files 传 JSON 字符串续跑不再被查询吞掉', async () => {
  const chat = async () => ADJ_FAIL_JSON
  const r1 = await adjudicate(ADJ_CFG, { goal: 'gs', files: ['v1'] }, { chat })
  assert.equal(r1.status, 'redo_required')
  const before = loadRun(ADJ_CFG, r1.run_id).attempts.length
  // 宿主 AI 常把数组序列化成字符串（files.js r20261211 的同款坑）
  const r2 = await adjudicate(ADJ_CFG, {
    run_id: r1.run_id,
    files: JSON.stringify([{ label: 'out', text: 'v2' }]),
  }, { chat })
  assert.equal(r2.status, 'escalated') // 第二次失败 → 升级，证明提交真的送审了
  assert.equal(loadRun(ADJ_CFG, r1.run_id).attempts.length, before + 1)
})

await at('adjudicate: 只读查询带新参数也会更新并落盘（授权不被吞）', async () => {
  const chatFail = async () => ADJ_FAIL_JSON
  const e1 = await adjudicate(ADJ_CFG, { goal: 'gq', files: ['a'] }, { chat: chatFail })
  const e2 = await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['b'] }, { chat: chatFail })
  assert.equal(e2.status, 'escalated')
  // 不带 files、只带 max_attempts：仍是查询，但授权必须生效
  const q = await adjudicate(ADJ_CFG, { run_id: e1.run_id, max_attempts: 5, plan: '取舍：无（q）' }, { chat: chatFail })
  assert.equal(q.ok, true)
  assert.equal(q.status, 'active') // 提高上限超过已判次数 → 退出 escalated
  assert.equal(q.max_attempts, 5)
  const run = loadRun(ADJ_CFG, e1.run_id)
  assert.equal(run.max_attempts, 5)
  assert.equal(run.plan, '取舍：无（q）')
})

await at('adjudicate: decision 与 files 同传 → 显式拒绝，不静默吞交付物', async () => {
  const chatFail = async () => ADJ_FAIL_JSON
  const e1 = await adjudicate(ADJ_CFG, { goal: 'gd', files: ['a'] }, { chat: chatFail })
  await adjudicate(ADJ_CFG, { run_id: e1.run_id, files: ['b'] }, { chat: chatFail })
  const r = await adjudicate(ADJ_CFG, { run_id: e1.run_id, decision: 'accept', files: ['c'] }, { chat: chatFail })
  assert.equal(r.ok, false)
  assert.match(r.error, /互斥/)
  assert.equal(loadRun(ADJ_CFG, e1.run_id).status, 'escalated') // 没有被误采纳
})

await at('adjudicate: review() 抛错 → 结构化 judge_error 且续跑更新已落盘', async () => {
  // files 传非法类型（数字）→ resolveFiles throw → 不再直穿
  const r1 = await adjudicate(ADJ_CFG, { goal: 'ge', files: 123 }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r1.ok, false)
  assert.equal(r1.status, 'judge_error')
  assert.match(r1.error, /files/)
  const run = loadRun(ADJ_CFG, r1.run_id)
  assert.equal(run.attempts.length, 1)
  assert.equal(run.attempts[0].ok, false)
  // 续跑带新 plan（缺取舍声明会让 review throw）→ 更新仍应落盘
  const r2 = await adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['ok'], plan: '没有取舍声明' }, { chat: async () => ADJ_PASS_JSON })
  assert.equal(r2.status, 'judge_error')
  assert.equal(loadRun(ADJ_CFG, r1.run_id).plan, '没有取舍声明') // throw 后更新不再丢
})

await at('adjudicate: 同一 run_id 并行提交串行化，不丢 attempt', async () => {
  const chat = async () => ADJ_FAIL_JSON
  const r1 = await adjudicate(ADJ_CFG, { goal: 'gp', files: ['a'] }, { chat })
  assert.equal(r1.status, 'redo_required')
  // 并发两次续跑：无锁时会互相覆写丢一次 attempt
  const [p1, p2] = await Promise.all([
    adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['b'] }, { chat }),
    adjudicate(ADJ_CFG, { run_id: r1.run_id, files: ['c'] }, { chat }),
  ])
  const run = loadRun(ADJ_CFG, r1.run_id)
  assert.equal(run.attempts.filter((a) => a.ok === true).length, 3) // 首检 + 两次续跑都留下了
  assert.equal(p1.status, 'escalated')
  assert.equal(p2.status, 'escalated') // 第二个看到的也是终态后的失败
})

t('buildRedoBrief: findings 为空时给自查兜底行，不给空简报', () => {
  const b = buildRedoBrief([], '')
  assert.ok(b.includes('未列出具体问题'))
})

await at('ai_review_record: reviews 目录里有同名目录不再毒化"最近一次"', async () => {
  const dir = path.join(DIR, 'reviews-poison')
  fs.mkdirSync(dir, { recursive: true })
  // 目录名伪装成合法 review_id（比真实文件更新也无所谓——目录不是文件）
  fs.mkdirSync(path.join(dir, 'r20260101-deadbeef.json'))
  const realId = 'r20260102-aaa111'
  fs.writeFileSync(path.join(dir, `${realId}.json`), JSON.stringify({
    review_id: realId, ts: 'x', goal: 'g', verdict: 'approve', pass: true,
    findings: [], withdrawn_findings: [],
  }))
  const v = recordReviewView({ reviewsDir: dir, resolutionsFile: path.join(dir, 'no.jsonl') }, {})
  assert.equal(v.ok, true)
  assert.equal(v.review_id, realId)
})

t('renderResolution: saved:false 时给出落盘失败警告', () => {
  const out = renderResolution({ ok: true, review_id: 'r1', saved: false, stats: {}, items: [] })
  assert.match(out, /未能写入磁盘/)
})

await at('adjudicate: 注入的 resolveModel 转发给裁判（裸名解析为完整 id 后调用）', async () => {
  const judgeModels = []
  const chat = async (cfg, model) => { judgeModels.push(model); return ADJ_PASS_JSON }
  const resolveModel = async (cfg, m) => ({ id: m.startsWith('prov/') ? m : `prov/${m}`, resolved: true }) // review 内部可能解析两次，mock 须幂等
  const r = await adjudicate(ADJ_CFG, { goal: 'g10', files: ['x'], model: 'judge-bare' }, {
    chat, resolveModel,
  })
  assert.equal(r.status, 'passed')
  assert.ok(judgeModels.includes('prov/judge-bare'), JSON.stringify(judgeModels))
})

t('resolveJudgeModel: 未配置且未指定 → fail-closed，不再内置 qoder 默认模型', () => {
  assert.throws(
    () => resolveJudgeModel({}, { ...CFG, reviewerModel: '' }),
    /未指定审查模型/,
  )
})

/** 假宿主：抓取 workflowBus 注册的 reviewer 适配器（apply 的 reviewer 槽位分支）。 */
async function captureReviewerAdapter(tag, cfg) {
  const mod = await import(`../index.js?reviewer=${tag}`)
  let adapter = null
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  const ctx = {
    logger: log,
    effect: (fn) => fn(),
    tools: { register: () => () => {} },
    webServer: { register: () => () => {}, prefixes: new Map() },
    on: () => {},
    get: () => undefined,
    inject: (names, cb) => {
      if (names.includes('workflowBus')) {
        cb({
          logger: log,
          effect: (fn) => fn(),
          workflowBus: {
            register: (manifest, a) => { if (manifest.slot === 'reviewer') adapter = a },
            unregister: () => {},
          },
        })
      } else if (names.includes('commands')) {
        cb({ logger: log, effect: (fn) => fn(), commands: { register: () => () => {} } })
      }
    },
  }
  mod.apply(ctx, cfg)
  assert.ok(adapter, 'reviewer 适配器未注册')
  return adapter
}

await at('workflow reviewer adapter: 运行参数 reviewModel 生效，不再落回默认模型', async () => {
  const adapter = await captureReviewerAdapter('honor-model', {
    reviewerModel: '', inlineMaxChars: 100000, maxEvidenceCalls: 0, planBlindReview: false,
  })
  const seenModels = []
  const chat = async (cfg, model) => { seenModels.push(model); return JUDGE_JSON }
  const resolveModel = async (cfg, m) => ({ id: m, resolved: false })
  const r = await adapter.review({
    goal: '检查登录模块', files: ['const a = 1'], plan: '取舍：无（单测）', must_have: '', author_model: 'author-x',
  }, { reviewModel: 'kimi-k3', chat, resolveModel })
  assert.equal(r.ok, true)
  assert.ok(r.verdict, '应返回裁判判定')
  assert.ok(seenModels.length > 0 && seenModels.every((m) => m === 'kimi-k3'), JSON.stringify(seenModels))
})

await at('workflow reviewer adapter: 未指定模型且未配置 reviewerModel → fail-closed 返回错误而非借用默认网关', async () => {
  const adapter = await captureReviewerAdapter('no-default', { reviewerModel: '' })
  const chat = async () => { throw new Error('不应调用模型') }
  const r = await adapter.review({
    goal: '检查登录模块', files: ['x'], plan: '取舍：无（单测）', must_have: '', author_model: '',
  }, { chat, resolveModel: async (cfg, m) => ({ id: m, resolved: false }) })
  assert.equal(r.ok, false)
  assert.equal(r.pass, false)
  assert.match(r.error, /未指定审查模型/)
})

await at('/review 命令: auto 且未配置 reviewerModel → 直接报错，不 steer（无内置默认模型）', async () => {
  const mod = await import('../index.js?case=auto-no-default')
  const { ctx, captured } = fakePluginHost()
  mod.apply(ctx, { reviewerModel: '' })
  const steered = []
  const r = await captured.command.handler({ agent: { steer: (m) => steered.push(m) }, rawInput: 'auto 审查登录模块' })
  assert.equal(r.kind, 'error')
  assert.match(r.text, /未配置默认审查模型/)
  assert.equal(steered.length, 0)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
