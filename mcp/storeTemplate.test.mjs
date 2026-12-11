import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readStoreTemplate, TEMPLATE_GET_NOTE } from './storeTemplate.mjs'

test('get 模板列出素材路径但不内联二进制', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xtapp-template-'))
  try {
    await mkdir(join(root, 'assets'))
    await writeFile(join(root, 'manifest.json'), '{"entry":"index.lua"}\n')
    await writeFile(join(root, 'index.lua'), 'function on_draw() end\n')
    await writeFile(join(root, 'assets', 'hero.xic'), 'binary-xic')
    const template = await readStoreTemplate(root)
    assert.equal(template.files['index.lua'], 'function on_draw() end\n')
    assert.equal(template.files['assets/hero.xic'], undefined)
    assert.deepEqual(template.assets, [{ path: 'assets/hero.xic', bytes: 10 }])
    assert.match(TEMPLATE_GET_NOTE, /API 2\.x/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('复制出的模板改成推荐的 manifest.api，说明不再写「最新版」', async () => {
  const { pinTemplateApi, RECOMMENDED_API, TEMPLATE_COPY_NOTE } = await import('./storeTemplate.mjs')
  const { readFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'xtapp-template-api-'))
  try {
    await writeFile(join(root, 'manifest.json'), '{"app_id":"t","api":"2.17","entry":"index.lua"}\n')
    assert.equal(await pinTemplateApi(root), RECOMMENDED_API)
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest, { app_id: 't', api: RECOMMENDED_API, entry: 'index.lua' })
    assert.equal(await pinTemplateApi(join(root, 'missing')), null)
    assert.match(TEMPLATE_GET_NOTE, new RegExp(`currently ${RECOMMENDED_API.replace('.', '\\.')}`))
    assert.match(TEMPLATE_COPY_NOTE, /firmware may not support it yet/)
    assert.doesNotMatch(TEMPLATE_COPY_NOTE + TEMPLATE_GET_NOTE, /newest 2\.x/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
