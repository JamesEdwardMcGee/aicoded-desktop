'use strict'

// Small, testable helpers shared by the Electron main process and its tests.
// Nothing here imports Electron, so it can run in plain Node.js.

const fs = require('node:fs')
const path = require('node:path')

const MAX_COMMAND = 1200
const MAX_BROWSER_URL = 2000
const MAX_LOCAL_FILE_READ = 24_000
const MAX_LOCAL_FILE_WRITE = 200_000
const MAX_LOCAL_FILE_BYTES = 400_000
const MAX_LIST_ENTRIES = 400
const MAX_LIST_DEPTH = 6

// Commands that can damage the machine or bypass the desktop app's safeguards.
const BLOCKED = /(^|[;&|]\s*)(sudo|doas|su\b|shutdown|reboot|poweroff|halt|mkfs|fdisk|diskpart|format\b|dd\s+if=|reg\s+delete|bcdedit|vssadmin|icacls|takeown|dd\s+of=\/dev\/)/i
const DANGEROUS_RM = [
  /rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$|\*)/i,
  /rm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(\s|$|\*)/i,
  /rd\s+\/s\s+\/q\s+[a-z]:\\?(\s|$)/i,
  /del\s+\/s\s+\/q\s+[a-z]:\\?(\s|$)/i,
  /rm\s+-[a-z]*r[a-z]*f[a-z]*\s+~(\/|\s|$)/i,
]
const PIPE_TO_SHELL = /\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(sh|bash|zsh|fish|powershell|pwsh|cmd)\b/i
const ENCODED_POWERSHELL = /\b(powershell|pwsh)\b[^\n]*-(enc|encodedcommand)\b/i
const FORK_BOMB = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/

function clipText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Clean one terminal command. Returns { ok, command } or { ok:false, error }. */
function cleanCommand(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'The command must be text.' }
  const command = raw.replace(/[\r\n]+/g, ' ').trim()
  if (!command) return { ok: false, error: 'The command is empty.' }
  if (command.length > MAX_COMMAND) return { ok: false, error: `The command is longer than ${MAX_COMMAND} characters.` }
  if (isBlockedCommand(command)) return { ok: false, error: 'The desktop app will not run that command. It looks unsafe.' }
  return { ok: true, command }
}

function isBlockedCommand(command) {
  if (typeof command !== 'string') return true
  const text = command.replace(/[\r\n]+/g, ' ').trim()
  if (!text) return false
  return BLOCKED.test(text) || DANGEROUS_RM.some((re) => re.test(text)) || PIPE_TO_SHELL.test(text) || ENCODED_POWERSHELL.test(text) || FORK_BOMB.test(text)
}

/** True only for a valid http(s) URL. Returns the normalised URL or ''. */
function cleanBrowserUrl(raw) {
  if (typeof raw !== 'string') return ''
  const input = raw.trim()
  if (!input || input.length > MAX_BROWSER_URL * 2) return ''
  if (/\s/.test(input)) return ''
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  return parsed.toString().slice(0, MAX_BROWSER_URL)
}

