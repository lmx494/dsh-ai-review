/**
 * workspace.js — 审查员的受控只读补证沙箱
 *
 * 设计原则（避免重型化，同时补齐"审卷子看不到依赖"的短板）：
 *  - 仅在明确给出 root_dir，或送审本地文件明确处于同一 .git 仓库内时启用。
 *  - 所有路径通过 realpathSync 校验边界，禁止目录穿越和软链逃逸。
 *  - 仅支持 3 个纯只读原语：read_lines / grep / list_files，严格限制轮数与返回字符数。
 *  - 永远不执行代码、不修改任何文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_FILE_READ, numberLines, readFileBounded } from './files.js'

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', '.venv', '__pycache__'])
const MAX_LINES_PER_READ = 120
const MAX_GREP_FILES = 200
const MAX_GREP_MATCHES = 30
const MAX_LIST_ENTRIES = 80
const MAX_LOOKUP_CHARS_PER_ROUND = 8000

function isSubPath(rootReal, targetReal) {
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal
  if (normTarget === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep
  return normTarget.startsWith(prefix)
}

function findGitRoot(startDir) {
  let cur = path.resolve(startDir)
  const home = path.resolve(os.homedir())
  for (let i = 0; i < 16; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur
    if (cur === home) break
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

/**
 * 确定安全的只读根目录。
 * - 若显式传入 explicitRoot，验证其存在且为目录后返回 realpath。
 * - 否则仅当送审文件中有位于 .git 仓库内的本地文件，且所有本地文件都在同一仓库下时返回仓库根。
 */
export function detectRootDir(files = [], explicitRoot) {
  if (explicitRoot) {
    const abs = path.resolve(String(explicitRoot))
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`ai_review: root_dir 不是有效目录 "${explicitRoot}"`)
    }
    return fs.realpathSync(abs)
  }

  const localDirs = files.filter(f => f.source === 'file' && f.absPath).map(f => path.dirname(f.absPath))
  if (!localDirs.length) return null

  const firstGit = findGitRoot(localDirs[0])
  if (!firstGit) return null
  const rootReal = fs.realpathSync(firstGit)

  for (const f of files) {
    if (f.source !== 'file' || !f.absPath) continue
    try {
      const realFile = fs.realpathSync(f.absPath)
      if (!isSubPath(rootReal, realFile)) return null
    } catch {
      return null
    }
  }
  return rootReal
}

function resolveSafeTarget(rootReal, reqPath = '.') {
  const raw = String(reqPath ?? '.').trim() || '.'
  if (raw.includes('\0')) throw new Error('非法路径')
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw)
  if (!fs.existsSync(candidate)) throw new Error(`路径不存在: ${raw}`)
  const real = fs.realpathSync(candidate)
  if (!isSubPath(rootReal, real)) throw new Error(`拒绝越界访问根目录之外: ${raw}`)
  return real
}

function looksBinary(text) {
  return text.includes('\0')
}

function execReadLines(rootReal, req, readFiles) {
  const real = resolveSafeTarget(rootReal, req.path)
  const st = fs.statSync(real)
  if (!st.isFile()) return `read_lines 失败: "${req.path}" 不是文件`
  const content = readFileBounded(real, MAX_FILE_READ)
  if (looksBinary(content)) return `read_lines 失败: "${req.path}" 疑似二进制文件`

  const rel = path.relative(rootReal, real).replace(/\\/g, '/')
  readFiles.set(rel, { label: rel, absPath: real, content, source: 'lookup' })

  const lines = content.split(/\r?\n/)
  const total = lines.length
  const start = Math.max(1, Math.min(total, Number.parseInt(req.start, 10) || 1))
  const reqEnd = Number.parseInt(req.end, 10) || (start + MAX_LINES_PER_READ - 1)
  const end = Math.max(start, Math.min(total, start + MAX_LINES_PER_READ - 1, reqEnd))
  const slice = lines.slice(start - 1, end).join('\n')
  return `[read_lines] ${rel} (L${start}-${end} / 共${total}行)\n${numberLines(slice, start)}`
}

