'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aicodedBrowser', {
  cmd: (action, payload) => ipcRenderer.invoke('aicoded-browser:shell', { action, ...(payload || {}) }),
  onState: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, state) => {
      try {
        callback(state)
      } catch {
        // Ignore renderer errors in the state listener.
      }
    }
    ipcRenderer.on('aicoded-browser:state', listener)
    return () => ipcRenderer.removeListener('aicoded-browser:state', listener)
  },
})
