// Exposes one small, safe bridge to the AiCoded web page. Nothing else from
// Node or Electron is available to the page.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aicodedDesktop', {
  platform: process.platform,
  runCommand: (command) => ipcRenderer.invoke('aicoded:run-command', command),
})
