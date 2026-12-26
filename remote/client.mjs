// Browser-only protocol. Authentication and UI recovery are supplied by the page.
export function createClient({ revision, visible, expired, notify }) {
  let pending = Promise.resolve()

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
        throw Error(path === 'login' ? '访问密码不正确，请重试。' : '登录已过期，请重新连接。')
      }
      if (result.status === 429)
        throw Error(path === 'login' ? '尝试过多，请稍后再试。' : '设备繁忙，请稍后再试。')
      if (result.status === 409) throw Error('分享的手机已断开或已切换。')
      if (result.status === 422) throw Error('操作未确认，请检查屏幕或输入框。')
      if (!result.ok) throw Error('暂时无法连接，请检查电脑端。')
      return result
    } catch (e) {
      if (e.name === 'AbortError' || e instanceof TypeError)
        throw Error('连接中断，请检查电脑与局域网。', { cause: e })
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  // Send once, in order. A failed input can have reached Android; never replay it.
  function action(data, isCurrent) {
    const id = revision()
    const active = isCurrent ?? (() => id === revision())
    pending = pending.then(async () => {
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
