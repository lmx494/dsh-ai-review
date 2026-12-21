/**
 * @local/dsh-ai-review — 独立审查插件（Host 半区）
 *
 * 给 agent 一个"召唤独立审查员"的工具：执行者产出交付物后，由异源模型
 * 按统一协议做全量审查，输出结构化判定（verdict + 分级 findings + 确定性原文核验）。
 *
 * 阅读地图：
 *   DEFAULTS/mergeConfig     配置与本机 settings.json 覆盖
 *   TOOL/apply               宿主接线层
 *   lib/review.js            审查编排：分块送证 / 只读补证闭环 / 反幻觉核验 / Panel 聚合
 *   lib/plan-review.js       两遍审查的第二遍：按施工说明裁决第一遍的 findings
 *   lib/render.js            过程视图与采纳情况的 Markdown 排版（纯函数）
 *   lib/resolve.js           审查存档 + 执行方采纳声明（ai_review_resolve）
 *   lib/json-util.js         共用的 JSON 提取与 severity 归一化
 *   lib/models.js            模型家族隔离与按 mode 路由 / Panel 选型
 *   lib/workspace.js         白名单目录内受控只读补证（read_lines/grep/list_files）
 *   lib/verify.js            零 LLM 成本反幻觉对账 + 多模型 findings 合并
 *   lib/history.js           JSONL 审查留痕与统计
 *   lib/files.js             files / plan / diff 解析与行号标注
 *   lib/llm.js               OpenAI 兼容单轮调用（唯一网络出口）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { chat, Fail } from './lib/llm.js'
import { review } from './lib/review.js'
import { adjudicate } from './lib/judge.js'
import { readHistoryStats, recordReview } from './lib/history.js'
import { renderRecordCard, renderResolution, renderReview, renderAdjudication } from './lib/render.js'
import { listReviewSummaries, recordReviewView, resolveReview, deleteReviewRecord } from './lib/resolve.js'
import { toLosslessJson } from './lib/json-util.js'
import { createRequestGate, NO_AUTH_MESSAGE } from './lib/trust.js'
import { getCatalogIds, splitModelPrefix, resolveModel } from './lib/model-catalog.js'

export const name = 'ai-review'
export const version = createRequire(import.meta.url)('./package.json').version
export const inject = ['tools', 'webServer']

const NEW_DIR = path.join(os.homedir(), '.dsh', 'ai-review')

function readGatewayPort() {
  const p = parseInt(process.env.DSH_OPENAI_GATEWAY_PORT || '', 10)
  return p >= 1 && p <= 65535 ? p : 8326
}

const DEFAULTS = {
  enabled: true,
  temperature: 0.2,                                 // 裁判采样温度；设为 null 则请求不携带该参数（部分推理端点不支持）
  rootDir: '',                                      // 受控只读补证白名单根目录；留空=仅显式 root_dir 参数或 files 同 .git 仓库时开启
  baseUrl: `http://127.0.0.1:${readGatewayPort()}/v1`, // 默认 DSH 内置网关；可改任意 OpenAI 兼容端点
  apiKeyFile: path.join(os.homedir(), '.dsh', 'openai-gateway', 'api-key'),
  apiKey: '',
  // 不内置任何第三方默认模型（旧默认 qodercn/q37fmodel 是 qoder 的公共路由，不是本机账号）。
  // 必须在 ~/.dsh/ai-review/settings.json 配置 reviewerModel，或调用时显式传 model；
  // 两者都没有时 resolveJudgeModel fail-closed 报错，不静默借用别的网关。
  reviewerModel: '',
  reviewerFallbacks: [],
  panelModels: [],                                  // 可选双模型 Panel 备选池（与 reviewerFallbacks 合并去同源）
  panelSize: 2,
  reviewTimeoutMs: 180_000,                         // 单次裁判/摘录调用上限
  reviewTotalTimeoutMs: 600_000,                    // 整个 review() 总时限（含摘录+补证+多轮裁判）；0=不限
  evidenceTimeoutMs: 120_000,
  inlineMaxChars: 3000,
  evidenceWindow: 3600,
  evidenceMaxWindowsPerFile: 6,
  evidenceTotalCap: 40_000,                         // 证据总字符预算；超出的文件如实标记"未送审"
  maxEvidenceCalls: 20,
  maxLookupRounds: 2,                               // 白名单目录只读补证最大轮数（0 关闭）
  planBlindReview: true,                            // 有 plan 时两遍审查：第一遍不看 plan 盲审，第二遍按 plan 裁决；false=旧行为（plan 与证据一起送审）
  requirePlan: false,                               // true=缺 plan 直接报错（流水线/团队强制施工说明时开）
  requireTradeoff: true,                            // 提供了 plan 就要求写明取舍（没有就写"取舍：无（原因）"）
  historyEnabled: true,
  historyFile: path.join(NEW_DIR, 'history.jsonl'),
  reviewsDir: path.join(NEW_DIR, 'reviews'),        // 每次审查的 finding 存档（供 ai_review_resolve 按 id 查找；不存源码）
  resolutionsFile: path.join(NEW_DIR, 'resolutions.jsonl'), // 执行方采纳声明（自述，human_reviewed:false）
  // ---- 裁决循环（ai_adjudicate）----
  adjudicationsDir: path.join(NEW_DIR, 'adjudications'),    // 每个裁决运行的状态文件（attempts/verdict/run_id）
  adjudicateMaxAttempts: 2,                                 // 默认尝试次数：首检 + 1 次打回重做；钳 1-5
}

function expandHome(p) {
  const s = String(p || '')
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

function loadLocalSettings() {
  try {
    const p = path.join(NEW_DIR, 'settings.json')
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch { /* 解析失败静默，用 cordis 默认 */ }
  return {}
}

