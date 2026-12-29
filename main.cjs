'use strict'

const { app, BrowserWindow, Menu, desktopCapturer, dialog, ipcMain, screen, session, shell } = require('electron')
const { execFile, spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  cleanCommand,
  cleanBrowserAction,
  listProjectFiles,
  formatLocalListing,
  readProjectFile,
  applyProjectWriteWithUndo,
  applyProjectReplaceWithUndo,
  undoLastProjectEdit,
  cleanFileGrants,
  fileGrantSummary,
  expandComputerPath,
  findComputerFiles,
  formatComputerFiles,
  readGrantedComputerFile,
  resolveGrantedDelete,
  findJetBrainsIdes,
  installJetBrainsPlugin,
} = require('./core.cjs')
const { createBrowserController } = require('./browser.cjs')

const APP_NAME = 'AiCoded'
const APP_URL = 'https://aicoded.co.uk/'
const APP_ID = 'uk.co.aicoded.desktop'
const JETBRAINS_PLUGIN_VERSION = '0.1.0'
const JETBRAINS_ZIP_NAME = `aicoded-companion-plugin-${JETBRAINS_PLUGIN_VERSION}.zip`
const isMac = process.platform === 'darwin'

// Permissions the website may ask for. Everything else is denied.
const ALLOWED_PERMISSIONS = new Set([
  'media', // microphone for voice dictation
  'clipboard-read',
  'clipboard-sanitized-write',
  'notifications',
  'fullscreen',
  'pointerLock',
])

app.setName(APP_NAME)
if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

/** True for https URLs on aicoded.co.uk and its subdomains. */
function isAppUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    return url.hostname === 'aicoded.co.uk' || url.hostname.endsWith('.aicoded.co.uk')
  } catch {
    return false
  }
}

/** True only for the main AiCoded site, never for applet subdomains. */
function isComputerOrigin(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    return url.hostname === 'aicoded.co.uk' || url.hostname === 'www.aicoded.co.uk'
  } catch {
    return false
  }
}

/** Open a link in the user's normal browser. */
function openExternal(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') {
      shell.openExternal(raw)
    }
  } catch {
    // Ignore links that are not valid URLs.
  }
}

// ---------------------------------------------------------------------------
// Desktop access: one persistent permission, plus computer input helpers
// ---------------------------------------------------------------------------
//
// The page calls window.aicodedDesktop.* (see preload.cjs and
// docs/computer-use.md). Agent mode asks for computer access once in a native
// dialog. The answer is saved in permissions.json in the app's userData
// folder until the person removes access under Desktop access in the sidebar.
// With access on, the agent can use the AiCoded Browser window, run terminal
// commands in the project folder, and read or edit files in that folder. The
// computer input bridge never returns raw screen pixels, and openUrl accepts
// http(s) only.

const COMPUTER_ACTIONS = new Set(['screenshot', 'click', 'type', 'key', 'scroll', 'open_app', 'open_url'])
const TERMINAL_TIMEOUT_MS = 5 * 60 * 1000
const MAX_TERMINAL_HISTORY = 30
const MAX_TERMINAL_OUTPUT = 24_000
let terminal = null
// The folder chosen in Desktop access for local file tools. It is separate
// from the terminal working folder, so a `cd` in a command never moves the
// file-tool boundary. File tools stay off until the person explicitly picks
// a project folder.
let projectRoot = null
// Accepted project file edits on this folder, newest last. Cleared when the
// folder changes, access is removed or the app restarts.
let projectUndoStack = []
let computerAccess = { granted: false, grantedAt: null, folders: [] }
let accessDeniedThisRun = false
let browser = null
let mainWindow = null
let quitting = false
const mainWindows = new Set()
const activeChildren = new Set()

function accessFile() {
  return path.join(app.getPath('userData'), 'permissions.json')
}

function loadAccess() {
  computerAccess = { granted: false, grantedAt: null, folders: [] }
  try {
    const saved = JSON.parse(fs.readFileSync(accessFile(), 'utf8'))
    if (saved && saved.granted === true) {
      computerAccess.granted = true
      computerAccess.grantedAt = Number(saved.grantedAt) || Date.now()
    }
    if (saved) computerAccess.folders = cleanFileGrants(saved.folders)
  } catch {
    // No permission file yet, or it cannot be read: access starts off.
  }
}

function saveAccess() {
  try {
    if (computerAccess.granted || computerAccess.folders.length > 0) {
      fs.mkdirSync(path.dirname(accessFile()), { recursive: true })
      fs.writeFileSync(
        accessFile(),
        JSON.stringify(
          {
            granted: computerAccess.granted,
            grantedAt: computerAccess.grantedAt,
            folders: computerAccess.folders,
          },
          null,
          2,
        ),
      )
    } else {
      try {
        fs.unlinkSync(accessFile())
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err
      }
    }
  } catch {
    // Saving is best effort; the in-memory grant still works until quit.
  }
}

