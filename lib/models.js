/**
 * models.js — 审查模型解析、家族互斥与双模型 Panel 选型
 *
 * 目标：
 *  1. 不止做精确字符串判重——对常见主流大模型做“模型家族（family）”归一化，
 *     防止作者是 claude-sonnet-4、裁判是 anthropic/claude-opus-4 这类同源盲区。
 *  2. 支持按 mode（deliverable/plan/security）路由不同的默认审查模型。
 *  3. 支持严格档双异源模型 Panel 选型（从不同家族中各取一位）。
 */

const FAMILY_RULES = [
  { family: 'claude', re: /(?:^|[-_/.])claude(?:[-_.]|$)/i },
  { family: 'openai', re: /(?:^|[-_/.])(?:gpt[-_.]?\d|chatgpt|o[134](?:[-_.]|$)|codex(?:[-_.]|$))/i },
  { family: 'gemini', re: /(?:^|[-_/.])gemini(?:[-_.]|$)/i },
  { family: 'deepseek', re: /(?:^|[-_/.])deepseek(?:[-_.]|$)/i },
  { family: 'qwen', re: /(?:^|[-_/.])(?:qwen\d*|qwq)(?:[-_.]|$)/i },
  { family: 'llama', re: /(?:^|[-_/.])llama(?:[-_.\d]|$)/i },
  { family: 'mistral', re: /(?:^|[-_/.])(?:mistral|mixtral|codestral|devstral)(?:[-_.]|$)/i },
  { family: 'grok', re: /(?:^|[-_/.])grok(?:[-_.]|$)/i },
  { family: 'glm', re: /(?:^|[-_/.])(?:glm|chatglm)(?:[-_.\d]|$)/i },
  { family: 'kimi', re: /(?:^|[-_/.])(?:kimi|moonshot)(?:[-_.]|$)/i },
  // Cognition SWE 系官方声明在 Kimi K3 基座上训练（SWE-2.1）——归入 kimi 家族，防"改名换姓"的同源审查
  { family: 'kimi', re: /(?:^|[-_/.])swe(?:[-_.]?\d|[-_.]|$)/i },
  { family: 'minimax', re: /(?:^|[-_/.])minimax(?:[-_.]|$)/i },
]

/** 提取模型归一标识（去前缀、标签、日期后缀），用于未收录家族的等价判重。 */
export function normalizeModelId(name) {
  const s = String(name || '').trim().toLowerCase()
  if (!s) return ''
  const leaf = s.includes('/') ? s.split('/').pop() : s
  return leaf
    .replace(/:[^/]+$/, '')
    .replace(/-(?:20\d{6}|\d{4}-\d{2}-\d{2}|latest|preview|thinking)$/i, '')
}

/** 识别模型所属家族；未知名称退回归一标识，避免误伤自定义/测试模型名。 */
export function getModelFamily(name) {
  const s = String(name || '').trim()
  if (!s) return ''
  for (const r of FAMILY_RULES) {
    if (r.re.test(s)) return r.family
  }
  return `id:${normalizeModelId(s)}`
}

/** 判断两个模型是否同源（精确相同、归一等价或同属于一个模型家族）。 */
export function isSameSource(a, b) {
  const sa = String(a || '').trim()
  const sb = String(b || '').trim()
  if (!sa || !sb) return false
  if (sa === sb) return true
  const na = normalizeModelId(sa)
  const nb = normalizeModelId(sb)
  if (na && na === nb) return true
  const fa = getModelFamily(sa)
  const fb = getModelFamily(sb)
  return Boolean(fa && fa === fb)
}

function pickModeDefault(cfg, mode) {
  const map = cfg?.modeModels
  if (map && typeof map === 'object' && mode && map[mode]) {
    const m = String(map[mode]).trim()
    if (m) return m
  }
  return String(cfg?.reviewerModel || '').trim() || 'qodercn/q37fmodel'
}

/**
 * 解析主审查模型。同源冲突且无法降级时抛错。
 * @returns {{ model, author, note }}
 */
export function resolveJudgeModel(args = {}, cfg = {}, mode = 'deliverable') {
  const author = String(args.author_model || args._auto_author_model || '').trim()
  const explicit = String(args.model || '').trim()
  const judge = explicit || pickModeDefault(cfg, mode)
  const judgeFamily = getModelFamily(judge)

  if (!author || !isSameSource(judge, author)) {
    return { model: judge, author, note: '' }
  }

  const sameFamilyOnly = judge !== author
  const conflictDesc = sameFamilyOnly
    ? `与作者模型 "${author}" 同源（同属 ${judgeFamily}）`
    : '与作者模型相同'

  if (explicit) {
    throw new Error(`ai_review: 审查模型 "${judge}" ${conflictDesc}——请指定不同家族的 model（审查者必须独立于作者）`)
  }

  const fallbacks = (cfg.reviewerFallbacks || []).map(m => String(m).trim()).filter(Boolean)
  const alt = fallbacks.find(m => !isSameSource(m, author))
  if (!alt) {
    throw new Error(
      `ai_review: 默认审查模型 "${judge}" ${conflictDesc}，且 reviewerFallbacks 无可用异源备选——请在参数 model 指定其他模型，或在配置中添加 reviewerFallbacks`,
    )
  }
  return {
    model: alt,
    author,
    note: `默认审查模型（${judge}）${conflictDesc}，已自动改用 ${alt}`,
  }
}

/**
 * 为双模型/多模型 Panel 选出互相异源（且异于作者）的审查模型列表。
 * 若找不到第 2 个异源模型，返回 1 个模型并在 note 说明，不阻塞执行。
 */
export function resolvePanelModels(args = {}, cfg = {}, mode = 'deliverable') {
  const primary = resolveJudgeModel(args, cfg, mode)
  const targetSize = Math.max(2, Number(cfg.panelSize) || 2)
  const pool = [
    ...(Array.isArray(cfg.panelModels) ? cfg.panelModels : []),
    ...(Array.isArray(cfg.reviewerFallbacks) ? cfg.reviewerFallbacks : []),
    cfg.reviewerModel,
  ].map(m => String(m || '').trim()).filter(Boolean)

  const chosen = [primary.model]
  const chosenFamilies = new Set([getModelFamily(primary.model)])

  for (const candidate of pool) {
    if (chosen.length >= targetSize) break
    if (primary.author && isSameSource(candidate, primary.author)) continue
    const fam = getModelFamily(candidate)
    if (chosenFamilies.has(fam)) continue
    chosen.push(candidate)
    chosenFamilies.add(fam)
  }

  const notes = []
  if (primary.note) notes.push(primary.note)
  if (chosen.length < 2) {
    notes.push('未找到第二个异源审查模型，Panel 已降级为单模型审查')
  }
  return {
    models: chosen,
    author: primary.author,
    authorFamily: getModelFamily(primary.author),
    note: notes.join('；'),
  }
}