/**
 * 合并默认配置、cordis 传入配置与本机 settings.json 覆盖；
 * 仅允许 DEFAULTS 已声明的键覆盖，防止拼写错误静默失效。
 */
export function mergeConfig(raw = {}) {
  const cfg = { ...DEFAULTS, ...raw }
  const local = loadLocalSettings()
  for (const k of Object.keys(DEFAULTS)) {
    if (local[k] !== undefined) cfg[k] = local[k]
  }
  for (const k of ['baseUrl', 'apiKeyFile', 'rootDir', 'historyFile', 'reviewsDir', 'resolutionsFile', 'adjudicationsDir']) {
    if (cfg[k]) cfg[k] = expandHome(cfg[k])
  }
  for (const k of ['reviewerFallbacks', 'panelModels']) {
    cfg[k] = Array.isArray(cfg[k]) ? cfg[k].map(String) : []
  }
  return cfg
}

/* ============================== ai_review 工具 ============================== */

const TOOL_DESCRIPTION = [
  '独立审查：把交付物交给异源模型按协议全量审查，返回结构化判定（verdict + 分级 findings + 确定性原文核验）。',
  '适用：写完代码/文档/方案后要第二意见时。支持任意文件与内联文本，不强绑 Git/PR。',
  '用法建议：',
  '1. plan 填施工说明（目标/方案/自查承诺/取舍），强烈推荐。必须写明取舍：为什么这么做、放弃了什么、已知限制；确实没有就写"取舍：无（原因）"，否则报错。提供后走两遍审查：第一遍裁判看不到 plan，只看交付物盲审；第二遍再拿 plan 裁决第一遍结论——已声明的取舍可撤销或降级对应 finding（须引用 plan 原句），未兑现的自查承诺会作为新问题提出。声明了自查，不等于自查成立；plan 不能豁免 must_have；',
  '2. plan 要和交付物分开传，不要写进被审文件里，否则第一遍盲审失效；',
  '3. author_model 填产出方模型名（若宿主未自动透传），插件按模型家族做同源拦截；',
  '4. 传入 git 仓库内文件或 root_dir 时，裁判可受控执行最多几轮只读查证（read_lines/grep）核对调用方与类型定义；',
  '5. 双异源模型交叉审查（panel: true）只在用户明确要求时使用，不要自行开启；每条 finding 的引文会做原文与行号反查（只核验引文能否定位，不核验结论对错）。',
  '6. 需要"不合格打回重做、到上限交用户决定"的闭环时，用 ai_adjudicate（裁决循环），不要只调一次 ai_review 就自行声明 fixed 收尾。',
  '只给意见，不执行：永不修改被审对象。',
].join('\n')
//数组后面.join就是把这个一行行的数组变成更好的格式化的东西
//这个对象给agent看的json标准，agent调用工具不是写代码而是输出结构化的json文本，
//宿主拿到文本检验这个参数是否符合标准,如果符合标准,就调用review函数,否则就报错
//类型是必须安装type
// 工具结果：先给人读的视图，再附完整 JSON（agent 解析不受影响）
const renderBoth = (viewOf) => (_args, value) => [
  { type: 'text', text: viewOf(value) },
  { type: 'text', text: JSON.stringify(value, null, 2) },
]

