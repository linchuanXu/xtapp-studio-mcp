import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

// Studio 推荐的 manifest.api：开放机型里线上正式固件支持到的最高版本（Proxy XTAPP_FIRMWARE_API_MAX）。
// 契约和知识库可能更新；用更新的接口时才往上提，并提醒线上固件可能还不支持（装不上、送审被拦）。
// 固件正式发版、Studio 的 XTAPP_FALLBACK_RECOMMENDED_API 上调时一起改。
export const RECOMMENDED_API = '2.41'
export const API_VERSION_NOTE = `Set manifest.api to the version Studio recommends, currently ${RECOMMENDED_API} (the newest the shipped device firmware supports). Raise it only when the app uses an API that needs a newer version, and then tell the user the shipped firmware may not support it yet: the app may not install, and store review refuses it until the firmware update ships.`

const TEXT_FILE = /\.(lua|json|md|txt|tsv)$/i
const BINARY_FILE = /\.(xic|png|jpe?g|webp)$/i

export const TEMPLATE_GET_NOTE = 'Above are the text sources and the asset inventory (no binary contents). The templates are API 2.x source; build on them directly. ' + API_VERSION_NOTE
export const TEMPLATE_COPY_NOTE = `The public catalog exports text sources only; import missing image/XIC assets in Studio. The templates are API 2.x source; the copied manifest.api is set to ${RECOMMENDED_API}. ${API_VERSION_NOTE}`

function posixRelative(prefix, name) {
  return [prefix, name].filter(Boolean).join('/').split(sep).join('/')
}

export async function readStoreTemplate(dir) {
  const files = {}
  const assets = []
  const walk = async (current, prefix = '') => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const relative = posixRelative(prefix, entry.name)
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute, relative)
        continue
      }
      const info = await stat(absolute)
      if (BINARY_FILE.test(entry.name) || relative.startsWith('assets/') || relative.startsWith('raw/')) {
        assets.push({ path: relative, bytes: info.size })
        continue
      }
      if (TEXT_FILE.test(entry.name)) files[relative] = await readFile(absolute, 'utf8')
    }
  }
  await walk(dir)
  assets.sort((a, b) => a.path.localeCompare(b.path))
  let api = null
  try { api = JSON.parse(files['manifest.json']).api || null } catch { /* manifest 缺失或损坏时不报 api */ }
  return { dir, files, assets, api }
}

/** 复制出的模板改成推荐的 manifest.api（只改 api 一个字段）。没有或读不懂 manifest.json 时不动，返回 null。 */
export async function pinTemplateApi(dir, api = RECOMMENDED_API) {
  const path = join(dir, 'manifest.json')
  let manifest
  try {
    manifest = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null
  if (manifest.api === api) return api
  manifest.api = api
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`)
  return api
}
