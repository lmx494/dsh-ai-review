/**
 * json-util.js — 审查链共用的 JSON 提取与 severity 归一化（纯函数）
 *
 * review.js 与 plan-review.js 原本各有一份，模型输出格式一变就要改两处。
 */

export const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 }

const SEVERITY_ALIAS = { error: 'high', err: 'high', warn: 'medium', warning: 'medium', info: 'low' }

/** 模型常写 error/warn 等别名；不认识的一律落到 fallback。 */
export function normalizeSeverity(raw, fallback = 'low') {
  const s = String(raw || '').toLowerCase()
  return Object.hasOwn(SEVERITY_ORDER, s) ? s : (SEVERITY_ALIAS[s] || fallback)
}

export function tryJson(src) {
  try { return JSON.parse(src) } catch { /* fall through */ }
  const a = src.indexOf('{'), b = src.lastIndexOf('}')
  if (a >= 0 && b > a) { try { return JSON.parse(src.slice(a, b + 1)) } catch { /* fall through */ } }
  return null
}

/** 从模型回复里取 JSON：优先最后一个围栏块，其次整段里最外层的花括号。 */
export function extractJson(text) {
  const s = String(text || '')
  let last = ''
  for (const m of s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) last = m[1]
  if (last) { const j = tryJson(last.trim()); if (j) return j }
  return tryJson(s)
}

/**
 * 清洗成"能无损 JSON 往返"的值。
 *
 * DSH 会把工具返回值写进会话事件日志，而日志拒绝任何不能无损往返的内容：
 * 显式 undefined 字段、NaN/Infinity、函数、Error 实例都会让整轮失败
 * （报错形如 `value is not lossless JSON`）。工具返回值统一过一遍这里。
 */
export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null) return null
  const t = typeof value
  if (t === 'number') return Number.isFinite(value) ? value : null
  if (t === 'string' || t === 'boolean') return value
  if (t === 'bigint') return value.toString()
  if (t !== 'object') return null                    // undefined / function / symbol
  if (value instanceof Date) return value.toISOString()
  if (seen.has(value)) return null                   // 循环引用
  seen.add(value)
  if (Array.isArray(value)) return value.map(v => toLosslessJson(v, seen))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue                    // 直接去掉，而不是写成 null
    out[k] = toLosslessJson(v, seen)
  }
  return out
}