function searchUrl(query) {
  const q = String(query ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  return `https://www.bing.com/search?q=${encodeURIComponent(q)}`
}

/** Turn text typed in the browser address bar into a URL or a Bing search. */
function browserAddressToUrl(raw) {
  const input = String(raw ?? '').trim().slice(0, MAX_BROWSER_URL)
  if (!input) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^https?:\/\//i.test(input) && !/^localhost(:\d+)?(\/|$)/i.test(input)) {
    // Block javascript:, file:, data:, chrome: and similar schemes.
    return ''
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(input)
  const ipv4 = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(input)
  const domain = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?([/?#].*)?$/i.test(input)
  if (/^https?:\/\//i.test(input)) return cleanBrowserUrl(input) || searchUrl(input)
  if (local || ipv4 || domain) return cleanBrowserUrl(`https://${input}`) || cleanBrowserUrl(`http://${input}`) || searchUrl(input)
  return searchUrl(input)
}

function cleanTabRef(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(raw)
    return n >= 1 && n <= 999 ? n : undefined
  }
  if (typeof raw !== 'string') return undefined
  const text = raw.trim().slice(0, 40)
  if (!text) return undefined
  if (/^\d{1,3}$/.test(text)) {
    const n = Number(text)
    return n >= 1 && n <= 999 ? n : undefined
  }
  if (/^tab[_-]?\d{1,4}$/i.test(text)) return text.replace(/^tab[_-]?/i, 'tab_').toLowerCase()
  return undefined
}

/** Validate and canonicalise one browser action. Returns null when invalid. */
function cleanBrowserAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const action = String(raw.action || raw.type || '')
    .toLowerCase()
    .replace(/[^a-z_]/g, '')
  if (!action) return null
  if (['list_tabs', 'listtabs', 'tabs', 'list'].includes(action)) return { action: 'list_tabs' }
  if (['search', 'google', 'query', 'search_tabs'].includes(action)) {
    const query = String(raw.query ?? raw.q ?? raw.text ?? raw.search ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!query) return null
    return { action: 'search', query }
  }
  if (['open', 'open_url', 'openurl', 'navigate', 'goto', 'visit', 'new_tab', 'newtab'].includes(action)) {
    const url = cleanBrowserUrl(raw.url ?? raw.link ?? raw.href ?? raw.address)
    if (!url) return null
    const out = { action: 'open', url }
    if (raw.newTab === false || raw.new_tab === false || action === 'navigate') out.newTab = false
    return out
  }
  if (['read', 'read_page', 'readpage', 'snapshot', 'extract'].includes(action)) {
    const tab = cleanTabRef(raw.tab ?? raw.tabId ?? raw.tab_id ?? raw.id ?? raw.index)
    return { action: 'read', ...(tab !== undefined ? { tab } : {}) }
  }
  if (['switch', 'activate', 'activate_tab', 'select_tab', 'switch_tab'].includes(action)) {
    const tab = cleanTabRef(raw.tab ?? raw.tabId ?? raw.tab_id ?? raw.id ?? raw.index)
    return tab !== undefined ? { action: 'switch', tab } : null
  }
  if (['close', 'close_tab', 'closetab'].includes(action)) {
    const tab = cleanTabRef(raw.tab ?? raw.tabId ?? raw.tab_id ?? raw.id ?? raw.index)
    return tab !== undefined ? { action: 'close', tab } : null
  }
  if (['back', 'go_back', 'goback'].includes(action)) return { action: 'back' }
  if (['forward', 'go_forward', 'goforward'].includes(action)) return { action: 'forward' }
  if (['reload', 'refresh'].includes(action)) return { action: 'reload' }
  if (['click', 'tap'].includes(action)) {
    const selector = typeof raw.selector === 'string' ? raw.selector.trim().slice(0, 240) : ''
    const text = typeof raw.text === 'string' ? raw.text.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    if (!selector && !text) return null
    const tab = cleanTabRef(raw.tab ?? raw.tabId ?? raw.tab_id ?? raw.id ?? raw.index)
    return {
      action: 'click',
      ...(selector ? { selector } : {}),
      ...(text ? { text } : {}),
      ...(tab !== undefined ? { tab } : {}),
    }
  }
  return null
}

const PROTECTED_DIRS = new Set(['.git', 'node_modules'])
const LIST_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
])

function isProtectedPath(rel) {
  const parts = String(rel || '')
    .split(/[\\/]+/)
    .filter(Boolean)
  for (const part of parts) {
    const low = part.toLowerCase()
    if (PROTECTED_DIRS.has(low)) return true
    if (low === '.env' || low.startsWith('.env.')) return true
  }
  return false
}

