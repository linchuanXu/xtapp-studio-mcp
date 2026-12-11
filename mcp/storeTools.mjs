// 上架类工具：推设备、商店资料与物料、送审、版本管理、工程快照、桌面组件预览。
// 插件不带任何账号凭据：动作经预览桥 /preview/studio 交给已登录的 Studio 预览页执行，
// 页面用作者自己的登录态调用商店接口。首次上架和新版本都只能「提交审核」，没有绕过审核的路径。
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { isFailedCommand } from './previewBridgeClient.mjs'

// 送审要先存云工作区，大工程可能要一会儿。
export const STUDIO_COMMAND_WAIT_MS = 120_000
// 本地图片原文上限（Proxy 对 args 限 6 MiB，base64 后约 5.4 MiB）。
export const LOCAL_IMAGE_MAX_BYTES = 4 * 1024 * 1024
// 不超过这么大的生成图直接作为图片块回给模型看，更大的只存本地。
export const INLINE_IMAGE_MAX_CHARS = 1_500_000

// 机型：与 Studio 开放机型（XTAPP_V2_OPEN_DEVICES）一致，国内外包相同。x6 的云端型号码是 ESP32S31_X6；
// 某地区还没开放 X6 时，商店资料勾不上（Studio 按本地区型号表拒），送审也会被 Proxy 去掉。
export const DEVICE_MODELS = ['x4_pro', 'x4_classic', 'x4_neo', 'x6']
// 商店详情图收这几款的画面，顺序 Pro → Classic → X6。
export const SCREENSHOT_DEVICE_MODELS = ['x4_pro', 'x4_classic', 'x6']
export const STORE_CATEGORIES_NOTE = 'Store categories (pick one id): makeityours, cozycorner, explore, simulation, stories, learning, everydayessentials. xtapp_store_listing get returns the live list.'
export const CONFIRM_NOTE = 'This changes what users see in the store. Ask the user first and pass confirm: true only after they agree.'

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

export class StudioToolError extends Error {
  constructor(message, code = '', details = undefined) {
    super(message)
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** send(path, body) 走 /preview/studio 并等结果；返回页面给的 result，失败抛带 code 的错误。 */
export async function studioCommand(send, action, args = {}) {
  const result = await send('/preview/studio', { action, args })
  if (result?.status === 'not_connected' || result?.status === 'no_project') {
    throw new StudioToolError(result.message || 'Studio preview page is not connected. Call run_xtapp_preview and keep the previewUrl tab open.', result.status)
  }
  if (result?.status === 'queued_timeout' || result?.status === 'timeout') {
    throw new StudioToolError('Studio accepted the command but did not answer in time. Check the preview tab, then retry.', 'TIMEOUT')
  }
  if (isFailedCommand(result) || result?.status !== 'complete') {
    const outcome = result?.outcome || {}
    throw new StudioToolError(outcome.error || result?.message || result?.error?.message || `Studio did not finish ${action}`, outcome.code || result?.code || '', outcome.details)
  }
  return result.studio?.result ?? {}
}

/** 本地图片 → data URL；只收 PNG / JPEG / WEBP，原文不超过 4 MiB。 */
export async function readLocalImage(projectDir, sourcePath) {
  const path = isAbsolute(sourcePath) ? sourcePath : resolve(projectDir, sourcePath)
  const mime = IMAGE_MIME[extname(path).toLowerCase()]
  if (!mime) throw new StudioToolError('Only PNG, JPEG or WEBP images can be uploaded', 'IMAGE_INVALID')
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) throw new StudioToolError(`Image not found: ${path}`, 'IMAGE_NOT_FOUND')
  if (info.size > LOCAL_IMAGE_MAX_BYTES) throw new StudioToolError(`Image is ${info.size} bytes; the limit is ${LOCAL_IMAGE_MAX_BYTES}`, 'IMAGE_TOO_LARGE')
  return `data:${mime};base64,${(await readFile(path)).toString('base64')}`
}

/** 把结果里的 data URL 图存成本地 PNG，换成路径；小图另作为图片块回给模型。 */
export async function extractImages(value, { dir = join(tmpdir(), 'xtapp-store-media'), label = 'image' } = {}) {
  const images = []
  let index = 0
  async function walk(node, name) {
    if (typeof node === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(node)) {
      const match = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(node)
      await mkdir(dir, { recursive: true })
      const ext = match[1] === 'image/jpeg' ? 'jpg' : match[1].split('/')[1]
      const savedPath = join(dir, `${label}-${name}-${Date.now()}-${index++}.${ext}`)
      await writeFile(savedPath, Buffer.from(match[2], 'base64'))
      if (match[2].length <= INLINE_IMAGE_MAX_CHARS) images.push({ type: 'image', data: match[2], mimeType: match[1] })
      return { savedPath }
    }
    if (Array.isArray(node)) return Promise.all(node.map((item, i) => walk(item, `${name}${i}`)))
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, item] of Object.entries(node)) out[key] = await walk(item, key)
      return out
    }
    return node
  }
  const result = await walk(value, label)
  return { result, images }
}

