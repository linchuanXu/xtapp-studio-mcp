import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { PLUGIN_VERSION, describePreviewReady, pluginClientName, displayNameFromManifest, previewCommandWaitMs, requireProjectDir } from './previewReady.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { loadOrCreatePreviewSession, previewRunPath, previewSessionFileForProject, readLastPreviewSession, rememberLastPreviewSession } from './previewSession.mjs'
import { readProjectSnapshot, resolveProjectDir } from './projectSnapshot.mjs'
import { isInsideRoot, looksAbsolute, samePath } from './projectPath.mjs'
import { overwriteNote, pushProjectSnapshot, snapshotPushState, withProjectPushLock } from './previewSourceSync.mjs'
import { describeStudioAssets, selectPullItems, splitExportBatches, writeExportedItems, writeStudioConfiguration } from './studioPull.mjs'
import { tapPreviewTarget } from './previewTap.mjs'
import { appFileBytes, deleteAppFile, listAppFiles, readAppFile, writeAppFile } from './appFiles.mjs'
import { resolveStudioOrigin } from './regionConfig.mjs'
import { API_VERSION_NOTE, pinTemplateApi, readStoreTemplate, RECOMMENDED_API, TEMPLATE_GET_NOTE, TEMPLATE_COPY_NOTE } from './storeTemplate.mjs'
import { searchSections } from './knowledgeSearch.mjs'
import {
  CONFIRM_NOTE, DEVICE_MODELS, SCREENSHOT_DEVICE_MODELS, STORE_CATEGORIES_NOTE, STUDIO_COMMAND_WAIT_MS as STORE_COMMAND_WAIT_MS, StudioToolError,
  deviceArgs, extractImages, listingArgs, manageArgs, mediaArgs, nextStepHint, snapshotArgs, studioCommand, submitArgs, versionNote,
} from './storeTools.mjs'
import { budgetFiles, capStructured, capText, fileIndex, parseImageDataUrl, withoutDataUrl, MAX_TEXT_CHARS } from './resultLimits.mjs'
import {
  classifyPreviewBridgeError,
  describeSourceSync,
  formatDroppedAssets,
  isFailedCommand,
  previewRequestTimeoutMs,
  unwrapPreviewEnvelope,
} from './previewBridgeClient.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STORE_DIR = process.env.XTAPP_CATALOG_SOURCE_DIR ? resolve(process.env.XTAPP_CATALOG_SOURCE_DIR) : join(ROOT, 'catalog', 'templates')
const CATALOG_INDEX = join(ROOT, 'catalog', 'index.json')
const KNOWLEDGE_INDEX = join(ROOT, 'knowledge', 'index.json')
const WIDGET_URI = 'ui://widget/xtapp/studio.html'
const sourceWatchers = new Map()
const lastPushed = new Map()
const STUDIO_COMMAND_WAIT_MS = 10_000
const EXPORT_WAIT_MS = 20_000

const server = new McpServer({ name: 'xtapp-studio', version: PLUGIN_VERSION }, {
  instructions: `New apps use XTApp Lua API 2.x. ${API_VERSION_NOTE} API 2.x apps install only on devices running the Gancao (甘草) firmware; say so when the user asks about installing. Use XTApp public contract knowledge before guessing APIs. If the user has not named a folder or app, quote this sentence in the language the user writes in and wait. English: Create todo-list in this folder and make a todo app that can add, complete, and delete. Classic uses d-pad and OK. Pro also supports touch. X6 is touch only, with a back key. 中文：在当前文件夹新建 todo-list，做一款能添加、完成、删除的待办。Classic 用方向键和 OK，Pro 也能点，X6 只能点、有返回键。 After they say it, write ./todo-list (or the path they named). If the current directory is already an XTApp, use it. After project changes, call run_xtapp_preview with that folder's absolute path as projectDir, not the parent workspace. Open the exact previewUrl: Cursor must use its built-in browser MCP and keep that tab open; other hosts give the URL to the user. If a login page appears, stop and let the user sign in; do not fill credentials. Do not click the simulator DOM; use send_xtapp_preview_input and send_xtapp_preview_touch. Do not overwrite an unrelated Studio project; overwrite a named existing project only when the user explicitly asks, with overwriteProjectId on run_xtapp_preview. Sync never deletes images that exist only in Studio (uploaded or generated there); when the user asks to delete such an image, pass its key in deleteAssets on run_xtapp_preview. If a result lists images Studio kept and the user has not mentioned them, tell the user once; use pull_xtapp_studio_source to bring them into the worktree. Public store tools inspect and copy only the checked-in standard app templates. Those templates are API 2.x source and can be built on directly. Keep ctx.state (2.2 saves it automatically). Do not keep ev.state, ctx.longtask, ctx:save(), or matte. Every callback has a time budget (on_load 10000 ms, on_draw and others 5000 ms, on_leave 3000 ms (older firmware: 2000/1500/1000); device Lua is about 100x slower than a desktop), and going over it quits the app without saving. Call ctx.budget:extend() at the start of any work whose length is uncertain: AI search, Monte Carlo, simulation, offline settlement, level generation, bulk JSON or text layout, opening many font sizes the first time. Never compute in on_draw; on_leave and the lock screen cannot extend. Search knowledge for time budget. Every collection that grows with use (undo stacks, history, records, logs, chat, caches, generated content) needs a cap that drops the oldest entries; appending forever works on a desktop but crashes the device out of memory or loses the save after weeks of use. ctx.state holds only the current snapshot (board, progress, settings, scores), never undo stacks or history: keep undo in a local variable and persistent history in capped ctx.storage files. To publish: preview → xtapp_store_listing → xtapp_store_media → push_xtapp_to_device for the user to test on their device → submit_xtapp_for_review (only after the user agrees; always goes through store review) → xtapp_store_manage status.`
})

// 每条结果都限长：stdio 一行过大会让宿主断开插件。
function textResult(text, details = {}, extraContent = []) {
  return { content: [{ type: 'text', text: capText(text) }, ...extraContent], structuredContent: capStructured(details) }
}

