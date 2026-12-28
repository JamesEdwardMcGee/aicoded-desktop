'use strict'

// Small, testable helpers shared by the Electron main process and its tests.
// Nothing here imports Electron, so it can run in plain Node.js.

const fs = require('node:fs')
const os = require('node:os')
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

/* ───────────────────────── Project edit undo stack ───────────────────────── */

const MAX_UNDO_EDITS = 20

/** Read the exact text of one project file for an undo snapshot. */
function snapshotProjectFile(root, rawPath) {
  const resolved = resolveProjectPath(root, rawPath, { allowRoot: false })
  if (!resolved.ok) return resolved
  let stat = null
  try {
    stat = fs.lstatSync(resolved.path)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, error: `Could not read ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  if (!stat) return { ok: true, root: resolved.root, path: resolved.rel, exists: false, content: '' }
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
  return { ok: true, root: resolved.root, path: resolved.rel, exists: true, content: raw.toString('utf8') }
}

function pushUndoEntry(stack, entry) {
  if (!Array.isArray(stack)) return 0
  stack.push({ ...entry, at: Date.now() })
  while (stack.length > MAX_UNDO_EDITS) stack.shift()
  return stack.length
}

/** Write one project file after an explicit yes, and remember how to undo it. */
function applyProjectWriteWithUndo(root, stack, rawPath, content) {
  if (typeof content !== 'string') return { ok: false, error: 'The file content must be text.' }
  const before = snapshotProjectFile(root, rawPath)
  if (!before.ok) return before
  const result = writeProjectFile(root, rawPath, content)
  if (!result.ok) return result
  const count = pushUndoEntry(stack, {
    path: result.path,
    kind: 'write',
    before: before.exists ? before.content : null,
    after: content,
  })
  return { ...result, canUndo: true, undoCount: count }
}

/** Replace text in one project file after an explicit yes, and remember how to undo it. */
function applyProjectReplaceWithUndo(root, stack, rawPath, oldText, newText, opts = {}) {
  const before = snapshotProjectFile(root, rawPath)
  if (!before.ok) return before
  if (!before.exists) return { ok: false, error: `File not found in the project: ${before.path}` }
  const result = replaceInProjectFile(root, rawPath, oldText, newText, opts)
  if (!result.ok) return result
  const after = snapshotProjectFile(root, rawPath)
  if (!after.ok) return after
  const count = pushUndoEntry(stack, {
    path: result.path,
    kind: 'replace',
    before: before.content,
    after: after.content,
  })
  return { ...result, canUndo: true, undoCount: count }
}

/** Undo the newest accepted project edit. Stops safely if the file changed since. */
function undoLastProjectEdit(root, stack) {
  if (!Array.isArray(stack) || stack.length === 0) return { ok: false, error: 'There is no file edit to undo.' }
  const entry = stack[stack.length - 1]
  const resolved = resolveProjectPath(root, entry.path, { allowRoot: false })
  if (!resolved.ok) return resolved
  let currentExists = false
  let current = ''
  let stat = null
  try {
    stat = fs.lstatSync(resolved.path)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, error: `Could not read ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  if (stat) {
    if (stat.isSymbolicLink()) return { ok: false, error: 'Refusing to edit through a symbolic link.' }
    if (!stat.isFile()) return { ok: false, error: `That path is not a file: ${resolved.rel}` }
    if (stat.size > MAX_LOCAL_FILE_BYTES) return { ok: false, error: `That file is too large to undo safely (${stat.size} bytes).` }
    try {
      const raw = fs.readFileSync(resolved.path)
      if (raw.includes(0)) return { ok: false, error: `That file looks binary and cannot be undone as text: ${resolved.rel}` }
      current = raw.toString('utf8')
      currentExists = true
    } catch (err) {
      return { ok: false, error: `Could not read ${resolved.rel}: ${err && err.message ? err.message : 'unknown error'}` }
    }
  }
  if (currentExists !== (entry.after !== null) || current !== entry.after) {
    return {
      ok: false,
      error: `The file edited last (${entry.path}) changed again since that edit, so AiCoded did not undo it. Check the file before trying again.`,
    }
  }
  try {
    if (entry.before === null) {
      fs.unlinkSync(resolved.path)
    } else {
      fs.mkdirSync(path.dirname(resolved.path), { recursive: true })
      atomicWriteFile(resolved.path, entry.before)
    }
  } catch (err) {
    return { ok: false, error: `Could not undo the edit to ${entry.path}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  stack.pop()
  const verb = entry.before === null ? 'Removed the new file' : entry.kind === 'write' ? 'Restored the earlier file' : 'Reversed the text edit'
  return {
    ok: true,
    path: entry.path,
    kind: entry.kind,
    remaining: stack.length,
    canUndo: stack.length > 0,
    output: `${verb} "${entry.path}".${stack.length > 0 ? ` ${stack.length} more edit${stack.length === 1 ? '' : 's'} can be undone.` : ''}`,
  }
}

/* ───────────────────────── Computer file access (approved folders) ───────────────────────── */

const MAX_COMPUTER_FIND = 400
const MAX_COMPUTER_READ = 16_000
const MAX_COMPUTER_SCAN = 4000
const COMPUTER_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.cache',
  '__pycache__',
  'Cache',
  'Code Cache',
  'GPUCache',
  'CachedData',
])
const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  'auth.json',
  'credentials',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'login data',
  'cookies',
  'cookies-journal',
  'local state',
])
const SENSITIVE_FILE_EXT = /\.(pem|key|p12|pfx|keystore|jks)$/i
const SENSITIVE_DELETE_NAMES = new Set(['config.toml', 'settings.json', 'config.json'])

function pathKey(value) {
  const text = String(value || '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** Keep only real, existing, non-root folders as file-access grants. */
function cleanFileGrants(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const candidate = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (!candidate) continue
    let real = ''
    try {
      real = fs.realpathSync(candidate)
      if (!fs.statSync(real).isDirectory()) continue
    } catch {
      continue
    }
    if (real === path.parse(real).root) continue
    const existing = out.find((g) => pathKey(g.path) === pathKey(real))
    if (existing) {
      existing.delete = existing.delete || raw.delete === true
      existing.grantedAt = Math.min(Number(existing.grantedAt) || Date.now(), Number(raw.grantedAt) || Date.now())
      continue
    }
    out.push({
      path: real,
      read: true,
      delete: raw.delete === true,
      grantedAt: Number(raw.grantedAt) || Date.now(),
    })
  }
  return out
}

function fileGrantSummary(grants) {
  const list = Array.isArray(grants) ? grants : []
  if (list.length === 0) return 'No folders are approved for computer file access yet.'
  return [
    'Approved computer folders:',
    ...list.map((g) => `- ${g.path} (${g.delete ? 'view and delete' : 'view only'})`),
  ].join('\n')
}

/** Expand ~ and relative paths against the user's home folder. */
function expandComputerPath(raw, home = os.homedir()) {
  if (typeof raw !== 'string') return ''
  let input = raw.trim().replace(/\0/g, '').replace(/\r?\n/g, '')
  if (!input || input.length > 500) return ''
  if (input.startsWith('~')) {
    if (input === '~') input = home
    else if (input.startsWith('~/') || input.startsWith('~\\')) input = path.join(home, input.slice(2))
  }
  if (!path.isAbsolute(input)) input = path.resolve(home, input)
  return path.resolve(input)
}

function isSensitiveComputerFile(absPath, forDelete = false) {
  const name = path.basename(String(absPath || '')).toLowerCase()
  if (!name) return true
  if (name === '.env' || name.startsWith('.env.')) return true
  if (SENSITIVE_FILE_NAMES.has(name) || SENSITIVE_FILE_EXT.test(name)) return true
  if (forDelete && SENSITIVE_DELETE_NAMES.has(name)) return true
  return false
}

/** Find the approved folder that contains targetAbs. */
function findGrantForPath(grants, targetAbs, needDelete = false) {
  if (!Array.isArray(grants) || !targetAbs) return null
  let real = ''
  try {
    real = fs.realpathSync(targetAbs)
  } catch {
    return null
  }
  // Prefer the narrowest approved folder that covers the path.
  const sorted = [...grants].sort((a, b) => String(b.path).length - String(a.path).length)
  for (const grant of sorted) {
    if (!grant || typeof grant.path !== 'string') continue
    if (needDelete && grant.delete !== true) continue
    let root = ''
    try {
      root = fs.realpathSync(grant.path)
      if (!fs.statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    if (isInside(root, real)) {
      return {
        grant,
        root,
        path: real,
        rel: path.relative(root, real).split(path.sep).join('/'),
      }
    }
  }
  return null
}

function computerPatternMatcher(pattern) {
  const raw = String(pattern ?? '').trim()
  if (!raw || raw === '*') return () => true
  const parts = raw.split(/[,;]+/).map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) return () => true
  const matchers = parts.map((part) => {
    if (!/[*?]/.test(part)) return { sub: part.toLowerCase() }
    const source = part
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
    return { re: new RegExp(`^${source}$`, 'i') }
  })
  return (rel, name) =>
    matchers.some((m) =>
      m.sub ? name.toLowerCase().includes(m.sub) || rel.toLowerCase().includes(m.sub) : Boolean(m.re && (m.re.test(name) || m.re.test(rel)))
    )
}

/** List files inside one approved folder, filtered by a simple name pattern. */
function findComputerFiles(grants, rawPath, opts = {}) {
  const input = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!input) {
    return {
      ok: false,
      error: `Give a folder path to search. ${fileGrantSummary(grants)}`,
    }
  }
  const abs = expandComputerPath(input, opts.home || os.homedir())
  if (!abs) return { ok: false, error: 'That folder path is not valid.' }
  let real = ''
  try {
    real = fs.realpathSync(abs)
    if (!fs.statSync(real).isDirectory()) return { ok: false, error: `Not a folder: ${abs}` }
  } catch {
    return { ok: false, error: `Folder not found: ${abs}` }
  }
  if (real === path.parse(real).root) return { ok: false, error: 'The whole disk cannot be searched. Pick a folder.' }
  const cover = findGrantForPath(grants, real, false)
  if (!cover) {
    return {
      ok: false,
      needAccess: true,
      path: real,
      error: `No permission to view ${real}. Ask the user for access with requestFileAccess first (set delete: true if files must be removed).`,
    }
  }
  const rawPattern = typeof opts.pattern === 'string' ? opts.pattern.trim().slice(0, 200) : ''
  const matches = computerPatternMatcher(rawPattern)
  const maxFiles = Math.max(1, Math.min(MAX_COMPUTER_FIND, Number(opts.maxFiles) || 200))
  const maxDepth = Math.max(1, Math.min(12, Number(opts.maxDepth) || 12))
  const queue = [{ abs: real, rel: '', depth: 0 }]
  const files = []
  let scanned = 0
  let truncated = false
  while (queue.length > 0 && !truncated) {
    const dir = queue.shift()
    let items = []
    try {
      items = fs.readdirSync(dir.abs, { withFileTypes: true })
    } catch {
      continue
    }
    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    for (const item of items) {
      scanned += 1
      if (scanned > MAX_COMPUTER_SCAN) {
        truncated = true
        break
      }
      if (item.isSymbolicLink()) continue
      const rel = dir.rel ? `${dir.rel}/${item.name}` : item.name
      if (item.isDirectory()) {
        if (COMPUTER_SKIP_DIRS.has(item.name)) continue
        if (dir.depth + 1 < maxDepth) queue.push({ abs: path.join(dir.abs, item.name), rel, depth: dir.depth + 1 })
        continue
      }
      if (!item.isFile()) continue
      if (!matches(rel, item.name)) continue
      if (files.length >= maxFiles) {
        truncated = true
        break
      }
      let size = 0
      let modified = 0
      try {
        const stat = fs.statSync(path.join(dir.abs, item.name))
        size = stat.size
        modified = stat.mtimeMs
      } catch {
        // Keep zeros if the file changed while scanning.
      }
      files.push({ path: path.join(dir.abs, item.name), rel, size, modified })
    }
  }
  return { ok: true, root: real, pattern: rawPattern, files, truncated, scanned }
}

function formatComputerFiles(result) {
  if (!result || !result.ok) return result && result.error ? result.error : 'Could not search that folder.'
  const files = Array.isArray(result.files) ? result.files : []
  const pattern = result.pattern && result.pattern !== '*' ? ` matching "${result.pattern}"` : ''
  const head = `Folder: ${result.root}${pattern}. Found ${files.length} ${files.length === 1 ? 'file' : 'files'}${result.truncated ? ' (more files exist; narrow the search or delete these and search again)' : ''}.`
  if (files.length === 0) return `${head}\n(no files found)`
  const lines = files.map((f) => {
    const when = f.modified ? new Date(f.modified).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown time'
    return `- ${f.path} (${f.size} bytes, modified ${when})`
  })
  return `${head}\n${lines.join('\n')}`
}

/** Read one text file inside an approved folder. Never opens password or key files. */
function readGrantedComputerFile(grants, rawPath, opts = {}) {
  const abs = expandComputerPath(rawPath, opts.home || os.homedir())
  if (!abs) return { ok: false, error: 'Give a valid file path inside an approved folder.' }
  if (isSensitiveComputerFile(abs, false)) {
    return { ok: false, error: 'That file may hold passwords, keys or login data, so AiCoded will not open it.' }
  }
  let lst
  try {
    lst = fs.lstatSync(abs)
  } catch {
    return { ok: false, error: `File not found: ${abs}` }
  }
  if (lst.isSymbolicLink()) return { ok: false, error: 'AiCoded will not open a symbolic link.' }
  if (!lst.isFile()) return { ok: false, error: `Not a file: ${abs}` }
  let real = ''
  try {
    real = fs.realpathSync(abs)
  } catch {
    return { ok: false, error: `File not found: ${abs}` }
  }
  const cover = findGrantForPath(grants, real, false)
  if (!cover) {
    return {
      ok: false,
      needAccess: true,
      path: real,
      error: `No permission to view ${real}. Ask the user for access to its folder first.`,
    }
  }
  if (lst.size > MAX_LOCAL_FILE_BYTES) {
    return { ok: false, error: `That file is too large to open (${lst.size} bytes). Limit: ${MAX_LOCAL_FILE_BYTES} bytes.` }
  }
  let raw
  try {
    raw = fs.readFileSync(real)
  } catch (err) {
    return { ok: false, error: `Could not read ${real}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  if (raw.includes(0)) return { ok: false, error: `That file looks binary and cannot be read as text: ${real}` }
  const text = raw.toString('utf8')
  const maxChars = Math.max(1000, Math.min(60000, Number(opts.maxChars) || MAX_COMPUTER_READ))
  const truncated = text.length > maxChars
  const content = truncated ? text.slice(0, maxChars) : text
  return {
    ok: true,
    path: real,
    root: cover.root,
    rel: cover.rel,
    content,
    chars: content.length,
    totalChars: text.length,
    truncated,
  }
}

/** Validate that one file may be removed: inside an approved folder with delete permission. */
function resolveGrantedDelete(grants, rawPath, opts = {}) {
  const abs = expandComputerPath(rawPath, opts.home || os.homedir())
  if (!abs) return { ok: false, error: 'Give a valid file path inside an approved folder.' }
  if (isSensitiveComputerFile(abs, true)) {
    return { ok: false, error: 'That file may hold passwords, keys, login data or app settings, so AiCoded will not delete it.' }
  }
  let lst
  try {
    lst = fs.lstatSync(abs)
  } catch {
    return { ok: false, error: `File not found: ${abs}` }
  }
  if (lst.isSymbolicLink()) return { ok: false, error: 'AiCoded will not delete a symbolic link.' }
  if (lst.isDirectory()) return { ok: false, error: `Only files can be removed, not folders: ${abs}` }
  if (!lst.isFile()) return { ok: false, error: `Not a regular file: ${abs}` }
  let real = ''
  try {
    real = fs.realpathSync(abs)
  } catch {
    return { ok: false, error: `File not found: ${abs}` }
  }
  const anyCover = findGrantForPath(grants, real, false)
  if (!anyCover) {
    return {
      ok: false,
      needAccess: true,
      path: real,
      error: `No permission to remove ${real}. Ask the user for access to its folder first with requestFileAccess and delete: true.`,
    }
  }
  if (anyCover.grant.delete !== true) {
    return {
      ok: false,
      needDeletePermission: true,
      path: real,
      error: `You can view ${anyCover.root} but you do not have permission to delete files there. Ask the user with requestFileAccess and delete: true.`,
    }
  }
  return { ok: true, path: real, root: anyCover.root, rel: anyCover.rel }
}

/** Delete one approved file. The desktop app uses the Trash first; this is the fallback. */
function deleteGrantedComputerFile(grants, rawPath, opts = {}) {
  const allowed = resolveGrantedDelete(grants, rawPath, opts)
  if (!allowed.ok) return allowed
  try {
    fs.unlinkSync(allowed.path)
  } catch (err) {
    return { ok: false, error: `Could not delete ${allowed.path}: ${err && err.message ? err.message : 'unknown error'}` }
  }
  return { ok: true, path: allowed.path, root: allowed.root }
}

/* ───────────────────────── JetBrains plugin bundle ───────────────────────── */

const JETBRAINS_PLUGIN_FOLDER = 'aicoded-companion-plugin'
const JETBRAINS_IDE_RE = /^(IntelliJIdea|IdeaIC|IdeaIU|WebStorm|PyCharmCE|PyCharmPC|PyCharm|PhpStorm|RubyMine|GoLand|CLion|Rider|DataGrip|DataSpell|RustRover|Aqua|Fleet|Writerside|AndroidStudio)/i
const JETBRAINS_PRODUCT_NAMES = {
  intellijidea: 'IntelliJ IDEA',
  ideaiu: 'IntelliJ IDEA Ultimate',
  ideaic: 'IntelliJ IDEA Community',
  webstorm: 'WebStorm',
  pycharm: 'PyCharm',
  pycharmce: 'PyCharm Community',
  pycharmpc: 'PyCharm Professional',
  phpstorm: 'PhpStorm',
  rubymine: 'RubyMine',
  goland: 'GoLand',
  clion: 'CLion',
  rider: 'Rider',
  datagrip: 'DataGrip',
  dataspell: 'DataSpell',
  rustrover: 'RustRover',
  aqua: 'Aqua',
  fleet: 'Fleet',
  writerside: 'Writerside',
  androidstudio: 'Android Studio',
}

function jetbrainsDisplayName(folder) {
  const name = String(folder || '')
  const match = name.match(JETBRAINS_IDE_RE)
  if (!match) return name
  const key = match[1].toLowerCase()
  const version = name.slice(match[1].length).trim()
  const label = JETBRAINS_PRODUCT_NAMES[key] || match[1]
  return version ? `${label} ${version}` : label
}

/** Standard JetBrains IDE settings folders for each platform. */
function jetbrainsConfigRoots(home, platform = process.platform, env = process.env) {
  const h = String(home || '')
  const roots = []
  if (platform === 'darwin') {
    roots.push(path.join(h, 'Library', 'Application Support', 'JetBrains'))
  } else if (platform === 'win32') {
    if (env && env.APPDATA) roots.push(path.join(String(env.APPDATA), 'JetBrains'))
    if (env && env.LOCALAPPDATA) roots.push(path.join(String(env.LOCALAPPDATA), 'JetBrains'))
  } else {
    roots.push(path.join(h, '.config', 'JetBrains'), path.join(h, '.local', 'share', 'JetBrains'))
  }
  return Array.from(new Set(roots.filter(Boolean)))
}

/** Find installed JetBrains IDE settings folders and whether the plugin is there. */
function findJetBrainsIdes(home, platform = process.platform, env = process.env, fsImpl = fs) {
  const out = []
  const seen = new Set()
  for (const root of jetbrainsConfigRoots(home, platform, env)) {
    let entries = []
    try {
      entries = fsImpl.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry || !entry.isDirectory()) continue
      const folder = entry.name
      if (folder === 'Toolbox' || folder.startsWith('.')) continue
      const configDir = path.join(root, folder)
      const pluginsDir = path.join(configDir, 'plugins')
      let hasPlugins = false
      try {
        hasPlugins = fsImpl.statSync(pluginsDir).isDirectory()
      } catch {
        hasPlugins = false
      }
      if (!JETBRAINS_IDE_RE.test(folder) && !hasPlugins) continue
      const key = configDir.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const pluginDir = path.join(pluginsDir, JETBRAINS_PLUGIN_FOLDER)
      let installed = false
      try {
        installed = fsImpl.existsSync(path.join(pluginDir, 'lib'))
      } catch {
        installed = false
      }
      out.push({ name: jetbrainsDisplayName(folder), folder, configDir, pluginsDir, pluginDir, installed })
    }
  }
  return out
}

/** Copy the bundled extracted plugin folder into each detected IDE's plugins folder. */
function installJetBrainsPlugin(sourceDir, ides, fsImpl = fs) {
  const src = String(sourceDir || '')
  let sourceOk = false
  try {
    sourceOk = Boolean(src && fsImpl.statSync(path.join(src, 'lib')).isDirectory())
  } catch {
    sourceOk = false
  }
  if (!sourceOk) return { ok: false, error: 'The bundled JetBrains plugin files were not found in this build.', installed: [] }
  const targets = Array.isArray(ides) ? ides : []
  if (targets.length === 0) return { ok: false, error: 'No JetBrains IDE settings were found yet.', installed: [] }
  const results = []
  for (const ide of targets) {
    const pluginsDir = ide && ide.pluginsDir ? ide.pluginsDir : ''
    const pluginDir = ide && ide.pluginDir ? ide.pluginDir : pluginsDir ? path.join(pluginsDir, JETBRAINS_PLUGIN_FOLDER) : ''
    if (!pluginsDir || !pluginDir) continue
    try {
      fsImpl.mkdirSync(pluginsDir, { recursive: true })
      fsImpl.rmSync(pluginDir, { recursive: true, force: true })
      fsImpl.cpSync(src, pluginDir, { recursive: true, force: true })
      results.push({ name: ide.name || path.basename(pluginDir), configDir: ide.configDir || '', pluginDir, ok: true })
    } catch (err) {
      results.push({
        name: ide.name || path.basename(pluginDir),
        configDir: ide.configDir || '',
        pluginDir,
        ok: false,
        error: err && err.message ? err.message : 'Could not copy the plugin.',
      })
    }
  }
  const okCount = results.filter((item) => item.ok).length
  if (okCount === 0) {
    return { ok: false, error: 'The plugin could not be installed in any JetBrains IDE.', installed: results }
  }
  return { ok: true, installed: results }
}

module.exports = {
  MAX_COMMAND,
  MAX_LOCAL_FILE_READ,
  MAX_LOCAL_FILE_WRITE,
  MAX_COMPUTER_FIND,
  MAX_COMPUTER_READ,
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
  MAX_UNDO_EDITS,
  snapshotProjectFile,
  applyProjectWriteWithUndo,
  applyProjectReplaceWithUndo,
  undoLastProjectEdit,
  cleanFileGrants,
  fileGrantSummary,
  expandComputerPath,
  isSensitiveComputerFile,
  findGrantForPath,
  findComputerFiles,
  formatComputerFiles,
  readGrantedComputerFile,
  resolveGrantedDelete,
  deleteGrantedComputerFile,
  JETBRAINS_PLUGIN_FOLDER,
  jetbrainsDisplayName,
  jetbrainsConfigRoots,
  findJetBrainsIdes,
  installJetBrainsPlugin,
}