function isInside(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Resolve a path inside the project folder. Blocks path escape (including
 * through symlinks), `.git`, `node_modules` and `.env*` files.
 * Returns { ok:true, path, rel } or { ok:false, error }.
 */
function resolveProjectPath(root, raw, opts = {}) {
  const allowRoot = opts.allowRoot === true
  if (typeof root !== 'string' || !root.trim()) return { ok: false, error: 'No project folder is set.' }
  if (typeof raw !== 'string') return { ok: false, error: 'The file path must be text.' }
  const input = raw.trim().replace(/\0/g, '')
  if (!input) {
    if (allowRoot) return resolveProjectPath(root, '.', opts)
    return { ok: false, error: 'Add a file path inside the project folder.' }
  }
  if (input.length > 500) return { ok: false, error: 'That file path is too long.' }
  let rootReal
  try {
    rootReal = fs.realpathSync(root)
    if (!fs.statSync(rootReal).isDirectory()) return { ok: false, error: 'The project folder is not a folder.' }
  } catch {
    return { ok: false, error: 'The project folder was not found.' }
  }
  const target = path.resolve(rootReal, input)
  if (!isInside(rootReal, target)) return { ok: false, error: 'That path is outside the project folder.' }
  const relRaw = path.relative(rootReal, target)
  if (!relRaw && !allowRoot) return { ok: false, error: 'Add a file path inside the project folder.' }
  const rel = relRaw ? relRaw.split(path.sep).join('/') : ''
  if (rel && isProtectedPath(rel)) return { ok: false, error: 'That path is protected (.git, node_modules and .env files are off limits).' }

  // Check the existing path or nearest existing parent so a symlink cannot
  // point outside the project folder.
  let existing = target
  try {
    for (;;) {
      try {
        fs.lstatSync(existing)
        break
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err
        const parent = path.dirname(existing)
        if (parent === existing) break
        existing = parent
      }
    }
    const realExisting = fs.realpathSync(existing)
    if (!isInside(rootReal, realExisting)) return { ok: false, error: 'That path is outside the project folder.' }
  } catch {
    return { ok: false, error: 'That path cannot be reached safely.' }
  }
  return { ok: true, path: target, rel, root: rootReal }
}

function listProjectFiles(root, subdir = '.', opts = {}) {
  const resolved = resolveProjectPath(root, subdir || '.', { allowRoot: true })
  if (!resolved.ok) return resolved
  let stat
  try {
    stat = fs.statSync(resolved.path)
  } catch {
    return { ok: false, error: 'That folder was not found in the project.' }
  }
  if (!stat.isDirectory()) return { ok: false, error: 'That path is not a folder.' }
  const maxEntries = Math.max(1, Math.min(2000, Number(opts.maxEntries) || MAX_LIST_ENTRIES))
  const maxDepth = Math.max(1, Math.min(12, Number(opts.maxDepth) || MAX_LIST_DEPTH))
  const entries = []
  let truncated = false
  const queue = [{ abs: resolved.path, rel: resolved.rel, depth: 0 }]
  while (queue.length > 0) {
    const dir = queue.shift()
    let items
    try {
      items = fs.readdirSync(dir.abs, { withFileTypes: true })
    } catch {
      continue
    }
    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    for (const item of items) {
      if (entries.length >= maxEntries) {
        truncated = true
        break
      }
      const rel = dir.rel ? `${dir.rel}/${item.name}` : item.name
      if (isProtectedPath(rel)) continue
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        const low = item.name.toLowerCase()
        if (LIST_SKIP_DIRS.has(low)) continue
        entries.push({ path: `${rel}/`, type: 'dir', size: 0 })
        if (dir.depth + 1 < maxDepth) queue.push({ abs: path.join(dir.abs, item.name), rel, depth: dir.depth + 1 })
        else truncated = true
      } else if (item.isFile()) {
        let size = 0
        try {
          size = fs.statSync(path.join(dir.abs, item.name)).size
        } catch {
          // Keep size 0 if the file disappeared during the scan.
        }
        entries.push({ path: rel, type: 'file', size })
      }
    }
    if (entries.length >= maxEntries) {
      truncated = true
      break
    }
  }
  return { ok: true, root: resolved.root, dir: resolved.rel || '.', entries, truncated }
}

function formatLocalListing(result) {
  if (!result || !result.ok) return result && result.error ? result.error : 'Could not list the project folder.'
  const head = `Project folder: ${result.root}${result.dir && result.dir !== '.' ? ` (${result.dir})` : ''}`
  if (!result.entries || result.entries.length === 0) return `${head}\n(no files to show; .git, node_modules and skipped build folders are hidden)`
  const lines = result.entries.map((e) => (e.type === 'dir' ? `- ${e.path}` : `- ${e.path} (${e.size} bytes)`))
  return `${head}\n${lines.join('\n')}${result.truncated ? '\n… more files exist. Open a subfolder with listLocal to see more.' : ''}`
}