function safeAppId(value) {
  const id = String(value || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid XTApp template id')
  return id
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function publicApps() {
  if (!process.env.XTAPP_CATALOG_SOURCE_DIR && existsSync(CATALOG_INDEX)) return readJson(CATALOG_INDEX)
  if (!existsSync(STORE_DIR)) return []
  const entries = await readdir(STORE_DIR, { withFileTypes: true })
  const result = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(STORE_DIR, entry.name)
    const manifestPath = join(dir, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = await readJson(manifestPath)
      const readmePath = join(dir, 'README.md')
      result.push({
        id: entry.name,
        appId: manifest.app_id || entry.name,
        name: manifest.display_name || manifest.name || entry.name,
        version: manifest.version || null,
        api: manifest.api || null,
        description: existsSync(readmePath) ? (await readFile(readmePath, 'utf8')).split('\n').find(Boolean) || '' : '',
      })
    } catch { /* Ignore incomplete catalog entries. */ }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id))
}

async function templateFiles(id) {
  const dir = join(STORE_DIR, safeAppId(id))
  const info = await stat(dir).catch(() => null)
  if (!info?.isDirectory()) throw new Error(`Public template not found: ${id}`)
  return readStoreTemplate(dir)
}

// 知识只从提交的 knowledge/index.json 检索；索引只收 Lua API 2.x（契约条文 + Studio 作者指南）。
async function contractSearch(query, { limit = 6, topic = '' } = {}) {
  const needle = String(query || '').trim().toLowerCase()
  if (!needle || !existsSync(KNOWLEDGE_INDEX)) return []
  const knowledge = await readJson(KNOWLEDGE_INDEX)
  const rows = []
  for (const entry of knowledge.entries || []) {
    if (topic && entry.topic !== topic) continue
    for (const { section, score } of searchSections(String(entry.content || ''), needle, entry.keywords)) {
      rows.push({
        score,
        topic: entry.topic || 'overview',
        version: entry.version,
        source: entry.source || 'unknown',
        sourcePath: entry.sourcePath || entry.source,
        line: section.line,
        excerpt: section.text.length > 6000 ? `${section.text.slice(0, 6000)}\n…` : section.text,
      })
    }
  }
  // 同分时 Studio 作者指南排在契约前：指南里的代码按契约校验过，能直接照抄。
  const guideFirst = (row) => (row.source === 'public-contract' ? 1 : 0)
  return rows.sort((a, b) => b.score - a.score || guideFirst(a) - guideFirst(b) || a.sourcePath.localeCompare(b.sourcePath) || a.line - b.line)
    .slice(0, Math.max(1, Math.min(10, limit))).map(({ score, ...row }) => row)
}

registerAppResource(server, 'xtapp-studio-widget', WIDGET_URI, {
  title: 'XTApp Studio Preview',
  description: 'Live XTApp project preview and contract/store status.',
  _meta: {
    ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: ['data:'] } },
    'openai/widgetDescription': 'Shows the current XTApp preview and its contract/store context.',
    'openai/widgetPrefersBorder': true,
    'openai/widgetCSP': { connect_domains: [], resource_domains: ['data:'] },
  },
}, async () => ({ contents: [{ uri: WIDGET_URI, mimeType: RESOURCE_MIME_TYPE, text: await readFile(join(ROOT, 'widget', 'index.html'), 'utf8') }] }))

registerAppTool(server, 'render_xtapp_studio_widget', {
  title: 'Render XTApp Studio Preview',
  description: 'Open or refresh the native right-side XTApp Studio preview widget for the active project.',
  inputSchema: { projectDir: z.string().trim().optional() },
  _meta: { ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] }, 'openai/outputTemplate': WIDGET_URI, 'openai/widgetAccessible': true },
}, async (input = {}) => textResult('XTApp Studio preview widget ready.', { projectDir: input.projectDir ? resolve(input.projectDir) : null, widget: WIDGET_URI }))

server.registerTool('search_xtapp_knowledge', { description: 'Search the public XTApp Lua API 2.x contract and guides. Classify the question first and optionally filter by topic. Each hit is the whole heading section, so use that section instead of asking for a shorter excerpt. Search covers API 2.x only.', inputSchema: { query: z.string().min(1), topic: z.enum(['input', 'graphics', 'runtime', 'manifest', 'network', 'assets', 'ui', 'studio-preview', 'overview']).optional(), limit: z.number().int().min(1).max(10).optional() } }, async ({ query, topic, limit }) => {
  const results = await contractSearch(query, { limit, topic })
  return textResult(JSON.stringify(results, null, 2), { query, topic: topic || null, api: '2.x', count: results.length, results })
})

server.registerTool('list_xtapp_store_apps', { description: 'List public XTApp apps available as checked-in templates. Each item carries its manifest api. The checked-in official apps are API 2.x source.', inputSchema: { query: z.string().optional() } }, async ({ query = '' }) => {
  const apps = await publicApps()
  const filtered = query ? apps.filter((app) => JSON.stringify(app).toLowerCase().includes(query.toLowerCase())) : apps
  return textResult(JSON.stringify(filtered, null, 2), { count: filtered.length, apps: filtered, catalogIndexPresent: existsSync(CATALOG_INDEX), templateDirPresent: existsSync(STORE_DIR) })
})

server.registerTool('get_xtapp_store_template', { description: 'Inspect a public XTApp template: text sources plus an asset inventory without binary contents. The templates are API 2.x source. ' + API_VERSION_NOTE, inputSchema: { id: z.string().min(1) } }, async ({ id }) => {
  const template = await templateFiles(id)
  // 大模板（如 7.8 MB 的语录钟）只内联入口和小文件，其余给路径，复制后本地读。
  const { inline, omitted } = budgetFiles(template.files, { preferred: ['manifest.json', 'main.lua', 'app.lua', 'README.md'] })
  const omittedNote = omitted.length ? `${omitted.length} large text file(s) are listed in omittedFiles without contents; call copy_xtapp_store_template and read them locally.` : null
  const payload = { id, files: inline, omittedFiles: omitted, assets: template.assets, note: [TEMPLATE_GET_NOTE, omittedNote].filter(Boolean).join(' ') }
  return textResult(JSON.stringify(payload, null, 2), {
    id,
    fileCount: Object.keys(template.files).length,
    inlineFileCount: Object.keys(inline).length,
    fileIndex: fileIndex(template.files),
    assetCount: template.assets.length,
    sourceDir: template.dir,
    runnableCopy: 'copy_xtapp_store_template',
    note: payload.note,
  })
})

