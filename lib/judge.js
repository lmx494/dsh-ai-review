/**
 * judge.js — 裁决循环编排：执行产出 → 异源裁判对照规划书 → 打回重做 → 升级给用户
 *
 * 与 review.js 的分工：review() 是"单次裁判"（证据/补证/核验/存档全包），
 * 本文件只做循环编排——谁产出、打回要求怎么写、打回几次、何时交还用户。
 * 不复制裁判逻辑，不新增裁判 prompt。
 *
 * 驱动方式只有一种：agent 在环。会话模型（选择器里的模型）是执行者——它有
 * 上下文和文件工具，负责写/改真实文件；每轮把交付物作为 files 提交，
 * 本文件只裁决与计数，打回 brief 经工具结果回到会话模型手里由它执行修正。
 * 插件不代跑生成：直连网关的裸文本生成没有会话上下文、不会落盘、
 * 产出也取不回交付物，曾设想的 executor_model 代跑已删除。
 *
 * 铁律对齐：
 *   - 裁判失败（review ok:false）fail-closed：立即返回 error，不消耗重做额度；
 *   - 裁决结果永远是建议：status:'accepted' 只能由 decision:'accept'（人/agent 转达用户决定）写入；
 *   - 每轮审查仍走 review() 完整链路，独立 review_id 可查可声明采纳。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { chat as defaultChat, Fail } from './llm.js'
import { review } from './review.js'
import { SEVERITY_ORDER } from './json-util.js'

const RUN_ID_RE = /^adj\d{8}-[0-9a-f]{6}$/

function adjudicationsDir(cfg) {
  return cfg.adjudicationsDir || ''
}

function runFile(cfg, runId) {
  const dir = adjudicationsDir(cfg)
  return dir ? path.join(dir, `${runId}.json`) : ''
}

/** 新建裁决运行编号：adj<yyyymmdd>-<rand6>（与 review_id 的 r 前缀区分）。
 * 随机段必须恒为 6 位 hex：Math.random().toString(16) 会被截掉尾随 0，
 * 生成短 id 后会被 RUN_ID_RE 拒之门外（自己生成的 id 自己读不回）。 */
export function newRunId(now = new Date()) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '')
  return `adj${d}-${crypto.randomBytes(3).toString('hex')}`
}

function saveRun(cfg, run) {
  const f = runFile(cfg, run.run_id)
  if (!f) return false
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    // 先写临时文件再 rename：直写截断会在进程被杀时留下半个 JSON，
    // 之后该 run 永远"已损坏"；rename 在同目录内是原子的。
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), 'utf8')
    fs.renameSync(tmp, f)
    return true
  } catch {
    return false
  }
}

/* 同一 run_id 的裁决串行化：loadRun → await review → push → saveRun 是跨 await 的
 * 读-改-写，无锁时并行提交会互相覆写丢 attempt、打回计数失真。
 * 只锁续跑（有 run_id）；新建运行的 id 各自随机生成，天然无竞争。 */
const runLocks = new Map()
function withRunLock(key, fn) {
  const prev = runLocks.get(key) || Promise.resolve()
  const next = prev.then(fn, fn)
  runLocks.set(key, next)
  const cleanup = () => { if (runLocks.get(key) === next) runLocks.delete(key) }
  next.then(cleanup, cleanup)
  return next
}

/** 读运行状态；文件缺失/损坏一律返回 null（fail-closed，不猜状态）。 */
export function loadRun(cfg, runId) {
  const id = String(runId || '').trim()
  const f = RUN_ID_RE.test(id) ? runFile(cfg, id) : ''
  if (!f) return null
  try {
    const run = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (!run || run.run_id !== id || !Array.isArray(run.attempts)) return null
    run.max_attempts = clampAttempts(run.max_attempts) // 状态文件被改也钳回合法区间
    return run
  } catch {
    return null
  }
}

/**
 * findings → 打回要求 brief：严重度优先、带 id/位置/建议，供执行模型逐条修。
 * 控制在 ~2400 字符内，超出截断并注明剩余条数。
 */
