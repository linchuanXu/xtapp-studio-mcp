import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEVICE_MODELS, LOCAL_IMAGE_MAX_BYTES, versionNote, deviceArgs, extractImages, listingArgs, manageArgs, mediaArgs, nextStepHint,
  readLocalImage, snapshotArgs, studioCommand, submitArgs,
} from './storeTools.mjs'

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('机型与 Studio 开放机型一致：国内外都有 x6；送审提示原样转给作者', () => {
  assert.deepEqual(DEVICE_MODELS, ['x4_pro', 'x4_classic', 'x4_neo', 'x6'])
  assert.match(nextStepHint('submit', { notices: ['X6 正式固件只到 2.40，已去掉；要支持就把 api 改到 2.40'] }), /X6 正式固件只到 2\.40/)
  assert.doesNotMatch(nextStepHint('submit', { notices: [] }), /notices/)
})

test('studioCommand：走 /preview/studio，成功取页面结果，失败带上 code', async () => {
  const sent = []
  const ok = await studioCommand(async (path, body) => { sent.push([path, body]); return { status: 'complete', studio: { action: 'store_get', result: { listingId: 'l-1' } } } }, 'store_get', {})
  assert.deepEqual(ok, { listingId: 'l-1' })
  assert.deepEqual(sent, [['/preview/studio', { action: 'store_get', args: {} }]])
  await assert.rejects(
    studioCommand(async () => ({ status: 'error', outcome: { status: 'error', error: '送审还缺：subtitle', code: 'LISTING_INCOMPLETE', details: { missing: ['subtitle'] } } }), 'submit', {}),
    (error) => error.code === 'LISTING_INCOMPLETE' && error.details.missing[0] === 'subtitle',
  )
  await assert.rejects(studioCommand(async () => ({ status: 'not_connected', message: '页面没开' }), 'store_get'), { code: 'not_connected' })
  await assert.rejects(studioCommand(async () => ({ status: 'queued_timeout' }), 'store_get'), { code: 'TIMEOUT' })
})

test('会改线上状态的工具没有 confirm 不发命令', () => {
  assert.throws(() => submitArgs({}), { code: 'CONFIRM_REQUIRED' })
  assert.throws(() => submitArgs({ confirm: 'yes' }), { code: 'CONFIRM_REQUIRED' })
  for (const action of ['withdraw', 'release', 'unlist', 'rollback']) {
    assert.throws(() => manageArgs({ action }), { code: 'CONFIRM_REQUIRED' }, action)
  }
  assert.throws(() => snapshotArgs({ action: 'restore', id: 'h-1' }), { code: 'CONFIRM_REQUIRED' })
  assert.deepEqual(submitArgs({ confirm: true, reviewNote: '首次上架', ignored: 1 }), ['submit', { confirm: true, reviewNote: '首次上架' }])
  assert.deepEqual(manageArgs({ action: 'versions' }), ['store_status', {}])
  assert.deepEqual(manageArgs({ action: 'rollback', confirm: true, submissionId: 's-1' }), ['store_rollback', { confirm: true, submissionId: 's-1' }])
  assert.deepEqual(snapshotArgs({ action: 'restore', confirm: true, id: 'h-1' }), ['snapshot_restore', { confirm: true, id: 'h-1' }])
  assert.throws(() => snapshotArgs({ action: 'restore', confirm: true }), { code: 'SNAPSHOT_REQUIRED' })
})

test('商店资料与推设备的参数映射', () => {
  assert.deepEqual(listingArgs({ action: 'get', title: 'x' }), ['store_get', {}])
  assert.deepEqual(listingArgs({ action: 'set', subtitle: '卖点', devices: ['x4_pro'], projectDir: '/p' }), ['store_set', { subtitle: '卖点', devices: ['x4_pro'] }])
  assert.throws(() => listingArgs({ action: 'set' }), { code: 'NOTHING_TO_SAVE' })
  assert.deepEqual(deviceArgs({ action: 'list_devices', deviceId: 'x' }), ['device_list', {}])
  assert.deepEqual(deviceArgs({ action: 'push', deviceId: 'dev-1' }), ['device_push', { deviceId: 'dev-1' }])
})