const TOOL = {
  name: 'ai_review',
  description: TOOL_DESCRIPTION,
  parameters: {//parameters 是参数的意思
    type: 'object', additionalProperties: false,//不允许加参数
    properties: {
      goal: { type: 'string', description: '任务目标一句话——裁判的"为什么"' },
      files: {
        type: 'array',
        description: '交付物列表：文件路径字符串 / {path,label} / 内联文本 / {text,label}',
        items: { anyOf: [{ type: 'string' }, { type: 'object' }] },
      },
      plan: { type: 'string', description: '施工说明：文本或文件路径（强烈推荐；必须含取舍声明，没有就写"取舍：无（原因）"）' },
      diff: { type: 'string', description: '可选：unified diff 文本、diff 文件路径，或 working / staged / HEAD' },
      focus: { type: 'string', description: '审查重点，如"并发安全""边界条件""向后兼容"' },
      must_have: { type: 'string', description: '硬性要求——唯一能决定 pass 的东西' },
      model: { type: 'string', description: '指定审查模型：可写裸名（插件自动从网关目录解析 provider），或完整 provider/model；缺省用 reviewerModel' },
      author_model: { type: 'string', description: '产出方模型名——启用"审查者≠作者（含同家族隔离）"校验' },
      root_dir: { type: 'string', description: '可选：只读补证根目录（缺省时若 files 在 git 仓库内则自动探测仓库根）' },
      lookup: { type: 'boolean', description: '可选：是否允许白名单目录内受控只读补证（默认存在根目录时开启）' },
      panel: { type: 'boolean', description: '可选：双异源模型交叉审查。只在用户明确要求时传 true，不要自行决定' },
    },//类对象第一个参数是type，其他参数是properties
    required: ['goal', 'files'],//required 是必填的意思，这里要求goal和files两个参数必填
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: renderBoth(renderReview),
  },
  async execute(args, exec) {//async 是异步的意思，await 是等待的意思，这里等待的是 review 函数执行完成
    if (typeof args?.goal !== 'string' || !args.goal.trim()) throw new Error('ai_review: goal 必填非空字符串')
    if (!Array.isArray(args?.files) || !args.files.length) throw new Error('ai_review: files 必填非空数组')
    const authorModel = String(exec?.model || exec?.author_model || exec?.session?.model || '').trim()
    const cwd = String(exec?.cwd || exec?.workspace || '').trim() || undefined
    // 宿主会话日志拒绝 undefined/NaN，返回值统一清洗后再交给宿主
    return toLosslessJson(await review(CURRENT, args, { chat, signal: exec?.signal, authorModel, cwd }))
  },
  presentCall: (args) => ({ card: 'generic', title: 'ai_review', rawInput: { goal: String(args?.goal ?? '').slice(0, 120) } }),
}

/* ============================== ai_review_resolve 工具 ============================== */

const RESOLVE_DESCRIPTION = [
  '执行方声明对一次 ai_review 结论的处理结果：按 finding 的 id 逐条写 fixed / partially_fixed / not_fixed / disputed。',
  '在根据审查意见修改完交付物之后调用。review_id 和 id（F1、F2…；被撤销项为 W1…）来自 ai_review 的返回。',
  '规则：not_fixed / disputed / partially_fixed 必须写 reason；fixed 要写 change（改了什么）。',
  '声明是执行方自述：未修改和有异议的条目会列入"需要人工复核"，不会被当作结论。不调用模型，不修改任何文件。',
].join('\n')

const RESOLVE_TOOL = {
  name: 'ai_review_resolve',
  description: RESOLVE_DESCRIPTION,
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      review_id: { type: 'string', description: 'ai_review 返回的 review_id，如 r20261203-a1b2c3' },
      items: {
        type: 'array',
        description: '逐条声明',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string', description: 'finding 的 id，如 F1' },
            action: { type: 'string', description: 'fixed | partially_fixed | not_fixed | disputed' },
            reason: { type: 'string', description: '为什么没改/有异议/只改了一部分（这三种必填）' },
            change: { type: 'string', description: '改了什么（fixed 时应填）' },
          },
          required: ['id', 'action'],
        },
      },
      author_model: { type: 'string', description: '可选：执行方模型名' },
    },
    required: ['review_id', 'items'],
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: renderBoth(renderResolution),
  },
  async execute(args, exec) {
    const authorModel = String(args?.author_model || exec?.model || exec?.session?.model || '').trim()
    return toLosslessJson(resolveReview(CURRENT, { ...args, author_model: authorModel }))
  },
  presentCall: (args) => ({ card: 'generic', title: 'ai_review_resolve', rawInput: { review_id: String(args?.review_id ?? '') } }),
}

/* ============================== ai_adjudicate 工具（裁决循环） ============================== */

