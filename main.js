// AiCoded desktop app (Electron). The window loads https://aicoded.co.uk, so
// the desktop app updates at the same time as the website.
//
// One extra feature: the page can ask to run ONE terminal command on this
// computer (Agent mode). The app shows the command in a dialog, and runs it
// only when the user presses "Run command". Output comes back to the page.
const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron')
const { exec } = require('node:child_process')
const path = require('node:path')

const APP_URL = process.env.AICODED_URL || 'https://aicoded.co.uk'
const APP_ORIGIN = new URL(APP_URL).origin
const BLOCKED = /(^|[;&|]\s*)(sudo|shutdown|reboot|poweroff|halt|mkfs|fdisk|diskpart|format\b|dd\s+if=)/i
const DANGEROUS_RM = /rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$|\*)/i
let win = null

function createWindow() {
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
  if (!win || event.sender !== win.webContents) return { ok: false, output: 'Not allowed.' }
  const frameUrl = event.senderFrame ? event.senderFrame.url : ''
  if (!frameUrl.startsWith(`${APP_ORIGIN}/`)) return { ok: false, output: 'Commands are allowed only from the AiCoded page.' }
  if (typeof command !== 'string') return { ok: false, output: 'The command must be text.' }
  const clean = command.replace(/[\r\n]+/g, ' ').trim()
  if (!clean || clean.length > 300) return { ok: false, output: 'The command is empty or too long.' }
  if (BLOCKED.test(clean) || DANGEROUS_RM.test(clean)) {
    return { ok: false, output: 'The desktop app will not run that command. It looks unsafe.' }
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Cancel', 'Run command'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'Run a terminal command?',
    message: 'AiCoded wants to run this command on your computer:',
    detail: `${clean}\n\nIt runs in your home folder as your user. Output is sent back to the chat.`,
  })
  if (response !== 1) return { ok: false, output: 'The user cancelled the command.' }
  return new Promise((resolve) => {
    exec(
      clean,
      { timeout: 60_000, maxBuffer: 1024 * 256, windowsHide: true },
      (error, stdout, stderr) => {
        const out = `${stdout || ''}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim().slice(0, 8000)
        if (error) {
          const why = error.killed ? 'Stopped: the command took longer than 60 seconds.' : `Exit code ${error.code ?? 1}.`
          resolve({ ok: false, output: `${out}${out ? '\n' : ''}${why}` })
        } else {
          resolve({ ok: true, output: out || '(no output)' })
        }
      }
    )
  })
})

app.whenReady().then(() => {
  // Allow microphone (dictation) only for the AiCoded page.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details && details.requestingUrl ? details.requestingUrl : ''
    callback(permission === 'media' && origin.startsWith(APP_ORIGIN))
  })
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
