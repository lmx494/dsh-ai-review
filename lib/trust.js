/**
 * lib/trust.js — HTTP 准入检查：插件路由与宿主 /api 用同一把尺子
 *
 * 【为什么需要这一层】
 * 插件注册的是 /ai-review 这类**长前缀**路由，宿主的准入检查挂在 /api 前缀上；
 * webServer 是最长前缀优先命中，插件路由先被匹配，根本走不到宿主那道门。
 * 实测（DSH 0.2.2-rc.5，本机 127.0.0.1:52802）：不带 Origin、跨域 Origin、
 * 同源 Origin 三种请求都能拿到完整审查记录——浏览器里随便打开的网页就能读走。
 *
 * 【三层判定，按顺序】
 * 1) 宿主 connection 服务：有就用它。它就是宿主自己 /api 用的那套判定
 *    （Host/Origin 围栏 + 浏览器登录 cookie），插件因此永远不比宿主宽松。
 *    - 老宿主（DSH < 0.2.3）：requestRejection(request) → 裸状态码 | undefined
 *    - 新宿主（DSH ≥ 0.2.3）：admit(request) → { peer } | { rejection: status }
 * 2) 没有 connection 服务：退回复刻版围栏（loopback Host、拒绝 cross-site
 *    标记、Origin 必须同源），等价于宿主 isTrustedApiRequest，但不含登录校验
 *    ——这是没有宿主登录体系时能给出的最强判定。
 *
 * 【为什么 connection 必须从"声明了 registry 的那个 context"读】
 * Cordis 把服务方法包成 proxy，方法调用时的 this 指向**读取该服务的那个
 * context**。宿主的 admit 内部要读 connection.authentication，新宿主上如果
 * 读 connection 的 context 没声明这个 registry，admit 会抛
 * "cannot get property ... without inject"，围栏把抛错转成 403 —— 结果是所有
 * 浏览器全部 403（dshmarket issue #1299）。所以这里用 ctx.inject(['connection',
 * 'connection.authentication'], …) 拿到一个合法 context；老宿主没有这个
 * registry，inject 永远不激活，就退回从自己的 ctx 读（requestRejection 不需要
 * 声明）。两种宿主的读法都被覆盖。
 *
 * 【取舍】
 * - 宿主判定抛错 → 503，不放行：宿主自己的门出问题时放行，等于把这次修复的目的
 *   抵消掉（fail-closed）。
 * - 两层都没有结论 → 403，不放行。
 * - 诊断只记固定字段（状态码/来源/原因），不记请求头、URL、令牌。
 *
 * 【已知重复】dsh-ai-review 与 dsh-memory-domains 各存一份：两个仓库现在是
 * 零依赖耦合的独立包，抽公共包要等接口稳定（见生态 CLAUDE.md 的项目地图）。
 */

/** 本机合法 Host 名。 */
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** 拒绝时给调用方的说明。 */
const MESSAGES = {
  401: '需要先登录 DSH：请重新打开 dsh web 启动时打印的那个网址。 / DSH login required: reopen the URL dsh web printed at startup.',
  403: '这个请求来自不受信任的地址，已拒绝。 / This request came from an untrusted origin and was refused.',
  503: 'DSH 的登录检查暂时出错，请稍后重试。 / DSH\'s login check failed for now. Try again in a moment.',
}

/**
 * 请求事实：宿主 admit 读 headers（还要 method/socket/url —— 新宿主按
 * admissionFacts 的形状读），url 在宿主那边是绝对地址，这里用 Host 头拼。
 */
export function admissionFacts(req) {
  const host = req?.headers?.host ?? 'localhost'
  const scheme = req?.socket?.encrypted === true ? 'https' : 'http'
  let url
  try {
    url = new URL(req?.url ?? '/', `${scheme}://${host}`).href
  } catch {
    url = `${scheme}://localhost/`
  }
  return { method: req?.method ?? 'GET', headers: req?.headers ?? {}, socket: req?.socket, url }
}

/**
 * 建立请求闸门。
 *
 * @param {object} ctx - 宿主 context（需要 .inject 与 .get）
 * @param {(decision: {status: number, source: string, reason: string}) => void} [onReject] - 诊断回调
 * @returns {{check: (req: object) => {status: number, error: string}|undefined, dispose: () => void}}
 */