function accessState() {
  return {
    ok: true,
    granted: computerAccess.granted,
    grantedAt: computerAccess.grantedAt || null,
    denied: !computerAccess.granted && accessDeniedThisRun,
    folders: computerAccess.folders.map((g) => ({ path: g.path, read: true, delete: Boolean(g.delete), grantedAt: g.grantedAt })),
  }
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function defaultShell() {
  const wanted = String(process.env.AICODED_SHELL || '').trim()
  if (wanted) return wanted
  if (process.platform === 'win32') return process.env.ComSpec || 'cmd.exe'
  if (process.platform === 'darwin') return process.env.SHELL || '/bin/zsh'
  return process.env.SHELL || '/bin/bash'
}

function terminalFile() {
  return path.join(app.getPath('userData'), 'terminal.json')
}

function loadTerminal() {
  const home = os.homedir()
  projectRoot = null
  projectUndoStack = []
  const state = { cwd: home, home, shell: defaultShell(), timeoutMs: TERMINAL_TIMEOUT_MS, history: [] }
  try {
    const saved = JSON.parse(fs.readFileSync(terminalFile(), 'utf8'))
    if (saved && typeof saved.cwd === 'string' && isDir(saved.cwd)) state.cwd = saved.cwd
    if (saved && typeof saved.shell === 'string' && saved.shell.trim()) state.shell = saved.shell.trim()
    if (saved && typeof saved.projectRoot === 'string' && isDir(saved.projectRoot)) projectRoot = saved.projectRoot
  } catch {
    // First run or unreadable file: use the home folder and the default shell.
  }
  return state
}

function saveTerminal() {
  try {
    fs.mkdirSync(path.dirname(terminalFile()), { recursive: true })
    fs.writeFileSync(terminalFile(), JSON.stringify({ cwd: terminal.cwd, shell: terminal.shell, projectRoot }, null, 2))
  } catch {
    // Saving settings is best effort; commands still work.
  }
}

function terminalState() {
  return {
    ok: true,
    cwd: terminal.cwd,
    projectRoot: projectRoot || '',
    home: terminal.home,
    shell: terminal.shell,
    platform: process.platform,
    timeoutMs: terminal.timeoutMs,
    history: terminal.history.slice(-15),
    ...accessStateFields(),
  }
}

function accessStateFields() {
  const state = accessState()
  return { granted: state.granted, grantedAt: state.grantedAt, denied: state.denied }
}

function changeDir(raw) {
  let target = String(raw || '').trim().replace(/^["']|["']$/g, '')
  if (!target || target === '~') target = terminal.home
  else if (target.startsWith('~/') || target.startsWith('~\\')) target = path.join(terminal.home, target.slice(2))
  const next = path.resolve(terminal.cwd, target)
  if (!isDir(next)) return { ok: false, output: `Folder not found: ${next}` }
  terminal.cwd = next
  saveTerminal()
  return { ok: true, output: `Now in ${next}`, cwd: next }
}

function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch {
      // Fall back to child.kill below.
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // The process may already be gone.
  }
  if (process.platform !== 'win32') {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore.
      }
    }, 1500)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

function revokeAccess() {
  computerAccess = { granted: false, grantedAt: null, folders: [] }
  accessDeniedThisRun = false
  projectUndoStack = []
  saveAccess()
  for (const child of activeChildren) killProcessTree(child)
  activeChildren.clear()
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

/** Only the top frame of the AiCoded site itself may use the bridge. */
function trustedEvent(event) {
  const frame = event.senderFrame
  const senderUrl = (frame && frame.url) || ''
  if (!frame || frame.parent !== null || !isComputerOrigin(senderUrl)) {
    return { ok: false, output: 'Computer use is only available in the AiCoded app.' }
  }
  return null
}

function requireAccess(event) {
  const no = trustedEvent(event)
  if (no) return no
  if (!computerAccess.granted) {
    return { ok: false, output: 'Computer access is off. Open Desktop access in the sidebar to allow it.' }
  }
  return null
}

function clipText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** Clean and validate one bridge request. Returns { error } when it is not safe. */
function cleanComputerRequest(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Invalid computer action.' }
  const action = String(raw.action || '')
  if (!COMPUTER_ACTIONS.has(action)) return { error: 'Unknown computer action.' }
  if (action === 'screenshot') return { action }
  if (action === 'click') {
    return {
      action,
      x: clampNumber(raw.x, 0, 20000),
      y: clampNumber(raw.y, 0, 20000),
      button: raw.button === 'right' ? 'right' : 'left',
      double: Boolean(raw.double),
    }
  }
  if (action === 'type') {
    const text = typeof raw.text === 'string' ? raw.text.slice(0, 2000) : ''
    if (!text) return { error: 'There is no text to type.' }
    return { action, text }
  }
  if (action === 'key') {
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    if (!/^[A-Za-z0-9+_.-]{1,40}$/.test(key)) return { error: 'That key combination is not valid.' }
    return { action, key }
  }
  if (action === 'scroll') {
    return { action, dy: clampNumber(raw.dy, -100000, 100000), dx: clampNumber(raw.dx, -100000, 100000) }
  }
  if (action === 'open_app') {
    const name = typeof raw.app === 'string' ? raw.app.trim() : ''
    if (!/^[A-Za-z0-9._+-]{1,80}$/.test(name)) return { error: 'That app name is not valid.' }
    return { action, app: name }
  }
  // open_url
  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 500) : ''
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return { error: 'That link is not valid.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: 'Only http(s) links can be opened.' }
  return { action, url: parsed.toString() }
}

function describeComputerRequest(req) {
  switch (req.action) {
    case 'screenshot':
      return 'Take a screenshot of your computer'
    case 'click':
      return `${req.double ? 'Double click' : req.button === 'right' ? 'Right click' : 'Click'} at ${req.x}, ${req.y}`
    case 'type':
      return `Type "${clipText(req.text, 80)}"`
    case 'key':
      return `Press ${req.key}`
    case 'scroll':
      return `Scroll by ${req.dy}${req.dx ? `, ${req.dx}` : ''}`
    case 'open_app':
      return `Open ${req.app}`
    case 'open_url':
      return `Open ${clipText(req.url, 120)}`
    default:
      return 'Use your computer'
  }
}

/** Run a helper program without a shell. Never rejects. */
function runHelper(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: 20000, windowsHide: true, maxBuffer: 512 * 1024, ...options },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          error: error ? String(error.message || error) : '',
        })
      },
    )
  })
}

function helperResult(res, okText, failText) {
  if (res.ok) return { ok: true, output: okText || 'Done on your computer.' }
  const detail = clipText(res.stderr || res.error || '', 160)
  return { ok: false, output: detail ? `${failText}: ${detail}` : failText }
}

// -- Windows: PowerShell with mouse_event and SendKeys ----------------------

const WIN_MOUSE = [
  'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class AiMouse {',
  '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
  '[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);',
  '}\' -ErrorAction SilentlyContinue;',
].join(' ')

function winMouse(args) {
  return runHelper('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `${WIN_MOUSE} ${args}`,
  ])
}

/** Escape text for System.Windows.Forms.SendKeys.SendWait. */
function sendKeysText(text) {
  return text
    .replace(/[+^%~(){}[\]]/g, (ch) => `{${ch}}`)
    .replace(/\r\n|\n/g, '{ENTER}')
    .replace(/\t/g, '{TAB}')
}

function winKeyCombo(combo) {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return ''
  const names = {
    cmd: '^', command: '^', ctrl: '^', control: '^',
    alt: '%', option: '%', shift: '+', win: '^', super: '^', meta: '^',
  }
  const keys = {
    enter: '{ENTER}', return: '{ENTER}', esc: '{ESC}', escape: '{ESC}', tab: '{TAB}',
    space: ' ', backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}', insert: '{INSERT}',
    up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
    home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}',
  }
  let out = ''
  for (const part of parts) {
    const low = part.toLowerCase()
    if (names[low]) out += names[low]
    else if (keys[low]) out += keys[low]
    else if (/^f([1-9]|1[0-2])$/.test(low)) out += `{${low.toUpperCase()}}`
    else if (/^[a-z0-9]$/i.test(part)) out += part.toLowerCase()
    else return ''
  }
  return out.length > 1 ? out : ''
}