server.registerTool('copy_xtapp_store_template', { description: 'Copy a public XTApp template (the public catalog exports text sources only: lua/json/md/txt/tsv; binary assets are copied only when the template source has them, otherwise import them in Studio) into a new directory inside the explicitly selected project. The destination must not already exist. The templates are API 2.x source. ' + API_VERSION_NOTE, inputSchema: { id: z.string().min(1), projectDir: z.string().trim(), destination: z.string().trim().optional() } }, async ({ id, projectDir, destination }) => {
  const template = await templateFiles(id)
  const base = await resolveProjectDir(requireProjectDir(projectDir))
  const relativeDestination = String(destination || `templates/${safeAppId(id)}`).trim()
  if (!relativeDestination || looksAbsolute(relativeDestination) || relativeDestination.split(/[\\/]/).includes('..')) throw new Error('Template destination must be a relative path inside the project and must not contain ..')
  const target = resolve(base, relativeDestination)
  if (!isInsideRoot(base, target, process.platform, { allowRoot: false })) throw new Error('Template destination escapes the project directory')
  if (existsSync(target)) throw new Error(`Template destination already exists; choose another directory to avoid overwriting: ${relativeDestination}`)
  await cp(template.dir, target, { recursive: true, force: false, errorOnExist: true })
  // 复制出来的模板按 Studio 推荐的版本写 manifest.api（模板源是 2.x 旧版本，契约最新版线上固件可能还不支持）。
  const api = await pinTemplateApi(target, RECOMMENDED_API)
  return textResult(`Copied public template ${id} to ${relativeDestination}. ${TEMPLATE_COPY_NOTE}`, { id, destination: target, sourceDir: template.dir, api: api || template.api || null, templateApi: template.api || null, note: TEMPLATE_COPY_NOTE })
})

// 本进程选中的工程 session。没选过时不回落到全局默认 session（预览页不在那条上，会误报未连接），
// 而是接着用最近一次任何进程选中的工程；一次都没选过就提示先 run_xtapp_preview。
let previewSession = ''
let projectSelected = false

/** 带 projectDir 的工具先切到该工程自己的 session，返回规范化后的工程根目录。 */
async function selectProjectSession(projectDir) {
  const root = await resolveProjectDir(requireProjectDir(projectDir))
  previewSession = await loadOrCreatePreviewSession(await previewSessionFileForProject(root))
  projectSelected = true
  await rememberLastPreviewSession(previewSession).catch(() => {})
  return root
}

/** 不带 projectDir 的工具：传了就切过去，没传就沿用本进程或最近一次选中的工程。 */
async function selectToolSession(projectDir) {
  if (String(projectDir || '').trim()) return selectProjectSession(projectDir)
  if (!projectSelected) previewSession = await readLastPreviewSession()
  return null
}

function studioOrigin() {
  return resolveStudioOrigin()
}

// 后台监听自己带着所属工程的 session 同步，不抢走前台工具正在用的那条。
const sessionScope = new AsyncLocalStorage()

function previewSessionId() {
  return sessionScope.getStore() || previewSession
}

function previewPageUrl() {
  const sessionId = previewSessionId()
  return sessionId ? `${studioOrigin()}/studio/preview?preview=1&session=${encodeURIComponent(sessionId)}` : ''
}

const NO_PROJECT_MESSAGE = 'No project selected yet: call run_xtapp_preview with the project\'s absolute path (or pass projectDir to this tool) before sending keys, capturing, or checking status.'

function withPreviewMeta(result = {}) {
  return { ...result, sessionId: result.sessionId || previewSessionId(), previewUrl: previewPageUrl() }
}

async function bridgeRequest(path, body = {}, method = 'POST', timeoutMs = previewRequestTimeoutMs(path.split('?')[0])) {
  const origin = studioOrigin()
  const sessionId = previewSessionId()
  if (!sessionId) return withPreviewMeta({ status: 'no_project', message: NO_PROJECT_MESSAGE })
  const url = new URL(path, `${origin}/`)
  if (method === 'GET') url.searchParams.set('sessionId', sessionId)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { method, headers: { 'content-type': 'application/json' }, signal: controller.signal, ...(method === 'GET' ? {} : { body: JSON.stringify({ ...body, sessionId, pluginVersion: PLUGIN_VERSION, pluginClient: pluginClientName(server.server.getClientVersion()) }) }) })
    const payload = await response.json().catch(() => null)
    if (payload && typeof payload === 'object') {
      const data = unwrapPreviewEnvelope(payload)
      return withPreviewMeta(data)
    }
    if (!response.ok) throw new Error(`Studio preview bridge failed: HTTP ${response.status}`)
    throw new Error('Invalid preview bridge response')
  } catch (error) {
    return withPreviewMeta(classifyPreviewBridgeError(error, origin))
  } finally {
    clearTimeout(timeout)
  }
}

async function syncProjectSource(projectDir, { overwriteProjectId = '' } = {}) {
  const root = await resolveProjectDir(projectDir)
  const scoped = await loadOrCreatePreviewSession(await previewSessionFileForProject(root))
  return sessionScope.run(scoped, () => syncProjectSourceScoped(root, { overwriteProjectId }))
}

async function syncProjectSourceScoped(projectDir, { overwriteProjectId = '' } = {}) {
  return withProjectPushLock(projectDir, async () => {
    const snapshot = await readProjectSnapshot(projectDir)
    const previous = lastPushed.get(snapshot.projectDir)
    const result = await pushProjectSnapshot(snapshot, (path, body) => bridgeRequest(path, body), { previous, overwriteProjectId })
    if (result?.revision) {
      lastPushed.set(snapshot.projectDir, snapshotPushState(snapshot, result.revision))
      const watcher = sourceWatchers.get(snapshot.projectDir)
      if (watcher) watcher.lastRevision = snapshot.revision
    }
    return result
  })
}

