/**
 * files.js — ai_review 的 files / plan / diff 参数解析与行号标注（纯函数为主，可测）
 *
 * 判定规则：
 *  - 字符串：先按路径 existsSync 解析，存在且是文件 → 读文件；像路径但不存在 → 报错；否则按内联文本处理
 *  - 对象 {path, label?} → 读文件；{text|content, label?} → 内联文本
 *  - diff 参数：支持 unified diff 文本、diff 文件路径、或 git 关键字（working / staged / HEAD）
 *  - 单文件读取上限 MAX_FILE_READ（先按字节限读再解码，防止大文件撑爆内存）
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const MAX_FILE_READ = 2_000_000

const PATHISH_RES = [
  /^(?:[a-zA-Z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)/,
  /[\\/][^\\/\n]+\.[A-Za-z0-9]{1,10}$/,
  /^[\w.-]+\.(?:c|h|cpp|hpp|cc|cxx|cs|go|rs|java|kt|swift|py|rb|php|js|jsx|ts|tsx|mjs|cjs|vue|svelte|md|markdown|txt|json|jsonc|ya?ml|toml|xml|html|htm|css|scss|less|sql|sh|bash|zsh|bat|cmd|ps1|ini|cfg|conf|env|lock|csv|tsv|log|diff|patch)$/i,
]

export function looksLikePath(s, { bareExt = true } = {}) {
  return PATHISH_RES[0].test(s) || PATHISH_RES[1].test(s) || (bareExt && PATHISH_RES[2].test(s))
}

/** 按字节上限安全读取文本，避免超大文件整本读入内存。 */
export function readFileBounded(absPath, maxBytes = MAX_FILE_READ) {
  const st = fs.statSync(absPath)
  if (!st.isFile()) throw new Error(`not a file: ${absPath}`)
  const fd = fs.openSync(absPath, 'r')
  try {
    const len = Math.min(st.size, maxBytes)
    const buf = Buffer.allocUnsafe(len)
    let read = 0
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, read)
      if (n <= 0) break
      read += n
    }
    let text = buf.subarray(0, read).toString('utf8')
    if (st.size > maxBytes) text += `\n…[文件过大，已截断至 ${maxBytes} 字节]`
    return text
  } finally {
    fs.closeSync(fd)
  }
}

/** 路径存在且是文件 → 读出；否则 null（不存在/是目录/非法路径统一归一）。 */
export function tryReadPath(p) {
  try {
    const abs = path.resolve(p)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return { label: p, absPath: abs, content: readFileBounded(abs, MAX_FILE_READ), source: 'file' }
    }
  } catch { /* 不是合法路径 */ }
  return null
}

/** 统一消解"路径还是文本"：存在则返回文件，像单行路径但不存在则报错，否则返回 null 交给内联文本处理。 */
function resolveTextOrFile(str, { bareExt = true, missingMsg }) {
  const f = tryReadPath(str)
  if (f) return f
  // 多行文本几乎不可能是路径——避免以路径指代结尾的内联文本被误判拒审
  if (!str.includes('\n') && looksLikePath(str, { bareExt })) {
    throw new Error(missingMsg(str))
  }
  return null
}

function asFile(item) {
  const p = typeof item === 'string' ? item : item?.path
  if (typeof p !== 'string' || !p.trim()) return null
  const f = tryReadPath(p)
  if (!f) throw new Error(`ai_review: 无法读取文件 "${p}"。若这是内联文本，请改用 {text: "..."} 形式`)
  return f
}

/** 为文本每行添加行号前缀（`1| ...`），供精确 line 定位与原文引用。 */
export function numberLines(text, startLine = 1) {
  const lines = String(text ?? '').split(/\r?\n/)
  const width = String(startLine + Math.max(0, lines.length - 1)).length
  return lines.map((ln, idx) => `${String(startLine + idx).padStart(width, ' ')}| ${ln}`).join('\n')
}