// -- macOS: AppleScript (System Events), plus CoreGraphics scroll ------------

const MAC_KEY_CODES = {
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 117, esc: 53, escape: 53,
  left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121,
}
const MAC_FKEYS = { f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111 }

const MAC_MODIFIERS = {
  cmd: 'command down', command: 'command down', ctrl: 'control down', control: 'control down',
  alt: 'option down', option: 'option down', shift: 'shift down', super: 'command down', meta: 'command down',
}

function macKeyScript(combo) {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const mods = []
  let key = ''
  for (const part of parts) {
    const low = part.toLowerCase()
    if (MAC_MODIFIERS[low]) mods.push(MAC_MODIFIERS[low])
    else if (MAC_KEY_CODES[low] !== undefined) key = String(MAC_KEY_CODES[low])
    else if (MAC_FKEYS[low] !== undefined) key = `key code ${MAC_FKEYS[low]}`
    else if (/^[a-z0-9]$/i.test(part)) key = `keystroke "${part.toLowerCase()}"`
    else return null
  }
  if (!key) return null
  const using = mods.length ? ` using {${mods.join(', ')}}` : ''
  if (key.startsWith('key code ')) {
    const code = key.slice(9)
    // AppleScript key code needs `key code N using {...}`; without modifiers it is a plain key code.
    return using ? `tell application "System Events" to key code ${code}${using}` : `tell application "System Events" to key code ${code}`
  }
  return `tell application "System Events" to ${key}${using}`
}

function macClick(req) {
  const script = `tell application "System Events" to click at {${req.x}, ${req.y}}`
  const args = ['-e', script]
  if (req.double) args.push('-e', script)
  return runHelper('osascript', args)
}

function macScroll(req) {
  // CoreGraphics scroll in pixels. Positive web dy means scroll down, so invert it.
  const dy = -req.dy
  const dx = -req.dx
  const script =
    'ObjC.import("CoreGraphics");' +
    `const e = $.CGEventCreateScrollWheelEvent(null, 0, 2, ${dy}, ${dx});` +
    '$.CGEventPost(0, e);'
  return runHelper('osascript', ['-l', 'JavaScript', '-e', script])
}

// -- Linux: xdotool ----------------------------------------------------------

function linuxKeyCombo(combo) {
  return combo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const low = p.toLowerCase()
      if (low === 'cmd' || low === 'command' || low === 'super' || low === 'meta') return 'super'
      if (low === 'ctrl' || low === 'control') return 'ctrl'
      if (low === 'alt' || low === 'option') return 'alt'
      return low === 'return' ? 'Return' : low
    })
    .join('+')
}

async function linuxScroll(req) {
  const clicks = Math.max(1, Math.min(40, Math.round(Math.abs(req.dy) / 100)))
  const button = req.dy >= 0 ? 5 : 4
  const hclicks = Math.max(0, Math.min(40, Math.round(Math.abs(req.dx) / 100)))
  const hbutton = req.dx >= 0 ? 7 : 6
  if (clicks > 0) {
    const res = await runHelper('xdotool', ['click', '--repeat', String(clicks), '--delay', '25', String(button)])
    if (!res.ok) return helperResult(res, '', 'Scrolling needs xdotool on Linux')
  }
  if (hclicks > 0) {
    const res = await runHelper('xdotool', ['click', '--repeat', String(hclicks), '--delay', '25', String(hbutton)])
    if (!res.ok) return helperResult(res, '', 'Scrolling needs xdotool on Linux')
  }
  return { ok: true, output: 'Scrolled on your computer.' }
}

