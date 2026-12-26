// AiCoded desktop app (Electron). The window loads https://aicoded.co.uk, so
// the desktop app updates at the same time as the website.
//
// Extra features: Agent mode can ask to run terminal commands on this
// computer. The app shows each command in a dialog, and runs it only when the
// user presses Run once (or Always allow this exact command).
//
// Better terminal: the user picks the working folder from the sidebar
// (Desktop terminal). The folder and shell are remembered across restarts.
// Commands run in that folder for up to 5 minutes, and `cd <folder>` moves the
// folder for later commands.
const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron')
const { exec } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP_URL = process.env.AICODED_URL || 'https://aicoded.co.uk'
const APP_ORIGIN = new URL(APP_URL).origin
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
const TIMEOUT_MS = 5 * 60 * 1000
const MAX_COMMAND = 1200
const MAX_HISTORY = 30
let win = null
let terminal = null

function defaultShell() {
  const wanted = String(process.env.AICODED_SHELL || '').trim()
  if (wanted) return wanted
  if (process.platform === 'win32') return process.env.ComSpec || 'cmd.exe'
  if (process.platform === 'darwin') return process.env.SHELL || '/bin/zsh'
  return process.env.SHELL || '/bin/bash'
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'terminal.json')
}

function loadTerminal() {
  const home = os.homedir()
  const state = { cwd: home, home, shell: defaultShell(), timeoutMs: TIMEOUT_MS, alwaysAllow: new Set(), history: [] }
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))
    if (saved && typeof saved.cwd === 'string' && isDir(saved.cwd)) state.cwd = saved.cwd
    if (saved && typeof saved.shell === 'string' && saved.shell.trim()) state.shell = saved.shell.trim()
  } catch {
    // First run or unreadable file: use the home folder and the default shell.
  }
  return state
}

function saveTerminal() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
    fs.writeFileSync(settingsFile(), JSON.stringify({ cwd: terminal.cwd, shell: terminal.shell }, null, 2))
  } catch {
    // Saving settings is best effort; commands still work.
  }
}

function terminalState() {
  return {
    cwd: terminal.cwd,
    home: terminal.home,
    shell: terminal.shell,
    platform: process.platform,
    timeoutMs: terminal.timeoutMs,
    alwaysAllow: Array.from(terminal.alwaysAllow),
    history: terminal.history.slice(-15),
  }
}

function trusted(event) {
  if (!win || event.sender !== win.webContents) return { ok: false, output: 'Not allowed.' }
  const frameUrl = event.senderFrame ? event.senderFrame.url : ''
  if (!frameUrl.startsWith(`${APP_ORIGIN}/`) && frameUrl !== APP_ORIGIN) {
    return { ok: false, output: 'Commands are allowed only from the AiCoded page.' }
  }
  return null
}

function changeDir(raw) {
  let target = String(raw || '').trim().replace(/^["']|["']$/g, '')
  if (!target || target === '~') target = terminal.home
  else if (target.startsWith('~/') || target.startsWith('~\\')) target = path.join(terminal.home, target.slice(2))
  const next = path.resolve(terminal.cwd, target)
  if (!isDir(next)) return { ok: false, output: `Folder not found: ${next}` }
  terminal.cwd = next
  saveTerminal()
  return { ok: true, output: `Now in ${next}` }
}

function makeWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'AiCoded',
    backgroundColor: '#f7f6f3',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.loadURL(APP_URL)
  // Links to other sites open in the user's normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (new URL(url).origin === APP_ORIGIN) return { action: 'allow' }
    } catch {
      // Fall through to the external browser.
    }
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin === APP_ORIGIN) return
    } catch {
      // Block the navigation below.
    }
    event.preventDefault()
    void shell.openExternal(url)
  })
  win.on('closed', () => {
    win = null
  })
}

