// 在线冒烟：真实网关跑一次小审查。用法：node test/smoke.mjs
// WSL 直连不通网关（绑 Windows loopback），请用 Windows node 跑：
//   cmd.exe /c "cd /d C:\Users\lmxzsa\.dsh\local-plugins\dsh-ai-review && node test\smoke.mjs"
import os from 'node:os'
import path from 'node:path'
import { review } from '../lib/review.js'
import { chat } from '../lib/llm.js'

const cfg = {
  baseUrl: 'http://127.0.0.1:8326/v1',
  apiKeyFile: path.join(os.homedir(), '.dsh', 'openai-gateway', 'api-key'),
  reviewerModel: 'qodercn/q37fmodel',
  reviewTimeoutMs: 120_000,
  evidenceTimeoutMs: 60_000,
  inlineMaxChars: 3000,
  evidenceWindow: 3600,
  evidenceMaxWindowsPerFile: 4,
  evidenceTotalCap: 40000,
  maxEvidenceCalls: 8,
}

// 埋一个真 bug 的小代码：除零未防 + SQL 拼接
const buggy = `function getDiscount(price, count) {
  // 取舍：count<=0 时按 1 件算，不报错——业务上允许退货场景
  const qty = count <= 0 ? 1 : count;
  const total = price / qty * 0.9;
  const sql = "SELECT * FROM orders WHERE id=" + orderId;
  return { total, sql };
}`

const r = await review(cfg, {
  goal: '写一个折扣计算函数',
  files: [{ text: buggy, label: 'discount.js' }],
  plan: '目标：9 折计算。自查：除零已处理（count<=0 兜底）。取舍：SQL 只是示例占位。',
  focus: '正确性与安全',
  must_have: '不产生 NaN/Infinity；不拼接未过滤的 SQL',
  author_model: 'smoke-author',
}, { chat })

console.log(JSON.stringify(r, null, 2))