async function performComputerAction(req) {
  if (req.action === 'open_url') {
    await shell.openExternal(req.url)
    return { ok: true, output: `Opened ${clipText(req.url, 120)} in your browser.` }
  }

  if (req.action === 'screenshot') {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
      const displays = screen.getAllDisplays()
      const names = sources.map((s, i) => s.name || `Screen ${i + 1}`).join(', ')
      const sizes = displays.map((d, i) => `Display ${i + 1}: ${d.size.width}x${d.size.height}`).join('; ')
      // Raw pixels are thrown away here and never cross the bridge.
      return {
        ok: true,
        output: `Screenshot taken on your computer. ${sources.length || displays.length} screen(s): ${names || 'screen'}. ${sizes}. Text recognition (OCR) is not available in this desktop build.`,
      }
    } catch (err) {
      return { ok: false, output: `The screenshot did not work. Allow Screen Recording for AiCoded in your system settings. (${clipText(err && err.message, 120)})` }
    }
  }

  if (process.platform === 'win32') {
    if (req.action === 'open_app') {
      const child = spawn('cmd.exe', ['/c', 'start', '', req.app], { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
      return { ok: true, output: `Asked Windows to open ${req.app}.` }
    }
    if (req.action === 'type') {
      const res = await runHelper(
        'powershell.exe',
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:AICODED_COMPUTER_TEXT)',
        ],
        { env: { ...process.env, AICODED_COMPUTER_TEXT: sendKeysText(req.text) } },
      )
      return helperResult(res, 'Typed the text on your computer.', 'Typing did not work')
    }
    if (req.action === 'key') {
      const keys = winKeyCombo(req.key)
      if (!keys) return { ok: false, output: 'That key combination is not supported on Windows.' }
      const res = await runHelper(
        'powershell.exe',
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:AICODED_COMPUTER_KEY)',
        ],
        { env: { ...process.env, AICODED_COMPUTER_KEY: keys } },
      )
      return helperResult(res, `Pressed ${req.key} on your computer.`, 'The key press did not work')
    }
    if (req.action === 'click') {
      const down = req.button === 'right' ? 8 : 2
      const up = req.button === 'right' ? 16 : 4
      const repeat = req.double ? 2 : 1
      const call = `[AiMouse]::SetCursorPos(${req.x}, ${req.y}) | Out-Null; `
      const clicks = Array.from({ length: repeat }, () => `[AiMouse]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero); [AiMouse]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 80;`).join(' ')
      const res = await winMouse(`${call}${clicks}`)
      return helperResult(res, `Clicked at ${req.x}, ${req.y} on your computer.`, 'The click did not work')
    }
    if (req.action === 'scroll') {
      const delta = clampNumber(-req.dy, -100000, 100000)
      const hdelta = clampNumber(-req.dx, -100000, 100000)
      const calls = []
      if (delta) calls.push(`[AiMouse]::mouse_event(0x0800, 0, 0, ${delta}, [UIntPtr]::Zero);`)
      if (hdelta) calls.push(`[AiMouse]::mouse_event(0x01000, 0, 0, ${hdelta}, [UIntPtr]::Zero);`)
      if (calls.length === 0) return { ok: true, output: 'Nothing to scroll.' }
      const res = await winMouse(calls.join(' '))
      return helperResult(res, 'Scrolled on your computer.', 'Scrolling did not work')
    }
  }

  if (process.platform === 'darwin') {
    if (req.action === 'open_app') {
      const res = await runHelper('open', ['-a', req.app])
      return helperResult(res, `Opened ${req.app}.`, `Could not open ${req.app}`)
    }
    if (req.action === 'type') {
      const res = await runHelper('osascript', [
        '-e', 'on run argv',
        '-e', 'tell application "System Events" to keystroke (item 1 of argv)',
        '-e', 'end run',
        req.text,
      ])
      return helperResult(res, 'Typed the text on your computer.', 'Typing did not work')
    }
    if (req.action === 'key') {
      const script = macKeyScript(req.key)
      if (!script) return { ok: false, output: 'That key combination is not supported on macOS.' }
      const res = await runHelper('osascript', ['-e', script])
      return helperResult(res, `Pressed ${req.key} on your computer.`, 'The key press did not work')
    }
    if (req.action === 'click') {
      if (req.button === 'right') return { ok: false, output: 'Right click is not supported on macOS in this build.' }
      const res = await macClick(req)
      return helperResult(res, `Clicked at ${req.x}, ${req.y} on your computer.`, 'The click did not work')
    }
    if (req.action === 'scroll') {
      const res = await macScroll(req)
      return helperResult(res, 'Scrolled on your computer.', 'Scrolling did not work')
    }
  }

  if (process.platform === 'linux') {
    if (req.action === 'open_app') {
      const launch = await runHelper('gtk-launch', [req.app])
      if (launch.ok) return { ok: true, output: `Opened ${req.app}.` }
      try {
        const child = spawn(req.app, [], { detached: true, stdio: 'ignore' })
        child.on('error', () => {})
        child.unref()
        return { ok: true, output: `Asked Linux to open ${req.app}.` }
      } catch {
        return { ok: false, output: `Could not open ${req.app}.` }
      }
    }
    if (req.action === 'type') {
      const res = await runHelper('xdotool', ['type', '--delay', '12', '--', req.text])
      return helperResult(res, 'Typed the text on your computer.', 'Typing needs xdotool on Linux')
    }
    if (req.action === 'key') {
      const res = await runHelper('xdotool', ['key', '--', linuxKeyCombo(req.key)])
      return helperResult(res, `Pressed ${req.key} on your computer.`, 'The key press needs xdotool on Linux')
    }
    if (req.action === 'click') {
      const button = req.button === 'right' ? '3' : '1'
      const args = ['mousemove', '--sync', String(req.x), String(req.y)]
      if (req.double) args.push('click', '--repeat', '2', '--delay', '80', button)
      else args.push('click', button)
      const res = await runHelper('xdotool', args)
      return helperResult(res, `Clicked at ${req.x}, ${req.y} on your computer.`, 'The click needs xdotool on Linux')
    }
    if (req.action === 'scroll') return linuxScroll(req)
  }

  return { ok: false, output: 'This computer action is not supported on this system.' }
}

/* ───────────────────────── JetBrains plugin (bundled) ───────────────────────── */

function jetbrainsResourceDir() {
  const packaged = path.join(process.resourcesPath || '', 'jetbrains')
  if (fs.existsSync(path.join(packaged, 'aicoded-companion-plugin', 'lib'))) return packaged
  const dev = path.join(__dirname, 'resources', 'jetbrains')
  if (fs.existsSync(path.join(dev, 'aicoded-companion-plugin', 'lib'))) return dev
  return ''
}

function jetbrainsPublicIdes(ides) {
  return (ides || []).map((ide) => ({
    name: ide.name,
    configDir: ide.configDir,
    pluginsDir: ide.pluginsDir,
    pluginDir: ide.pluginDir,
    installed: Boolean(ide.installed),
  }))
}

function jetbrainsInfo() {
  const dir = jetbrainsResourceDir()
  return {
    ok: true,
    version: JETBRAINS_PLUGIN_VERSION,
    bundled: Boolean(dir && fs.existsSync(path.join(dir, JETBRAINS_ZIP_NAME))),
    ides: jetbrainsPublicIdes(findJetBrainsIdes(os.homedir(), process.platform, process.env)),
  }
}

function installBundledJetBrains() {
  const dir = jetbrainsResourceDir()
  const source = dir ? path.join(dir, 'aicoded-companion-plugin') : ''
  if (!source || !fs.existsSync(path.join(source, 'lib'))) {
    return { ok: false, output: 'The bundled JetBrains plugin was not found in this build. Reinstall AiCoded Desktop 1.2.0 or newer.', ides: jetbrainsInfo().ides }
  }
  const ides = findJetBrainsIdes(os.homedir(), process.platform, process.env)
  if (ides.length === 0) {
    return {
      ok: false,
      output: 'No JetBrains IDE settings were found yet. Open your JetBrains IDE once, then press Refresh. You can also press Save plugin ZIP and install it from disk in Settings → Plugins.',
      ides: [],
    }
  }
  const result = installJetBrainsPlugin(source, ides)
  const installed = (result.installed || []).filter((item) => item.ok)
  const failed = (result.installed || []).filter((item) => !item.ok)
  if (!result.ok) {
    const why = failed.length > 0 ? failed.map((item) => item.name).join(', ') : ''
    return {
      ok: false,
      output: `${result.error || 'Could not install the plugin in a JetBrains IDE.'}${why ? ` Close ${why} and try again.` : ''}`,
      ides: jetbrainsInfo().ides,
    }
  }
  const failedNote = failed.length > 0 ? ` Could not install in ${failed.map((item) => item.name).join(', ')}: close the IDE and press Install again.` : ''
  return {
    ok: true,
    output: `Installed the AiCoded plugin in ${installed.map((item) => item.name).join(', ')}. Restart the IDE, then open the AiCoded tool window on the right.${failedNote}`,
    ides: jetbrainsInfo().ides,
  }
}

