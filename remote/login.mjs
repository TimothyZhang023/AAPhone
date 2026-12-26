// Keep the form available to password managers while the initial status request is in flight.
export function bindLogin({ api, unlock, start, signedOut, notify }) {
  const $ = (id) => document.getElementById(id)
  const login = $('login')
  const loginForm = $('login-form')
  const password = $('password')
  const showPassword = $('show-password')
  const remember = $('remember')
  const connect = $('connect')
  function revealPassword(show) {
    if (show === (password.type === 'text')) return
    const label = show ? '隐藏' : '显示'
    password.type = show ? 'text' : 'password'
    showPassword.textContent = label
    showPassword.setAttribute('aria-label', label + '密码')
  }
  function hide(submitted = false) {
    if (!loginForm.isConnected) return
    login.hidden = true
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
    $('error').textContent = message
    $('error').hidden = !message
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
      signedOut(e.message)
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
