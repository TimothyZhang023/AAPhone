import { language, t } from '../remote/i18n.mjs'
import {
  createElement,
  type IconNode,
  Blocks,
  Plus,
  Settings2,
  RefreshCw,
  Smartphone,
  ChevronsUpDown,
  ScanLine,
  Keyboard,
  LayoutGrid,
  ScanSearch,
  Bell,
  Settings,
  Volume1,
  Volume2,
  VolumeX,
  Sun,
  Power,
  ChevronRight,
  ChevronDown,
  Pause,
  Play,
  Maximize,
  Minimize,
  LoaderCircle,
  Wifi,
  PlugZap,
  Triangle,
  Circle,
  Square,
  RotateCw,
  Zap,
  Trash2,
  Search,
  ListFilter,
  X,
  Database,
  ArrowUpRight,
  BellRing,
  Cable,
  Check,
  Copy,
  CircleCheck,
  Download,
  FileUp,
  MousePointerClick,
  SquareTerminal,
  CircleAlert,
  AppWindow,
  BatteryFull,
  BatteryCharging,
  BatteryLow,
  LockKeyhole,
} from 'lucide'

const icons: Record<string, IconNode> = {
  Blocks,
  Plus,
  Settings2,
  RefreshCw,
  Smartphone,
  ChevronsUpDown,
  ScanLine,
  Keyboard,
  LayoutGrid,
  ScanSearch,
  Bell,
  Settings,
  Volume1,
  Volume2,
  VolumeX,
  Sun,
  Power,
  ChevronRight,
  ChevronDown,
  Pause,
  Play,
  Maximize,
  Minimize,
  LoaderCircle,
  Wifi,
  PlugZap,
  Triangle,
  Circle,
  Square,
  RotateCw,
  Zap,
  Trash2,
  Search,
  ListFilter,
  X,
  Database,
  ArrowUpRight,
  BellRing,
  Cable,
  Check,
  Copy,
  CircleCheck,
  Download,
  FileUp,
  MousePointerClick,
  SquareTerminal,
  CircleAlert,
  AppWindow,
  BatteryFull,
  BatteryCharging,
  BatteryLow,
  LockKeyhole,
}
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}
export const icon = (name: string, className = '') =>
  createElement(icons[name], {
    width: 18,
    height: 18,
    'stroke-width': 1.8,
    'aria-hidden': 'true',
    class: className,
  })
export function initIcons() {
  for (const node of document.querySelectorAll<HTMLElement>('[data-icon]')) {
    node.replaceWith(icon(node.dataset.icon!, node.className))
  }
}
export function setIcon(button: HTMLElement, name: string, label: string) {
  button.replaceChildren(icon(name))
  button.setAttribute('aria-label', label)
  button.title = label
}
export type Task = () => unknown
export function button(label: string, task: Task, cls = 'btn', symbol?: string) {
  const b = el('button', cls)
  b.type = 'button'
  if (symbol) b.append(icon(symbol))
  b.append(document.createTextNode(label))
  b.onclick = () => void run(task, b)
  return b
}
export function input(placeholder: string, value = '', type = 'text') {
  const node = el('input', 'field')
  node.placeholder = placeholder
  node.setAttribute('aria-label', placeholder)
  node.value = value
  node.type = type
  node.autocomplete = 'off'
  node.spellcheck = false
  return node
}
export function field(title: string, node: HTMLElement) {
  const box = el('label', 'field-label')
  box.append(el('span', '', title), node)
  return box
}
export function note(text: string, cls = 'hint') {
  return el('p', cls, text)
}
export function line(title: string, value: string) {
  const row = el('div', 'kv')
  row.append(el('span', '', title), el('strong', '', value))
  return row
}
export function check(text: string, checked = false) {
  const holder = el('label', 'check')
  const control = el('input')
  control.type = 'checkbox'
  control.checked = checked
  holder.append(control, document.createTextNode(text))
  return { holder, control }
}
const dialog = $<HTMLDialogElement>('dialog')
export const body = $('dialog-body')
export const foot = $('dialog-foot')
let dialogId = 0
export function show(title: string, wide = false) {
  dialogId++
  const id = dialogId
  $('toast').hidden = true
  $('dialog-title').textContent = title
  $('dialog-error').hidden = true
  dialog.classList.toggle('wide', wide)
  body.replaceChildren()
  foot.replaceChildren()
  body.scrollTop = 0
  if (!dialog.open) dialog.showModal()
  return () => dialog.open && id === dialogId
}
export function close() {
  dialog.close()
}
export function error(err: unknown) {
  const message = err instanceof Error ? err.message : String(err)
  if (dialog.open) {
    const box = $('dialog-error')
    box.textContent = message
    box.hidden = false
  } else toast(message, true)
}
export async function run(task: Task, btn?: HTMLButtonElement) {
  if (btn?.disabled) return
  const id = dialogId
  if (btn) btn.disabled = true
  $('dialog-error').hidden = true
  try {
    await task()
  } catch (e) {
    if (id === dialogId) error(e)
  } finally {
    if (btn) btn.disabled = false
  }
}
export function bind(id: string, task: Task) {
  $(id).onclick = () => void run(task)
}
let toastId = 0
export function toast(text: string, isError = false) {
  const box = $('toast')
  const layer = dialog.open ? dialog : document.body
  if (box.parentElement !== layer) layer.append(box)
  box.hidden = false
  box.classList.toggle('error', isError)
  box.replaceChildren(icon(isError ? 'CircleAlert' : 'CircleCheck'), el('span', '', text))
  window.clearTimeout(toastId)
  toastId = window.setTimeout(
    () => {
      box.hidden = true
    },
    isError ? 6500 : 3500,
  )
}
export function copyButton(value: string, text = t('Copy')) {
  return button(
    text,
    async () => {
      await navigator.clipboard.writeText(value)
      toast(t('Copied to clipboard'))
    },
    'btn',
    'Copy',
  )
}
export function localDate(t: number, short = false) {
  const date = new Date(t)
  return date.toLocaleString(language(), {
    ...(short ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    ...(short ? {} : { second: '2-digit' }),
    hour12: false,
  })
}
bind('close-dialog', close)
dialog.addEventListener('click', (e) => {
  const box = dialog.getBoundingClientRect()
  if (
    e.target === dialog &&
    (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
  )
    close()
})
