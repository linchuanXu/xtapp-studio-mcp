import test from 'node:test'
import assert from 'node:assert/strict'
import { budgetFiles, capStructured, capText, fileIndex, parseImageDataUrl, withoutDataUrl, MAX_STRUCTURED_CHARS, MAX_TEXT_CHARS } from './resultLimits.mjs'

test('capText keeps short text and truncates long text', () => {
  assert.equal(capText('hi'), 'hi')
  const out = capText('x'.repeat(MAX_TEXT_CHARS + 10))
  assert.ok(out.length < MAX_TEXT_CHARS + 200)
  assert.match(out, /truncated: 10 more characters/)
})

test('capStructured drops large fields but keeps scalars', () => {
  const small = { a: 1 }
  assert.equal(capStructured(small), small)
  const out = capStructured({ id: 'clock', count: 3, files: { big: 'x'.repeat(MAX_STRUCTURED_CHARS) } })
  assert.equal(out.id, 'clock')
  assert.equal(out.count, 3)
  assert.equal(out.files, undefined)
  assert.equal(out.truncated, true)
  assert.ok(JSON.stringify(out).length < MAX_STRUCTURED_CHARS)
})

test('budgetFiles inlines preferred and small files within budget', () => {
  const files = { 'main.lua': 'a'.repeat(100), 'data/quotes.json': 'q'.repeat(1000), 'b.lua': 'b'.repeat(50) }
  const { inline, omitted } = budgetFiles(files, { perFile: 500, total: 10000, preferred: ['main.lua'] })
  assert.deepEqual(Object.keys(inline), ['main.lua', 'b.lua'])
  assert.deepEqual(omitted, [{ path: 'data/quotes.json', chars: 1000 }])
  const tight = budgetFiles(files, { perFile: 500, total: 120, preferred: ['main.lua'] })
  assert.deepEqual(Object.keys(tight.inline), ['main.lua'])
  assert.deepEqual(fileIndex({ z: 'zz', a: 'a' }), [{ path: 'a', chars: 1 }, { path: 'z', chars: 2 }])
})

test('screenshot dataUrl is split and stripped', () => {
  assert.deepEqual(parseImageDataUrl('data:image/png;base64,QUJD'), { mimeType: 'image/png', data: 'QUJD' })
  assert.equal(parseImageDataUrl('nope'), null)
  assert.deepEqual(withoutDataUrl({ dataUrl: 'x', width: 480 }), { width: 480 })
})
