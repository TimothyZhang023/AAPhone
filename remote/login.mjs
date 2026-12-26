import { messageText, onLanguageChange, t } from './i18n.mjs'
// Keep the form available to password managers while the initial status request is in flight.
export function bindLogin({ api, unlock, start, signedOut, notify }) {
  const $ = (id) => document.getElementById(id)
  const login = $('login')
  const loginForm = $('login-form')
  const password = $('password')
  const showPassword = $('show-password')
  const remember = $('remember')
  const connect = $('connect')
  // The form is detached after sign-in. Keep the node for language changes while streaming.
  const error = $('error')
  let issue = ''
  onLanguageChange(() => {
    labelPassword(password.type === 'text')
    if (!error.hidden) error.textContent = messageText(issue)
  })
  function revealPassword(show) {
    if (show === (password.type === 'text')) return
    password.type = show ? 'text' : 'password'
    labelPassword(show)
  }
  function labelPassword(show) {
    showPassword.textContent = show ? t('Hide') : t('Show')
    showPassword.setAttribute('aria-label', show ? t('Hide password') : t('Show password'))
  }
  function hide(submitted = false) {
    if (!loginForm.isConnected) return
    login.hidden = true
    issue = ''
    error.hidden = true
    // Signal a completed sign-in to password managers before clearing the detached fields.
    loginForm.remove()
    if (submitted) {
      try {
        history.replaceState(history.state, '')
      } catch {
        // A web view may restrict the History API. The session is already active.
      }
    }
    password.value = ''
    remember.checked = false
  }

  function show(message = '') {
    if (!loginForm.isConnected) login.append(loginForm)
    revealPassword(false)
    login.hidden = false
    issue = message
    error.textContent = messageText(message)
    error.hidden = !message
  }

  showPassword.onclick = () => revealPassword(password.type === 'password')
  loginForm.onsubmit = async (e) => {
    e.preventDefault()
    if (login.hidden || connect.disabled) return
    unlock()
    revealPassword(false)
    connect.disabled = true
    try {
      await api('login', { password: password.value, remember: remember.checked })
      hide(true)
      await start()
    } catch (e) {
      signedOut(e)
    } finally {
      connect.disabled = false
    }
  }
  $('logout').onclick = async () => {
    try {
      await api('logout', {})
      signedOut()
    } catch (e) {
      notify(e.message)
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) revealPassword(false)
  })
  window.addEventListener('pagehide', () => {
    password.value = ''
  })

  return {
    show,
    hide,
    get visible() {
      return !login.hidden
    },
  }
}
