import { localizedError, t } from './i18n.mjs'
import { PendingText } from './input.mjs'
// Browser-only protocol. Authentication and UI recovery are supplied by the page.
export function createClient({ revision, visible, expired, notify }) {
  let pending = Promise.resolve()
  const text = new PendingText()

  async function api(path, body) {
    const id = revision()
    const options = { credentials: 'same-origin', cache: 'no-store', headers: { 'x-aaphone': '1' } }
    if (body !== undefined) {
      options.method = 'POST'
      options.headers['Content-Type'] = 'application/json'
      options.body = JSON.stringify(body)
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15000)
    try {
      const result = await fetch('/api/' + path, { ...options, signal: ctrl.signal })
      if (result.status === 401) {
        if (path !== 'login' && id === revision()) expired()
        throw localizedError(() =>
          path === 'login'
            ? t('Incorrect password. Try again.')
            : t('Your session expired. Sign in again.'),
        )
      }
      if (result.status === 429)
        throw localizedError(() =>
          path === 'login'
            ? t('Too many attempts. Try again later.')
            : t('The device is busy. Try again later.'),
        )
      if (result.status === 409)
        throw localizedError(() => t('The shared phone disconnected or changed.'))
      if (result.status === 422)
        throw localizedError(() => t('Action unconfirmed. Check your screen or the input field.'))
      if (!result.ok) throw localizedError(() => t("Can't connect. Check AAPhone on your computer."))
      return result
    } catch (e) {
      if (e.name === 'AbortError' || e instanceof TypeError)
        throw localizedError(() => t('Connection lost. Check the computer and your local network.'), {
          cause: e,
        })
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  // Send once, in order. A failed input can have reached Android; never replay it.
  function action(data, isCurrent) {
    const id = revision()
    if (isCurrent) text.clear()
    else if (text.append(data, id)) return pending
    const active = isCurrent ?? (() => id === revision())
    pending = pending.then(async () => {
      text.clear(data)
      if (!active() || !visible()) return false
      try {
        await api('input', data)
        return true
      } catch (e) {
        if (active()) notify(e.message)
        return false
      }
    })
    return pending
  }

  return { api, action, idle: () => pending }
}
