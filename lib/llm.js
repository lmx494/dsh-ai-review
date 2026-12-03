/**
 * llm.js — OpenAI 兼容网关单轮调用（审查用）
 * 默认对准 dsh-our-free-model 内置 openai-gateway（127.0.0.1:8326），
 * 但 baseUrl/apiKey 完全可配——任何 OpenAI 兼容端点（含付费 API）都能用。
 * key 读 apiKeyFile（默认 ~/.dsh/openai-gateway/api-key）；DSH_OPENAI_GATEWAY_API_KEY 环境变量优先。
 */
import fs from 'node:fs'

export class Fail extends Error {
  constructor(reason, message) { super(message); this.reason = reason }
}

export async function readApiKey(apiKeyFile, envKey) {
  const env = String(envKey ?? process.env.DSH_OPENAI_GATEWAY_API_KEY ?? '').trim()
  if (env) return env
  try { return fs.readFileSync(apiKeyFile, 'utf8').trim() } catch { return '' }
}

async function sendCompletion(url, apiKey, bodyObj, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(bodyObj),
    signal,
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* malformed */ }
  return { res, text, json }
}

/**
 * @param cfg { baseUrl, apiKeyFile, apiKey, temperature? }
 * @param model 模型名（字符串，发往 cfg.baseUrl；与网关/付费 API 无关）
 * @param messages OpenAI messages
 * @param timeoutMs
 * @param outerSignal 宿主中断信号（可选）
 * @returns 文本 content
 */
export async function chat(cfg, model, messages, timeoutMs = 180_000, outerSignal) {
  const apiKey = cfg.apiKey || await readApiKey(cfg.apiKeyFile)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Fail('timeout', `timeout after ${timeoutMs}ms`)), timeoutMs)
  const relay = () => ctrl.abort(new Fail('aborted', 'caller aborted'))
  if (outerSignal) { if (outerSignal.aborted) relay(); else outerSignal.addEventListener('abort', relay, { once: true }) }
  const url = `${String(cfg.baseUrl).replace(/\/+$/, '')}/chat/completions`

  try {
    const body = { model, messages }
    if (cfg.temperature !== null) body.temperature = cfg.temperature ?? 0.2
    let { res, text, json } = await sendCompletion(url, apiKey, body, ctrl.signal)

    // 兼容不支持自定义 temperature 的推理模型（如部分 o1/o3/GPT-5 端点）
    if (!res.ok && res.status === 400 && body.temperature !== undefined && /temperature/i.test(json?.error?.message || text)) {
      delete body.temperature
      ;({ res, text, json } = await sendCompletion(url, apiKey, body, ctrl.signal))
    }

    if (!res.ok) {
      const msg = (json?.error?.message || text).slice(0, 200)
      const reason = res.status === 429 ? 'rate' : (res.status === 401 || res.status === 403) ? 'auth' : 'http'
      const err = new Fail(reason, `HTTP ${res.status}: ${msg}`)
      err.status = res.status
      throw err
    }
    const content = json?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Fail('empty', 'model returned empty content')
    return content
  } catch (e) {
    if (e instanceof Fail) throw e
    if (e?.name === 'AbortError') throw new Fail(ctrl.signal.reason?.reason || 'timeout', String(ctrl.signal.reason?.message || e.message))
    throw new Fail('network', String(e?.message || e).slice(0, 200))
  } finally {
    clearTimeout(timer)
    if (outerSignal) outerSignal.removeEventListener('abort', relay)
  }
}