ipcMain.handle('aicoded:run-command', async (event, command) => {
  const no = trusted(event)
  if (no) return no
  if (typeof command !== 'string') return { ok: false, output: 'The command must be text.' }
  const clean = command.replace(/[\r\n]+/g, ' ').trim()
  if (!clean || clean.length > MAX_COMMAND) {
    return { ok: false, output: `The command is empty or longer than ${MAX_COMMAND} characters.` }
  }
  if (BLOCKED.test(clean) || DANGEROUS_RM.some((re) => re.test(clean)) || PIPE_TO_SHELL.test(clean) || ENCODED_POWERSHELL.test(clean)) {
    return { ok: false, output: 'The desktop app will not run that command. It looks unsafe.' }
  }
  const cdMatch = clean.match(/^cd(?:\s+(.+))?$/i)
  if (cdMatch) return changeDir(cdMatch[1] || '')
  if (!terminal.alwaysAllow.has(clean)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Cancel', 'Run once', 'Always allow this command'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Run a terminal command?',
      message: 'AiCoded wants to run this command on your computer:',
      detail: `${clean}\n\nFolder: ${terminal.cwd}\nShell: ${terminal.shell}\nTime limit: ${Math.round(terminal.timeoutMs / 1000)} seconds\n\nOutput is sent back to the chat. "Always allow" skips this dialog for this exact command until you close the app.`,
    })
    if (response === 0) return { ok: false, output: 'The user cancelled the command.' }
    if (response === 2) terminal.alwaysAllow.add(clean)
  }
  return new Promise((resolve) => {
    exec(
      clean,
      {
        cwd: terminal.cwd,
        shell: terminal.shell,
        timeout: terminal.timeoutMs,
        maxBuffer: 1024 * 512,
        windowsHide: true,
        env: { ...process.env, AICODED_TERMINAL: '1' },
      },
      (error, stdout, stderr) => {
        const out = `${stdout || ''}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim().slice(0, 12000)
        let result
        if (error) {
          const why = error.killed ? `Stopped: the command took longer than ${Math.round(terminal.timeoutMs / 1000)} seconds.` : `Exit code ${error.code ?? 1}.`
          result = { ok: false, output: `${out}${out ? '\n' : ''}${why}`, code: error.code ?? 1, cwd: terminal.cwd }
        } else {
          result = { ok: true, output: out || '(no output)', code: 0, cwd: terminal.cwd }
        }
        terminal.history.push({ command: clean, ok: result.ok, cwd: terminal.cwd, at: Date.now() })
        if (terminal.history.length > MAX_HISTORY) terminal.history = terminal.history.slice(-MAX_HISTORY)
        resolve(result)
      }
    )
  })
})

ipcMain.handle('aicoded:terminal-state', async (event) => {
  const no = trusted(event)
  if (no) return no
  return { ok: true, ...terminalState() }
})

ipcMain.handle('aicoded:pick-folder', async (event) => {
  const no = trusted(event)
  if (no) return no
  const picked = await dialog.showOpenDialog(win, {
    title: 'Choose a folder for desktop terminal commands',
    defaultPath: terminal.cwd,
    properties: ['openDirectory', 'createDirectory'],
  })
  if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { ok: false, canceled: true }
  if (!isDir(picked.filePaths[0])) return { ok: false, output: 'That path is not a folder.' }
  terminal.cwd = picked.filePaths[0]
  saveTerminal()
  return { ok: true, ...terminalState() }
})

ipcMain.handle('aicoded:set-folder', async (event, folder) => {
  const no = trusted(event)
  if (no) return no
  if (typeof folder !== 'string' || !folder.trim()) return { ok: false, output: 'Add a folder path first.' }
  const next = path.resolve(folder.trim())
  if (!isDir(next)) return { ok: false, output: `Folder not found: ${next}` }
  terminal.cwd = next
  saveTerminal()
  return { ok: true, ...terminalState() }
})

ipcMain.handle('aicoded:reset-folder', async (event) => {
  const no = trusted(event)
  if (no) return no
  terminal.cwd = terminal.home
  saveTerminal()
  return { ok: true, ...terminalState() }
})

ipcMain.handle('aicoded:clear-always-allow', async (event) => {
  const no = trusted(event)
  if (no) return no
  terminal.alwaysAllow.clear()
  return { ok: true, ...terminalState() }
})

ipcMain.handle('aicoded:clear-history', async (event) => {
  const no = trusted(event)
  if (no) return no
  terminal.history = []
  return { ok: true, ...terminalState() }
})

app.whenReady().then(() => {
  terminal = loadTerminal()
  // Allow microphone (dictation) only for the AiCoded page.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details && details.requestingUrl ? details.requestingUrl : ''
    callback(permission === 'media' && origin.startsWith(APP_ORIGIN))
  })
  makeWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) makeWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