async function awaitCommand(path, body = {}, waitMs = previewCommandWaitMs(path)) {
  const queued = await bridgeRequest(path, body)
  if (isFailedCommand(queued)) return queued
  if (!queued?.commandId || queued.status === 'not_connected') return queued
  const query = `/preview/result?commandId=${encodeURIComponent(queued.commandId)}`
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    const result = await bridgeRequest(query, {}, 'GET')
    if (isFailedCommand(result) || result?.status === 'complete') return result
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  return { ...queued, status: 'queued_timeout', message: 'Studio accepted the command but has not reported a result yet' }
}

function previewReadyResult(result, { displayName = '', commandStatus = result?.status } = {}) {
  const ready = describePreviewReady({
    connectedStatus: result?.outcome?.status || result?.status,
    commandStatus,
    previewUrl: previewPageUrl(),
    displayName,
    message: result?.message,
  })
  return { ...result, ...ready, displayName: ready.displayName }
}

// 同步之后删掉用户点名的 Studio 图；其余 Studio 自己的图同步时保留。
async function deleteStudioAssets(keys = []) {
  if (!keys.length) return {}
  const result = await awaitCommand('/preview/delete', { keys }, STUDIO_COMMAND_WAIT_MS)
  if (isFailedCommand(result) || result?.status !== 'complete') {
    return { deleteError: result?.message || result?.outcome?.error || result?.status || 'unknown' }
  }
  return { deleted: result.deleted || [], deleteMissing: result.missing || [] }
}

function studioAssetNote(result = {}) {
  return [
    describeStudioAssets(result),
    result.deleteError ? `Failed to delete Studio images: ${result.deleteError}` : '',
  ].filter(Boolean).join('\n')
}

async function pullStudioSource({ projectDir, paths, keys, overwrite = false }) {
  const root = await selectProjectSession(projectDir)
  return withProjectPushLock(root, async () => {
    const snapshot = await readProjectSnapshot(root)
    const listed = await awaitCommand('/preview/catalog', {}, STUDIO_COMMAND_WAIT_MS)
    const catalog = listed?.catalog
    if (!catalog || typeof catalog !== 'object') {
      return { ...listed, projectDir: snapshot.projectDir, message: listed?.message || `Studio did not report its project catalog (${listed?.status || 'unknown'}). Make sure the preview page is open and up to date.` }
    }
    if (!samePath(catalog.codexWorktreeDir, snapshot.projectDir)) {
      return {
        status: 'not_linked',
        projectDir: snapshot.projectDir,
        message: `The project open in Studio ("${catalog.name || catalog.projectId}") is not linked to this directory. Call run_xtapp_preview so Studio opens the matching project, then pull again.`,
      }
    }
    const selection = selectPullItems({ snapshot, catalog, paths, keys, overwrite })
    const written = []
    const errors = []
    for (const batch of splitExportBatches(selection, catalog)) {
      const result = await awaitCommand('/preview/export', batch, EXPORT_WAIT_MS)
      if (!result?.export || isFailedCommand(result)) {
        errors.push(result?.message || result?.outcome?.error || result?.status || 'unknown')
        continue
      }
      written.push(...await writeExportedItems(snapshot.projectDir, result.export, snapshot))
      selection.missing.push(...(result.export.missing || []))
    }
    const configurationPath = await writeStudioConfiguration(snapshot.projectDir, catalog)
    if (configurationPath) written.push(configurationPath)
    const lines = [
      written.length ? `Pulled ${written.length} items from Studio: ${written.join(', ')}` : 'Nothing to pull.',
      selection.skipped.length ? `Local copies differ and were not overwritten: ${selection.skipped.join(', ')} (pull again with overwrite: true to use the Studio version)` : '',
      selection.missing.length ? `Not in Studio: ${selection.missing.join(', ')}` : '',
      errors.length ? `Some exports failed: ${errors.join('; ')}` : '',
      written.length ? 'Images were written to assets/ as .xic and are owned by the worktree from now on.' : '',
    ]
    return {
      status: errors.length ? 'partial' : 'pulled',
      projectDir: snapshot.projectDir,
      written,
      skipped: selection.skipped,
      missing: selection.missing,
      errors,
      message: lines.filter(Boolean).join('\n'),
    }
  })
}

async function ensurePreviewReady({ projectDir, device = 'x4_pro', deleteAssets = [], overwriteProjectId = '' }) {
  const root = await selectProjectSession(projectDir)
  const snapshot = await readProjectSnapshot(root)
  const displayName = displayNameFromManifest(snapshot.manifest, snapshot.projectName)
  startSourceWatcher(snapshot.projectDir)
  const status = await bridgeRequest('/preview/status', {}, 'GET')
  if (status.status === 'not_connected' || status.status === 'timeout') {
    return previewReadyResult({ ...status, projectDir: snapshot.projectDir, watching: true }, { displayName, commandStatus: status.status })
  }
  const source = await syncProjectSource(snapshot.projectDir, { overwriteProjectId })
  const removal = await deleteStudioAssets(deleteAssets)
  const path = previewRunPath(status.status)
  const result = await awaitCommand(path, { projectDir: source.projectDir, revision: source.revision, device })
  return previewReadyResult({
    ...result,
    ...source,
    ...removal,
    overwriteNote: overwriteNote(result?.overwrite, { localAppId: snapshot.manifest?.app_id, localCloudProjectId: snapshot.cloudProjectId }),
    device,
    watching: true,
    commandPath: path,
  }, { displayName, commandStatus: result.status })
}

function stopSourceWatcher(projectDir) {
  const watcher = sourceWatchers.get(projectDir)
  if (!watcher) return false
  watcher.stopped = true
  clearInterval(watcher.timer)
  sourceWatchers.delete(projectDir)
  return true
}

