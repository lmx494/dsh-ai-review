/**
 * model-catalog.js — 把用户给的模型名解析成网关认可的 provider/model 完整 id。
 *
 * 网关（parseModelRoute）要求 model 必须是 `provider/model`：裸名 400、provider 不存在
 * 404、模型不认 400。本模块先查网关目录（GET /v1/models），再归一化匹配（忽略大小写与
 * - _ . / 分隔符），语义与网关 model-errors.ts 对齐：
 *  - 裸名 → 自动补 provider；同名多 provider 时返回 alternatives 供失败换 provider 不换模型；
 *    未命中抛 MODEL_NOT_FOUND 并列相似候选。
 *  - 带 `/` → provider 锁定不改写：存在就原样用（隐藏模型透传），不存在才抛错。
 *  - 目录拉取失败/为空 → 全部原样透传，fetch 永不抛出。
 */
import { readApiKey } from './llm.js'

const SUCCESS_TTL_MS = 5 * 60 * 1000
const FAILURE_TTL_MS = 30 * 1000
/** @type {Map<string, { ids: string[], ts: number, ok: boolean }>} */
const cache = new Map()

/** 拉取网关模型目录（data[].id），带缓存；任何失败都返回 []，永不抛出。 */
export async function getCatalogIds(cfg) {
  if (process.env.AI_REVIEW_OFFLINE_CATALOG === '1') return [] // 测试离线开关
  const baseUrl = String(cfg?.baseUrl || '').replace(/\/+$/, '')
  if (!baseUrl) return []
  const now = Date.now()
  const hit = cache.get(baseUrl)
  if (hit && now - hit.ts < (hit.ok ? SUCCESS_TTL_MS : FAILURE_TTL_MS)) return hit.ids
  try {
    const apiKey = cfg?.apiKey || await readApiKey(cfg?.apiKeyFile).catch(() => '')
    const res = await fetch(`${baseUrl}/models`, {
      headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(10_000), // 网关挂起最多等 10s，避免卡死审查
    })
    const ids = res.ok
      ? ((await res.json())?.data || []).map(m => String(m?.id || '')).filter(Boolean)
      : []
    cache.set(baseUrl, { ids, ts: now, ok: res.ok })
    return ids
  } catch {
    cache.set(baseUrl, { ids: [], ts: now, ok: false })
    return []
  }
}

/** 测试用：清掉目录缓存。 */
export function _clearCatalogCache() {
  cache.clear()
}

/** 归一化键：小写 + 去掉所有非字母数字，忽略大小写与分隔符差异。 */
const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
/** 取 id 的 leaf（首个 `/` 之后），provider 本身不含 `/`（同网关 parseModelRoute 口径）。 */
const leafOf = (id) => { const i = String(id || '').indexOf('/'); return i >= 0 ? id.slice(i + 1) : String(id || '') }
/** 取 leaf 最后一段再归一化（兼容 cline-pass/ 这类子路径），用于识别"同名模型"。 */
const modelKey = (id) => { const leaf = leafOf(id); return normKey(leaf.slice(leaf.lastIndexOf('/') + 1)) }

const notFound = (msg, suggestions) => {
  const err = new Error(msg)
  err.code = 'MODEL_NOT_FOUND'
  err.suggestions = suggestions
  return err
}

/**
 * 纯函数：在已知目录里把 requested 解析成完整 id。
 * @returns {{ id: string, resolved: boolean, note?: string, alternatives?: string[] }}
 *   alternatives：仅裸名命中多个 provider 时返回，供 provider 级故障转移。
 * @throws {Error} 裸名无法解析 / 显式 provider 不存在时抛出；code='MODEL_NOT_FOUND'
 */