const ADJUDICATE_DESCRIPTION = [
  '裁决模式：执行产出 → 异源裁判对照规划书评判 → 不合格打回重做并给出具体要求 → 仍不合格升级给用户决定。',
  '用法（agent 在环，默认）：',
  '1. 首次调用：传 goal + 本次交付物 files（可选 plan/must_have/focus/author_model）。默认最多 2 次尝试（配置 adjudicateMaxAttempts，参数 max_attempts 可调，钳 1-5）。',
  '2. 返回 redo_required 时：按 redo_brief 逐条修正交付物（真的改文件/重写文本，不要只口头说已改），再带同一 run_id + 完整新 files 调用。续跑时传入的 plan/must_have/focus/author_model/max_attempts 会更新运行记录（不传则沿用首次值；goal 不可中途更换）。',
  '3. 返回 escalated 时：立即停下，把 verdict/summary/findings 与 options 如实呈现给用户，并结束本轮等待用户回复。未经用户在后续消息中明确表示接受，禁止自行传 decision:"accept"，也不要自行继续重做。用户同意接受后才可带 decision:"accept" + run_id + note（填用户原话要点）调用；用户要求继续时，用同一 run_id 提交修正后的新 files（换会话模型接手也可以，需更多轮次时同时传更大的 max_attempts）。',
  '只传 run_id（不传 files/decision）可只读查询该运行当前状态。',
  '执行者始终是会话模型（选择器里的模型）：由它用文件工具写/改真实文件、把路径（如 ["src/pid.c"]）作为 files 提交；插件只裁判与计数，不代跑生成。',
  '每轮审查走完整 ai_review 链路（独立 review_id，可用 ai_review_record/ai_review_resolve 跟进）；裁决只是建议，最终由人定稿。decision 由 agent 转达、插件无法核实是否真出自用户，记录中如实标注 agent_relayed_unverified。',
].join('\n')

const ADJUDICATE_TOOL = {
  name: 'ai_adjudicate',
  description: ADJUDICATE_DESCRIPTION,
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      goal: { type: 'string', description: '任务目标一句话（新建裁决时必填；续跑用 run_id，goal 不可中途更换）' },
      files: {
        type: 'array',
        description: '本次尝试的交付物：文件路径字符串 / {path,label} / 内联文本 / {text,label}。续跑提交修正版时必填',
        items: { anyOf: [{ type: 'string' }, { type: 'object' }] },
      },
      plan: { type: 'string', description: '施工说明（含取舍声明；续跑传入即更新记录，不传沿用首次值）' },
      must_have: { type: 'string', description: '硬性要求——裁判据此判定 pass（续跑传入即更新）' },
      focus: { type: 'string', description: '审查重点（续跑传入即更新）' },
      author_model: { type: 'string', description: '产出方模型名——裁判按"审查者≠作者"做同源拦截' },
      run_id: { type: 'string', description: '续跑/查询某次裁决：adj<日期>-<随机>，由首次调用返回' },
      decision: { type: 'string', description: '仅 escalated 后有效：accept = 人工采纳当前产出。必须在用户明确同意后才可传，禁止自行调用' },
      note: { type: 'string', description: 'decision=accept 时填用户原话要点（插件无法核实来源，如实记录）' },
      max_attempts: { type: 'number', description: '可选：最大尝试次数（默认配置 adjudicateMaxAttempts=2，钳 1-5；续跑时传入新值即更新，提高到已判次数之上视为授权继续多轮）' },
      model: { type: 'string', description: '可选：指定/更换裁判模型（裸名或 provider/model）' },
      root_dir: { type: 'string', description: '可选：只读补证根目录' },
      lookup: { type: 'boolean', description: '可选：是否允许白名单目录内受控只读补证' },
      panel: { type: 'boolean', description: '可选：双异源模型交叉审查（同 ai_review，仅用户明确要求时用）' },
      diff: { type: 'string', description: '可选：unified diff 文本、diff 文件路径，或 working / staged / HEAD' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: renderBoth(renderAdjudication),
  },
  async execute(args, exec) {
    const authorModel = String(args?.author_model || exec?.model || exec?.session?.model || '').trim()
    const cwd = String(exec?.cwd || exec?.workspace || '').trim() || undefined
    return toLosslessJson(await adjudicate(CURRENT, { ...args, author_model: args?.author_model || authorModel }, {
      chat, signal: exec?.signal, authorModel, cwd, resolveModel,
    }))
  },
  presentCall: (args) => ({
    card: 'generic',
    title: 'ai_adjudicate',
    rawInput: { run_id: String(args?.run_id ?? ''), goal: String(args?.goal ?? '').slice(0, 120) },
  }),
}

/* ============================== 面板 API（/ai-review/api/*） ============================== */