function requireConfirm(confirm) {
  if (confirm !== true) throw new StudioToolError(CONFIRM_NOTE, 'CONFIRM_REQUIRED')
}

// ---- 每个工具的动作映射（纯函数，便于测试） ----

export function deviceArgs({ action, deviceId }) {
  if (action === 'list_devices') return ['device_list', {}]
  return ['device_push', deviceId ? { deviceId } : {}]
}

const LISTING_KEYS = ['title', 'subtitle', 'description', 'gameplay', 'category', 'releaseNotes', 'languages', 'devices', 'releaseMode', 'privacyAccepted', 'platformTermsAccepted', 'slug']

export function listingArgs(input = {}) {
  if (input.action === 'get') return ['store_get', {}]
  const fields = Object.fromEntries(LISTING_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]))
  if (!Object.keys(fields).length) throw new StudioToolError('Pass at least one listing field to set', 'NOTHING_TO_SAVE')
  return ['store_set', fields]
}

export async function mediaArgs(input = {}, { projectDir }) {
  const { action, kind } = input
  if (action === 'screenshot') return ['media_screenshot', { slot: input.slot, returnImage: input.returnImage === true }]
  if (action === 'remove') return ['media_remove', { kind: 'screenshot', slot: input.slot }]
  if (action === 'upload') {
    if (!input.sourcePath) throw new StudioToolError('upload needs sourcePath (a local PNG/JPEG/WEBP)', 'IMAGE_REQUIRED')
    const args = { kind, slot: input.slot, image: await readLocalImage(projectDir, input.sourcePath) }
    if (kind === 'screenshot' && input.device) args.device = input.device
    return ['media_upload', args]
  }
  const args = { kind, returnImage: input.returnImage === true }
  if (input.title !== undefined) args.title = input.title
  if (input.subtitle !== undefined) args.subtitle = input.subtitle
  if (input.force !== undefined) args.force = input.force
  return ['media_generate', args]
}

export function submitArgs(input = {}) {
  requireConfirm(input.confirm)
  const args = { confirm: true }
  for (const key of ['reviewNote', 'releaseNotes', 'privacyAccepted', 'platformTermsAccepted']) {
    if (input[key] !== undefined) args[key] = input[key]
  }
  return ['submit', args]
}

const MANAGE_ACTIONS = {
  status: 'store_status',
  versions: 'store_status',
  withdraw: 'store_withdraw',
  release: 'store_release',
  unlist: 'store_unlist',
  rollback: 'store_rollback',
}

export function manageArgs(input = {}) {
  const action = MANAGE_ACTIONS[input.action]
  if (!action) throw new StudioToolError(`Unknown action ${input.action}`, 'ACTION_UNKNOWN')
  if (action === 'store_status') return [action, {}]
  requireConfirm(input.confirm)
  return [action, { confirm: true, ...(input.submissionId ? { submissionId: input.submissionId } : {}) }]
}

export function snapshotArgs(input = {}) {
  if (input.action === 'list') return ['snapshot_list', {}]
  if (input.action === 'create') return ['snapshot_create', input.title ? { title: input.title } : {}]
  requireConfirm(input.confirm)
  if (!input.id) throw new StudioToolError('restore needs the snapshot id from list', 'SNAPSHOT_REQUIRED')
  return ['snapshot_restore', { confirm: true, id: input.id }]
}

/** 存云时 Studio 会把没改过的版本号加一；本地 manifest.json 不跟上，下次同步会把版本改回去，再送审就被拒。 */
export async function versionNote(projectDir, result = {}) {
  const cloud = String(result.cloudVersion || result.version || '').trim()
  if (!cloud) return ''
  const local = await readFile(join(projectDir, 'manifest.json'), 'utf8').then((text) => String(JSON.parse(text).version || '')).catch(() => '')
  if (!local || local === cloud) return ''
  return `Studio saved this version as ${cloud} (local manifest.json says ${local}). Set "version": "${cloud}" in the local manifest.json now; otherwise the next sync puts ${local} back and the next submission is refused for not raising the version.`
}

// 送审前后给 AI 的下一步提示，按新流程：写代码 → 预览 → 商店物料 → 推设备自测 → 送审 → 查版本。
export function nextStepHint(action, result = {}) {
  if (action === 'store_get' && result.missingForSubmit?.length) return `Before submit_xtapp_for_review, fill: ${result.missingForSubmit.join(', ')}.`
  if (action === 'device_push') return 'Ask the user to open the app from Pushed Apps on the device and check it. Do not operate the device for them.'
  if (action === 'submit') {
    const notices = Array.isArray(result.notices) ? result.notices.filter(Boolean) : []
    const told = notices.length ? ` Tell the user these store notices word for word: ${notices.join(' / ')}` : ''
    return `Submitted for review. Track it with xtapp_store_manage action=status; the store shows it only after review passes.${told}`
  }
  if (action === 'snapshot_restore') return 'Call pull_xtapp_studio_source with overwrite: true to bring the restored source back to the worktree.'
  return ''
}
