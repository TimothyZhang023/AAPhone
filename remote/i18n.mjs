import { chinese } from './messages.mjs'

const key = 'aaphone.language'
const translations = new Map(Object.entries(chinese))
const listeners = new Set()
let current = 'en'

export const language = () => current
export const normalizeLanguage = (value) => (value === 'zh-CN' ? value : 'en')

export function t(source, ...values) {
  const text = current === 'en' ? source : (translations.get(source) ?? source)
  // Insert data only after the lookup. Names, paths and notifications stay verbatim.
  return values.length ? text.replace(/\{(\d+)\}/g, (_, index) => String(values[index])) : text
}

// Errors can stay visible while the user changes language. Retain the formatter
// for the UI and the original Error.message for callers and protocol tests.
export function localizedError(format, options) {
  return Object.assign(new Error(format(), options), { format })
}

export function messageText(value) {
  if (typeof value === 'function') return value()
  return value?.format?.() ?? value?.message ?? value
}

export function onLanguageChange(update) {
  listeners.add(update)
  return () => listeners.delete(update)
}

export function setLanguage(value, remember = true) {
  const next = normalizeLanguage(value)
  let saved = true
  if (remember) {
    try {
      localStorage.setItem(key, next)
    } catch {
      saved = false
    }
  }
  if (current !== next) {
    current = next
    document.documentElement.lang = next
    for (const update of listeners) update()
  }
  return saved
}

export function languageMenu(menu, value = current) {
  menu.replaceChildren(new Option('English', 'en'), new Option('简体中文', 'zh-CN'))
  menu.value = normalizeLanguage(value)
  return menu
}

// Capture only author-marked text in the initial HTML. No live DOM scan or observer.
// Keep the original nodes so forms, password managers and streaming sessions stay intact.
export function bindLanguage(desktopMessages, warn) {
  if (desktopMessages) {
    for (const [en, zh] of Object.entries(desktopMessages)) translations.set(en, zh)
  }
  const labels = []
  for (const element of document.querySelectorAll('[data-i18n]')) {
    for (const attr of ['aria-label', 'title', 'placeholder', 'alt']) {
      const source = element.getAttribute(attr)
      if (source) labels.push(() => element.setAttribute(attr, t(source)))
    }
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue
      const original = node.data
      const source = original.trim().replace(/\s+/g, ' ')
      if (!translations.has(source)) continue
      labels.push(() => {
        node.data = original.replace(original.trim(), () => t(source))
      })
    }
  }
  const menus = document.querySelectorAll('select[data-language-menu]')
  for (const menu of menus) {
    languageMenu(menu)
    menu.onchange = () => {
      if (!setLanguage(menu.value))
        warn?.(t('Language changed for this session only. Allow local storage to keep it.'))
    }
  }
  onLanguageChange(() => {
    for (const update of labels) update()
    for (const menu of menus) menu.value = current
  })
  let preferred
  try {
    preferred = localStorage.getItem(key)
  } catch {
    // No stored preference. English is also the fallback for unsupported languages.
  }
  setLanguage(preferred, false)
  if (!desktopMessages) {
    window.addEventListener('storage', (event) => {
      if (event.key === key || event.key === null) setLanguage(event.newValue, false)
    })
  }
}