export function buildRedoBrief(findings = [], mustHave = '') {
  const list = [...findings].sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9),
  )
  const MAX = 8
  const MAX_CHARS = 2400
  const head = mustHave ? `【硬性要求（必须逐条满足）】\n${mustHave}\n\n` : ''
  const prefix = `${head}【裁判打回要求——逐条修正后重新提交完整交付物】\n`
  const lines = []
  let used = prefix.length
  for (const f of list.slice(0, MAX)) {
    const where = f.file && f.file !== '(unspecified)' ? `${f.file}${f.line ? `:${f.line}` : ''}` : '（未定位）'
    const hint = f.hint ? `；建议：${f.hint}` : ''
    // 单条 msg/hint 可能超长：截断到 300 字，保证至少第一条 finding 一定进简报
    let line = `- [${f.id || f.severity}] ${f.severity} ${where}：${f.msg}${hint}`
    if (line.length > 300) line = `${line.slice(0, 300)}…`
    if (lines.length && used + line.length > MAX_CHARS) break // 只截条目边界，不把一行切一半丢给执行模型
    lines.push(line)
    used += line.length + 1
  }
  const shown = lines.length
  const rest = list.length - shown
  if (rest > 0) lines.push(`- …另有 ${rest} 条问题见 review 记录（简报仅列前 ${shown} 条，仍须逐条核对）`)
  if (!lines.length) {
    // 裁判漏填 pass/findings 的打回不能给空简报——agent 需要知道往哪改
    lines.push('- 裁判未列出具体问题条目：请对照任务目标与硬性要求逐条自查后重新提交完整交付物')
  }
  return `${prefix}${lines.join('\n')}`
}

/** 升级后呈现给用户的选项（不带序号，序号由渲染层加，避免双重编号）。 */
function escalationOptions() {
  return [
    '把本次审查结果与 findings 如实转告用户，由用户决定：',
    'accept —— 人工采纳当前产出（用户明确同意后，用 ai_adjudicate 传 decision:"accept" + run_id + note 填用户原话要点）',
    '换执行者/继续重做 —— 用户切换会话模型（选择器）或自行修改文件后，用同一 run_id 提交新 files（需要更多轮次时可同时传更大的 max_attempts）',
    '停下等待 —— 未经用户在后续消息中明确表示接受，不要自行传 decision:"accept"，也不要自行继续重做',
  ]
}

/**
 * 一次裁决尝试：会话模型产出的 files → review() → 计数/升级。
 * @param cfg mergeConfig 产物
 * @param args 工具参数
 * @param deps { chat, signal, cwd, authorModel, resolveModel? }
 */
