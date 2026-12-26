// The same two rows are used by the local window and the authenticated
// remote. Mount once so periodic updates don't rebuild the sidebar.
export function resourcePanel(section) {
  const title = document.createElement('h2')
  title.textContent = '资源监控'
  section.append(title)

  function meter(name, description) {
    const row = document.createElement('div')
    const label = document.createElement('span')
    label.textContent = name
    const detail = document.createElement('small')
    const value = document.createElement('strong')
    const bar = document.createElement('progress')
    bar.max = 100
    bar.setAttribute('aria-label', name + '占用率')
    row.title = description
    row.append(label, detail, value, bar)
    section.append(row)
    return (percent, text) => {
      row.hidden = !Number.isFinite(percent) || percent < 0 || percent > 100
      if (row.hidden) return false
      if (detail.textContent !== text) detail.textContent = text
      if (value.textContent !== percent + '%') {
        value.textContent = percent + '%'
        bar.value = percent
      }
      return true
    }
  }

  const cpu = meter('CPU', '手机所有核心在最近采样间隔内的平均占用率')
  const ram = meter('内存', '手机已用内存与系统总内存，已用量按总量减可用量计算')
  const gib = (kib) => (kib / 1048576).toFixed(1)
  return (data) => {
    const cores = data?.cores
    const showCpu = cpu(data?.cpu_percent, Number.isInteger(cores) && cores > 0 ? cores + ' 核' : '')
    const { used_kib: used, total_kib: total } = data?.memory ?? {}
    const valid =
      Number.isSafeInteger(used) &&
      Number.isSafeInteger(total) &&
      total > 0 &&
      used >= 0 &&
      used <= total
    const showRam = ram(
      valid ? Math.round((100 * used) / total) : null,
      valid ? gib(used) + ' / ' + gib(total) + ' GiB' : '',
    )
    section.hidden = !showCpu && !showRam
  }
}

// Only the web page needs its own timer. The desktop already polls status.
export function watchResources(render, read) {
  let revision = 0
  let active = false
  let timer
  async function poll(id) {
    const data = await read().catch(() => null)
    if (id !== revision) return
    render(data)
    timer = setTimeout(() => poll(id), 2000)
  }
  return (visible) => {
    if (active === visible) return
    active = visible
    clearTimeout(timer)
    revision++
    if (active) void poll(revision)
    else render(null)
  }
}
