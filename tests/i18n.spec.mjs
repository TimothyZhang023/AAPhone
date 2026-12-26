import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { chinese } from '../remote/messages.mjs'
import { desktopChinese } from '../src/messages.ts'

for (const file of ['index.html', 'remote/index.html']) {
  test(file + ' marked labels and accessibility attributes have translations', async ({ page }) => {
    const html = readFileSync(file, 'utf8')
    const labels = await page.evaluate((markup) => {
      const doc = new DOMParser().parseFromString(markup, 'text/html')
      const labels = []
      for (const node of doc.querySelectorAll('[data-i18n]')) {
        for (const attr of ['title', 'aria-label', 'placeholder', 'alt']) {
          const text = node.getAttribute(attr)
          if (text) labels.push(text)
        }
        // Metric placeholders are identical in both languages. Their tooltips are translated.
        if (node.id === 'fps' || node.id === 'bandwidth') continue
        for (const child of node.childNodes) {
          if (child.nodeType === Node.TEXT_NODE && child.data.trim())
            labels.push(child.data.trim().replace(/\s+/g, ' '))
        }
      }
      return { lang: doc.documentElement.lang, labels }
    }, html)
    const messages = file.startsWith('remote/') ? chinese : { ...chinese, ...desktopChinese }
    expect(labels.lang).toBe('en')
    expect(labels.labels.length).toBeGreaterThan(20)
    expect(labels.labels.filter((key) => !Object.hasOwn(messages, key))).toEqual([])
  })
}
