import { onLanguageChange, t } from './i18n.mjs'
import { bindWorkspace, fitPhoneFrame, resolutionMenu } from './display.mjs'

// Compare both ways of docking the strip. In fullscreen controls may use
// empty space, but may never shrink the largest uncropped image.
export function phoneLayout(w, h, aspect, full) {
  const bar = full ? 44 : 48
  const largest = Math.min(w, h * aspect)
  const side = h >= 260 && w > bar ? Math.min(w - bar, h * aspect) : 0
  const bottom = Math.min(w, Math.max(1, h - bar) * aspect)
  const best = Math.max(side, bottom)
  const overlay = full && best < largest - 0.01
  const aside = !overlay && side >= bottom
  const width = Math.max(1, full ? largest : best)
  const height = width / aspect
  const x = Math.min((w - width) / 2, w - width - (aside ? bar : 0))
  const y = Math.min((h - height) / 2, h - height - (!aside && !overlay ? bar : 0))
  return { width, height, x: Math.max(0, x), y: Math.max(0, y), aside, overlay, bar }
}

const $ = (id) => document.getElementById(id)
const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi))

// Only a near-exact aspect match needs a floating control. Its hit area
// stays away from Android gesture edges and it can be moved with one finger.
function floatingControls(root, toolbar) {
  const handle = $('handle')
  let horizontal = 1,
    vertical = 0.27,
    grab,
    moved = false
  function reveal(open) {
    root.classList.toggle('controls-open', open)
    handle.setAttribute('aria-expanded', String(open))
    handle.setAttribute('aria-label', open ? t('Hide stream controls') : t('Show stream controls'))
    handle.querySelector('use').setAttribute('href', open ? '#i-close' : '#i-menu')
  }
  function position() {
    handle.style.setProperty('--handle-x', String(horizontal))
    handle.style.setProperty('--handle-y', String(vertical))
  }
  handle.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary) return
    e.preventDefault()
    moved = false
    const rect = handle.getBoundingClientRect()
    grab = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: rect.left,
      top: rect.top,
      area: handle.parentElement.getBoundingClientRect(),
    }
    handle.setPointerCapture(e.pointerId)
  }
  handle.onpointermove = (e) => {
    if (grab?.id !== e.pointerId) return
    const dx = e.clientX - grab.x,
      dy = e.clientY - grab.y
    if (!moved && Math.hypot(dx, dy) < 6) return
    moved = true
    // The rail is inset 12 px on all sides, plus room for expanded controls.
    const area = grab.area
    horizontal = clamp((grab.left + dx - area.left - 12) / Math.max(1, area.width - 68), 0, 1)
    vertical = clamp((grab.top + dy - area.top - 12) / Math.max(1, area.height - 116), 0, 1)
    position()
  }
  onLanguageChange(() => reveal(root.classList.contains('controls-open')))
  const toggle = () => reveal(!root.classList.contains('controls-open'))
  handle.onpointerup = (e) => {
    if (grab?.id !== e.pointerId) return
    // A quick touch immediately after a drag can lose its synthetic click.
    // Finish it on pointerup. Keyboard and assistive clicks still work.
    if (!moved && Math.hypot(e.clientX - grab.x, e.clientY - grab.y) < 6) toggle()
    grab = undefined
  }
  handle.onpointercancel = handle.onlostpointercapture = (e) => {
    if (grab?.id === e.pointerId) grab = undefined
  }
  handle.onclick = (e) => {
    if (!e.detail) toggle()
  }
  root.addEventListener(
    'pointerdown',
    (e) => {
      if (
        root.classList.contains('controls-open') &&
        !toolbar.contains(e.target) &&
        !handle.contains(e.target)
      )
        reveal(false)
    },
    true,
  )
  position()
  return () => {
    if (root.classList.contains('controls-open')) reveal(false)
  }
}

