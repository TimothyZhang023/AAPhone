import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'
import { language, normalizeLanguage, t } from '../remote/i18n.mjs'
import { chinese } from '../remote/messages.mjs'
import { desktopChinese } from '../src/messages.ts'
import { companionLabels, companionStrings } from '../scripts/companion-labels.mjs'

const read = (path) => readFileSync(path, 'utf8')
const desktop = { ...chinese, ...desktopChinese }
const slots = (text) => Array.from(text.matchAll(/\{(\d+)\}/g), ([, index]) => Number(index)).sort()

test('English is the default and fallback. Substitutions never become format strings', () => {
  assert.equal(language(), 'en')
  for (const value of [null, '', 'en', 'zh', 'auto', 'xx', 'toString']) {
    assert.equal(normalizeLanguage(value), 'en')
  }
  assert.equal(normalizeLanguage('zh-CN'), 'zh-CN')
  assert.equal(t('Unknown label'), 'Unknown label')
  assert.equal(t('{0} · {1}', 'Memory {1} $&', 'Connected'), 'Memory {1} $& · Connected')
})

test('English and Chinese templates preserve the same slots and cover literal UI calls', () => {
  for (const key of Object.keys(desktopChinese)) assert.ok(!Object.hasOwn(chinese, key), key)
  for (const [source, translation] of Object.entries(desktop)) {
    assert.ok(translation.trim(), source)
    assert.deepEqual(slots(source), slots(translation), source)
  }
  for (const [folder, dictionary] of [
    ['remote', chinese],
    ['src', desktop],
  ]) {
    for (const name of readdirSync(folder).filter((file) => /\.(mjs|ts)$/.test(file))) {
      const file = folder + '/' + name
      const root = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest)
      function check(node) {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 't'
        ) {
          const [key, ...args] = node.arguments
          if (ts.isStringLiteralLike(key)) {
            const context = file + ' · ' + key.text
            assert.ok(Object.hasOwn(dictionary, key.text), context)
            assert.equal(args.length, Math.max(-1, ...slots(key.text)) + 1, context)
          }
        }
        ts.forEachChild(node, check)
      }
      check(root)
    }
  }
})

test('Android resource keys, format parameters and acceptance labels agree in both languages', () => {
  const resources = ['values', 'values-zh'].map((folder) => {
    const xml = read('android/app/src/main/res/' + folder + '/strings.xml')
    const entries = [...xml.matchAll(/<string name="(\w+)">([^<]+)<\/string>/g)]
    const labels = Object.fromEntries(entries.map(([, key, value]) => [key, value.replace(/\s+/g, ' ')]))
    assert.equal(entries.length, Object.keys(labels).length)
    return labels
  })
  const [en, zh] = resources
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  const args = (s) => (s.match(/%\d+\$[sd]/g) ?? []).sort()
  for (const key of Object.keys(en)) assert.deepEqual(args(en[key]), args(zh[key]), key)
  const pkg = 'dev.aaphone.bridge'
  for (const [i, labels] of companionStrings.entries()) {
    for (const [key, text] of Object.entries(labels)) assert.equal(resources[i][key], text, key)
    const node = { package: pkg, text: labels.send_test }
    assert.equal(companionLabels([node]), labels)
    assert.throws(() => companionLabels([{ ...node, package: 'other.app' }]))
  }
  assert.throws(() =>
    companionLabels(companionStrings.map((s) => ({ package: pkg, text: s.send_test }))),
  )
})
