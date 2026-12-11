/**
 * lib/trust.js — HTTP 准入检查：审查记录只给"能确认身份"的人看
 *
 * 【为什么需要这一层】
 * 插件注册的是 /ai-review 这类**长前缀**路由，宿主的准入检查挂在 /api 前缀上；
 * webServer 是最长前缀优先命中，插件路由先被匹配，根本走不到宿主那道门。
 * 审查记录里可能带**文档内容**（被审对象的片段、引用原文），所以这道门
 * 不能只挡"浏览器跨站"，还要能确认"谁在读"。
 *
 * 【判定只有一条路：宿主 connection 服务】
 * 它就是宿主自己 /api 用的那套判定（Host/Origin 围栏 + 浏览器登录 cookie），
 * 插件因此永远不比宿主宽松。
 *   - 老宿主（DSH < 0.2.3）：requestRejection(request) → 裸状态码 | undefined
 *   - 新宿主（DSH ≥ 0.2.3）：admit(request) → { peer } | { rejection: status }
 * { peer } 里的 peer.principal 就是**身份**：kind === 'owner' 是本机主人。
 *
 * 【没有宿主鉴权 = 拒绝，不是放行】
 * 早期版本在没有 connection 服务时退回复刻围栏（只看 Host/Origin，不看登录），
 * 那等于默认"本机任意进程都能读走全部审查记录"。现在改成：
 *   宿主没有 connection 服务         → 403（无法确认身份）
 *   宿主判定抛错 / 没给出结论        → 503（fail-closed）
 *   老宿主只给得出"过了/没过"        → 503（给不出身份，无法确认是谁在读）
 * 三种情况都拿不到审查记录。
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
 * - 两层都没有结论 → 拒绝，不放行。
 * - 诊断只记固定字段（状态码/来源/原因），不记请求头、URL、令牌。
 *
 * 【已知重复】dsh-ai-review 与 dsh-memory-domains 各存一份：两个仓库现在是
 * 零依赖耦合的独立包，抽公共包要等接口稳定（见生态 CLAUDE.md 的项目地图）。
 */

/** 拒绝时给调用方的说明。 */
const MESSAGES = {
  401: '需要先登录 DSH：请重新打开 dsh web 启动时打印的那个网址。 / DSH login required: reopen the URL dsh web printed at startup.',
  403: '这个请求来自不受信任的地址，已拒绝。 / This request came from an untrusted origin and was refused.',
  503: 'DSH 的登录检查暂时出错，请稍后重试。 / DSH\'s login check failed for now. Try again in a moment.',
}

/**
 * 宿主没有会话鉴权服务时的话术。这不是"暂时出错"，而是"这台宿主根本不给鉴权"——
 * 插件因此拒绝服务，而不是退回到只判 Host/Origin 的弱围栏（那种做法等于默认
 * 任何能连到本机端口的进程都可以读走审查记录）。
 */
const NO_AUTH_MESSAGE = '这个宿主没有提供会话鉴权服务，无法确认请求身份，已拒绝。 / This host exposes no session authentication service, so the caller identity cannot be confirmed and the request was refused.';

/**
 * 宿主是旧版、只给得出"过了/没过"给不出身份时的话术。这不是暂时出错，
 * 而是要升级宿主——旧宿主没有连接身份这层信息，无法确认是谁在读审查记录。
 */
const NO_IDENTITY_MESSAGE = '这个版本的 DSH 给不出请求者的身份，无法确认是谁在查阅审查记录，已拒绝；请升级 DSH 后重试。 / This version of DSH cannot report the caller\'s identity, so the reviewer of the records cannot be confirmed and the request was refused. Please upgrade DSH and try again.';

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
 * @returns {{admit: (req: object) => {peer?: object, status?: number, error?: string},
 *            check: (req: object) => {status: number, error: string}|undefined,
 *            dispose: () => void}}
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

  /** 把宿主给的拒绝码翻成给调用方看的话。 */
  const messageFor = (status) => MESSAGES[status] ?? MESSAGES[403]

  return {
    /**
     * 问宿主：这个请求是谁、放不放行。
     *
     * @param {object} req
     * @returns {{peer?: object, status?: number, error?: string}} 有 peer 就是放行（带身份）；
     *   否则带 status/error，是拒绝。
     */
    admit(req) {
      const connection = connectionOf()
      const admit = connection?.admit
      const reject = connection?.requestRejection
      if (typeof admit === 'function') {
        let admission
        try {
          admission = admit.call(connection, admissionFacts(req))
        } catch {
          // 宿主判定失败 = 没有准入通过。不放行（fail-closed）。
          return { status: 503, error: MESSAGES[503] }
        }
        if (admission && typeof admission === 'object') {
          const status = admission.rejection
          if (typeof status === 'number') return { status, error: messageFor(status) }
          if (admission.peer) return { peer: admission.peer }
        }
        // 宿主没给出结论：同样不放行。
        return { status: 503, error: MESSAGES[503] }
      }
      if (typeof reject === 'function') {
        let status
        try {
          status = reject.call(connection, admissionFacts(req))
        } catch {
          return { status: 503, error: MESSAGES[503] }
        }
        if (typeof status === 'number') return { status, error: messageFor(status) }
        // 老宿主放行了，但给不出身份 → 确认不了是谁在读 → 不放行。
        return { status: 503, error: NO_IDENTITY_MESSAGE }
      }
      // 宿主没有 connection 服务：无法确认身份 → 拒绝。
      return { status: 403, error: NO_AUTH_MESSAGE }
    },
    /**
     * 只要"放不放行"，不要身份。
     *
     * @param {object} req
     * @returns {{status: number, error: string}|undefined}
     */
    check(req) {
      const result = this.admit(req)
      if (result.peer) return undefined
      const decision = { status: result.status, source: 'gate', reason: 'rejected' }
      try { onReject?.(decision) } catch { /* 诊断是旁路的 */ }
      return { status: result.status, error: result.error }
    },
    dispose() {
      try { void Promise.resolve(scope?.dispose?.()).catch(() => {}) } catch { /* ok */ }
      gateCtx = undefined
    },
  }
}

export { NO_AUTH_MESSAGE, NO_IDENTITY_MESSAGE }