export function bindLayout({
  monitor,
  cancel,
  changed,
  resized,
  readRotation,
  extent = () => $('display'),
}) {
  const root = $('remote'),
    canvas = $('display'),
    view = $('view'),
    frame = $('frame')
  const toolbar = $('toolbar'),
    tools = $('tools')
  const collapse = floatingControls(root, toolbar)
  const panels = bindWorkspace(root)
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches
  const touch = matchMedia('(pointer: coarse) and (hover: none)')
  let full = false,
    cinema = false,
    layoutFrame,
    pc,
    edge = 0
  let rotationVisible = false
  function showStats() {
    return (
      root.classList.contains('with-panel') || (tools.open && !pc && tools.dataset.section === 'status')
    )
  }
  function dockSettings(open = tools.open) {
    const slot = !open && root.classList.contains('with-inspector') ? $('dock') : $('sheet-slot')
    const form = $('stream-controls')
    if (form.parentElement !== slot) slot.append(form)
  }
  function updatePanels() {
    dockSettings()
    const stats = tools.open && !pc && tools.dataset.section === 'status'
    const rail = stats ? $('phone-status') : $('quick')
    if ($('summary').parentElement !== rail) rail.prepend($('summary'), $('resources'))
    monitor(!canvas.hidden && showStats())
    const rotation = tools.open && (pc || tools.dataset.section === 'device')
    if (rotation && !rotationVisible) readRotation()
    rotationVisible = rotation
  }
  function selectSection(name) {
    tools.dataset.section = name
    for (const b of $('sections').querySelectorAll('button'))
      b.setAttribute('aria-pressed', String(b.dataset.section === name))
    tools.scrollTop = 0
    updatePanels()
  }
  for (const b of $('sections').querySelectorAll('button'))
    b.onclick = () => selectSection(b.dataset.section)
  tools.addEventListener('close', updatePanels)
  function showTools(direction = false) {
    cancel()
    dockSettings(true)
    tools.showModal()
    selectSection(direction ? 'device' : 'picture')
    if (direction) $('connect-screen').scrollIntoView({ block: 'center' })
  }

  function fit() {
    const size = extent()
    if (root.hidden || !size.width || !size.height) return
    const css = getComputedStyle(root)
    const w = root.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
    const h = root.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
    if (w < 1 || h < 1) return
    const desktop = !full && !touch.matches && w >= 800 && h >= 570
    if (cinema && !desktop) setCinema(false)
    const aspect = size.width / size.height
    panels(desktop && !cinema ? aspect : null, w, h)
    if (pc !== desktop) {
      pc = desktop
      root.classList.toggle('pc', pc)
      root.classList.toggle('pocket', !pc)
      tools.classList.toggle('handheld', !pc)
      toolbar.classList.toggle('stage-tools', pc)
      frame.classList.toggle('phone', pc)
      if (pc) $('full-slot').append($('fullscreen'))
      else $('leave').before($('fullscreen'))
      resolutionMenu($('quality'), pc ? 'toolbar' : 'compact')
    }
    updatePanels()
    if (pc) {
      edge = fitPhoneFrame(frame, view, size.width, size.height)
    } else {
      const rect = phoneLayout(w, h, aspect, full)
      root.classList.toggle('aside', rect.aside)
      root.classList.toggle('compact', rect.aside && w - rect.width < 156)
      root.classList.toggle('overlay', rect.overlay)
      if (!rect.overlay) collapse()
      root.style.setProperty('--strip', rect.bar + 'px')
      root.style.setProperty(
        '--side-space',
        Math.max(rect.bar, Math.min(96, w - rect.x - rect.width)) + 'px',
      )
      frame.style.width = rect.width + 'px'
      frame.style.height = rect.height + 'px'
      frame.style.setProperty('--x', rect.x + 'px')
      frame.style.setProperty('--y', rect.y + 'px')
      edge = Math.round(Math.max(rect.width, rect.height) * window.devicePixelRatio)
    }
    resized(edge)
  }

  // A software keyboard can pan and shrink only the visual viewport.
  // Move the explicit text editor, leaving the video and touch map alone.
  const composer = $('composer')
  function placeComposer() {
    if (!composer.open) return
    const viewport = window.visualViewport
    const height = viewport?.height || window.innerHeight
    const top = Math.max(0, viewport?.offsetTop || 0)
    const bottom = Math.max(0, window.innerHeight - height - top)
    composer.style.setProperty('--visible-top', top + 'px')
    composer.style.setProperty('--keyboard-inset', bottom + 'px')
    composer.classList.toggle('short', height < 370)
  }

  function viewportChanged() {
    cancelAnimationFrame(layoutFrame)
    layoutFrame = requestAnimationFrame(() => {
      placeComposer()
      // An installed iOS page can expose a larger paintable area than
      // 100dvh. Never put the lower gesture edge outside that area.
      if (installed) {
        const available = window.innerHeight
        const large = document.documentElement.getBoundingClientRect().height
        const reachable =
          large > available && document.elementFromPoint(window.innerWidth / 2, large - 1)
        root.style.setProperty('--app-height', (reachable ? large : available) + 'px')
      }
      fit()
    })
  }
  onLanguageChange(() => {
    resolutionMenu($('quality'), pc ? 'toolbar' : 'compact')
    labelFocus(cinema)
  })
  function labelFocus(enabled) {
    const button = $('focus')
    button.title = enabled ? t('Exit focus mode') : t('Focus mode')
    button.setAttribute('aria-label', button.title)
  }
  function setCinema(enabled) {
    cancel()
    cinema = enabled
    document.body.classList.toggle('focus', cinema || full)
    root.classList.toggle('cinema', cinema)
    const b = $('focus')
    b.querySelector('use').setAttribute('href', enabled ? '#i-shrink' : '#i-expand')
    labelFocus(enabled)
    viewportChanged()
  }
  function setFull(enabled) {
    if (full === enabled) return
    cancel()
    collapse()
    full = enabled
    document.body.classList.toggle('focus', enabled)
    document.body.classList.toggle('full', enabled)
    changed(enabled)
    fit()
    viewportChanged()
  }
  function exit() {
    if (cinema) setCinema(false)
    if (!full) return
    setFull(false)
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else if (document.webkitFullscreenElement) document.webkitExitFullscreen?.()
  }
  $('focus').onclick = () => setCinema(!cinema)
  $('fullscreen').onclick = async () => {
    setFull(true)
    const page = document.documentElement
    try {
      if (page.requestFullscreen) await page.requestFullscreen()
      else page.webkitRequestFullscreen?.()
    } catch {
      // Browser or OS policy can deny native fullscreen. Keep the same
      // immersive layout within the visible browser viewport.
    }
  }
  $('leave').onclick = exit
  for (const name of ['fullscreenchange', 'webkitfullscreenchange']) {
    document.addEventListener(name, () => {
      if (!document.fullscreenElement && !document.webkitFullscreenElement) setFull(false)
    })
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (full || cinema) && !document.querySelector('dialog[open]')) exit()
  })
  document.documentElement.classList.toggle('installed', !!installed)
  new ResizeObserver(fit).observe(view)
  window.addEventListener('resize', viewportChanged)
  window.addEventListener('pageshow', viewportChanged)
  window.visualViewport?.addEventListener('resize', viewportChanged)
  window.visualViewport?.addEventListener('scroll', placeComposer)
  touch.addEventListener('change', viewportChanged)
  viewportChanged()
  return {
    fit,
    exit,
    showTools,
    showStats,
    placeComposer,
  }
}
