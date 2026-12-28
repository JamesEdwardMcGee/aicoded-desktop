'use strict'

// AiCoded Browser: a small tabbed browser window owned by the desktop app.
// Agent mode can list, search, open, read, switch, close and click tabs when
// computer access is on. The person can also use the same tabs by hand.

const { BrowserWindow, WebContentsView, ipcMain } = require('electron')
const path = require('node:path')
const { cleanBrowserAction, cleanBrowserUrl, browserAddressToUrl, searchUrl, clipText } = require('./core.cjs')

const TOOLBAR_HEIGHT = 87
const MAX_TABS = 12
const PAGE_CHARS = 5000
const SEARCH_PAGE_CHARS = 3500

const READ_SCRIPT = `(() => {
  try {
    const body = document.body;
    const text = body ? (body.innerText || body.textContent || '') : '';
    const links = [];
    if (body) {
      for (const a of Array.from(document.querySelectorAll('a[href]')).slice(0, 160)) {
        const label = (a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
        const href = a.href || '';
        if (href && /^https?:/i.test(href) && label && !links.some((l) => l.href === href && l.text === label)) {
          links.push({ text: label, href });
        }
        if (links.length >= 40) break;
      }
    }
    return {
      title: document.title || '',
      url: location.href || '',
      text: text.replace(/\\r/g, '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim(),
      links,
    };
  } catch (err) {
    return { title: '', url: '', text: '', links: [], error: String((err && err.message) || err) };
  }
})()`

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clickScript(selector, text) {
  return `(() => {
    const selector = ${JSON.stringify(selector || '')};
    const wanted = ${JSON.stringify(text || '')};
    let el = null;
    if (selector) {
      try { el = document.querySelector(selector); } catch (err) { return { ok: false, error: 'That CSS selector is not valid.' }; }
    }
    if (!el && wanted) {
      const norm = (value) => String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const target = norm(wanted);
      const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"], summary, [onclick]'));
      const label = (c) => norm(c.innerText || c.value || c.getAttribute('aria-label') || c.title || '');
      el = candidates.find((c) => label(c) === target) || candidates.find((c) => label(c).includes(target));
    }
    if (!el) return { ok: false, error: 'No matching element was found on the page.' };
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.click();
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      label: String(el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      href: el.href || '',
    };
  })()`
}

function waitForLoad(webContents, timeoutMs = 25_000) {
  let done = false
  let resolveFn
  let rejectFn
  let timer = null
  const cleanup = () => {
    if (timer) clearTimeout(timer)
    timer = null
    webContents.removeListener('did-finish-load', onFinish)
    webContents.removeListener('did-fail-load', onFail)
  }
  const finish = (err) => {
    if (done) return
    done = true
    cleanup()
    if (err) rejectFn(err)
    else resolveFn()
  }
  const onFinish = () => finish(null)
  const onFail = (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame === false) return
    if (errorCode === -3) return // navigation cancelled or replaced
    finish(new Error(`${errorDescription || 'The page could not be loaded'} (${errorCode || 'error'})`))
  }
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  webContents.on('did-finish-load', onFinish)
  webContents.on('did-fail-load', onFail)
  timer = setTimeout(() => finish(new Error('The page took too long to load.')), timeoutMs)
  return {
    promise,
    cancel: () => {
      if (done) return
      done = true
      cleanup()
      resolveFn()
    },
  }
}

function formatExtract(extract, maxChars) {
  const title = clipText(extract.title || 'Untitled page', 180)
  const url = extract.url || ''
  const text = (extract.text || '').slice(0, maxChars)
  const lines = [`Title: ${title}`, `URL: ${url}`, '']
  if (text) lines.push('Page text:', text)
  else lines.push('Page text: (no visible text on this page)')
  if (extract.links && extract.links.length > 0) {
    lines.push('', 'Links:')
    for (const link of extract.links.slice(0, 30)) lines.push(`- ${clipText(link.text, 90)} — ${link.href}`)
  }
  if (extract.text && extract.text.length > maxChars) lines.push('', '… page text shortened.')
  return lines.join('\n')
}

