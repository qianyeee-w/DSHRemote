// @ts-check
/**
 * 消息内容的截断规则（protocol.md 5.2），DSH 插件和 host 共用：工具输入的字符串字段、工具输出、命令输出保留开头和末尾。
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 工具输入中单个字符串字段的上限（字符） */
export const TOOL_INPUT_STRING_LIMIT = 2_000
/** 工具输出的上限（字符） */
export const TOOL_OUTPUT_LIMIT = 8_000
/** 命令输出超过上限时保留的开头和末尾（字符，合计不超过 TOOL_OUTPUT_LIMIT；落地方案 B6） */
export const COMMAND_HEAD_LIMIT = 1_000
export const COMMAND_TAIL_LIMIT = 7_000

/**
 * 命令输出（protocol.md 5.2，落地方案 B6）：超过上限时保留开头约 COMMAND_HEAD_LIMIT 个字符和末尾约
 * COMMAND_TAIL_LIMIT 个字符，尽量切在换行处，不切开代理对；去掉中间，返回去掉的位置和多少。
 * @param {string} text
 * @returns {{ text: string, omitted?: { offset: number, chars: number, lines: number } }}
 */
export function clipCommandOutput(text) {
  if (text.length <= TOOL_OUTPUT_LIMIT) return { text }
  // 开头：到上限之前最后一个换行（含换行）；没有换行时直接按字符切
  let headEnd = text.lastIndexOf('\n', COMMAND_HEAD_LIMIT - 1) + 1
  if (headEnd <= 0) headEnd = safeCut(text, COMMAND_HEAD_LIMIT)
  // 末尾：从「倒数上限」位置之后的第一个换行的下一个字符开始；没有时直接按字符切
  const from = text.length - COMMAND_TAIL_LIMIT
  let tailStart = text.indexOf('\n', from) + 1
  if (tailStart <= 0 || tailStart >= text.length) tailStart = safeCut(text, from)
  if (tailStart < headEnd) tailStart = headEnd
  const middle = text.slice(headEnd, tailStart)
  return {
    text: text.slice(0, headEnd) + text.slice(tailStart),
    omitted: { offset: headEnd, chars: middle.length, lines: middle.split('\n').length - 1 },
  }
}

/** 在 index 处切开，但不切开代理对：index 落在一对的中间时往后挪一位。 @param {string} text @param {number} index */
export function safeCut(text, index) {
  const code = text.charCodeAt(index - 1)
  return code >= 0xd800 && code <= 0xdbff ? index + 1 : index
}

/** @param {string} text @param {number} limit */
export function truncate(text, limit) {
  if (text.length <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit)}…`, truncated: true }
}

/** @param {string} text */
export const firstLine = (text) => text.split(/\r?\n/, 1)[0] ?? ''

/**
 * 把模型给出的工具参数（JSON 字符串）解析成对象，并截断过长的字符串字段。
 * @param {unknown} raw
 * @returns {{ input: Record<string, unknown>, truncated: boolean }}
 */
export function parseToolInput(raw) {
  /** @type {unknown} */
  let parsed
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { parsed = undefined }
  if (!isObject(parsed)) return { input: {}, truncated: typeof raw === 'string' && raw.length > 0 }
  let truncated = false
  /** @param {unknown} value @param {number} depth @returns {unknown} */
  const clip = (value, depth) => {
    if (typeof value === 'string') {
      const t = truncate(value, TOOL_INPUT_STRING_LIMIT)
      if (t.truncated) truncated = true
      return t.text
    }
    if (depth > 4) { truncated = true; return null }
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => clip(v, depth + 1))
    if (isObject(value)) return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) => [k, clip(v, depth + 1)]))
    return value
  }
  return { input: /** @type {Record<string, unknown>} */ (clip(parsed, 0)), truncated }
}