/* 准入：只有宿主 connection 服务这一条路（见 lib/trust.js）。
 * 审查记录可能带文档内容，所以鉴权不可用时一律拒绝查阅——不复刻弱围栏。 */
function json(res, code, body) {
  try {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  } catch { /* 连接已断开 */ }
}

/** 读 POST 请求体（上限 1MB，防滥用）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', c => {
      data += c
      if (data.length > 1e6) { reject(new Error('body too large')); req.destroy() }
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

/** 当前请求闸门（apply 时建立；未建立时为 undefined → 一律拒绝）。 */
let GATE = null

async function handleApi(req, res, pathname, search) {
  try {
    // 没有闸门 = 这台宿主给不出会话鉴权 → 拒绝（fail-closed）。
    if (!GATE) {
      return json(res, 503, { ok: false, error: NO_AUTH_MESSAGE })
    }
    // 宿主准入优先：连同宿主的浏览器登录 cookie 一起判。
    const denied = GATE.check(req)
    if (denied) return json(res, denied.status, { ok: false, error: denied.error })
    if (pathname === '/api/records') {
      return json(res, 200, { ok: true, records: listReviewSummaries(CURRENT) })
    }
    if (pathname === '/api/record') {
      const id = new URL(search || '/', 'http://x').searchParams.get('id') || undefined
      const r = recordReviewView(CURRENT, { review_id: id })
      if (!r.ok) return json(res, 200, { ok: false, error: r.error })
      return json(res, 200, {
        ok: true,
        review_id: r.review_id,
        view: renderRecordCard(r.record, r.resolution),
        resolution: r.resolution ? { stats: r.resolution.stats, needs_human: r.resolution.needs_human } : null,
      })
    }
    if (pathname === '/api/records/delete' && req.method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch { return json(res, 400, { ok: false, error: '请求体不是合法 JSON' }) }
      if (!body || typeof body !== 'object') return json(res, 400, { ok: false, error: '请求体应为对象，如 {"id":"r20261211-a1b2c3"}' })
      const r = deleteReviewRecord(CURRENT, String(body?.id || ''))
      return json(res, 200, r.ok ? r : { ok: false, error: r.error })
    }
    return json(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    json(res, 500, { ok: false, error: String(e?.message || e).slice(0, 300) })
  }
}

let CURRENT = mergeConfig({})

/* ============================== ai_review_record 工具 ============================== */

const RECORD_DESCRIPTION = [
  '只读查看一次审查的记录卡片：第一遍结论、第二遍裁决、保留/撤销的条目、执行方的采纳声明。',
  '全部内容由存档拼接而成，不经过模型，也不需要联网。',
  '用途：用户想看某次审查的记录，或想知道哪些被采纳、哪些被撤销、哪些待人工复核。',
  '用法：用户问"刚才那次审查的结果/记录"时不传 review_id（取最近一次）；问具体某次时传 review_id。',
  '展示规则：把返回的卡片原样给用户看，不要复述、总结或评价。',
].join('\n')

const RECORD_TOOL = {
  name: 'ai_review_record',
  description: RECORD_DESCRIPTION,
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      review_id: { type: 'string', description: '审查编号（如 r20261203-a1b2c3）；省略则取最近一次' },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [
      { type: 'text', text: value.ok ? renderRecordCard(value.record, value.resolution) : `读取记录失败：${value.error || '未知原因'}` },
      { type: 'text', text: JSON.stringify(value, null, 2) },
    ],
  },
  async execute(args) {
    return toLosslessJson(recordReviewView(CURRENT, args || {}))
  },
  presentCall: (args) => ({ card: 'generic', title: 'ai_review_record', rawInput: { review_id: String(args?.review_id ?? '(最近一次)') } }),
}

export { review, chat, Fail, readHistoryStats, recordReview, resolveReview, recordReviewView, renderReview, renderResolution, renderRecordCard }

