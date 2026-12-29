'use strict'

const { contextBridge, ipcRenderer } = require('electron')

let version = ''
const prefix = '--aicoded-desktop-version='
for (const arg of process.argv) {
  if (arg.startsWith(prefix)) version = arg.slice(prefix.length)
}

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload)

// Computer actions go to the main process, which checks the one-time computer
// access permission before anything happens. The bridge never returns raw
// screen pixels: the main process sends a short text summary only.
const invokeComputer = (action, payload) => invoke('aicoded:computer', { action, ...(payload || {}) })

let runSeq = 0

/** Run one terminal command. onOutput (optional) receives live output chunks. */
function runCommand(command, onOutput) {
  const runId = `run-${Date.now()}-${++runSeq}`
  const listener = (_event, message) => {
    if (!message || message.runId !== runId) return
    try {
      if (typeof onOutput === 'function') onOutput(String(message.chunk || ''))
    } catch {
      // Ignore errors in the live output callback.
    }
  }
  if (typeof onOutput === 'function') ipcRenderer.on('aicoded:terminal-output', listener)
  return ipcRenderer
    .invoke('aicoded:run-command', { command, runId })
    .finally(() => {
      ipcRenderer.removeListener('aicoded:terminal-output', listener)
    })
}

// Everything the website can ask the desktop app to do. Agent tools (terminal,
// browser, local files, computer actions) only work while computer access is
// granted; the main process enforces that and never trusts the page.
contextBridge.exposeInMainWorld('aicodedDesktop', {
  platform: process.platform,
  version,
  // Open an AiCoded web page (billing / pricing) in the user's default browser.
  openExternal: (url) => invoke('aicoded:open-external', typeof url === 'string' ? url : ''),
  jetbrains: {
    info: () => invoke('aicoded:jetbrains-info'),
    install: () => invoke('aicoded:jetbrains-install'),
    save: () => invoke('aicoded:jetbrains-save'),
  },
  getAccessState: () => invoke('aicoded:access-state'),
  requestAccess: (opts) => invoke('aicoded:access-request', { force: Boolean(opts && opts.force) }),
  revokeAccess: () => invoke('aicoded:access-revoke'),
  getTerminalState: () => invoke('aicoded:terminal-state'),
  pickFolder: () => invoke('aicoded:pick-folder'),
  setFolder: (folder) => invoke('aicoded:set-folder', folder),
  resetFolder: () => invoke('aicoded:reset-folder'),
  clearHistory: () => invoke('aicoded:clear-history'),
  cancelCommands: () => invoke('aicoded:cancel-commands'),
  runCommand,
  browser: {
    run: (action) => invoke('aicoded:browser', action),
    cancel: () => invoke('aicoded:browser-cancel'),
  },
  local: {
    list: (dir) => invoke('aicoded:local-list', typeof dir === 'string' ? dir : ''),
    read: (filePath) => invoke('aicoded:local-read', typeof filePath === 'string' ? filePath : ''),
    write: (filePath, content) =>
      invoke('aicoded:local-write', {
        path: typeof filePath === 'string' ? filePath : '',
        content: typeof content === 'string' ? content : '',
      }),
    replace: (filePath, oldText, newText, replaceAll) =>
      invoke('aicoded:local-replace', {
        path: typeof filePath === 'string' ? filePath : '',
        old: typeof oldText === 'string' ? oldText : '',
        new: typeof newText === 'string' ? newText : '',
        replaceAll: Boolean(replaceAll),
      }),
    undoState: () => invoke('aicoded:local-undo-state'),
    undo: () => invoke('aicoded:local-undo'),
  },
  // Computer files outside the project folder. Each folder needs its own
  // Allow dialog in the main process; the page cannot grant access itself.
  files: {
    requestAccess: (payload) =>
      invoke('aicoded:files-access-request', {
        path: typeof payload?.path === 'string' ? payload.path : '',
        reason: typeof payload?.reason === 'string' ? payload.reason : '',
        delete: Boolean(payload?.delete),
      }),
    find: (payload) =>
      invoke('aicoded:files-find', {
        path: typeof payload?.path === 'string' ? payload.path : '',
        pattern: typeof payload?.pattern === 'string' ? payload.pattern : '',
        max: Number(payload?.max) || undefined,
      }),
    read: (filePath) => invoke('aicoded:files-read', { path: typeof filePath === 'string' ? filePath : '' }),
    remove: (paths) =>
      invoke('aicoded:files-delete', {
        paths: Array.isArray(paths) ? paths.filter((x) => typeof x === 'string') : [],
      }),
  },
  computer: {
    supported: ['screenshot', 'click', 'type', 'key', 'scroll', 'open_app', 'open_url'],
    screenshot: () => invokeComputer('screenshot'),
    click: (x, y, opts) =>
      invokeComputer('click', {
        x,
        y,
        button: opts && opts.button === 'right' ? 'right' : 'left',
        double: Boolean(opts && opts.double),
      }),
    type: (text) => invokeComputer('type', { text }),
    key: (key) => invokeComputer('key', { key }),
    scroll: (dy, dx) => invokeComputer('scroll', { dy, dx }),
    openApp: (name) => invokeComputer('open_app', { app: name }),
    openUrl: (url) => invokeComputer('open_url', { url }),
  },
})