/** files 参数 → [{label, content, source, absPath?}]。非法项直接抛错。 */
export function resolveFiles(files) {
  // 宿主 AI 偶尔把整个数组序列化成 JSON 字符串传入——能解出数组就接受（r20261211 会话连续 8 次失败的根因之一）
  if (typeof files === 'string' && files.trim().startsWith('[')) {
    try { files = JSON.parse(files) } catch {
      throw new Error('ai_review: files 传成了字符串但不是合法 JSON 数组——请传真正的数组，如 files=[{"label":"结果","text":"内容"}] 或 ["src/index.js"]')
    }
  }
  if (!Array.isArray(files) || !files.length) {
    const got = files == null ? 'null/未传' : Array.isArray(files) ? '空数组' : `字符串/类型 ${typeof files}`
    throw new Error(`ai_review: files 必填非空数组（收到：${got}）。正确示例：files=[{"label":"交付物","text":"正文"}]（内联文本）或 ["src/index.js"]（文件路径）`)
  }
  return files.map((item, i) => {
    if (typeof item === 'string') {
      const f = resolveTextOrFile(item, {
        bareExt: true,
        missingMsg: p => `ai_review: 文件不存在 "${p}"——若这是内联文本请改用 {text:"..."} 形式`,
      })
      if (f) return f
      if (!item.trim()) throw new Error(`ai_review: files[${i}] 为空`)
      return { label: `inline-${i + 1}`, content: item, source: 'inline' }
    }
    if (item && typeof item === 'object') {
      const label = String(item.label || item.name || '').trim()
      const f = asFile(item)
      if (f) return { ...f, label: label || f.label }
      const text = item.text ?? item.content
      if (typeof text === 'string' && text.trim()) {
        return { label: label || `inline-${i + 1}`, content: text, source: 'inline' }
      }
      throw new Error(`ai_review: files[${i}] 无法识别——需要 path 或 text/content 字段`)
    }
    throw new Error(`ai_review: files[${i}] 类型不支持（${typeof item}）`)
  })
}

/** plan 参数 → {label, content} | null。字符串：存在的路径读文件，否则当文本。 */
export function resolvePlan(plan) {
  if (plan == null) return null
  if (typeof plan !== 'string') throw new Error('ai_review: plan 必须是字符串（文本或文件路径）')
  if (!plan.trim()) return null
  const f = resolveTextOrFile(plan, {
    bareExt: false,
    missingMsg: p => `ai_review: 施工说明文件不存在 "${p}"——若这是文本请确认内容本身不含路径形态`,
  })
  const label = f ? '施工说明（文件）' : '施工说明（作者自述）'
  const raw = f ? f.content : plan
  return { label, content: raw.slice(0, 8000) + (raw.length > 8000 ? '\n…[施工说明过长已截断]' : '') }
}

const GIT_DIFF_MODES = {
  working: ['diff'],
  staged: ['diff', '--cached'],
  HEAD: ['diff', 'HEAD'],
}

/** diff 参数 → {label, content, source:'diff', empty?:boolean} | null。 */
export function resolveDiff(diff, rootDir) {
  if (diff == null) return null
  if (typeof diff !== 'string') throw new Error('ai_review: diff 必须是字符串（diff 文本、文件路径或 working/staged/HEAD）')
  const trimmed = diff.trim()
  if (!trimmed) return null

  if (Object.hasOwn(GIT_DIFF_MODES, trimmed)) {
    const cwd = rootDir || process.cwd()
    try {
      const out = execFileSync('git', GIT_DIFF_MODES[trimmed], {
        cwd,
        encoding: 'utf8',
        maxBuffer: MAX_FILE_READ,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (!out.trim()) {
        return { label: `git diff (${trimmed})`, content: '（当前工作区无 diff 变更）', source: 'diff', empty: true }
      }
      return { label: `git diff (${trimmed})`, content: out.slice(0, MAX_FILE_READ), source: 'diff' }
    } catch (e) {
      throw new Error(`ai_review: 无法执行 git diff (${trimmed}): ${String(e?.message || e).slice(0, 160)}`)
    }
  }

  const f = resolveTextOrFile(trimmed, {
    bareExt: false,
    missingMsg: p => `ai_review: diff 文件不存在 "${p}"`,
  })
  if (f) return { label: `diff (${trimmed})`, content: f.content, source: 'diff' }
  return { label: 'diff（调用方提供）', content: diff.slice(0, MAX_FILE_READ), source: 'diff' }
}
