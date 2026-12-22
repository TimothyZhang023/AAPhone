import './style.css'
import { initIcons } from './ui'
import { Devices } from './device'
import { Inbox } from './inbox'
import { initLan } from './lan'

initIcons()
const devices = new Devices()
const inbox = new Inbox(devices)
initLan(devices)
devices.onChange = () => void inbox.update()

async function tick() {
  await devices.refresh()
  await inbox.update()
  window.setTimeout(tick, document.hidden ? 5500 : 1750)
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void devices.refresh().then(() => inbox.update())
})
void tick()