export function apply(ctx, config) {
  const cfg = mergeConfig(config)
  CURRENT = cfg
  if (!cfg.enabled) {
    ctx.logger?.info?.('ai-review: disabled by config; tool not registered')
    return
  }
  ctx.effect(() => {
    const dispose = ctx.tools.register(TOOL)
    ctx.logger?.info?.(`ai-review: ai_review registered (reviewer=${cfg.reviewerModel}, gateway=${cfg.baseUrl})`)
    return () => dispose?.()
  }, 'ai-review: tool')
  ctx.effect(() => {
    const dispose = ctx.tools.register(RESOLVE_TOOL)
    ctx.logger?.info?.('ai-review: ai_review_resolve registered')
    return () => dispose?.()
  }, 'ai-review: resolve tool')
  ctx.effect(() => {
    const dispose = ctx.tools.register(RECORD_TOOL)
    ctx.logger?.info?.('ai-review: ai_review_record registered')
    return () => dispose?.()
  }, 'ai-review: record tool')
  ctx.effect(() => {
    const dispose = ctx.tools.register(ADJUDICATE_TOOL)
    ctx.logger?.info?.('ai-review: ai_adjudicate registered (maxAttempts=' + cfg.adjudicateMaxAttempts + ')')
    return () => dispose?.()
  }, 'ai-review: adjudicate tool')
  // 面板 API（fail-open：没有 webServer 就只保留工具）
  try {
    // 准入闸门：优先用宿主的 connection 服务（同一把尺子 + 浏览器登录 cookie）。
    GATE = createRequestGate(ctx, (d) => {
      ctx.logger?.warn?.(`ai-review: 请求被拒 status=${d.status} source=${d.source}`)
    })
    const handler = async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1')
      // 宿主可能挂成 /api/ai-review/api/x、/ai-review/api/x 或 /api/x，逐层去掉已知前缀
      let p = u.pathname.replace(/^\/api(?=\/)/, '').replace(/^\/ai-review(?=\/|$)/, '') || '/'
      if (!p.startsWith('/api')) p = '/api' + (p === '/' ? '' : p)
      await handleApi(req, res, p, u.search)
    }
    const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: '/ai-review', handler }, 'dsh-ai-review: 记录面板 API')
    ctx.logger?.info?.('ai-review: /ai-review API registered')
    try { ctx.logger?.info?.('ai-review: prefixes ' + JSON.stringify([...ctx.webServer.prefixes.keys()])) } catch { /* ok */ }
    if (typeof ctx.on === 'function') {
      ctx.on('dispose', () => {
        try { disposeRoute?.() } catch { /* ok */ }
        try { GATE?.dispose?.() } catch { /* ok */ }
        GATE = null
      })
    }
  } catch (e) {
    ctx.logger?.warn?.('ai-review: webServer 注册失败 ' + String(e?.stack || e).slice(0, 300))
    try { GATE?.dispose?.() } catch { /* ok */ }
    GATE = null
  }
  // 可选：向 workflow-engine 润滑层注册 reviewer 槽位（未安装 workflow-engine 时 fail-open）
  try {
    ctx.inject(['workflowBus'], (scoped) => {
      if (!scoped || typeof scoped.effect !== 'function' || !scoped.workflowBus || typeof scoped.workflowBus.register !== 'function') return;
      scoped.effect(() => {
        try {
          scoped.workflowBus.register(
            {
              id: 'ai-review',
              slot: 'reviewer',
              version,
              standaloneCapable: true,
              capabilities: ['ai_review', 'ai_adjudicate'],
            },
            {
              review: async (request = {}, options = {}) => {
                const req = request && typeof request === 'object' ? request : {};
                const opts = options && typeof options === 'object' ? options : {};
                // 编排层通过适配器运行参数传审查模型（ReviewRequest 契约里没有 model 字段）；
                // 兼容 reviewModel（workflow-engine 口径）与 reviewerModel/model 别名。
                const requestedModel = String(opts.reviewModel || opts.reviewerModel || opts.model || '').trim();
                const reviewCfg = {
                  ...CURRENT,
                  planBlindReview: req.policy === 'fast_check' ? false : CURRENT.planBlindReview,
                };
                try {
                  return await review(reviewCfg, {
                    goal: req.goal,
                    files: req.files || [],
                    plan: req.plan || '',
                    must_have: req.must_have || '',
                    ...(req.focus ? { focus: req.focus } : {}),
                    author_model: req.author_model || '',
                    ...(req.root_dir ? { root_dir: req.root_dir } : {}),
                    ...(requestedModel ? { model: requestedModel } : {}),
                  }, {
                    chat: typeof opts.chat === 'function' ? opts.chat : chat,
                    resolveModel: typeof opts.resolveModel === 'function' ? opts.resolveModel : resolveModel,
                    authorModel: String(req.author_model || ''),
                    cwd: req.root_dir || CURRENT.rootDir || undefined,
                    ...(opts.signal ? { signal: opts.signal } : {}),
                  });
                } catch (e) {
                  const msg = String(e?.message || e).slice(0, 300);
                  return {
                    ok: false,
                    verdict: 'error',
                    pass: false,
                    critique: `REVIEW_ERROR: ${msg}`,
                    quality: '',
                    summary: '',
                    findings: [],
                    error: msg,
                  };
                }
              },
            },
          );
          ctx.logger?.info?.('ai-review: workflow reviewer slot registered');
          return () => { try { scoped.workflowBus.unregister?.('ai-review'); } catch { /* ok */ } };
        } catch (e) {
          ctx.logger?.warn?.('ai-review: workflow reviewer slot 注册失败 ' + String(e?.message || e).slice(0, 200));
          return () => {};
        }
      }, 'ai-review: workflow reviewer slot');
    });
  } catch (e) {
    ctx.logger?.warn?.('ai-review: workflowBus 注入失败 ' + String(e?.message || e).slice(0, 200));
  }
  // slash 命令（fail-open：组合里没有 commands 服务就只保留工具）
  try {
    ctx.inject(['commands'], (scoped) => {
      scoped.effect(() => {
        const dispose = scoped.commands.register({
          name: 'review',
          description: '召唤独立审查：/review <裁判模型|auto> <任务描述>',
          input: { hint: '<裁判模型|auto> <任务描述>（模型名含空格加引号："GLM 5.3 flash" 任务）' },
          handler: async ({ agent, rawInput }) => {
            const parsed = parseReviewInput(rawInput, await getCatalogIds(cfg))
            if (parsed.error) return { kind: 'error', text: parsed.error }
            // 没有内置默认裁判：auto 且未配置 reviewerModel 时直接拒绝，不浪费一轮模型调用
            if (!parsed.model && !String(cfg.reviewerModel || '').trim()) {
              return { kind: 'error', text: '未配置默认审查模型：请用 /review <provider/model|模型名> <任务描述> 指定裁判（可写 provider/model 锁定供应商），或在 ~/.dsh/ai-review/settings.json 配置 reviewerModel' }
            }
            // 区分裸名与完整 provider/model，避免文案自相矛盾（宿主 AI 会因此困惑跑偏）
            const isBareModel = parsed.model && !parsed.model.includes('/')
            const modelLine = parsed.model
              ? isBareModel
                ? `model 参数填 "${parsed.model}"（这是裸模型名，插件会自动从网关目录解析出 provider；若同名有多个 provider，某 provider 失败时会自动换同名其他 provider；若因与产出方同源被拦截，如实转告，不要静默换模型）。`
                : `model 参数填 "${parsed.model}"（已指定 provider，锁定该供应商；若该 provider 无此模型会返回清晰错误，不要静默换成别的模型或别的 provider）。`
              : 'model 留空，按插件已配置的 reviewerModel 选裁判。'
            const createUserMessage = await loadCreateUserMessage()
            agent.steer(createUserMessage({
              content: [{ type: 'text', text: [
                `（插件指令）请立即调用 ai_adjudicate 工具（裁决循环），审查本会话中以下任务的交付物：${parsed.task}`,
                `要求：goal 填任务描述；files 从会话上下文挑选该任务对应的交付物（无明确文件时传内联文本）；plan 填本次施工说明（含取舍）；${modelLine}`,
                '注意：model 严格按上面给出的字符串原样传入，不要自己猜或改写 provider 前缀、也不要静默换成别的模型；解析失败插件会返回清晰错误并列相似候选。',
                '循环规则（插件状态机计数，不要绕过）：返回 redo_required = 第一次不合格被打回——按 redo_brief 逐条修正交付物（真的改文件/重写文本），然后带同一 run_id + 完整新 files 再次调用 ai_adjudicate，不要只口头声明已改。',
                '返回 passed = 已通过——按 findings 处理剩余建议，调用 ai_review_resolve 按 id 声明采纳情况，然后向用户给出最终交付（修正后的交付物或结论），不要只停留在审查流程而不回答用户的原始问题。',
                '返回 escalated = 第二次仍不合格已升级——立即停下：把 verdict、summary、findings 与 options 如实呈现给用户，请用户决定“接受当前产出 / 换模型 / 继续修改（可同时提高 max_attempts 增加轮次）”，并结束本轮等待用户回复。未经用户后续明确同意，禁止自行传 decision:"accept"，禁止自行继续重做；只有用户明确表示接受后，才带 decision:"accept" + run_id + note（填用户原话要点）调用。',
              ].join('\n') }],
              // 宿主 v4 会话格式只认 producer-owned source：user 或 plugin+form/summary。
              // 这里要把指令喂给模型执行，故用 kind:'user'（同官方 dsh-plan-mode 的 steer 用法）。
              source: { kind: 'user' },
            }))
            return { kind: 'success', text: `已提交审查请求${parsed.model ? `（裁判：${parsed.model}）` : ''}：${parsed.task.slice(0, 80)}` }
          },
        })
        scoped.logger?.info?.('ai-review: /review command registered')
        return () => dispose?.()
      }, 'ai-review: /review command')
    })
  } catch (e) {
    ctx.logger?.warn?.('ai-review: /review 命令注册失败 ' + String(e?.message || e).slice(0, 200))
  }
}