function saveBundledJetBrainsZip() {
  const dir = jetbrainsResourceDir()
  const source = dir ? path.join(dir, JETBRAINS_ZIP_NAME) : ''
  if (!source || !fs.existsSync(source)) {
    return { ok: false, output: 'The bundled JetBrains plugin ZIP was not found in this build. Reinstall AiCoded Desktop 1.2.0 or newer.' }
  }
  try {
    const downloads = app.getPath('downloads')
    fs.mkdirSync(downloads, { recursive: true })
    let dest = path.join(downloads, JETBRAINS_ZIP_NAME)
    if (fs.existsSync(dest)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      dest = path.join(downloads, `aicoded-companion-plugin-${JETBRAINS_PLUGIN_VERSION}-${stamp}.zip`)
    }
    fs.copyFileSync(source, dest)
    try {
      shell.showItemInFolder(dest)
    } catch {
      // The file is saved even if the folder window cannot open.
    }
    return { ok: true, path: dest, output: `Saved the plugin ZIP to ${dest}` }
  } catch (err) {
    return { ok: false, output: `Could not save the plugin ZIP: ${err && err.message ? err.message : 'unknown error'}` }
  }
}

function setupDesktopBridge() {
  ipcMain.handle('aicoded:jetbrains-info', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    return jetbrainsInfo()
  })

  ipcMain.handle('aicoded:jetbrains-install', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    return installBundledJetBrains()
  })

  ipcMain.handle('aicoded:jetbrains-save', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    return saveBundledJetBrainsZip()
  })

  ipcMain.handle('aicoded:access-state', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    return accessState()
  })

  ipcMain.handle('aicoded:access-request', async (event, opts) => {
    const no = trustedEvent(event)
    if (no) return no
    if (computerAccess.granted) return accessState()
    const force = Boolean(opts && opts.force)
    // Deny is remembered for this app run, so the agent asks only once unless
    // the person presses Allow access themselves in Desktop access.
    if (accessDeniedThisRun && !force) return accessState()
    const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null
    const choices = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      title: 'Allow AiCoded computer access?',
      message: 'Let AiCoded Agent use your browser tabs, terminal, project files and computer controls?',
      detail:
        'While computer access is on, Agent mode can open and search tabs in the AiCoded Browser window, run terminal commands in your project folder, read or edit files in that folder, and control your computer: open apps and links, take text-only screenshot summaries, click, type, press keys and scroll. You will not be asked for each action. AiCoded asks once; access stays on until you remove it in the sidebar under Desktop access. Unsafe terminal commands stay blocked, project file tools stay inside the project folder you choose, and the agent is told never to type secrets. For files outside the project folder, such as Codex chats, the agent asks you separately for permission for that folder before it lists, reads or removes anything.',
      buttons: ['Allow access', 'Not now'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    if (choices.response === 0) {
      computerAccess.granted = true
      computerAccess.grantedAt = Date.now()
      accessDeniedThisRun = false
      saveAccess()
      return accessState()
    }
    accessDeniedThisRun = true
    return accessState()
  })

  ipcMain.handle('aicoded:access-revoke', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    revokeAccess()
    return accessState()
  })

  ipcMain.handle('aicoded:open-external', async (_event, raw) => {
    try {
      const url = new URL(String(raw || ''))
      if (url.protocol !== 'https:' || !/(^|\.)aicoded\.co\.uk$/i.test(url.hostname)) {
        return { ok: false, error: 'Only AiCoded web links can be opened.' }
      }
      await shell.openExternal(url.toString())
      return { ok: true }
    } catch {
      return { ok: false, error: 'That link could not be opened.' }
    }
  })

  ipcMain.handle('aicoded:computer', async (event, raw) => {
    const no = requireAccess(event)
    if (no) return no
    const req = cleanComputerRequest(raw)
    if (req.error) return { ok: false, output: req.error }
    try {
      return await performComputerAction(req)
    } catch (err) {
      return { ok: false, output: clipText(err && err.message ? err.message : 'The computer action failed.', 200) }
    }
  })

  ipcMain.handle('aicoded:run-command', async (event, payload) => {
    const no = requireAccess(event)
    if (no) return no
    const commandRaw = payload && typeof payload === 'object' ? payload.command : payload
    const runId = payload && typeof payload === 'object' && typeof payload.runId === 'string' ? payload.runId.slice(0, 80) : ''
    const cleaned = cleanCommand(commandRaw)
    if (!cleaned.ok) return { ok: false, output: cleaned.error }
    const clean = cleaned.command
    const cdMatch = clean.match(/^cd(?:\s+(.+))?$/i)
    if (cdMatch) return changeDir(cdMatch[1] || '')

    const sender = event.sender
    return await new Promise((resolve) => {
      let settled = false
      let out = ''
      let outTruncated = false
      let timedOut = false
      let timer = null
      let child = null

      const finish = (result) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (child) activeChildren.delete(child)
        terminal.history.push({ command: clean, ok: result.ok, cwd: terminal.cwd, at: Date.now() })
        if (terminal.history.length > MAX_TERMINAL_HISTORY) terminal.history = terminal.history.slice(-MAX_TERMINAL_HISTORY)
        resolve(result)
      }

      const sendChunk = (raw) => {
        const chunk = stripAnsi(raw)
        if (!chunk) return
        if (out.length < MAX_TERMINAL_OUTPUT) {
          const room = MAX_TERMINAL_OUTPUT - out.length
          out += chunk.slice(0, room)
          if (chunk.length > room) outTruncated = true
          if (runId && sender && !sender.isDestroyed()) {
            try {
              sender.send('aicoded:terminal-output', { runId, chunk: chunk.slice(0, 4000) })
            } catch {
              // The page may have closed.
            }
          }
        } else {
          outTruncated = true
        }
      }

      try {
        child = spawn(clean, {
          cwd: terminal.cwd,
          shell: terminal.shell || true,
          windowsHide: true,
          env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        resolve({ ok: false, output: `Could not start the command: ${err && err.message ? err.message : 'unknown error'}` })
        return
      }

      activeChildren.add(child)
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, terminal.timeoutMs)
      if (child.stdout) child.stdout.on('data', (data) => sendChunk(data.toString()))
      if (child.stderr) child.stderr.on('data', (data) => sendChunk(data.toString()))
      child.on('error', (err) => {
        finish({ ok: false, output: `Could not start the command: ${err && err.message ? err.message : 'unknown error'}` })
      })
      child.on('close', (code, signal) => {
        let text = out.trim()
        if (outTruncated) text = `${text}${text ? '\n' : ''}… (output shortened)`
        const ok = !timedOut && code === 0
        const why = timedOut
          ? `Stopped: the command took longer than ${Math.round(terminal.timeoutMs / 1000)} seconds.`
          : ok
            ? ''
            : `Exit code ${code ?? signal ?? 1}.`
        finish({
          ok,
          output: `${text}${text && why ? '\n' : ''}${why}` || (ok ? '(no output)' : why || 'The command failed.'),
          code: code ?? (ok ? 0 : 1),
          cwd: terminal.cwd,
          ...(timedOut ? { timedOut: true } : {}),
        })
      })
    })
  })

  ipcMain.handle('aicoded:terminal-state', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    return terminalState()
  })

  ipcMain.handle('aicoded:pick-folder', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const picked = await dialog.showOpenDialog(win, {
      title: 'Choose a project folder for Agent mode',
      defaultPath: terminal.cwd,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { ok: false, canceled: true }
    if (!isDir(picked.filePaths[0])) return { ok: false, output: 'That path is not a folder.' }
    projectRoot = picked.filePaths[0]
    projectUndoStack = []
    terminal.cwd = projectRoot
    saveTerminal()
    return terminalState()
  })

  ipcMain.handle('aicoded:set-folder', async (event, folder) => {
    const no = trustedEvent(event)
    if (no) return no
    if (typeof folder !== 'string' || !folder.trim()) return { ok: false, output: 'Add a folder path first.' }
    const next = path.resolve(folder.trim())
    if (!isDir(next)) return { ok: false, output: `Folder not found: ${next}` }
    projectRoot = next
    projectUndoStack = []
    terminal.cwd = next
    saveTerminal()
    return terminalState()
  })

  ipcMain.handle('aicoded:reset-folder', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    projectRoot = terminal.home
    projectUndoStack = []
    terminal.cwd = terminal.home
    saveTerminal()
    return terminalState()
  })

  ipcMain.handle('aicoded:clear-history', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    terminal.history = []
    return terminalState()
  })

  ipcMain.handle('aicoded:cancel-commands', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    for (const child of activeChildren) killProcessTree(child)
    activeChildren.clear()
    return { ok: true }
  })

  ipcMain.handle('aicoded:browser-cancel', async (event) => {
    const no = trustedEvent(event)
    if (no) return no
    if (browser) browser.cancelPending()
    return { ok: true }
  })

  function noProjectFolder() {
    return { ok: false, output: 'Choose a project folder under Desktop access first.' }
  }

  ipcMain.handle('aicoded:local-list', async (event, dir) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    const result = listProjectFiles(projectRoot, typeof dir === 'string' && dir.trim() ? dir : '.')
    return result.ok ? { ok: true, output: formatLocalListing(result) } : { ok: false, output: result.error }
  })

  ipcMain.handle('aicoded:local-read', async (event, rawPath) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    const result = readProjectFile(projectRoot, rawPath)
    if (!result.ok) return { ok: false, output: result.error }
    const count = result.truncated
      ? `showing first ${result.chars} of ${result.totalChars} characters`
      : `${result.totalChars} characters`
    return { ok: true, output: `File "${result.path}" (${count}):\n${result.content}` }
  })

  ipcMain.handle('aicoded:local-write', async (event, payload) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    const p = payload && typeof payload === 'object' ? payload : {}
    if (typeof p.path !== 'string' || !p.path.trim()) return { ok: false, output: 'Add a file path for this edit.' }
    if (typeof p.content !== 'string') return { ok: false, output: 'The file content must be text.' }
    const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null
    const choice = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      title: 'Apply this file edit?',
      message: `Write "${clipText(p.path.trim(), 120)}" in your project folder?`,
      detail: `The agent wants to create or replace this file on your computer.\n\nPreview:\n${clipText(p.content, 300) || '(empty file)'}\n\nChoose Reject to leave the file unchanged. You can also undo an accepted edit in Desktop access.`,
      buttons: ['Apply edit', 'Reject'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    if (choice.response !== 0) {
      return { ok: false, rejected: true, output: 'The person rejected this edit. The file was not changed. Do not try the same edit again unless they ask.' }
    }
    const result = applyProjectWriteWithUndo(projectRoot, projectUndoStack, p.path, p.content)
    if (!result.ok) return { ok: false, output: result.error }
    return {
      ok: true,
      output: `${result.created ? 'Created' : 'Updated'} "${result.path}" (${result.chars} characters). You can undo this edit under Desktop access.`,
      path: result.path,
      canUndo: true,
      undoCount: result.undoCount,
    }
  })

  ipcMain.handle('aicoded:local-replace', async (event, payload) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    const p = payload && typeof payload === 'object' ? payload : {}
    if (typeof p.path !== 'string' || !p.path.trim()) return { ok: false, output: 'Add a file path for this edit.' }
    if (typeof p.old !== 'string' || !p.old) return { ok: false, output: 'The text to find must not be empty.' }
    if (typeof p.new !== 'string') return { ok: false, output: 'The replacement text must be text.' }
    const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null
    const choice = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      title: 'Apply this file edit?',
      message: `Edit "${clipText(p.path.trim(), 120)}" in your project folder?`,
      detail: `The agent wants to replace text in this file on your computer.\n\nFind:\n${clipText(p.old, 220)}\n\nReplace with:\n${clipText(p.new, 220) || '(nothing)'}\n\nChoose Reject to leave the file unchanged. You can also undo an accepted edit in Desktop access.`,
      buttons: ['Apply edit', 'Reject'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    if (choice.response !== 0) {
      return { ok: false, rejected: true, output: 'The person rejected this edit. The file was not changed. Do not try the same edit again unless they ask.' }
    }
    const result = applyProjectReplaceWithUndo(projectRoot, projectUndoStack, p.path, p.old, p.new, { replaceAll: Boolean(p.replaceAll) })
    if (!result.ok) return { ok: false, output: result.error }
    return {
      ok: true,
      output: `Updated "${result.path}" (${result.replaced} ${result.replaced === 1 ? 'replacement' : 'replacements'}, ${result.chars} characters). You can undo this edit under Desktop access.`,
      path: result.path,
      canUndo: true,
      undoCount: result.undoCount,
    }
  })

  function undoState() {
    const last = projectUndoStack.length > 0 ? projectUndoStack[projectUndoStack.length - 1] : null
    return {
      ok: true,
      canUndo: Boolean(last),
      count: projectUndoStack.length,
      ...(last ? { path: last.path, kind: last.kind } : {}),
      output: last
        ? `Last accepted edit: ${last.kind === 'write' ? 'write' : 'text replace'} in "${last.path}".`
        : 'No accepted file edits to undo.',
    }
  }

  ipcMain.handle('aicoded:local-undo-state', async (event) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    return undoState()
  })

  ipcMain.handle('aicoded:local-undo', async (event) => {
    const no = requireAccess(event)
    if (no) return no
    if (!projectRoot) return noProjectFolder()
    const result = undoLastProjectEdit(projectRoot, projectUndoStack)
    if (!result.ok) return { ok: false, output: result.error }
    return { ...result, ...undoState(), ok: true, output: result.output }
  })

  ipcMain.handle('aicoded:browser', async (event, raw) => {
    const no = requireAccess(event)
    if (no) return no
    if (!browser) return { ok: false, output: 'The AiCoded Browser is not ready yet.' }
    const cleaned = cleanBrowserAction(raw)
    if (!cleaned) return { ok: false, output: 'That browser action is not valid.' }
    return browser.handleAction(cleaned)
  })

  // -- Computer files outside the project folder: the agent must ask first. --
  ipcMain.handle('aicoded:files-access-request', async (event, payload) => {
    const no = trustedEvent(event)
    if (no) return no
    const p = payload && typeof payload === 'object' ? payload : {}
    const abs = expandComputerPath(p.path, os.homedir())
    if (!abs) return { ok: false, output: 'Give a valid folder path to ask for.' }
    let real = ''
    try {
      real = fs.realpathSync(abs)
      if (!fs.statSync(real).isDirectory()) {
        return { ok: false, output: `That path is a file, not a folder: ${real}` }
      }
    } catch {
      return { ok: false, output: `Folder not found: ${abs}` }
    }
    if (real === path.parse(real).root) {
      return { ok: false, output: 'The whole disk cannot be approved. Pick a folder instead.' }
    }
    const needDelete = p.delete === true
    const existing = computerAccess.folders.find((g) => pathKeyOf(g.path) === pathKeyOf(real))
    if (existing && (!needDelete || existing.delete === true)) {
      return {
        ok: true,
        granted: true,
        path: real,
        read: true,
        delete: Boolean(existing.delete),
        output: `You already allowed access to ${real} (${existing.delete ? 'view and delete' : 'view only'}).`,
      }
    }
    const reason = typeof p.reason === 'string' ? p.reason.replace(/\s+/g, ' ').trim().slice(0, 240) : ''
    const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null
    const choices = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      title: needDelete ? 'Allow AiCoded to view and delete files?' : 'Allow AiCoded to view files?',
      message: needDelete
        ? `Let AiCoded view and delete files in "${real}"?`
        : `Let AiCoded view files in "${real}"?`,
      detail: [
        reason ? `Reason from the chat: ${reason}` : '',
        needDelete
          ? 'AiCoded can list, search and read files in this folder. It can move files you ask it to remove to the Trash. It cannot use this access outside this folder. It will not open or delete password, key, login or app settings files.'
          : 'AiCoded can list, search and read files in this folder. It cannot change or delete files. It cannot use this access outside this folder. It will not open password, key or login files.',
        'Access stays on until you remove it under Desktop access in the sidebar.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      buttons: needDelete ? ['Allow view and delete', 'Not now'] : ['Allow viewing', 'Not now'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    if (choices.response === 0) {
      const grant = {
        path: real,
        read: true,
        delete: needDelete || existing?.delete === true,
        grantedAt: Date.now(),
      }
      if (existing) Object.assign(existing, grant)
      else computerAccess.folders.push(grant)
      saveAccess()
      return {
        ok: true,
        granted: true,
        path: real,
        read: true,
        delete: Boolean(grant.delete),
        output: `Allowed: AiCoded can now ${grant.delete ? 'view and delete' : 'view'} files in ${real}.`,
      }
    }
    return {
      ok: true,
      granted: false,
      denied: true,
      path: real,
      output: `You chose Not now. AiCoded does not have permission to view ${real}.`,
    }
  })

  ipcMain.handle('aicoded:files-find', async (event, payload) => {
    const no = trustedEvent(event)
    if (no) return no
    const p = payload && typeof payload === 'object' ? payload : {}
    const rawPath = typeof p.path === 'string' ? p.path : ''
    if (!rawPath.trim()) {
      return {
        ok: false,
        output: `${fileGrantSummary(computerAccess.folders)}\nGive a folder path to search. If it is not approved yet, ask the user with requestFileAccess first.`,
      }
    }
    const res = findComputerFiles(computerAccess.folders, rawPath, {
      pattern: typeof p.pattern === 'string' ? p.pattern : '',
      maxFiles: p.max,
    })
    if (!res.ok) {
      return { ok: false, needAccess: Boolean(res.needAccess), path: res.path, output: res.error }
    }
    return {
      ok: true,
      output: formatComputerFiles(res),
      files: res.files.map((f) => f.path),
      truncated: res.truncated,
      root: res.root,
    }
  })

  ipcMain.handle('aicoded:files-read', async (event, payload) => {
    const no = trustedEvent(event)
    if (no) return no
    const p = payload && typeof payload === 'object' ? payload : {}
    const rawPath = typeof p.path === 'string' ? p.path : ''
    const res = readGrantedComputerFile(computerAccess.folders, rawPath)
    if (!res.ok) {
      return { ok: false, needAccess: Boolean(res.needAccess), path: res.path, output: res.error }
    }
    const count = res.truncated ? `showing first ${res.chars} of ${res.totalChars} characters` : `${res.totalChars} characters`
    return { ok: true, path: res.path, output: `File "${res.path}" (${count}):\n${res.content}` }
  })

  ipcMain.handle('aicoded:files-delete', async (event, payload) => {
    const no = trustedEvent(event)
    if (no) return no
    const p = payload && typeof payload === 'object' ? payload : {}
    const paths = Array.isArray(p.paths)
      ? p.paths.filter((x) => typeof x === 'string' && x.trim()).slice(0, 100)
      : []
    if (paths.length === 0) return { ok: false, output: 'No file paths were given.', deleted: [], failed: [] }
    const deleted = []
    const failed = []
    for (const rawPath of paths) {
      const allowed = resolveGrantedDelete(computerAccess.folders, rawPath)
      if (!allowed.ok) {
        failed.push({ path: rawPath, error: allowed.error })
        continue
      }
      try {
        try {
          await shell.trashItem(allowed.path)
        } catch {
          fs.unlinkSync(allowed.path)
        }
        deleted.push(allowed.path)
      } catch (err) {
        failed.push({ path: allowed.path, error: err && err.message ? err.message : 'Could not delete this file.' })
      }
    }
    const lines = []
    if (deleted.length > 0) lines.push(`Moved ${deleted.length} ${deleted.length === 1 ? 'file' : 'files'} to the Trash.`)
    if (failed.length > 0) {
      lines.push(`${failed.length} ${failed.length === 1 ? 'file was' : 'files were'} not removed:`)
      for (const item of failed.slice(0, 8)) lines.push(`- ${item.path}: ${clipText(item.error, 180)}`)
      if (failed.length > 8) lines.push(`- … and ${failed.length - 8} more`)
    }
    return {
      ok: deleted.length > 0 && failed.length === 0,
      output: lines.join('\n') || 'No files were removed.',
      deleted,
      failed,
    }
  })
}