function startSourceWatcher(projectDir) {
  const existing = sourceWatchers.get(projectDir)
  if (existing) return existing
  const watcher = { stopped: false, timer: null, lastRevision: lastPushed.get(projectDir)?.revision || '', cooldownUntil: 0 }
  watcher.timer = setInterval(async () => {
    if (watcher.stopped || watcher.busy) return
    if (watcher.cooldownUntil && Date.now() < watcher.cooldownUntil) return
    watcher.busy = true
    try {
      const result = await syncProjectSource(projectDir)
      if (result?.status === 'timeout') watcher.cooldownUntil = Date.now() + 8000
    } catch { /* The next polling cycle retries transient edits or bridge restarts. */ } finally {
      watcher.busy = false
    }
  }, 1000)
  watcher.timer.unref?.()
  sourceWatchers.set(projectDir, watcher)
  return watcher
}

const SESSION_NOTE = ' Optional projectDir picks that project\'s preview; without it the tool uses the project last passed to a preview tool.'
const optionalProjectDir = z.string().trim().optional()

const DELETE_ASSETS_NOTE = ' Sync deletes source files and images the worktree pushed earlier once they are gone locally. Images that exist only in Studio (uploaded or generated there) are kept and listed; to delete them when the user asks, pass their keys in deleteAssets.'
const deleteAssetsSchema = z.array(z.string().trim().min(1)).max(200).optional()

const OVERWRITE_NOTE = ' Only when the user explicitly asks to overwrite an existing Studio project (for example one that is already listed in the store) with this folder, pass that project\'s id as overwriteProjectId. Studio asks the user to confirm first; if they agree it keeps the project id, app_id and store listing link, saves a "Before overwrite" snapshot in history, and replaces every file and image, including ones that exist only in Studio. If it fails partway, Studio restores the project to how it was. If they decline, nothing changes. The store listing updates only after the user saves to the cloud and the review passes.'
// X6 的输入和版本门槛：模型选 x6 预览时照这个写。
const X6_NOTE = ' device x6 (X6, 758×1024 portrait) is touch only with just a back key (the Home touch key) and no up/down or OK; its firmware implements API 2.40, so an X6-only app writes "api": "2.40". If submit_xtapp_for_review returns notices (for example a device dropped because its firmware is too old), tell the user.'
const overwriteProjectIdSchema = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,80}$/).optional()


server.registerTool('run_xtapp_preview', { description: `Ensure the official Studio preview page is running the current local worktree. Requires the absolute projectDir. If the page is closed or needs login, returns the exact previewUrl instead of claiming success.${DELETE_ASSETS_NOTE}${OVERWRITE_NOTE}${X6_NOTE}`, inputSchema: { projectDir: z.string().trim().min(1), device: z.enum(DEVICE_MODELS).optional(), deleteAssets: deleteAssetsSchema, overwriteProjectId: overwriteProjectIdSchema } }, async ({ projectDir, device = 'x4_pro', deleteAssets = [], overwriteProjectId = '' }) => {
  const result = await ensurePreviewReady({ projectDir, device, deleteAssets, overwriteProjectId })
  return textResult([result.message || JSON.stringify(result), result.overwriteNote, formatDroppedAssets(result.dropped), studioAssetNote(result)].filter(Boolean).join('\n'), result)
})

server.registerTool('sync_xtapp_preview_source', { description: `Read the current local worktree source and make it available to the official Studio preview.${DELETE_ASSETS_NOTE}`, inputSchema: { projectDir: z.string().trim(), deleteAssets: deleteAssetsSchema } }, async ({ projectDir, deleteAssets = [] }) => {
  const root = await selectProjectSession(projectDir)
  const source = await syncProjectSource(root)
  const result = { ...source, ...await deleteStudioAssets(deleteAssets) }
  return textResult([describeSourceSync(result), studioAssetNote(result)].filter(Boolean).join('\n'), result)
})

server.registerTool('pull_xtapp_studio_source', { description: 'Copy files and images from the open Studio project back into the local worktree, e.g. images the user uploaded in Studio. Default pulls everything Studio has that the worktree lacks; pass paths (source files) and/or keys (image keys) to pick. Images are written as assets/<key>.xic and are owned by the worktree afterwards. Local files that differ are skipped unless overwrite is true. Studio must already show this worktree (call run_xtapp_preview first).', inputSchema: { projectDir: z.string().trim().min(1), paths: z.array(z.string().trim()).optional(), keys: z.array(z.string().trim()).optional(), overwrite: z.boolean().optional() } }, async (args) => {
  const result = await pullStudioSource(args)
  return textResult(result.message || JSON.stringify(result), result)
})

server.registerTool('watch_xtapp_preview', { description: 'Watch a local worktree and automatically synchronize source changes to the official Studio preview.', inputSchema: { projectDir: z.string().trim(), enabled: z.boolean().optional() } }, async ({ projectDir, enabled = true }) => {
  const root = await selectProjectSession(projectDir)
  if (!enabled) return textResult(JSON.stringify({ status: stopSourceWatcher(root) ? 'stopped' : 'not_watching', projectDir: root }), { status: 'stopped', projectDir: root })
  await syncProjectSource(root)
  startSourceWatcher(root)
  return textResult(`Watching ${root}. After you save Lua or the manifest, Studio syncs the source and refreshes the preview automatically.`, { status: 'watching', projectDir: root, intervalMs: 1000 })
})

const APP_FILES_NOTE = ' This is the app\'s folder on the preview storage card, /AppFiles/<app_id>/ (what the app reads and writes with ctx.files): user data, not project source. Needs a 2.x device, manifest.api 2.9 or later and an app_id, and Studio must show this projectDir (call run_xtapp_preview first). File names are case-insensitive.'

async function appFilesTool(projectDir, run) {
  const root = await selectProjectSession(projectDir)
  const result = await run((body) => awaitCommand('/preview/app_files', body, STUDIO_COMMAND_WAIT_MS), root)
  const { contentBase64, content, ...details } = result
  return textResult(result.message, details)
}

