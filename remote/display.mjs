// Count frames after presentation. Android sends very few frames on a static screen.
export function frameRate(label) {
  let timer, count, start
  function reset() {
    clearInterval(timer)
    timer = undefined
    label.textContent = '— FPS'
  }
  reset()
  return {
    reset,
    tick() {
      if (timer === undefined) {
        count = 0
        start = performance.now()
        timer = setInterval(() => {
          const now = performance.now()
          label.textContent = Math.round((count * 1000) / (now - start)) + ' FPS'
          count = 0
          start = now
        }, 1000)
      }
      count++
    },
  }
}

const labels = {
  auto: '自动旋转',
  lock: '锁定当前方向',
  portrait: '竖屏',
  landscape: '横屏',
  reverse_landscape: '反向横屏',
  reverse_portrait: '倒置竖屏',
}

// The lock belongs to display 0 on Android. Never infer it from the browser viewport.
export function rotationPanel({ select, force, status, apply }, request) {
  select.replaceChildren(...Object.entries(labels).map(([value, name]) => new Option(name, value)))
  let supported = false,
    revision = 0
  function update() {
    force.disabled = select.disabled || select.value === 'auto' || !supported
    if (select.value === 'auto') force.checked = false
  }
  select.onchange = update
  async function sync(change) {
    const id = ++revision
    apply.disabled = select.disabled = force.disabled = true
    status.textContent = change ? '正在应用…' : '正在读取手机方向…'
    try {
      const result = await request(change || {})
      if (id !== revision) return
      select.value = result.mode
      supported = typeof result.forced === 'boolean'
      force.checked = !!result.forced
      const current = labels[result.actual]
      const fixed = result.mode !== 'auto'
      status.textContent = [
        fixed ? '已锁定' + labels[result.mode] : labels.auto,
        current && '当前' + current,
        fixed && current && result.mode !== result.actual && '应用指定了其他方向',
      ]
        .filter(Boolean)
        .join(' · ')
      select.disabled = false
      update()
    } catch {
      if (id !== revision) return
      status.textContent = '无法确认方向，请检查手机连接和系统支持。'
    } finally {
      if (id === revision) {
        apply.textContent = select.disabled ? '重新读取' : '应用方向'
        apply.disabled = false
      }
    }
  }
  apply.onclick = () =>
    void sync(
      select.disabled
        ? undefined
        : {
            mode: select.value,
            ...(supported ? { force: force.checked } : {}),
          },
    )
  return () => sync()
}