function pathKeyOf(value) {
  const text = String(value || '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

// ---------------------------------------------------------------------------
// Window size and position
// ---------------------------------------------------------------------------

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json')

function readWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (!state || !Number.isFinite(state.width) || !Number.isFinite(state.height)) return null
    if (!Number.isFinite(state.x) || !Number.isFinite(state.y)) return null
    return state
  } catch {
    return null
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const bounds = win.getNormalBounds()
    const state = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized: win.isMaximized(),
    }
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify(state))
  } catch {
    // Saving the window state is optional.
  }
}

function restoreWindowState() {
  const fallback = { width: 1280, height: 840, maximized: false }
  const saved = readWindowState()
  if (!saved) return fallback

  // Only reuse the saved position if a good part of the window is on a screen.
  const onScreen = screen.getAllDisplays().some(({ workArea }) => {
    const overlapX = Math.max(
      0,
      Math.min(saved.x + saved.width, workArea.x + workArea.width) - Math.max(saved.x, workArea.x),
    )
    const overlapY = Math.max(
      0,
      Math.min(saved.y + saved.height, workArea.y + workArea.height) - Math.max(saved.y, workArea.y),
    )
    return overlapX >= 120 && overlapY >= 80
  })
  if (!onScreen) return fallback

  return {
    x: saved.x,
    y: saved.y,
    width: Math.max(saved.width, 900),
    height: Math.max(saved.height, 600),
    maximized: Boolean(saved.maximized),
  }
}

