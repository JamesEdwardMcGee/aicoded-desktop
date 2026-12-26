// Exposes one small, safe bridge to the AiCoded web page. Nothing else from
// Node or Electron is available to the page.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aicodedDesktop', {
  platform: process.platform,
  runCommand: (command) => ipcRenderer.invoke('aicoded:run-command', command),
  getTerminalState: () => ipcRenderer.invoke('aicoded:terminal-state'),
  pickFolder: () => ipcRenderer.invoke('aicoded:pick-folder'),
  setFolder: (folder) => ipcRenderer.invoke('aicoded:set-folder', folder),
  resetFolder: () => ipcRenderer.invoke('aicoded:reset-folder'),
  clearAlwaysAllow: () => ipcRenderer.invoke('aicoded:clear-always-allow'),
  clearHistory: () => ipcRenderer.invoke('aicoded:clear-history'),
})