function createBrowserController({ isQuitting }) {
  let win = null
  let shellReady = false
  let activeId = null
  let nextId = 1
  let focusAddress = 0
  let ipcRegistered = false
  let cancelCounter = 0
  const pendingWaits = new Set()
  const tabs = []

  function activeTab() {
    return tabs.find((tab) => tab.id === activeId) || null
  }

  function resolveTab(ref) {
    if (tabs.length === 0) return null
    if (ref === undefined || ref === null || ref === '') return activeTab() || tabs[0]
    if (typeof ref === 'number') return tabs[ref - 1] || null
    const text = String(ref).trim()
    if (!text) return activeTab() || tabs[0]
    const byId = tabs.find((tab) => tab.id.toLowerCase() === text.toLowerCase())
    if (byId) return byId
    const match = /^tab[_-]?(\d+)$/i.exec(text)
    if (match) {
      const wanted = `tab_${match[1]}`
      const found = tabs.find((tab) => tab.id === wanted)
      if (found) return found
    }
    const index = Number(text)
    if (Number.isInteger(index) && index >= 1) return tabs[index - 1] || null
    return null
  }

  function navState(tab) {
    if (!tab || tab.view.webContents.isDestroyed()) return { canGoBack: false, canGoForward: false }
    try {
      const h = tab.view.webContents.navigationHistory
      if (h) return { canGoBack: Boolean(h.canGoBack()), canGoForward: Boolean(h.canGoForward()) }
    } catch {
      // Fall back below.
    }
    return { canGoBack: false, canGoForward: false }
  }

  function state() {
    const current = activeTab()
    const nav = navState(current)
    return {
      tabs: tabs.map((tab, index) => ({
        id: tab.id,
        index: index + 1,
        title: tab.title || 'New tab',
        url: tab.url || '',
        loading: Boolean(tab.loading),
        active: tab.id === activeId,
      })),
      activeId: activeId || '',
      canGoBack: nav.canGoBack,
      canGoForward: nav.canGoForward,
      focusAddress,
    }
  }

  function pushState() {
    if (!win || win.isDestroyed() || !shellReady) return
    try {
      win.webContents.send('aicoded-browser:state', state())
    } catch {
      // The window may be closing.
    }
  }

  function layout() {
    if (!win || win.isDestroyed()) return
    const [width, height] = win.getContentSize()
    const current = activeTab()
    for (const tab of tabs) {
      const show = tab === current
      const attached = Boolean(tab.attached)
      if (show && !attached) {
        try {
          win.contentView.addChildView(tab.view)
          tab.attached = true
        } catch {
          // The window may be closing.
        }
      } else if (!show && attached) {
        try {
          win.contentView.removeChildView(tab.view)
        } catch {
          // Ignore.
        }
        tab.attached = false
      }
      if (show) {
        try {
          tab.view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: Math.max(0, width), height: Math.max(0, height - TOOLBAR_HEIGHT) })
        } catch {
          // Ignore.
        }
      }
    }
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win
    win = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 640,
      minHeight: 420,
      show: false,
      title: 'AiCoded Browser',
      backgroundColor: '#f7f6f3',
      webPreferences: {
        preload: path.join(__dirname, 'browser-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    })
    shellReady = false
    win.loadFile(path.join(__dirname, 'browser-shell.html'))
    win.webContents.on('did-finish-load', () => {
      shellReady = true
      layout()
      pushState()
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('file://')) event.preventDefault()
    })
    win.on('resize', layout)
    win.on('maximize', layout)
    win.on('unmaximize', layout)
    win.on('close', (event) => {
      if (!isQuitting()) {
        // Closing the browser window keeps the tabs for the next time.
        event.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      destroyAllTabs()
      win = null
      shellReady = false
    })
    return win
  }

  function showWindow() {
    const w = ensureWindow()
    layout()
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
  }

  function newView() {
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    })
    const wc = view.webContents
    try {
      wc.setUserAgent(wc.getUserAgent().replace(/\s+(?:Electron|aicoded-desktop)\/\S+/g, ''))
    } catch {
      // Keep the default user agent.
    }
    wc.on('will-navigate', (event, target) => {
      try {
        const protocol = new URL(target).protocol
        if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'about:') event.preventDefault()
      } catch {
        event.preventDefault()
      }
    })
    wc.setWindowOpenHandler(({ url }) => {
      const target = cleanBrowserUrl(url)
      if (target) openTab(target, { activate: true, show: true })
      return { action: 'deny' }
    })
    return view
  }

  function setActive(tab) {
    activeId = tab ? tab.id : null
    layout()
    pushState()
  }

  function createTab({ url = '', activate = true } = {}) {
    if (tabs.length >= MAX_TABS) return null
    const view = newView()
    const tab = {
      id: `tab_${nextId++}`,
      title: 'New tab',
      url,
      loading: false,
      view,
      attached: false,
    }
    tabs.push(tab)
    const wc = view.webContents
    wc.on('page-title-updated', (_event, title) => {
      if (tabs.includes(tab)) {
        tab.title = String(title || '').trim() || 'Untitled'
        pushState()
      }
    })
    wc.on('did-start-loading', () => {
      if (!tabs.includes(tab)) return
      tab.loading = true
      pushState()
    })
    wc.on('did-stop-loading', () => {
      if (!tabs.includes(tab)) return
      tab.loading = false
      try {
        if (!wc.isDestroyed()) {
          if (wc.getURL()) tab.url = wc.getURL()
          tab.title = wc.getTitle() || tab.title
        }
      } catch {
        // Ignore.
      }
      pushState()
    })
    wc.on('did-navigate', (_event, target) => {
      if (!tabs.includes(tab)) return
      tab.url = target || tab.url
      pushState()
    })
    wc.on('did-navigate-in-page', (_event, target, isMainFrame) => {
      if (!tabs.includes(tab) || isMainFrame === false) return
      tab.url = target || tab.url
      pushState()
    })
    wc.on('render-process-gone', () => {
      if (!tabs.includes(tab)) return
      tab.title = 'Page stopped'
      tab.loading = false
      pushState()
    })
    if (activate) setActive(tab)
    else pushState()
    return tab
  }

  async function loadTab(tab, url) {
    const wc = tab.view.webContents
    const load = waitForLoad(wc, 25_000)
    pendingWaits.add(load)
    tab.url = url
    tab.loading = true
    tab.title = tab.title === 'New tab' ? 'Loading…' : tab.title
    pushState()
    try {
      try {
        await wc.loadURL(url)
      } catch {
        // did-fail-load passes the reason to waitForLoad.
      }
      try {
        await load.promise
      } catch (err) {
        tab.loading = false
        pushState()
        throw err
      }
    } finally {
      pendingWaits.delete(load)
    }
    try {
      if (!wc.isDestroyed()) {
        tab.url = wc.getURL() || url
        tab.title = wc.getTitle() || tab.title
      }
    } catch {
      // Ignore.
    }
    tab.loading = false
    pushState()
  }

  function openTab(url, { activate = true, show = false } = {}) {
    const tab = createTab({ url, activate })
    if (!tab) return null
    if (show) showWindow()
    loadTab(tab, url).catch(() => {})
    return tab
  }

  function removeTab(tab) {
    const index = tabs.indexOf(tab)
    if (index < 0) return
    tabs.splice(index, 1)
    if (win && !win.isDestroyed() && tab.attached) {
      try {
        win.contentView.removeChildView(tab.view)
      } catch {
        // Ignore.
      }
      tab.attached = false
    }
    try {
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    } catch {
      // Ignore.
    }
    if (activeId === tab.id) {
      const next = tabs[index] || tabs[index - 1] || null
      activeId = next ? next.id : null
    }
    layout()
    pushState()
  }

  function destroyAllTabs() {
    while (tabs.length > 0) {
      const tab = tabs.pop()
      try {
        if (win && !win.isDestroyed() && tab.attached) win.contentView.removeChildView(tab.view)
      } catch {
        // Ignore.
      }
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
      } catch {
        // Ignore.
      }
    }
    activeId = null
  }

  function destroyAll() {
    destroyAllTabs()
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        // Ignore.
      }
    }
    win = null
    shellReady = false
  }

  async function extractPage(tab) {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) throw new Error('That tab is closed.')
    const result = await wc.executeJavaScript(READ_SCRIPT, true)
    if (!result || typeof result !== 'object') return { title: tab.title || '', url: tab.url || '', text: '', links: [] }
    if (result.error) throw new Error(String(result.error))
    return {
      title: String(result.title || tab.title || '').trim(),
      url: String(result.url || tab.url || '').trim(),
      text: String(result.text || ''),
      links: Array.isArray(result.links) ? result.links.filter((l) => l && typeof l.href === 'string') : [],
    }
  }

  async function navigateFromShell(input) {
    const target = browserAddressToUrl(input)
    if (!target) return { ok: false, error: 'That address is not valid. Type a web address or search words.' }
    let tab = activeTab()
    if (!tab) {
      if (tabs.length >= MAX_TABS) return { ok: false, error: `AiCoded Browser has ${MAX_TABS} tabs open. Close one first.` }
      tab = createTab({ url: target, activate: true })
    } else {
      // A fresh empty tab keeps its id and is loaded in place.
      setActive(tab)
    }
    if (!tab) return { ok: false, error: 'Could not open a tab.' }
    loadTab(tab, target).catch(() => {})
    return { ok: true, url: target }
  }

  function activeOrNull() {
    const tab = activeTab()
    if (!tab) return { tab: null, error: 'No tabs are open in the AiCoded Browser window.' }
    return { tab, error: '' }
  }

  /** Stop waiting on page loads (used when the person presses Stop). */
  function cancelPending() {
    cancelCounter += 1
    for (const load of Array.from(pendingWaits)) load.cancel()
    pendingWaits.clear()
    for (const tab of tabs) {
      if (!tab.loading) continue
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.stop()
      } catch {
        // Ignore.
      }
    }
  }

  function goBack(tab) {
    try {
      const h = tab.view.webContents.navigationHistory
      if (h && h.canGoBack()) {
        h.goBack()
        return true
      }
    } catch {
      // Ignore.
    }
    return false
  }

  function goForward(tab) {
    try {
      const h = tab.view.webContents.navigationHistory
      if (h && h.canGoForward()) {
        h.goForward()
        return true
      }
    } catch {
      // Ignore.
    }
    return false
  }

  function reloadTab(tab) {
    try {
      tab.view.webContents.reload()
      return true
    } catch {
      return false
    }
  }

  /** Run one validated browser action for Agent mode. Never throws. */
  async function handleAction(raw) {
    const action = cleanBrowserAction(raw)
    if (!action) return { ok: false, output: 'That browser action is not valid.' }
    const startCancel = cancelCounter
    const wasCancelled = () => startCancel !== cancelCounter
    try {
      if (action.action === 'list_tabs') {
        if (tabs.length === 0) return { ok: true, output: 'No tabs are open in the AiCoded Browser window. Use browser search or open to start one.' }
        const lines = tabs.map((tab, index) => `- ${tab.id} (tab ${index + 1}${tab.id === activeId ? ', active' : ''}): ${tab.title || 'Untitled'} — ${tab.url || '(blank)'}`)
        return { ok: true, output: `AiCoded Browser tabs (${tabs.length}):\n${lines.join('\n')}` }
      }
      if (action.action === 'search') {
        if (tabs.length >= MAX_TABS) return { ok: false, output: `AiCoded Browser has ${MAX_TABS} tabs open. Close one before opening another.` }
        const url = searchUrl(action.query)
        const tab = createTab({ url, activate: true })
        if (!tab) return { ok: false, output: 'Could not open a new browser tab.' }
        showWindow()
        try {
          await loadTab(tab, url)
        } catch (err) {
          return { ok: false, output: `Could not search for “${action.query}”: ${err instanceof Error ? err.message : 'the page did not load'}` }
        }
        if (wasCancelled()) return { ok: false, output: 'Stopped.' }
        let page = ''
        try {
          page = formatExtract(await extractPage(tab), SEARCH_PAGE_CHARS)
        } catch {
          page = `Title: ${tab.title}\nURL: ${tab.url}`
        }
        return { ok: true, output: `Searched the web for “${action.query}” in ${tab.id}.\n\n${page}` }
      }
      if (action.action === 'open') {
        let tab
        if (action.newTab === false) {
          tab = activeTab()
          if (!tab) {
            if (tabs.length >= MAX_TABS) return { ok: false, output: `AiCoded Browser has ${MAX_TABS} tabs open.` }
            tab = createTab({ url: action.url, activate: true })
          }
        } else {
          if (tabs.length >= MAX_TABS) return { ok: false, output: `AiCoded Browser has ${MAX_TABS} tabs open. Close one before opening another.` }
          tab = createTab({ url: action.url, activate: true })
        }
        if (!tab) return { ok: false, output: 'Could not open a browser tab.' }
        setActive(tab)
        showWindow()
        try {
          await loadTab(tab, action.url)
        } catch (err) {
          return { ok: false, output: `Could not open ${action.url}: ${err instanceof Error ? err.message : 'the page did not load'}` }
        }
        if (wasCancelled()) return { ok: false, output: 'Stopped.' }
        let page = ''
        try {
          page = formatExtract(await extractPage(tab), SEARCH_PAGE_CHARS)
        } catch {
          page = `Title: ${tab.title}\nURL: ${tab.url}`
        }
        return { ok: true, output: `Opened ${action.url} in ${tab.id}.\n\n${page}` }
      }
      if (action.action === 'read') {
        const tab = resolveTab(action.tab)
        if (!tab) return { ok: false, output: tabs.length === 0 ? 'No tabs are open in the AiCoded Browser window.' : 'That tab was not found. Use list_tabs to see the open tabs.' }
        if (!tab.url || tab.url === 'about:blank') {
          return { ok: true, output: `${tab.id} is a blank new tab. Open a link or search first.` }
        }
        const extract = await extractPage(tab)
        tab.title = extract.title || tab.title
        tab.url = extract.url || tab.url
        pushState()
        return { ok: true, output: `Tab ${tab.id}:\n${formatExtract(extract, PAGE_CHARS)}` }
      }
      if (action.action === 'switch') {
        const tab = resolveTab(action.tab)
        if (!tab) return { ok: false, output: tabs.length === 0 ? 'No tabs are open in the AiCoded Browser window.' : 'That tab was not found. Use list_tabs to see the open tabs.' }
        setActive(tab)
        showWindow()
        return { ok: true, output: `Switched to ${tab.id}: ${tab.title || 'Untitled'} — ${tab.url || '(blank)'}` }
      }
      if (action.action === 'close') {
        const tab = resolveTab(action.tab)
        if (!tab) return { ok: false, output: tabs.length === 0 ? 'No tabs are open in the AiCoded Browser window.' : 'That tab was not found. Use list_tabs to see the open tabs.' }
        const label = `${tab.id}: ${tab.title || 'Untitled'}`
        removeTab(tab)
        showWindow()
        return { ok: true, output: `Closed ${label}. ${tabs.length} tab${tabs.length === 1 ? '' : 's'} left.` }
      }
      if (action.action === 'back' || action.action === 'forward' || action.action === 'reload') {
        const { tab, error } = activeOrNull()
        if (!tab) return { ok: false, output: error }
        const ok = action.action === 'back' ? goBack(tab) : action.action === 'forward' ? goForward(tab) : reloadTab(tab)
        if (!ok) return { ok: false, output: action.action === 'reload' ? 'Could not reload the tab.' : `There is no page to go ${action.action} to.` }
        showWindow()
        return { ok: true, output: `${action.action === 'reload' ? 'Reloaded' : `Went ${action.action} in`} ${tab.id}: ${tab.title || 'Untitled'} — ${tab.url || '(blank)'}` }
      }
      if (action.action === 'click') {
        const tab = resolveTab(action.tab)
        if (!tab) return { ok: false, output: tabs.length === 0 ? 'No tabs are open in the AiCoded Browser window.' : 'That tab was not found. Use list_tabs to see the open tabs.' }
        if (!tab.url || tab.url === 'about:blank') return { ok: false, output: 'That tab is blank. Open a link or search first.' }
        setActive(tab)
        showWindow()
        const wc = tab.view.webContents
        const load = waitForLoad(wc, 12_000)
        pendingWaits.add(load)
        let clicked
        try {
          clicked = await wc.executeJavaScript(clickScript(action.selector, action.text), true)
        } catch (err) {
          pendingWaits.delete(load)
          load.cancel()
          return { ok: false, output: `Could not click on that page: ${err instanceof Error ? err.message : 'the page did not respond'}` }
        }
        if (!clicked || !clicked.ok) {
          pendingWaits.delete(load)
          load.cancel()
          return { ok: false, output: (clicked && clicked.error) || 'No matching element was found on the page.' }
        }
        await Promise.race([load.promise.catch(() => {}), delay(1400)])
        pendingWaits.delete(load)
        load.cancel()
        if (wasCancelled()) return { ok: false, output: 'Stopped.' }
        try {
          if (!wc.isDestroyed()) {
            tab.url = wc.getURL() || tab.url
            tab.title = wc.getTitle() || tab.title
          }
        } catch {
          // Ignore.
        }
        pushState()
        const what = clicked.label ? `“${clicked.label}”` : `<${clicked.tag}>`
        return { ok: true, output: `Clicked ${what} in ${tab.id}. The tab is now at ${tab.url || '(unknown address)'} — ${tab.title || 'Untitled'}. Use browser read to see the new page.` }
      }
      return { ok: false, output: 'Unknown browser action.' }
    } catch (err) {
      return { ok: false, output: clipText(err instanceof Error ? err.message : 'The browser action failed.', 300) }
    }
  }

  function closeTabsByUser() {
    while (tabs.length > 0) removeTab(tabs[tabs.length - 1])
  }

  function registerIpc() {
    if (ipcRegistered) return
    ipcRegistered = true
    ipcMain.handle('aicoded-browser:shell', async (event, message) => {
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return { ok: false, error: 'Not allowed.' }
      const msg = message && typeof message === 'object' ? message : {}
      switch (msg.action) {
        case 'ready':
          pushState()
          return { ok: true }
        case 'new-tab': {
          if (tabs.length >= MAX_TABS) return { ok: false, error: `AiCoded Browser has ${MAX_TABS} tabs open. Close one first.` }
          const tab = createTab({ activate: true })
          focusAddress = Date.now()
          if (tab) setActive(tab)
          return { ok: true }
        }
        case 'switch': {
          const tab = resolveTab(msg.tab)
          if (!tab) return { ok: false, error: 'Tab not found.' }
          setActive(tab)
          return { ok: true }
        }
        case 'close': {
          const tab = resolveTab(msg.tab)
          if (!tab) return { ok: false, error: 'Tab not found.' }
          removeTab(tab)
          return { ok: true }
        }
        case 'close-tabs': {
          closeTabsByUser()
          return { ok: true }
        }
        case 'navigate':
          return navigateFromShell(msg.input)
        case 'back': {
          const tab = activeTab()
          if (!tab || !goBack(tab)) return { ok: false, error: 'No page to go back to.' }
          return { ok: true }
        }
        case 'forward': {
          const tab = activeTab()
          if (!tab || !goForward(tab)) return { ok: false, error: 'No page to go forward to.' }
          return { ok: true }
        }
        case 'reload': {
          const tab = activeTab()
          if (!tab) return { ok: false, error: 'No tab to reload.' }
          reloadTab(tab)
          return { ok: true }
        }
        case 'state':
          pushState()
          return { ok: true }
        default:
          return { ok: false, error: 'Unknown browser command.' }
      }
    })
  }

  return {
    handleAction,
    cancelPending,
    state,
    registerIpc,
    destroyAll,
    closeTabsByUser,
    showWindow,
  }
}

module.exports = { createBrowserController, TOOLBAR_HEIGHT, MAX_TABS, formatExtract }
