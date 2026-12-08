// 工具结果的体积上限。stdio 传输一条 JSON-RPC 就是一行，过大的一行会让宿主断开插件
// （例如 7.8 MB 的模板正文在 text 和 structuredContent 里各写一遍）。所有结果都要经过这里。

export const MAX_TEXT_CHARS = 256 * 1024
export const MAX_STRUCTURED_CHARS = 64 * 1024
export const MAX_INLINE_FILE_CHARS = 48 * 1024
export const MAX_INLINE_FILES_TOTAL = 192 * 1024

export function capText(text, max = MAX_TEXT_CHARS) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n… [truncated: ${value.length - max} more characters omitted to keep the tool result small]`
}

// structuredContent 只放小的元数据；放不下就去掉大字段，只留标量。
export function capStructured(details, max = MAX_STRUCTURED_CHARS) {
  if (!details || typeof details !== 'object') return details
  let json
  try { json = JSON.stringify(details) } catch { return { truncated: true } }
  if (json.length <= max) return details
  const slim = {}
  for (const [key, value] of Object.entries(details)) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      slim[key] = typeof value === 'string' && value.length > 2048 ? `${value.slice(0, 2048)}…` : value
    }
  }
  slim.truncated = true
  slim.truncatedNote = 'Large fields were omitted from structuredContent; see the text content.'
  return slim
}

// 按预算内联文本文件：单个和总量都有上限，超出的只给路径和字节数。
export function budgetFiles(files, { perFile = MAX_INLINE_FILE_CHARS, total = MAX_INLINE_FILES_TOTAL, preferred = [] } = {}) {
  const entries = Object.entries(files || {})
  const rank = (path) => {
    const index = preferred.indexOf(path)
    return index === -1 ? preferred.length : index
  }
  entries.sort(([a, av], [b, bv]) => rank(a) - rank(b) || String(av).length - String(bv).length || a.localeCompare(b))
  const inline = {}
  const omitted = []
  let used = 0
  for (const [path, content] of entries) {
    const text = String(content ?? '')
    if (text.length > perFile || used + text.length > total) {
      omitted.push({ path, chars: text.length })
      continue
    }
    inline[path] = text
    used += text.length
  }
  omitted.sort((a, b) => a.path.localeCompare(b.path))
  return { inline, omitted }
}

export function fileIndex(files) {
  return Object.entries(files || {}).map(([path, content]) => ({ path, chars: String(content ?? '').length }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

// 截图的 dataUrl 拆成 MCP image 块的 base64 与 mimeType。
export function parseImageDataUrl(dataUrl) {
  const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,(.+)$/s.exec(String(dataUrl || ''))
  return match ? { mimeType: match[1], data: match[2] } : null
}

export function withoutDataUrl(screenshot) {
  if (!screenshot || typeof screenshot !== 'object') return screenshot
  const { dataUrl, ...rest } = screenshot
  return rest
}
