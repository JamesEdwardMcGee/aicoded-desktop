'use strict'

const api = window.aicodedBrowser
const tabsEl = document.getElementById('tabs')
const newTabBtn = document.getElementById('newTab')
const backBtn = document.getElementById('back')
const forwardBtn = document.getElementById('forward')
const reloadBtn = document.getElementById('reload')
const addressForm = document.getElementById('addressForm')
const addressInput = document.getElementById('address')
const emptyEl = document.getElementById('empty')
const toastEl = document.getElementById('toast')

let currentState = { tabs: [], activeId: '', canGoBack: false, canGoForward: false, focusAddress: 0 }
let lastFocusToken = 0
let toastTimer = null

function showError(message) {
  if (!message) return
  toastEl.textContent = message
  toastEl.classList.add('show')
  addressForm.classList.add('error')
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove('show')
    addressForm.classList.remove('error')
  }, 3200)
}

function renderTabs(state) {
  tabsEl.textContent = ''
  for (const tab of state.tabs) {
    const el = document.createElement('div')
    el.className = `tab${tab.active ? ' active' : ''}${tab.loading ? ' loading' : ''}`
    el.setAttribute('role', 'tab')
    el.setAttribute('aria-selected', tab.active ? 'true' : 'false')
    el.title = tab.title + (tab.url ? `\n${tab.url}` : '')
    el.addEventListener('click', () => {
      if (!tab.active) void api.cmd('switch', { tab: tab.id })
    })

    const dot = document.createElement('span')
    dot.className = 'tab-dot'
    dot.setAttribute('aria-hidden', 'true')

    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = tab.title || 'New tab'

    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'tab-close'
    close.textContent = '×'
    close.title = 'Close tab'
    close.setAttribute('aria-label', `Close tab ${tab.title || 'New tab'}`)
    close.addEventListener('click', (event) => {
      event.stopPropagation()
      void api.cmd('close', { tab: tab.id })
    })

    el.append(dot, title, close)
    tabsEl.append(el)
  }
}

function render(state) {
  if (!state || typeof state !== 'object') return
  currentState = state
  renderTabs(state)
  const active = state.tabs.find((tab) => tab.active)
  backBtn.disabled = !state.canGoBack
  forwardBtn.disabled = !state.canGoForward
  reloadBtn.disabled = !active
  emptyEl.classList.toggle('hidden', Boolean(active))
  if (document.activeElement !== addressInput) {
    addressInput.value = active && active.url ? active.url : ''
  }
  if (state.focusAddress && state.focusAddress !== lastFocusToken) {
    lastFocusToken = state.focusAddress
    addressInput.focus()
    addressInput.select()
  }
  if (active) {
    document.title = `${active.title || 'New tab'} — AiCoded Browser`
  } else {
    document.title = 'AiCoded Browser'
  }
}

async function run(promise) {
  try {
    const res = await promise
    if (res && res.ok === false && res.error) showError(res.error)
    return res
  } catch (err) {
    showError(err instanceof Error ? err.message : 'The browser command failed.')
    return null
  }
}

newTabBtn.addEventListener('click', () => {
  void run(api.cmd('new-tab'))
  addressInput.focus()
})

backBtn.addEventListener('click', () => void run(api.cmd('back')))
forwardBtn.addEventListener('click', () => void run(api.cmd('forward')))
reloadBtn.addEventListener('click', () => void run(api.cmd('reload')))

addressInput.addEventListener('focus', () => addressInput.select())
addressInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    addressInput.value = currentState.tabs.find((tab) => tab.active)?.url || ''
    addressInput.blur()
  }
})

addressForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = addressInput.value.trim()
  if (!input) {
    addressInput.focus()
    return
  }
  const res = await run(api.cmd('navigate', { input }))
  if (res && res.ok) {
    addressInput.blur()
  }
})

api.onState(render)
void api.cmd('ready').then(() => api.cmd('state')).catch(() => {})