// ---------------------------------------------------------------------------
// Navigation and link rules (applied to every window)
// ---------------------------------------------------------------------------

function attachGuards(contents) {
  // Present as normal Chrome so sign-in pages do not treat the app as an
  // embedded browser.
  contents.setUserAgent(
    contents.getUserAgent().replace(/\s+(?:Electron|aicoded-desktop)\/\S+/g, ''),
  )

  // Popups that the app itself opens (same-site sign-in windows) get guards too.
  contents.on('did-create-window', (child) => {
    if (child && child.webContents && child.webContents !== contents) attachGuards(child.webContents)
  })

  // Keep aicoded.co.uk in the app; send every other link to the browser.
  contents.on('will-navigate', (event, url) => {
    if (url.startsWith('file:') || isAppUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })

  contents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100,
          height: 800,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      }
    }
    openExternal(url)
    return { action: 'deny' }
  })

  contents.on('will-attach-webview', (event) => event.preventDefault())
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

function createWindow() {
  const state = restoreWindowState()
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#ffffff',
    title: APP_NAME,
    icon: process.platform === 'linux' ? path.join(__dirname, 'build', 'icon.png') : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      additionalArguments: [`--aicoded-desktop-version=${app.getVersion()}`],
    },
  })

  const contents = win.webContents
  mainWindow = win
  mainWindows.add(win)
  attachGuards(contents)

  win.once('ready-to-show', () => {
    if (state.maximized) win.maximize()
    win.show()
  })

  win.on('focus', () => {
    mainWindow = win
  })
  win.on('closed', () => {
    mainWindows.delete(win)
    if (mainWindow === win) mainWindow = Array.from(mainWindows)[0] || null
    // On Windows and Linux, closing the last AiCoded window quits the app and
    // closes the AiCoded Browser tabs with it.
    if (!isMac && mainWindows.size === 0) {
      if (browser) browser.destroyAll()
      app.quit()
    }
  })

  // Keep the app name in the title bar and taskbar.
  win.on('page-title-updated', (event) => event.preventDefault())
  win.on('close', () => saveWindowState(win))

  // Show a friendly page when the site cannot be reached.
  contents.on('did-fail-load', (_event, errorCode, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return // -3 = navigation cancelled
    if (validatedURL && validatedURL.startsWith('file:')) return
    const offline = path.join(__dirname, 'offline.html')
    if (fs.existsSync(offline)) win.loadFile(offline)
  })

  win.loadURL(APP_URL)
  return win
}

