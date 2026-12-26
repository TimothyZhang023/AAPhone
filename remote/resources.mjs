import { onLanguageChange, t } from './i18n.mjs'
// The same two rows are used by the local window and the authenticated
// remote. Mount once so periodic updates don't rebuild the sidebar.
export function resourcePanel(section) {
  const title = document.createElement('h2')
  function heading() {
    title.textContent = t('Resources')
  }
  heading()
  onLanguageChange(heading)
  section.append(title)

  function meter(name, description) {
    const row = document.createElement('div')
    const label = document.createElement('span')
    const detail = document.createElement('small')
    const value = document.createElement('strong')
    const bar = document.createElement('progress')
    bar.max = 100
    function labels() {
      label.textContent = t(name)
      bar.setAttribute('aria-label', t('{0} usage', t(name)))
      row.title = t(description)
    }
    labels()
    onLanguageChange(labels)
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

  const cpu = meter('CPU', 'Average use across all phone CPU cores during the last sample')
  const ram = meter(
    'Memory',
    'Used and total memory on the phone. Used memory excludes available memory.',
  )
  const gib = (kib) => (kib / 1048576).toFixed(1)
  let latest
  onLanguageChange(() => render(latest))
  return render
  function render(data) {
    latest = data
    const cores = data?.cores
    const showCpu = cpu(
      data?.cpu_percent,
      Number.isInteger(cores) && cores > 0 ? t('{0} cores', cores) : '',
    )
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