server.registerTool('list_xtapp_preview_app_files', { description: `List the files in the preview's app folder with their byte sizes.${APP_FILES_NOTE}`, inputSchema: { projectDir: z.string().trim().min(1) } }, async ({ projectDir }) => {
  return appFilesTool(projectDir, (send) => listAppFiles(send))
})

server.registerTool('read_xtapp_preview_app_file', { description: `Read one file from the preview's app folder, e.g. data the app saved, to check what it wrote. UTF-8 text comes back as text; small binary files as base64. Pass savePath (relative to projectDir or absolute) to copy the exact bytes to a local file instead; large files need it.${APP_FILES_NOTE}`, inputSchema: { projectDir: z.string().trim().min(1), name: z.string().min(1).max(128), savePath: z.string().trim().min(1).optional() } }, async ({ projectDir, name, savePath }) => {
  return appFilesTool(projectDir, (send, root) => readAppFile(send, { name, savePath, projectDir: root }))
})

server.registerTool('write_xtapp_preview_app_file', { description: `Create, replace or append to one file in the preview's app folder, as if the user copied it onto the card; the running app can read it with ctx.files right away. Use it to set up test data or repair bad data. Give exactly one of content (text, stored as UTF-8), contentBase64, or sourcePath (a local file, relative to projectDir or absolute). Large files are sent in parts automatically.${APP_FILES_NOTE}`, inputSchema: { projectDir: z.string().trim().min(1), name: z.string().min(1).max(128), content: z.string().optional(), contentBase64: z.string().optional(), sourcePath: z.string().trim().min(1).optional(), append: z.boolean().optional() } }, async ({ projectDir, name, content, contentBase64, sourcePath, append = false }) => {
  return appFilesTool(projectDir, async (send, root) => writeAppFile(send, { name, append, bytes: await appFileBytes({ content, contentBase64, sourcePath, projectDir: root }) }))
})

server.registerTool('delete_xtapp_preview_app_file', { description: `Delete one file from the preview's app folder.${APP_FILES_NOTE}`, inputSchema: { projectDir: z.string().trim().min(1), name: z.string().min(1).max(128) } }, async ({ projectDir, name }) => {
  return appFilesTool(projectDir, (send) => deleteAppFile(send, { name }))
})

server.registerTool('get_xtapp_preview_status', { description: `Read whether the official Studio preview page is open, which app it is showing, and the exact previewUrl to open.${SESSION_NOTE}`, inputSchema: { projectDir: optionalProjectDir } }, async ({ projectDir } = {}) => {
  await selectToolSession(projectDir)
  const result = await bridgeRequest('/preview/status', {}, 'GET')
  let displayName = displayNameFromManifest(result.manifest)
  if (!displayName && result.status !== 'not_connected' && result.status !== 'timeout') {
    const context = await bridgeRequest('/preview/context', {}, 'GET')
    displayName = displayNameFromManifest(context.manifest)
  }
  const ready = previewReadyResult(result, { displayName, commandStatus: result.status === 'not_connected' || result.status === 'no_project' ? result.status : '' })
  return textResult(ready.message || JSON.stringify(ready), ready)
})

server.registerTool('inspect_xtapp_preview_context', { description: `Inspect the active Studio project manifest, Lua entry snippets, recent runtime logs and the Problems panel diagnostics (errors, off-screen text, refresh, memory and draw limits) for joint diagnosis.${SESSION_NOTE}`, inputSchema: { query: z.string().trim().optional(), projectDir: optionalProjectDir } }, async ({ query = '', projectDir }) => {
  await selectToolSession(projectDir)
  const context = await bridgeRequest('/preview/context', {}, 'GET')
  if (context.status === 'not_connected' || context.status === 'no_project') return textResult(JSON.stringify(context), context)
  const needle = String(query).toLowerCase()
  const files = Object.fromEntries(Object.entries(context.files || {}).filter(([path, content]) => !needle || path.toLowerCase().includes(needle) || String(content).toLowerCase().includes(needle)))
  const { inline, omitted } = budgetFiles(files, { preferred: ['manifest.json', 'main.lua'] })
  const logs = (context.logs || []).slice(-200)
  const result = { projectId: context.projectId || null, manifest: context.manifest || null, files: inline, omittedFiles: omitted, logs, diagnostics: context.diagnostics || [], updatedAt: context.updatedAt || null }
  if (omitted.length) result.note = 'Large files are listed in omittedFiles without contents; read them from the local worktree or pass a narrower query.'
  // structuredContent 不再重复文件正文。
  return textResult(JSON.stringify(result, null, 2), { projectId: result.projectId, manifest: result.manifest, fileIndex: fileIndex(files), omittedFiles: omitted, logs, diagnostics: result.diagnostics, updatedAt: result.updatedAt, fileCount: Object.keys(files).length })
})

server.registerTool('send_xtapp_preview_input', { description: `Send an X4 device key to the active Studio preview.${SESSION_NOTE}`, inputSchema: { key: z.enum(['up', 'down', 'left', 'right', 'ok', 'back']), projectDir: optionalProjectDir } }, async ({ key, projectDir }) => {
  await selectToolSession(projectDir)
  const result = await awaitCommand('/preview/input', { key })
  return textResult(JSON.stringify(result), result)
})

server.registerTool('get_xtapp_preview_targets', { description: `Read semantic interactive targets and the current frame revision from the active Studio preview.${SESSION_NOTE}`, inputSchema: { projectDir: optionalProjectDir } }, async ({ projectDir } = {}) => {
  await selectToolSession(projectDir)
  const result = await bridgeRequest('/preview/targets', {}, 'GET')
  return textResult(JSON.stringify(result, null, 2), result)
})