function focusMainWindow() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : Array.from(mainWindows).find((candidate) => !candidate.isDestroyed())
  if (!win) {
    if (app.isReady() && mainWindows.size === 0) createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

function setupPermissions() {
  const ses = session.defaultSession

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = (details && details.requestingUrl) || (webContents && webContents.getURL()) || ''
    callback(ALLOWED_PERMISSIONS.has(permission) && isAppUrl(origin))
  })

  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return ALLOWED_PERMISSIONS.has(permission) && isAppUrl(requestingOrigin)
  })
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

function showAbout() {
  dialog.showMessageBox({
    type: 'info',
    title: `About ${APP_NAME}`,
    message: `${APP_NAME} Desktop ${app.getVersion()}`,
    detail: 'Free AI coding agent.\nhttps://aicoded.co.uk',
    buttons: ['OK'],
  })
}

function buildMenu() {
  const template = []

  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  }

  template.push({
    label: 'File',
    submenu: [
      { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => createWindow() },
      { label: 'AiCoded Browser', accelerator: 'CmdOrCtrl+Shift+B', click: () => browser && browser.showWindow() },
      { label: 'Open AiCoded in Browser', click: () => openExternal(APP_URL) },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' },
    ],
  })

  // Standard Edit menu: needed for copy, paste and select all shortcuts.
  template.push({ role: 'editMenu' })

  template.push({
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
      ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'toggleDevTools' }]),
    ],
  })

  template.push({ role: 'windowMenu' })

  template.push({
    role: 'help',
    submenu: [
      { label: 'AiCoded Website', click: () => openExternal(APP_URL) },
      ...(isMac ? [] : [{ label: `About ${APP_NAME}`, click: showAbout }]),
    ],
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

const hasLock = app.requestSingleInstanceLock()

if (!hasLock) {
  app.quit()
} else {
  app.on('second-instance', focusMainWindow)
  app.on('before-quit', () => {
    quitting = true
    for (const child of activeChildren) killProcessTree(child)
    activeChildren.clear()
    if (browser) browser.destroyAll()
  })

  app.whenReady().then(() => {
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: app.getVersion(),
      copyright: 'https://aicoded.co.uk',
    })
    loadAccess()
    terminal = loadTerminal()
    browser = createBrowserController({ isQuitting: () => quitting })
    browser.registerIpc()
    setupPermissions()
    setupDesktopBridge()
    buildMenu()
    createWindow()

    app.on('activate', () => {
      if (mainWindows.size === 0) createWindow()
      else focusMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (!isMac) app.quit()
  })
}