export function createRequestGate(ctx, onReject) {
  // 合法读取 context：声明了 connection.authentication 的 scope 才能在
  // 新宿主上安全地读 connection（见文件头【为什么 connection 必须从…】）。
  let gateCtx
  const scope = typeof ctx?.inject === 'function'
    ? ctx.inject(['connection', 'connection.authentication'], (loginCtx) => {
      gateCtx = loginCtx
      return () => { if (gateCtx === loginCtx) gateCtx = undefined }
    })
    : undefined

  /** 每请求现取：宿主可能晚于插件加载才发布 connection 服务。 */
  const connectionOf = () => {
    const source = gateCtx ?? ctx
    if (!source || typeof source.get !== 'function') return undefined
    try { return source.get('connection') } catch { return undefined }
  }

  return {
    check(req) {
      const status = this._reject(req, connectionOf)
      if (status === undefined) return undefined
      const decision = { status, source: 'gate', reason: 'rejected' }
      try { onReject?.(decision) } catch { /* 诊断是旁路的 */ }
      return { status, error: MESSAGES[status] ?? MESSAGES[403] }
    },
    _reject(req, connectionOf) {
      const connection = connectionOf()
      const admit = connection?.admit
      const reject = connection?.requestRejection
      if (typeof admit === 'function') {
        try {
          const admission = admit.call(connection, admissionFacts(req))
          const status = admission && typeof admission === 'object' ? admission.rejection : undefined
          return typeof status === 'number' ? status : undefined
        } catch {
          // 宿主判定失败 = 没有准入通过。不放行（fail-closed）。
          return 503
        }
      }
      if (typeof reject === 'function') {
        try {
          const status = reject.call(connection, admissionFacts(req))
          return typeof status === 'number' ? status : undefined
        } catch {
          return 503
        }
      }
      // 宿主没有 connection 服务：退回复刻版围栏。
      return structuralRejection(req, connection?.trustedHosts)
    },
    dispose() {
      try { void Promise.resolve(scope?.dispose?.()).catch(() => {}) } catch { /* ok */ }
      gateCtx = undefined
    },
  }
}

/**
 * 复刻版围栏：与宿主 isTrustedApiRequest 同形——
 * Host 必须是 loopback（防 DNS rebinding）、拒绝 cross-site 标记、Origin 必须同源。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {readonly string[]} [trustedHosts] - 宿主声明的可信权威
 * @returns {number|undefined} 403 或 undefined
 */
export function structuralRejection(req, trustedHosts = []) {
  return structuralReason(req, trustedHosts) === undefined ? undefined : 403
}

/** 固定原因字符串，不回显调用方给的任何内容。 */
function structuralReason(req, trustedHosts) {
  const host = String(req?.headers?.host ?? '')
  if (!hostAllowed(host, trustedHosts)) return 'host-not-loopback'
  const site = String(req?.headers?.['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return 'cross-site'
  const origin = req?.headers?.origin
  if (origin === undefined) return undefined
  const originUrl = safeUrl(String(origin).trim())
  if (originUrl === null) return 'origin-invalid'
  if (originUrl.host === host.toLowerCase()) return undefined
  // Chrome 151+ 的 loopback Origin 不带显式端口（#1031）：端口缺省只在
  // loopback 权威下认——主机名这一关已经挡住跨站页面与 rebinding 页面。
  if (originUrl.port === '' && isLoopbackHost(host)) {
    const hostUrl = safeUrl(host)
    if (hostUrl !== null && originUrl.hostname === hostUrl.hostname) return undefined
  }
  return 'origin-mismatch'
}

/** Host 是否是 loopback 或宿主声明的可信权威。 */
function hostAllowed(host, trustedHosts) {
  if (isLoopbackHost(host)) return true
  return trustedHosts.some((entry) => {
    const url = safeUrl(String(entry ?? '').trim())
    if (url === null) return false
    return url.port === '' ? url.hostname === safeUrl(host)?.hostname : url.host === safeUrl(host)?.host
  })
}

/** Host 是否是 loopback 权威。 */
function isLoopbackHost(host) {
  const lower = String(host ?? '').toLowerCase()
  const name = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0]
  return LOOPBACK_NAMES.has(name)
}

function safeUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const url = new URL(value.includes('://') ? value.trim() : `http://${value.trim()}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}
