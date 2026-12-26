import test from 'node:test'
import assert from 'node:assert/strict'
import { phoneLayout } from '../remote/layout.mjs'
import { windowPreset } from '../remote/display.mjs'

test('every fullscreen uses the complete safe area without cropping or stretching the phone', () => {
  for (const w of [280, 320, 360, 375, 390, 393, 414, 430, 440, 568, 600, 768, 844, 932, 1024, 1440]) {
    for (const h of [240, 280, 320, 375, 390, 440, 600, 667, 734, 763, 812, 844, 860, 932, 1024, 1366]) {
      for (const aspect of [
        9 / 20,
        9 / 16,
        9 / 21,
        1072 / 2400,
        1,
        3 / 4,
        4 / 3,
        16 / 9,
        20 / 9,
        2400 / 1072,
        21 / 9,
      ]) {
        const normal = phoneLayout(w, h, aspect, false)
        const full = phoneLayout(w, h, aspect, true)
        for (const box of [normal, full]) {
          assert.ok(box.x >= 0 && box.y >= 0)
          assert.ok(box.x + box.width <= w + 1e-6 && box.y + box.height <= h + 1e-6)
          assert.ok(Math.abs(box.width / box.height - aspect) < 1e-6)
          if (!box.overlay) {
            assert.ok(
              box.aside
                ? box.x + box.width <= w - box.bar + 0.01
                : box.y + box.height <= h - box.bar + 0.01,
            )
          }
        }
        assert.equal(normal.overlay, false)
        assert.ok(full.width >= normal.width && full.height >= normal.height)
        assert.equal(full.width, Math.min(w, h * aspect))
        if (full.overlay) {
          assert.ok(h - full.height < full.bar)
          assert.ok(h < 260 || w - full.width < full.bar)
        }
      }
    }
  }
})
test('window presets follow physical pixels with hysteresis on both sides of a boundary', () => {
  for (const [edge, expected] of [
    [640, 720],
    [720, 720],
    [721, 1080],
    [1380, 1600],
    [1680, 1920],
    [2200, 0],
  ])
    assert.equal(windowPreset(edge), expected)
  assert.equal(windowPreset(750, 720), 720)
  assert.equal(windowPreset(780, 720), 1080)
  assert.equal(windowPreset(705, 1080), 1080)
  assert.equal(windowPreset(655, 1080), 720)
  assert.equal(windowPreset(1870, 0), 0)
  assert.equal(windowPreset(1800, 0), 1920)
})