test('物料：本地图片读成 data URL，类型和大小有限制', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xtapp-store-test-'))
  await writeFile(join(dir, 'cover.png'), Buffer.from(PNG_B64, 'base64'))
  await writeFile(join(dir, 'notes.txt'), 'x')
  await writeFile(join(dir, 'huge.png'), Buffer.alloc(LOCAL_IMAGE_MAX_BYTES + 1))
  const [action, args] = await mediaArgs({ action: 'upload', kind: 'screenshot', slot: 3, sourcePath: 'cover.png' }, { projectDir: dir })
  assert.equal(action, 'media_upload')
  assert.equal(args.slot, 3)
  assert.equal(args.image, `data:image/png;base64,${PNG_B64}`)
  assert.equal((await mediaArgs({ action: 'upload', kind: 'screenshot', slot: 4, device: 'x4_classic', sourcePath: 'cover.png' }, { projectDir: dir }))[1].device, 'x4_classic')
  assert.equal((await mediaArgs({ action: 'upload', kind: 'icon', device: 'x4_classic', sourcePath: 'cover.png' }, { projectDir: dir }))[1].device, undefined)
  await assert.rejects(mediaArgs({ action: 'upload', kind: 'icon', sourcePath: 'notes.txt' }, { projectDir: dir }), { code: 'IMAGE_INVALID' })
  await assert.rejects(mediaArgs({ action: 'upload', kind: 'icon', sourcePath: 'huge.png' }, { projectDir: dir }), { code: 'IMAGE_TOO_LARGE' })
  await assert.rejects(mediaArgs({ action: 'upload', kind: 'icon' }, { projectDir: dir }), { code: 'IMAGE_REQUIRED' })
  await assert.rejects(readLocalImage(dir, 'missing.png'), { code: 'IMAGE_NOT_FOUND' })
  assert.deepEqual(await mediaArgs({ action: 'screenshot', slot: 7 }, { projectDir: dir }), ['media_screenshot', { slot: 7, returnImage: false }])
  assert.deepEqual(await mediaArgs({ action: 'remove', slot: 2 }, { projectDir: dir }), ['media_remove', { kind: 'screenshot', slot: 2 }])
  assert.deepEqual(await mediaArgs({ action: 'generate', kind: 'cover', subtitle: '卖点', returnImage: true }, { projectDir: dir }),
    ['media_generate', { kind: 'cover', returnImage: true, subtitle: '卖点' }])
})

test('结果里的图片存成本地文件、小图作为图片块，文字里不留 base64', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xtapp-store-out-'))
  const { result, images } = await extractImages({ kind: 'cover', image: `data:image/png;base64,${PNG_B64}`, widgets: [{ id: 'w', image: `data:image/png;base64,${PNG_B64}` }] }, { dir, label: 'media' })
  assert.equal(images.length, 2)
  assert.equal(images[0].mimeType, 'image/png')
  assert.ok((await stat(result.image.savedPath)).size > 0)
  assert.equal((await readFile(result.widgets[0].image.savedPath)).toString('base64'), PNG_B64)
  assert.doesNotMatch(JSON.stringify(result), /base64/)
})

test('下一步提示按新流程走', () => {
  assert.match(nextStepHint('store_get', { missingForSubmit: ['subtitle'] }), /subtitle/)
  assert.match(nextStepHint('device_push'), /Pushed Apps/)
  assert.match(nextStepHint('submit'), /review/)
  assert.equal(nextStepHint('store_status'), '')
})

test('送审后 Studio 存云把版本号加了一：提示把本地 manifest 跟上', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xtapp-store-ver-'))
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: '1.0.0' }))
  assert.match(await versionNote(dir, { cloudVersion: '1.0.1' }), /"version": "1\.0\.1"/)
  assert.equal(await versionNote(dir, { cloudVersion: '1.0.0' }), '')
  assert.equal(await versionNote(dir, {}), '')
  assert.equal(await versionNote(join(dir, 'missing'), { cloudVersion: '1.0.1' }), '')
})