server.registerTool('tap_xtapp_preview_target', { description: `Tap a published preview target by converting its rectangle to a coordinate touch. If the current frame has no targets, use send_xtapp_preview_touch. Apps do not need a Lua testing slot.${SESSION_NOTE}`, inputSchema: { targetId: z.string().min(1).max(120), gesture: z.enum(['tap', 'double_tap', 'long', 'swipe_left', 'swipe_right', 'swipe_up', 'swipe_down']).optional(), projectDir: optionalProjectDir } }, async ({ targetId, gesture = 'tap', projectDir }) => {
  await selectToolSession(projectDir)
  const result = await tapPreviewTarget({ targetId, gesture }, {
    getTargets: () => bridgeRequest('/preview/targets', {}, 'GET'),
    sendTouch: ({ x, y, gesture: nextGesture }) => awaitCommand('/preview/touch', { x, y, gesture: nextGesture }),
  })
  return textResult(JSON.stringify(result, null, 2), result)
})

server.registerTool('send_xtapp_preview_touch', { description: `Default way to click the official Studio preview: send a touch gesture using logical device coordinates. Use this unless a published target already has a rectangle.${SESSION_NOTE}`, inputSchema: { x: z.number().finite(), y: z.number().finite(), gesture: z.enum(['tap', 'double_tap', 'long', 'swipe_left', 'swipe_right', 'swipe_up', 'swipe_down']).optional(), projectDir: optionalProjectDir } }, async ({ x, y, gesture = 'tap', projectDir }) => {
  await selectToolSession(projectDir)
  const result = await awaitCommand('/preview/touch', { x, y, gesture })
  return textResult(JSON.stringify(result, null, 2), result)
})

server.registerTool('capture_xtapp_preview', { description: `Capture the current Studio preview PNG and frame revision.${SESSION_NOTE}`, inputSchema: { projectDir: optionalProjectDir } }, async ({ projectDir } = {}) => {
  await selectToolSession(projectDir)
  const command = await awaitCommand('/preview/capture', {})
  const screenshot = command.screenshot?.dataUrl
    ? command.screenshot
    : await bridgeRequest('/preview/screenshot', {}, 'GET')
  // 截图走 image 块并存成本地 PNG；text 和 structuredContent 都不带 base64。
  const image = parseImageDataUrl(screenshot?.dataUrl)
  let savedPath = null
  if (image) {
    const dir = join(tmpdir(), 'xtapp-preview-captures')
    await mkdir(dir, { recursive: true })
    savedPath = join(dir, `capture-${Date.now()}.png`)
    await writeFile(savedPath, Buffer.from(image.data, 'base64'))
  }
  const inlineImage = image && image.data.length <= MAX_TEXT_CHARS * 2 ? [{ type: 'image', data: image.data, mimeType: image.mimeType }] : []
  const result = { ...command, screenshot: withoutDataUrl(screenshot), savedPath, imageInline: inlineImage.length > 0 }
  return textResult(JSON.stringify(result), result, inlineImage)
})

server.registerTool('stop_xtapp_preview', { description: `Stop the active Studio preview runtime.${SESSION_NOTE}`, inputSchema: { projectDir: optionalProjectDir } }, async ({ projectDir } = {}) => {
  await selectToolSession(projectDir)
  const result = await awaitCommand('/preview/stop')
  return textResult(JSON.stringify(result), result)
})

server.registerTool('restart_xtapp_preview', { description: 'Restart the official Studio preview with the current local worktree. Syncs source first, then restarts the Lua worker.', inputSchema: { projectDir: z.string().trim().min(1), device: z.enum(DEVICE_MODELS).optional() } }, async ({ projectDir, device }) => {
  const root = await selectProjectSession(projectDir)
  const source = await syncProjectSource(root)
  const result = await awaitCommand('/preview/restart', { projectDir: source.projectDir, revision: source.revision, device })
  return textResult([result.message || JSON.stringify(result), studioAssetNote(result)].filter(Boolean).join('\n'), { ...result, ...source })
})


// ---- 上架类工具：动作在已登录的 Studio 预览页里执行（预览桥 /preview/studio），插件不带账号凭据 ----
const STORE_NOTE = ' Runs inside the signed-in Studio preview page for this projectDir (call run_xtapp_preview first and keep the previewUrl tab open). The page uses the author\'s own login; if it is signed out, ask the user to sign in there.'

async function runStoreTool(projectDir, build, label) {
  try {
    const root = await selectProjectSession(projectDir)
    const [action, args] = await build(root)
    const raw = await studioCommand((path, body) => awaitCommand(path, body, STORE_COMMAND_WAIT_MS), action, args)
    const { result, images } = await extractImages(raw, { label })
    const hint = [nextStepHint(action, raw), action === 'submit' ? await versionNote(root, raw) : ''].filter(Boolean).join(' ')
    const details = { action, ...result, ...(hint ? { next: hint } : {}) }
    return textResult(JSON.stringify(details, null, 2), details, images)
  } catch (error) {
    const details = { status: 'error', code: error?.code || '', message: error?.message || String(error), ...(error?.details ? { details: error.details } : {}) }
    return { ...textResult(JSON.stringify(details, null, 2), details), isError: !(error instanceof StudioToolError && error.code === 'CONFIRM_REQUIRED') }
  }
}

server.registerTool('push_xtapp_to_device', {
  description: `Push the current Studio project to the user's own XTApp device through the cloud (no USB): list_devices shows devices bound to the signed-in account; push packs the app and sends it, and the device downloads it into Pushed Apps when online. Run the preview first. Only pushes the package; never operate the device for the user.${STORE_NOTE}`,
  inputSchema: { projectDir: z.string().trim().min(1), action: z.enum(['list_devices', 'push']), deviceId: z.string().trim().max(128).optional() },
}, async (input) => runStoreTool(input.projectDir, () => deviceArgs(input), 'device'))