function readProjectFile(root, rawPath, opts = {}) {
  const resolved = resolveProjectPath(root, rawPath, { allowRoot: false })
  if (!resolved.ok) return resolved
  const maxChars = Math.max(1000, Math.min(80_000, Number(opts.maxChars) || MAX_LOCAL_FILE_READ))
  let stat
  try {
    stat = fs.lstatSync(resolved.path)
  } catch {
    return { ok: false, error: `File not found in the project: ${resolved.rel}` }
  }
  if (stat.isSymbolicLink()) {
    // resolveProjectPath already checked the target stays inside the folder.
    try {
      stat = fs.statSync(resolved.path)
    } catch {
      return { ok: false, error: `File not found in the project: ${resolved.rel}` }
    }
  }
  if (!stat.isFile()) return { ok: false, error: `That path is not a file: ${resolved.rel}` }
  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    return { ok: false, error: `That file is too large to read (${stat.size} bytes). Limit: ${MAX_LOCAL_FILE_BYTES} bytes.` }
  }
  let raw
  try {
    raw = fs.readFileSync(resolved.path)
  } catch (err) {
    return { ok: false, error: `Could not read ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  if (raw.includes(0)) return { ok: false, error: `That file looks binary and cannot be read as text: ${resolved.rel}` }
  const text = raw.toString('utf8')
  const truncated = text.length > maxChars
  const content = truncated ? text.slice(0, maxChars) : text
  return {
    ok: true,
    root: resolved.root,
    path: resolved.rel,
    content,
    chars: content.length,
    totalChars: text.length,
    truncated,
  }
}

function writeProjectFile(root, rawPath, content, opts = {}) {
  if (typeof content !== 'string') return { ok: false, error: 'The file content must be text.' }
  const maxChars = Math.max(1000, Math.min(1_000_000, Number(opts.maxChars) || MAX_LOCAL_FILE_WRITE))
  if (content.length > maxChars) return { ok: false, error: `The file content is too long (${content.length} characters). Limit: ${maxChars} characters.` }
  const resolved = resolveProjectPath(root, rawPath, { allowRoot: false })
  if (!resolved.ok) return resolved
  let created = true
  try {
    let stat = null
    try {
      stat = fs.lstatSync(resolved.path)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err
    }
    if (stat) {
      if (stat.isSymbolicLink()) return { ok: false, error: 'Refusing to write through a symbolic link.' }
      if (stat.isDirectory()) return { ok: false, error: `That path is a folder, not a file: ${resolved.rel}` }
      if (!stat.isFile()) return { ok: false, error: `That path is not a regular file: ${resolved.rel}` }
      created = false
    }
    fs.mkdirSync(path.dirname(resolved.path), { recursive: true })
    atomicWriteFile(resolved.path, content)
  } catch (err) {
    return { ok: false, error: `Could not write ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  return { ok: true, root: resolved.root, path: resolved.rel, chars: content.length, created }
}

function atomicWriteFile(filePath, content) {
  const tmp = path.join(path.dirname(filePath), `.aicoded-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // Ignore cleanup errors.
    }
    throw err
  }
}

/**
 * Replace exact text inside one project file. This lets the agent make
 * targeted edits to large files without rewriting the whole file. Returns
 * { ok:true, path, replaced, chars } or { ok:false, error }.
 */
function replaceInProjectFile(root, rawPath, oldText, newText, opts = {}) {
  if (typeof oldText !== 'string' || oldText.length === 0) return { ok: false, error: 'The text to find must not be empty.' }
  if (typeof newText !== 'string') return { ok: false, error: 'The replacement text must be text.' }
  if (oldText.length > 24_000) return { ok: false, error: 'The text to find is too long (limit 24000 characters).' }
  if (newText.length > 60_000) return { ok: false, error: 'The replacement text is too long (limit 60000 characters).' }
  const resolved = resolveProjectPath(root, rawPath, { allowRoot: false })
  if (!resolved.ok) return resolved
  let stat
  try {
    stat = fs.lstatSync(resolved.path)
  } catch {
    return { ok: false, error: `File not found in the project: ${resolved.rel}` }
  }
  if (stat.isSymbolicLink()) return { ok: false, error: 'Refusing to edit through a symbolic link.' }
  if (!stat.isFile()) return { ok: false, error: `That path is not a file: ${resolved.rel}` }
  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    return { ok: false, error: `That file is too large to edit (${stat.size} bytes). Limit: ${MAX_LOCAL_FILE_BYTES} bytes.` }
  }
  let raw
  try {
    raw = fs.readFileSync(resolved.path)
  } catch (err) {
    return { ok: false, error: `Could not read ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  if (raw.includes(0)) return { ok: false, error: `That file looks binary and cannot be edited as text: ${resolved.rel}` }
  const content = raw.toString('utf8')
  if (!content.includes(oldText)) {
    return { ok: false, error: `The text to replace was not found in ${resolved.rel}. Read the file again and copy the exact text.` }
  }
  const replaceAll = Boolean(opts.replaceAll)
  let result
  let replaced
  if (replaceAll) {
    const parts = content.split(oldText)
    replaced = parts.length - 1
    result = parts.join(newText)
  } else {
    replaced = 1
    result = content.replace(oldText, () => newText)
  }
  if (result.length > MAX_LOCAL_FILE_BYTES) {
    return { ok: false, error: `The edited file would be too large (${result.length} characters). Limit: ${MAX_LOCAL_FILE_BYTES} characters.` }
  }
  try {
    atomicWriteFile(resolved.path, result)
  } catch (err) {
    return { ok: false, error: `Could not update ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  return { ok: true, root: resolved.root, path: resolved.rel, replaced, chars: result.length }
}

module.exports = {
  MAX_COMMAND,
  MAX_LOCAL_FILE_READ,
  MAX_LOCAL_FILE_WRITE,
  MAX_LIST_ENTRIES,
  MAX_LIST_DEPTH,
  block: {
    BLOCKED,
    DANGEROUS_RM,
    PIPE_TO_SHELL,
    ENCODED_POWERSHELL,
    FORK_BOMB,
  },
  BLOCKED,
  DANGEROUS_RM,
  PIPE_TO_SHELL,
  ENCODED_POWERSHELL,
  FORK_BOMB,
  clipText,
  cleanCommand,
  isBlockedCommand,
  cleanBrowserUrl,
  searchUrl,
  browserAddressToUrl,
  cleanTabRef,
  cleanBrowserAction,
  isProtectedPath,
  isInside,
  resolveProjectPath,
  listProjectFiles,
  formatLocalListing,
  readProjectFile,
  writeProjectFile,
  replaceInProjectFile,
}
