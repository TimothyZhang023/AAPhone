import test from 'node:test'
import assert from 'node:assert/strict'
import { regionPoint, mapRegionPoint, tapDelay } from '../remote/timed-tap.mjs'

test('random sampling uses both axes across the entire selected rectangle', () => {
  const r = { left: 0.25, top: 0.5, right: 0.75, bottom: 1 }
  const samples = [0, 0.875, 0.9375, 0.125]
  const next = () => samples.shift()
  assert.deepEqual(regionPoint(r, 0, 'random', next), { x: 0.25, y: 0.9375 })
  assert.deepEqual(regionPoint(r, 0, 'random', next), { x: 0.71875, y: 0.5625 })
})

test('each delay applies symmetric variation and clamps the result to 10 ms', () => {
  assert.deepEqual(
    [0, 0.5, 0.999].map((value) => tapDelay(100, 30, () => value)),
    [70, 100, 130],
  )
  assert.equal(
    tapDelay(10, 30, () => 0),
    10,
  )
  assert.equal(
    tapDelay(100, 100, () => 0),
    10,
  )
  assert.equal(
    tapDelay(42, 0, () => 0.9),
    42,
  )
})

test('region samples are inside the selection and repeat as a reproducible nine-point test', () => {
  const r = { left: 0.2, top: 0.3, right: 0.4, bottom: 0.8 }
  const p = Array.from({ length: 9 }, (_, i) => regionPoint(r, i, 'coverage'))
  assert.equal(new Set(p.map(JSON.stringify)).size, 9)
  for (const v of p) assert.ok(v.x > r.left && v.x < r.right && v.y > r.top && v.y < r.bottom)
  assert.deepEqual(regionPoint(r, 9, 'coverage'), p[0])
  assert.deepEqual(regionPoint(r, 5, 'center'), p[0])
})

test('maps resized portrait and landscape coordinates and rejects geometry changes', () => {
  const p = { x: 0.25, y: 0.5 }
  assert.deepEqual(mapRegionPoint(p, { width: 1080, height: 2400 }, { width: 720, height: 1600 }), {
    x: 270,
    y: 1200,
  })
  assert.deepEqual(mapRegionPoint(p, { width: 2400, height: 1080 }, { width: 1600, height: 720 }), {
    x: 600,
    y: 540,
  })
  assert.equal(mapRegionPoint(p, { width: 2400, height: 1080 }, { width: 720, height: 1600 }), undefined)
})