server.registerTool('xtapp_store_listing', {
  description: `Read (get) or update (set) the store listing draft for this project: title (<=30), subtitle = one-line selling point (<=80), description (<=3000), gameplay = how to play / controls (<=3000), category, releaseNotes = changelog (<=1000), languages (zh-CN/en), devices (${DEVICE_MODELS.join('/')}; x4_neo only on the international store; a device whose firmware is older than manifest.api is dropped at submit with a notice), releaseMode (auto = goes live when review passes, manual = you release it after review), privacyAccepted, platformTermsAccepted, slug (English web address). set changes only the fields you pass. Network use is declared automatically from manifest.permissions; get reports it and what is still missing before submission. ${STORE_CATEGORIES_NOTE} Saving the draft does not publish anything.${STORE_NOTE}`,
  inputSchema: {
    projectDir: z.string().trim().min(1),
    action: z.enum(['get', 'set']),
    title: z.string().max(30).optional(),
    subtitle: z.string().max(80).optional(),
    description: z.string().max(3000).optional(),
    gameplay: z.string().max(3000).optional(),
    category: z.string().trim().max(40).optional(),
    releaseNotes: z.string().max(1000).optional(),
    languages: z.array(z.enum(['zh-CN', 'en'])).min(1).max(2).optional(),
    devices: z.array(z.enum(DEVICE_MODELS)).min(1).max(3).optional(),
    releaseMode: z.enum(['auto', 'manual']).optional(),
    privacyAccepted: z.boolean().optional(),
    platformTermsAccepted: z.boolean().optional(),
    slug: z.string().trim().max(60).optional(),
  },
}, async (input) => runStoreTool(input.projectDir, () => listingArgs(input), 'listing'))

server.registerTool('xtapp_store_media', {
  description: `Make store images for this project at the store's sizes. generate: kind=cover builds a 1200x675 cover (16:9, also the promo image) from the current preview frame inside the device shell with the title and selling point; kind=icon draws a 512x512 store icon on the server; kind=device_icons writes the on-device icons app_icon_s 88x88 and app_icon_l 200x150 into the Studio project (pull_xtapp_studio_source afterwards). screenshot: uploads the current preview frame, scaled to 1440x2400, into detail slot 1-8, tagged with the preview's device. Up to 8 screenshots: X4 Pro screens first, then X4 Classic, then X6 (any split, e.g. 3 Pro + 2 Classic + 1 X6); a shot cannot come after one of a later device. Switch with run_xtapp_preview device first and navigate to the screen you want. upload: sends a local PNG/JPEG/WEBP (<=4 MiB) as icon, cover or a screenshot slot; pass device for a screenshot. remove: deletes a screenshot slot. Fill slots in order with no gaps; pass returnImage to look at a generated cover or screenshot.${STORE_NOTE}`,
  inputSchema: {
    projectDir: z.string().trim().min(1),
    action: z.enum(['generate', 'screenshot', 'upload', 'remove']),
    kind: z.enum(['cover', 'icon', 'device_icons', 'screenshot']).optional(),
    slot: z.number().int().min(1).max(8).optional(),
    device: z.enum(SCREENSHOT_DEVICE_MODELS).optional(),
    sourcePath: z.string().trim().min(1).optional(),
    title: z.string().max(30).optional(),
    subtitle: z.string().max(80).optional(),
    force: z.boolean().optional(),
    returnImage: z.boolean().optional(),
  },
}, async (input) => runStoreTool(input.projectDir, (root) => mediaArgs(input, { projectDir: root }), 'media'))

server.registerTool('submit_xtapp_for_review', {
  description: `Submit this project to the store review queue: the first listing and every new version both go through review, and nothing goes live until a reviewer approves it. Saves the project to the author's cloud workspace first (the store uses manifest.version from there), then submits the listing draft. Missing title, subtitle or devices stops it with a list; icon and cover are generated by the server when absent. Do it only after the preview works and the user has tested on a device. ${CONFIRM_NOTE}${STORE_NOTE}`,
  inputSchema: {
    projectDir: z.string().trim().min(1),
    confirm: z.boolean(),
    reviewNote: z.string().max(1000).optional(),
    releaseNotes: z.string().max(1000).optional(),
    privacyAccepted: z.boolean().optional(),
    platformTermsAccepted: z.boolean().optional(),
  },
}, async (input) => runStoreTool(input.projectDir, () => submitArgs(input), 'submit'))

server.registerTool('xtapp_store_manage', {
  description: `Check and manage this project's store listing. status / versions: review state, live version, install code and every submitted version (canRollback marks approved older versions). withdraw: pull back a version waiting for review. release: put live a version that already passed review with releaseMode=manual (cannot skip review). unlist: take the app off the store. rollback: switch the live app back to an older approved version (submissionId from versions). Every action except status/versions needs confirm: true. ${CONFIRM_NOTE}${STORE_NOTE}`,
  inputSchema: {
    projectDir: z.string().trim().min(1),
    action: z.enum(['status', 'versions', 'withdraw', 'release', 'unlist', 'rollback']),
    submissionId: z.string().trim().max(128).optional(),
    confirm: z.boolean().optional(),
  },
}, async (input) => runStoreTool(input.projectDir, () => manageArgs(input), 'manage'))

server.registerTool('xtapp_project_snapshots', {
  description: `Studio project history for this worktree: list snapshots, create one (e.g. before a risky change or before submitting), or restore one. Restore replaces the Studio project with that snapshot and needs confirm: true; then call pull_xtapp_studio_source with overwrite: true to bring it back to the local worktree.${STORE_NOTE}`,
  inputSchema: {
    projectDir: z.string().trim().min(1),
    action: z.enum(['list', 'create', 'restore']),
    id: z.string().trim().max(120).optional(),
    title: z.string().trim().max(80).optional(),
    confirm: z.boolean().optional(),
  },
}, async (input) => runStoreTool(input.projectDir, () => snapshotArgs(input), 'snapshot'))

server.registerTool('capture_xtapp_widget_preview', {
  description: `Render the app's desktop widgets (manifest widgets: 1x1 212x212, 2x1 440x212, 2x2 440x440 tiles) as PNGs, pixel-identical to the device desktop, using the snapshot the running preview last pushed. Tiles the app has not pushed yet show the device's "open the app to show content" card.${STORE_NOTE}`,
  inputSchema: { projectDir: z.string().trim().min(1) },
}, async (input) => runStoreTool(input.projectDir, () => ['widget_preview', {}], 'widget'))

await server.connect(new StdioServerTransport())