async function _adjudicate(cfg, args = {}, deps = {}) {
  const _chat = deps.chat || defaultChat
  const signal = deps.signal

  /* ---------- 运行状态解析 ---------- */
  let run = null
  let isNewRun = false
  const runIdArg = String(args.run_id || '').trim()
  if (runIdArg) {
    run = loadRun(cfg, runIdArg)
    if (!run) {
      return { ok: false, error: `裁决运行不存在或已损坏: ${runIdArg}` }
    }
  } else {
    const goal = String(args.goal || '').trim()
    if (!goal) return { ok: false, error: 'ai_adjudicate: 新建裁决必须提供 goal' }
    const maxAttempts = clampAttempts(args.max_attempts ?? cfg.adjudicateMaxAttempts)
    // 编号撞文件就重掷：run_id 是续跑的唯一凭据，复用旧编号会把两次裁决混在一起
    let candidate = newRunId()
    for (let i = 0; i < 5 && fs.existsSync(runFile(cfg, candidate)); i++) candidate = newRunId()
    isNewRun = true
    run = {
      run_id: candidate,
      created_at: new Date().toISOString(),
      updated_at: '',
      status: 'active',
      goal,
      plan: String(args.plan || '').slice(0, 8000),
      must_have: String(args.must_have || args.mustHave || '').slice(0, 2000),
      focus: String(args.focus || '').slice(0, 1000),
      author_model: String(args.author_model || deps.authorModel || '').trim(),
      max_attempts: maxAttempts,
      attempts: [],
      decision: null,
    }
  }

  /* 落盘收尾：状态写不进磁盘时不能假装续跑凭据有效——如实报 persist_error，
   * 并带回本次审查字段让上层至少能把结论呈现给用户。 */
  const finish = (result) => {
    if (saveRun(cfg, run)) return result
    return {
      ok: false,
      status: 'persist_error',
      run_id: run.run_id,
      attempt: result.attempt,
      review_id: result.review_id,
      verdict: result.verdict,
      pass: result.pass ?? null,
      summary: result.summary,
      findings: result.findings || [],
      error: '裁决状态无法写入磁盘（adjudicationsDir 未配置或不可写），本次运行不可续跑；请修复配置后用同一交付物重新提交',
      note: '不要用此 run_id 续跑（状态未落盘）',
    }
  }

  /* files 兼容宿主把数组序列化成 JSON 字符串的情况（resolveFiles 同样兼容，见 files.js）。
   * 这里只判"有没有交付物"：任何非空 files（含裸字符串/非法类型）都算有——
   * 解析与报错统一交给 review() 的 resolveFiles，保证非法输入响亮失败而不是被查询分支吞掉 */
  const hasFiles = Array.isArray(args.files)
    ? args.files.length > 0
    : typeof args.files === 'string'
      ? args.files.trim().length > 0
      : args.files != null

  /* ---------- 人的决定（仅 escalated 后有效） ---------- */
  const decision = String(args.decision || '').trim()
  if (decision && decision !== 'accept') {
    return { ok: false, error: `ai_adjudicate: 不支持的 decision "${decision}"（目前仅 accept）` }
  }
  if (decision === 'accept') {
    if (hasFiles) {
      return { ok: false, error: 'ai_adjudicate: decision:"accept" 与 files 互斥——accept 采纳的是已送审的最近一次产出；如需送审新版本请不要带 decision' }
    }
    if (isNewRun || run.status !== 'escalated') {
      return { ok: false, error: 'ai_adjudicate: 只有已升级（escalated）的裁决才能被人工采纳' }
    }
    run.status = 'accepted'
    // decision 由 agent 转达、插件无法核实是否真出自用户——如实标注来源，不冒充人工审定
    run.decision = {
      action: 'accept',
      note: String(args.note || '').slice(0, 500),
      at: new Date().toISOString(),
      source: 'agent_relayed_unverified',
      human_reviewed: false,
    }
    run.updated_at = run.decision.at
    return finish({
      ok: true,
      status: 'accepted',
      run_id: run.run_id,
      note: '已按人工决定采纳当前产出（AI 裁决为建议，最终由人定稿；该决定由执行 agent 转达，插件无法核实来源）',
      last_attempt: run.attempts[run.attempts.length - 1] || null,
    })
  }

  const judgedCount = () => run.attempts.filter((a) => a.ok === true).length

  /* ---------- 续跑参数更新（显式传入才覆盖，不传沿用首次记录） ----------
   * 放在只读查询之前：run_id + 新参数（不带 files）也算续跑调用，
   * 授权类参数（如提高 max_attempts）不能被查询静默吞掉。
   * 终态运行不接受更新；goal 是运行身份，不允许中途更换（要换目标请新建 run）。 */
  let dirty = false
  if (!isNewRun && (run.status === 'active' || run.status === 'escalated')) {
    if (args.plan) { run.plan = String(args.plan).slice(0, 8000); dirty = true }
    if (args.must_have || args.mustHave) { run.must_have = String(args.must_have || args.mustHave).slice(0, 2000); dirty = true }
    if (args.focus) { run.focus = String(args.focus).slice(0, 1000); dirty = true }
    if (args.author_model) { run.author_model = String(args.author_model).trim(); dirty = true }
    if (args.max_attempts !== undefined && args.max_attempts !== null) {
      run.max_attempts = clampAttempts(args.max_attempts); dirty = true
      // 显式把上限提高到已判次数之上 = 用户授权继续多轮，先退出 escalated，
      // 下一次失败在新上限内重新走 redo_required；不提高则每次失败仍升级给用户
      if (run.status === 'escalated' && run.max_attempts > judgedCount()) { run.status = 'active'; dirty = true }
    }
  }
  if (dirty && !saveRun(cfg, run)) {
    return {
      ok: false,
      status: 'persist_error',
      run_id: run.run_id,
      error: '续跑参数更新无法写入磁盘（adjudicationsDir 未配置或不可写），本次更新未生效',
      note: '不要用此 run_id 续跑（状态未落盘）',
    }
  }

  /* ---------- 只读查询（仅 run_id，无新交付物/新决定）：回当前状态，不烧模型调用 ----------
   * 放在终态拒绝之前：已通过/已采纳的运行也应能查到状态，拒绝的只是新尝试 */
  if (runIdArg && !hasFiles) {
    return {
      ok: true,
      status: run.status,
      run_id: run.run_id,
      goal: run.goal,
      attempt: judgedCount() || null,
      max_attempts: run.max_attempts,
      last_attempt: run.attempts[run.attempts.length - 1] || null,
      attempts: run.attempts.map((a) => ({ n: a.n, source: a.source, verdict: a.verdict, review_id: a.review_id })),
      ...(run.status === 'escalated' ? { options: escalationOptions() } : {}),
      note: run.status === 'escalated'
        ? '已升级给用户：请把结论与选项呈现给用户并等待其决定，不要自行 accept。'
        : '只读查询，未发起新尝试。',
    }
  }

  /* ---------- 已终结的运行不再接受新尝试 ---------- */
  if (run.status === 'passed' || run.status === 'accepted') {
    return {
      ok: false,
      status: run.status,
      run_id: run.run_id,
      error: `裁决运行已${run.status === 'passed' ? '通过' : '被人工采纳'}，如需新一轮请新建 run（不传 run_id）`,
    }
  }

  /* 新建运行先落盘再产出/送审：存不下就立刻报错，不先烧一轮模型调用再丢凭据 */
  if (isNewRun && !saveRun(cfg, run)) {
    return {
      ok: false,
      status: 'persist_error',
      run_id: run.run_id,
      error: '裁决状态无法写入磁盘（adjudicationsDir 未配置或不可写），已拒绝开始本次裁决（未调用任何模型）；请修复配置后重新提交',
      note: '不要用此 run_id 续跑（状态未落盘）',
    }
  }

  /* ---------- 本次尝试的产出：只有会话模型写的 files ----------
   * 新建运行走到这里说明没传 files（已有 run_id 无 files 已在上面只读查询返回） */
  if (!hasFiles) {
    return finish({
      ok: false,
      error: 'ai_adjudicate: 本次尝试需要 files（本次交付物：真实文件路径 / 内联文本）',
      run_id: run.run_id,
      status: run.status,
    })
  }
  const attemptFiles = args.files
  const attemptSource = 'external'
  const attemptAuthor = String(args.author_model || run.author_model || deps.authorModel || '').trim()

  /* ---------- 送审（复用 review() 完整链路） ---------- */
  // 额度按"裁判真实判过的次数"计：judge_error 条目留痕但不占 max_attempts
  const attemptNo = run.attempts.filter((a) => a.ok === true).length + 1
  const reviewArgs = {
    goal: run.goal,
    files: attemptFiles,
    ...(run.plan ? { plan: run.plan } : {}),
    ...(run.must_have ? { must_have: run.must_have } : {}),
    ...(run.focus ? { focus: run.focus } : {}),
    ...(attemptAuthor ? { author_model: attemptAuthor } : {}),
    ...(args.model ? { model: args.model } : {}), // 允许调用方指定/更换裁判
    ...(args.root_dir ? { root_dir: args.root_dir } : {}),
    ...(args.lookup !== undefined ? { lookup: args.lookup } : {}),
    ...(args.panel ? { panel: true } : {}),
    ...(args.diff ? { diff: args.diff } : {}),
  }
  // review() 内部有多处直接 throw（files/plan/root_dir 解析、模型解析、同源冲突等）。
  // 裁决工具对外是结构化返回契约：throw 统一转成 judge_error 留痕落盘，
  // 与 review ok:false 同一通道；只有 aborted（宿主取消）继续向上抛。
  let result
  try {
    result = await review(cfg, reviewArgs, {
      chat: _chat,
      signal,
      cwd: deps.cwd,
      authorModel: attemptAuthor || undefined,
      ...(deps.resolveModel ? { resolveModel: deps.resolveModel } : {}),
    })
  } catch (e) {
    if (e instanceof Fail && e.reason === 'aborted') throw e
    const errAttempt = {
      n: null,
      seq: run.attempts.length + 1,
      source: attemptSource,
      author_model: attemptAuthor || undefined,
      review_id: null,
      ok: false,
      verdict: null,
      pass: null,
      summary: '',
      findings_count: 0,
      top_findings: [],
      error: String(e?.message || e).slice(0, 300),
      ts: new Date().toISOString(),
    }
    run.attempts.push(errAttempt)
    run.updated_at = errAttempt.ts
    return finish({
      ok: false,
      status: 'judge_error',
      run_id: run.run_id,
      attempt: attemptNo,
      review_id: null,
      error: errAttempt.error,
      note: '裁判调用失败不计入打回次数；修复后可用同一 run_id 重新提交',
    })
  }

  const attempt = {
    n: result.ok === true ? attemptNo : null,
    seq: run.attempts.length + 1,
    source: attemptSource,
    author_model: attemptAuthor || undefined,
    review_id: result.review_id,
    ok: result.ok === true,
    verdict: result.verdict,
    pass: result.pass ?? null,
    summary: String(result.summary || '').slice(0, 300),
    findings_count: Array.isArray(result.findings) ? result.findings.length : 0,
    top_findings: (result.findings || []).slice(0, 5).map((f) => ({
      id: f.id, severity: f.severity, file: f.file, line: f.line, msg: String(f.msg || '').slice(0, 200),
    })),
    ts: new Date().toISOString(),
  }

  // 裁判调用失败：fail-closed，不算一次有效尝试，直接报错让上层决定
  if (!result.ok) {
    attempt.error = String(result.error || '审查失败').slice(0, 300)
    run.attempts.push(attempt)
    run.updated_at = attempt.ts
    return finish({
      ok: false,
      status: 'judge_error',
      run_id: run.run_id,
      attempt: attemptNo,
      review_id: result.review_id,
      error: attempt.error,
      note: '裁判调用失败不计入打回次数；修复后可用同一 run_id 重新提交',
    })
  }

  // 裁决通过（fail-closed，四条全满足才算过）：
  //  - verdict 不是 request_changes、pass 没有被否决；
  //  - 没有 critical/high（review() 已有 enforceVerdict，这里独立再核一遍，不依赖单点）；
  //  - 有 must_have 时裁判必须显式 pass===true——pass=null（裁判漏填）不能当通过放行
  const hasSerious = (result.findings || []).some((f) => f.severity === 'critical' || f.severity === 'high')
  const adjPass = result.verdict !== 'request_changes'
    && result.pass !== false
    && !hasSerious
    && (!run.must_have || result.pass === true)
  attempt.redo_brief = adjPass ? '' : buildRedoBrief(result.findings || [], run.must_have)
  run.attempts.push(attempt)
  run.updated_at = attempt.ts

  if (adjPass) {
    run.status = 'passed'
    return finish({
      ok: true,
      status: 'passed',
      run_id: run.run_id,
      attempt: attemptNo,
      review_id: result.review_id,
      verdict: result.verdict,
      pass: result.pass ?? null,
      summary: result.summary,
      findings: result.findings || [],
      note: '裁决通过。最终采纳仍需人确认；如需声明采纳情况用 ai_review_resolve。',
    })
  }

  // 未通过：未达上限 → 打回重做；已达上限或已升级过 → 交还用户
  const exhausted = attemptNo >= run.max_attempts || run.status === 'escalated'
  if (!exhausted) {
    return finish({
      ok: true,
      status: 'redo_required',
      run_id: run.run_id,
      attempt: attemptNo,
      next_attempt: attemptNo + 1,
      review_id: result.review_id,
      verdict: result.verdict,
      pass: result.pass ?? null,
      summary: result.summary,
      findings: result.findings || [],
      redo_brief: attempt.redo_brief,
      note: `第 ${attemptNo}/${run.max_attempts} 次未通过。按 redo_brief 修正交付物文件后，带 run_id 与完整新 files 再次调用 ai_adjudicate。`,
    })
  }

  run.status = 'escalated'
  return finish({
    ok: true,
    status: 'escalated',
    run_id: run.run_id,
    attempt: attemptNo,
    review_id: result.review_id,
    verdict: result.verdict,
    pass: result.pass ?? null,
    summary: result.summary,
    findings: result.findings || [],
    attempts: run.attempts.map((a) => ({ n: a.n, source: a.source, verdict: a.verdict, review_id: a.review_id })),
    options: escalationOptions(),
    note: '已达最大尝试次数，裁决升级给用户决定。AI 只起草，人来定稿。执行 agent 必须把本结果呈现给用户并停下等待，不要自行 accept 或继续重做。',
  })
}

/** 入口：续跑（带 run_id）按 run 串行化，避免并行提交互相覆写丢 attempt。 */
export async function adjudicate(cfg, args = {}, deps = {}) {
  const runId = String(args?.run_id || '').trim()
  return runId ? withRunLock(`run:${runId}`, () => _adjudicate(cfg, args, deps)) : _adjudicate(cfg, args, deps)
}

function clampAttempts(v) {
  const n = Math.trunc(Number(v))
  if (!Number.isFinite(n)) return 2
  return Math.min(5, Math.max(1, n))
}
