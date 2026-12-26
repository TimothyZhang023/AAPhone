import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '../remote/client.mjs'

function browser() {
  const state = { revision: 1, visible: true, expirations: 0, messages: [] }
  const client = createClient({
    revision: () => state.revision,
    visible: () => state.visible,
    expired: () => state.expirations++,
    notify: (message) => state.messages.push(message),
  })
  return { client, state }
}

test('only a current, authenticated request can expire the browser session', async (t) => {
  const { client, state } = browser()
  const response = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', () => response.promise)
  const previous = client.api('status')
  state.revision++
  response.resolve(new Response(null, { status: 401 }))
  await assert.rejects(previous, /session expired/)
  await assert.rejects(client.api('login', {}), /Incorrect password/)
  assert.equal(state.expirations, 0)
  await assert.rejects(client.api('status'), /session expired/)
  assert.equal(state.expirations, 1)
})

test('input is sent in order and stale queued actions are discarded across a reconnect', async (t) => {
  const { client, state } = browser()
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  const sent = []
  t.mock.method(globalThis, 'fetch', (_, options) => {
    sent.push(JSON.parse(options.body).key)
    started.resolve()
    return sent.length === 1 ? response.promise : new Response()
  })
  const press = (key) => client.action({ op: 'key', key })
  const first = press('back')
  const stale = press('home')
  await started.promise
  assert.deepEqual(sent, ['back'])
  state.revision++
  const next = press('wake')
  response.resolve(new Response(null, { status: 409 }))
  await client.idle()
  assert.deepEqual(await Promise.all([first, stale, next]), [false, false, true])
  assert.deepEqual(sent, ['back', 'wake'])
  assert.deepEqual(state.messages, [])
  state.visible = false
  assert.equal(await press('home'), false)
  assert.deepEqual(sent, ['back', 'wake'])
})

test('a failed input is reported once, never replayed, and does not block the queue', async (t) => {
  const { client, state } = browser()
  const request = t.mock.method(globalThis, 'fetch', async () => new Response())
  request.mock.mockImplementationOnce(async () => {
    throw new TypeError('offline')
  })
  const first = client.action({ op: 'key', key: 'back' })
  const next = client.action({ op: 'key', key: 'home' })
  assert.deepEqual(await Promise.all([first, next]), [false, true])
  assert.equal(request.mock.callCount(), 2)
  assert.equal(state.messages.length, 1)
  assert.match(state.messages[0], /Connection lost/)
})