function walkFiles(dir, rootReal, out, maxFiles, depth = 0, maxDepth = 8) {
  if (out.length >= maxFiles || depth > maxDepth) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (out.length >= maxFiles) return
    if (IGNORED_DIRS.has(ent.name)) continue
    const full = path.join(dir, ent.name)
    let real
    try { real = fs.realpathSync(full) } catch { continue }
    if (!isSubPath(rootReal, real)) continue
    if (ent.isDirectory()) {
      walkFiles(real, rootReal, out, maxFiles, depth + 1, maxDepth)
    } else if (ent.isFile()) {
      out.push(real)
    }
  }
}

function execGrep(rootReal, req, readFiles) {
  const pattern = String(req.pattern || '')
  if (!pattern || pattern.length > 200) return 'grep 失败: pattern 须为 1~200 字符非空字符串'
  const realBase = resolveSafeTarget(rootReal, req.path || '.')
  const st = fs.statSync(realBase)
  const files = st.isFile() ? [realBase] : []
  if (st.isDirectory()) walkFiles(realBase, rootReal, files, MAX_GREP_FILES)

  const ignoreCase = Boolean(req.ignore_case)
  const needle = ignoreCase ? pattern.toLowerCase() : pattern
  const hits = []

  for (const f of files) {
    if (hits.length >= MAX_GREP_MATCHES) break
    let content
    try {
      const fst = fs.statSync(f)
      if (fst.size > 512_000) continue
      content = readFileBounded(f, 512_000)
    } catch { continue }
    if (looksBinary(content)) continue

    const rel = path.relative(rootReal, f).replace(/\\/g, '/')
    const lines = content.split(/\r?\n/)
    let matchedFile = false
    for (let i = 0; i < lines.length; i++) {
      const hay = ignoreCase ? lines[i].toLowerCase() : lines[i]
      if (hay.includes(needle)) {
        hits.push(`${rel}:${i + 1}| ${lines[i].slice(0, 180)}`)
        matchedFile = true
        if (hits.length >= MAX_GREP_MATCHES) break
      }
    }
    if (matchedFile && !readFiles.has(rel)) {
      readFiles.set(rel, { label: rel, absPath: f, content, source: 'lookup' })
    }
  }

  if (!hits.length) return `[grep] 未找到 "${pattern}"`
  return `[grep] "${pattern}"（命中 ${hits.length} 处${hits.length >= MAX_GREP_MATCHES ? '，已截断' : ''}）\n${hits.join('\n')}`
}

function execListFiles(rootReal, req) {
  const realBase = resolveSafeTarget(rootReal, req.path || '.')
  const st = fs.statSync(realBase)
  if (!st.isDirectory()) return `list_files 失败: "${req.path}" 不是目录`
  const maxDepth = Math.max(1, Math.min(3, Number.parseInt(req.depth, 10) || 2))
  const list = []
  walkFiles(realBase, rootReal, list, MAX_LIST_ENTRIES, 0, maxDepth)
  const rels = list.map(f => path.relative(rootReal, f).replace(/\\/g, '/'))
  if (!rels.length) return '[list_files] 目录为空'
  return `[list_files] 共 ${rels.length} 个文件${rels.length >= MAX_LIST_ENTRIES ? '（已截断）' : ''}\n${rels.join('\n')}`
}

/**
 * 在 rootDir 白名单内执行一轮只读查询。
 * @returns {{ text: string, count: number }}
 */
export function executeLookupRequests(rootDir, requests = [], readFiles = new Map()) {
  const rootReal = fs.realpathSync(path.resolve(rootDir))
  const capped = (Array.isArray(requests) ? requests : []).slice(0, 4)
  const blocks = []
  let count = 0

  for (const req of capped) {
    if (!req || typeof req !== 'object') continue
    count++
    try {
      if (req.type === 'read_lines') blocks.push(execReadLines(rootReal, req, readFiles))
      else if (req.type === 'grep') blocks.push(execGrep(rootReal, req, readFiles))
      else if (req.type === 'list_files') blocks.push(execListFiles(rootReal, req))
      else blocks.push(`不支持的只读查询类型: ${String(req.type)}`)
    } catch (e) {
      blocks.push(`查询失败: ${String(e?.message || e).slice(0, 160)}`)
    }
  }

  let text = blocks.join('\n\n')
  if (text.length > MAX_LOOKUP_CHARS_PER_ROUND) {
    text = text.slice(0, MAX_LOOKUP_CHARS_PER_ROUND) + '\n…[补证输出超限已截断]'
  }
  return { text, count }
}