/** 懒加载宿主的 createUserMessage：仅在 /review 真正触发时才解析宿主包，
 *  让 `node test/run.mjs` 这类独立环境加载 index.js 时不依赖 @deepseek-ai/dsh-llm。 */
let _createUserMessage
async function loadCreateUserMessage() {
  if (_createUserMessage) return _createUserMessage
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    _createUserMessage = mod.createUserMessage
  } catch {
    // 兜底：宿主缺 dsh-llm 时用原生 uuid 拼一个最小合法 user 消息
    const { randomUUID } = await import('node:crypto')
    _createUserMessage = (input) => ({ ...input, role: 'user', id: randomUUID() })
  }
  return _createUserMessage
}

/**
 * /review 输入解析："裁判模型 任务"；首段为 auto/-/default 或缺第二段时走默认路由。
 *
 * 模型名可含空格，边界识别按优先级：
 *   1) 引号包裹（"GLM 5.3 flash" 任务）→ 显式消歧，零猜；
 *   2) 目录贪心（传入 catalogIds 时）→ 最长能命中网关目录的 ASCII 词串为模型名；
 *   3) 回退 → 按第一个空格切（目录为空/无命中时保持旧行为）。
 */
export function parseReviewInput(rawInput, catalogIds = []) {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return { error: '用法：/review <裁判模型|auto> <任务描述>，例：/review deepseek/deepseek-chat 审查我刚写的登录模块；模型名含空格用引号：/review "GLM 5.3 flash" 审查X' }
  if (/^(auto|-|default)$/i.test(trimmed)) return { error: '只写了 auto，缺少任务描述。正确写法：/review auto <任务描述>' }
  // 1) 引号包裹的模型名：支持含空格的模型名，显式消歧
  const q = trimmed.match(/^["']([^"'\n]+)["'](\s+([\s\S]*))?$/)
  if (q) {
    const model = q[1].trim()
    const task = (q[3] || '').trim()
    return task
      ? { model, task }
      : { error: `只写了裁判模型 "${model}"，缺少任务描述。正确写法：/review "${model}" <任务描述>` }
  }
  // 首个词是 auto/-/default → 默认路由（须在目录贪心之前，防目录里恰好有叫 auto 的模型）
  const sp = trimmed.search(/\s/)
  const firstTok = sp === -1 ? trimmed : trimmed.slice(0, sp)
  if (/^(auto|-|default)$/i.test(firstTok)) {
    const rest = sp === -1 ? '' : trimmed.slice(sp + 1).trim()
    return rest
      ? { model: '', task: rest }
      : { error: `只写了 ${firstTok}，缺少任务描述。正确写法：/review ${firstTok} <任务描述>` }
  }
  // 2) 目录贪心：模型名可含空格（GLM 5.3 flash ≈ 目录里的 glm-5.3-flash），最长前缀命中者为模型名
  const hit = splitModelPrefix(catalogIds, trimmed)
  if (hit) {
    return hit.rest
      ? { model: hit.model, task: hit.rest }
      : { error: `只写了裁判模型 "${hit.model}"，缺少任务描述。正确写法：/review "${hit.model}" <任务描述>` }
  }
  // 3) 回退：按第一个空格切
  if (sp === -1) {
    // 没空格但开头长得像模型 ID（provider/model 形态后紧跟非 ASCII）→ 大概率是忘了分隔空格
    const glued = trimmed.match(/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+(?=[^\s\x00-\x7F])/)
    if (glued) return { error: `看起来想指定裁判模型 "${glued[0]}"，但模型和任务之间缺少空格。正确写法：/review ${glued[0]} <任务描述>` }
    // 单个 provider/model 形态的词：多半是忘写任务了（sp===-1 时不可能是“空格后为空”，
    // 那种输入已被上面的 trim() 吃掉，所以这一条才是真正兜住“只写模型名”的地方）。
    // 不静默当任务送审——那会拿一个模型 ID 当 goal 白烧一次审查；同时给出另一种解释的写法，
    // 因为 "src/index.js" 这种单 token 也可能真是用户想审查的文件。
    if (/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(trimmed))
      return { error: `只写了裁判模型 "${trimmed}"，缺少任务描述。正确写法：/review ${trimmed} <任务描述>；若这其实是任务，写成：/review auto ${trimmed}` }
    return { model: '', task: trimmed }
  }
  const rest = trimmed.slice(sp + 1).trim()
  if (!rest) return { error: `只写了裁判模型 "${firstTok}"，缺少任务描述。正确写法：/review ${firstTok} <任务描述>` }
  return { model: firstTok, task: rest }
}