export function resolveModelId(catalogIds, requested) {
  const req = String(requested || '').trim()
  const catalog = Array.isArray(catalogIds) ? catalogIds : []
  if (!req || catalog.length === 0) return { id: req, resolved: false }

  const reqLower = req.toLowerCase()
  const reqKey = modelKey(req)
  const slash = req.indexOf('/')

  // 完整 id 精确命中（忽略大小写）→ 用目录规范写法
  const exact = catalog.find(id => id.toLowerCase() === reqLower)
  if (exact) return { id: exact, resolved: exact !== req }

  // 同名候选：归一化最后一段相等（忽略大小写/分隔符，兼容子路径）
  const matches = catalog.filter(id => modelKey(id) === reqKey)

  // 显式 provider（含 /）：锁定不改写
  if (slash >= 0) {
    const provider = req.slice(0, slash)
    const provOf = (id) => { const i = id.indexOf('/'); return i >= 0 ? id.slice(0, i).toLowerCase() : '' }
    const exists = catalog.some(id => provOf(id) === provider.toLowerCase())
    if (!exists) {
      throw notFound(
        `provider "${provider}" 不在网关目录中。` +
        (matches.length ? `提供该模型的 provider 有：${matches.slice(0, 8).join('、')}；` : '') +
        `请把本错误与候选如实转告用户，由用户改写模型名或确认真实 id（/v1/models）；不要静默去掉 model 或换成别的模型/路由`,
        matches.slice(0, 8),
      )
    }
    // 同 provider 下有归一化相等的模型（如 GLM_5_3 vs glm-5.3）→ 规范写法，provider 不变
    const same = matches.find(id => provOf(id) === provider.toLowerCase())
    if (same) {
      return { id: same, resolved: same !== req, note: `模型 "${req}" 已按目录规范写法解析为 ${same}（大小写/分隔符归一，provider 不变）` }
    }
    // 目录没列出该模型：可能是隐藏模型，原样透传（同名挂在别处的在 note 里提示）
    return {
      id: req,
      resolved: false,
      note: `"${req}" 未在目录精确匹配${matches.length ? `；同名模型挂在 ${matches.slice(0, 5).join('、')}` : ''}，已按你指定的 provider "${provider}" 原样使用（不静默改写）`,
    }
  }

  // 裸名（无 /）：自动补全 provider
  if (matches.length === 1) {
    return { id: matches[0], resolved: true, note: `模型 "${req}" 已按网关目录解析为 ${matches[0]}（自动补全 provider）` }
  }
  if (matches.length > 1) {
    // 同名多 provider：选首个，其余供 provider 级故障转移（换 provider 不换模型）
    return {
      id: matches[0],
      resolved: true,
      alternatives: matches.slice(1),
      note: `模型 "${req}" 命中多个 provider：${matches.slice(0, 5).join('、')}；已选用 ${matches[0]}，其余 provider 将在其失败时自动候补`,
    }
  }
  // 唯一子串命中（宽容：少打前缀/后缀，如 k3.1-pro → Kimi-K3.1-Pro）
  if (reqKey.length >= 4) {
    const sub = catalog.filter(id => modelKey(id).includes(reqKey))
    if (sub.length === 1) return { id: sub[0], resolved: true, note: `模型 "${req}" 模糊匹配为 ${sub[0]}` }
  }
  // 未命中：网关必然 400，抛清晰错误 + 相似候选
  const suggestions = catalog.filter(id => modelKey(id).includes(reqKey)).slice(0, 8)
  throw notFound(
    `模型 "${req}" 未在网关目录中找到——裸模型名必须能解析到某个 provider。` +
    (suggestions.length ? `相似可用：${suggestions.join('、')}；` : '') +
    `请把本错误与候选如实转告用户，由用户决定改用哪个模型（真实 id 可查 /v1/models）；不要静默留空 model 走默认路由或换成别的模型`,
    suggestions,
  )
}

/** 拉目录 + 解析。目录为空时原样透传（不抛）。 */
export async function resolveModel(cfg, requested) {
  return resolveModelId(await getCatalogIds(cfg), requested)
}

/**
 * 纯函数：从命令输入开头切出模型名前缀（模型名可含空格，如 `GLM 5.3 flash` ≈ 目录里的
 * `glm-5.3-flash`，归一化后同键）。从第一个空格起贪心取"最长能命中目录"的 ASCII 词串为
 * 模型名，剩余为任务；目录为空或无任何前缀命中时返回 null（调用方回退到按首空格切）。
 * 消歧写法：模型名用引号包裹（parseReviewInput 处理）。
 */
export function splitModelPrefix(catalogIds, input) {
  const catalog = Array.isArray(catalogIds) ? catalogIds : []
  const str = String(input || '').trim()
  if (!str || !catalog.length) return null
  // 只在行首的 ASCII 模型化词串里找（最多 6 个词），中文任务天然不会被吞进模型名
  const m = str.match(/^[A-Za-z0-9._/-]+(?:\s+[A-Za-z0-9._/-]+){0,5}/)
  if (!m) return null
  const tokens = m[0].split(/\s+/)
  const hit = (cand) => {
    const key = normKey(cand)
    return cand.includes('/')
      ? catalog.some(id => normKey(id) === key) // 完整 id（大小写/分隔符不敏感）
      : catalog.some(id => modelKey(id) === key) // 裸名按同名模型键
  }
  for (let k = tokens.length; k >= 1; k--) {
    if (hit(tokens.slice(0, k).join(' '))) {
      const rest = str
        .replace(new RegExp(`^(?:[A-Za-z0-9._/-]+\\s+){${k - 1}}[A-Za-z0-9._/-]+\\s*`), '')
        .trim()
      return { model: tokens.slice(0, k).join(' '), rest }
    }
  }
  return null
}
