// @ts-check
/**
 * ACP → Kite 外观层的转换（纯函数）。ACP 的消息格式只在 src/acp/ 里出现，App 看不到（安全红线第 8 条）。
 *
 * 依据：docs/research/claude-code-acp.md、docs/research/antigravity-acp.md 的实测消息，docs/plans/host.md 第 4 节。
 * 两个 agent 的差别不写成特例，按 ACP 的通用字段（kind、category、JSON Schema）处理。
 */
import { clipCommandOutput, firstLine, parseToolInput, truncate, TOOL_OUTPUT_LIMIT } from '@kite/core/content/clip.js'

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value @returns {string | undefined} */
const str = (value) => (typeof value === 'string' && value !== '' ? value : undefined)

/** 工具摘要的上限（字符），和 DSH 插件相同 */
const SUMMARY_LIMIT = 120
/** 选项、标题等给人看的短文字的上限 */
const LABEL_LIMIT = 200

// ------------------------------------------------------------------ 配置项（模型、权限模式、思考强度）

/**
 * @typedef {object} ConfigChoice
 * @property {string} value
 * @property {string} name
 * @property {string} [description]
 */

/**
 * @typedef {object} ConfigList
 * @property {string} configId ACP 的配置项 id（set_config_option 用）
 * @property {string | null} current
 * @property {ConfigChoice[]} choices
 */

/** @typedef {{ model?: ConfigList, mode?: ConfigList, thought?: ConfigList }} ConfigLists */

const CATEGORY = /** @type {const} */ ({ model: 'model', mode: 'mode', thought_level: 'thought' })

/**
 * 从 configOptions 里按 category 找出模型、权限模式、思考强度。选项可能分组（ACP 的 SessionConfigSelectGroup），这里摊平。
 * @param {unknown} configOptions
 * @returns {ConfigLists}
 */
export function configLists(configOptions) {
  /** @type {ConfigLists} */
  const out = {}
  if (!Array.isArray(configOptions)) return out
  for (const option of configOptions) {
    if (!isObject(option) || option.type !== 'select' || typeof option.id !== 'string') continue
    const key = CATEGORY[/** @type {keyof typeof CATEGORY} */ (option.category)]
    if (!key || out[key]) continue
    /** @type {ConfigChoice[]} */
    const choices = []
    /** @param {unknown} list */
    const collect = (list) => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!isObject(item)) continue
        if (Array.isArray(item.options)) { collect(item.options); continue }
        if (typeof item.value !== 'string') continue
        /** @type {ConfigChoice} */
        const choice = { value: item.value, name: truncate(str(item.name) ?? item.value, LABEL_LIMIT).text }
        const description = str(item.description)
        if (description) choice.description = truncate(description, LABEL_LIMIT).text
        choices.push(choice)
      }
    }
    collect(option.options)
    out[key] = { configId: option.id, current: typeof option.currentValue === 'string' ? option.currentValue : null, choices }
  }
  return out
}

/**
 * 「全部放行」类的权限模式：在 security.md 写明边界之前不让手机切换（ADR 0017）。
 * Claude Code 的 bypassPermissions；以后别的 agent 有同类模式，加在这里。
 */
const UNSAFE_MODES = new Set(['bypassPermissions', 'dangerously-skip-permissions', 'yolo'])

/** @param {ConfigChoice[]} choices */
export const safeModes = (choices) => choices.filter((c) => !UNSAFE_MODES.has(c.value))

// ------------------------------------------------------------------ 工具调用

/**
 * @typedef {object} ToolState 一个工具调用累积起来的状态（tool_call 之后的 tool_call_update 只带变化的字段）
 * @property {string} toolCallId
 * @property {string} [kind]
 * @property {string} [title]
 * @property {string} [rawName] agent 自己的工具名（Claude Code 的 _meta.claudeCode.toolName、Antigravity 的 name）
 * @property {unknown} [rawInput]
 * @property {unknown[]} [content]
 * @property {unknown[]} [locations]
 * @property {string} [status]
 * @property {boolean} [rejected] 这个工具调用的审批被拒绝了
 */

/**
 * 把 tool_call / tool_call_update 合并进已有的状态。
 * @param {ToolState | undefined} previous @param {Record<string, any>} update
 * @returns {ToolState}
 */
export function mergeTool(previous, update) {
  /** @type {ToolState} */
  const next = { ...(previous ?? { toolCallId: String(update.toolCallId) }) }
  if (typeof update.kind === 'string') next.kind = update.kind
  if (typeof update.title === 'string' && update.title !== '') next.title = update.title
  const rawName = str(update._meta?.claudeCode?.toolName) ?? str(update.name)
  if (rawName) next.rawName = rawName
  // Claude Code 先发一个空的 rawInput，后面的更新才带上参数
  if (update.rawInput !== undefined && !(isObject(update.rawInput) && Object.keys(update.rawInput).length === 0 && next.rawInput !== undefined)) {
    next.rawInput = update.rawInput
  }
  if (Array.isArray(update.content)) next.content = update.content
  if (Array.isArray(update.locations)) next.locations = update.locations
  if (typeof update.status === 'string') next.status = update.status
  return next
}

/** ACP 的工具类别 → Kite 消息里的工具名（protocol.md 5.2；App 只认 bash、pwsh 的命令输出规则） */
const KIND_NAMES = /** @type {Record<string, string>} */ ({
  execute: 'bash', read: 'read', edit: 'edit', delete: 'delete', move: 'move', search: 'grep', fetch: 'web_fetch', think: 'think',
})

/** @param {ToolState} tool */
export const kiteToolName = (tool) => KIND_NAMES[tool.kind ?? ''] ?? (tool.rawName ? tool.rawName.toLowerCase() : 'tool')

/** @param {ToolState} tool */
function firstPath(tool) {
  const location = Array.isArray(tool.locations) ? tool.locations.find((l) => isObject(l) && typeof l.path === 'string') : undefined
  return isObject(location) ? /** @type {string} */ (location.path) : undefined
}

/**
 * 一行摘要（protocol.md 5.2）。
 * @param {ToolState} tool
 */
export function toolSummary(tool) {
  const title = tool.title ? firstLine(tool.title) : undefined
  const path = firstPath(tool)
  /** @type {string | undefined} */
  let summary
  switch (tool.kind) {
    case 'execute': summary = title && `运行命令：${title}`; break
    case 'read': summary = (path ?? title) && `读取：${path ?? title}`; break
    case 'edit': summary = (path ?? title) && `编辑：${path ?? title}`; break
    case 'delete': summary = (path ?? title) && `删除：${path ?? title}`; break
    case 'move': summary = (path ?? title) && `移动：${path ?? title}`; break
    case 'search': summary = title && `搜索：${title}`; break
    case 'fetch': summary = title && `打开网页：${title}`; break
    default: summary = title
  }
  return truncate(firstLine(summary ?? tool.rawName ?? kiteToolName(tool)), SUMMARY_LIMIT).text
}

/** 去掉整段包在代码围栏里的那一层（Claude Code 的命令输出是 ```console … ```） @param {string} text */
function unfence(text) {
  const m = /^```[a-z]*\n([\s\S]*?)\n?```\s*$/.exec(text)
  return m ? /** @type {string} */ (m[1]) : text
}

/**
 * 工具输出的文字：content 里的文字块；diff 块写成「路径」加新内容。
 * @param {ToolState} tool
 * @returns {string | undefined}
 */
function toolOutputText(tool) {
  if (!Array.isArray(tool.content) || tool.content.length === 0) return undefined
  /** @type {string[]} */
  const pieces = []
  for (const block of tool.content) {
    if (!isObject(block)) continue
    if (block.type === 'content' && isObject(block.content) && block.content.type === 'text' && typeof block.content.text === 'string') {
      pieces.push(unfence(block.content.text))
    } else if (block.type === 'diff' && typeof block.path === 'string') {
      pieces.push(`${block.path}\n${typeof block.newText === 'string' ? block.newText : ''}`)
    }
  }
  return pieces.length === 0 ? undefined : pieces.join('\n')
}

/**
 * @typedef {object} ToolPart protocol.md 5.2 的 tool 部件
 * @property {'tool'} type
 * @property {string} callId
 * @property {string} name
 * @property {string} summary
 * @property {'running' | 'done' | 'error' | 'rejected'} status
 * @property {Record<string, unknown>} input
 * @property {string} [output]
 * @property {boolean} [truncated]
 * @property {{ offset: number, chars: number, lines: number }} [omitted]
 */

/**
 * @param {ToolState} tool
 * @param {{ turnEnded?: boolean }} [options] 这一轮已经结束：还在运行的工具记为 error（protocol.md 5.2）
 * @returns {ToolPart}
 */
export function toolPart(tool, options = {}) {
  const name = kiteToolName(tool)
  const { input, truncated: inputTruncated } = parseToolInput(tool.rawInput)
  /** @type {ToolPart['status']} */
  let status
  if (tool.status === 'completed') status = 'done'
  else if (tool.status === 'failed') status = tool.rejected ? 'rejected' : 'error'
  else status = options.turnEnded ? 'error' : 'running'
  /** @type {ToolPart} */
  const part = { type: 'tool', callId: tool.toolCallId, name, summary: toolSummary(tool), status, input }
  let truncated = inputTruncated
  const text = toolOutputText(tool)
  if (text !== undefined) {
    if (name === 'bash') {
      const clipped = clipCommandOutput(text)
      part.output = clipped.text
      if (clipped.omitted) { part.omitted = clipped.omitted; truncated = true }
    } else {
      const t = truncate(text, TOOL_OUTPUT_LIMIT)
      part.output = t.text
      if (t.truncated) truncated = true
    }
  }
  if (truncated) part.truncated = true
  return part
}

// ------------------------------------------------------------------ 审批

/** ACP 选项的 kind → protocol.md 5.3 的 choices。reject_always 不暴露 */
const CHOICE_OF_KIND = /** @type {Record<string, 'allow' | 'allow-always' | 'reject'>} */ ({
  allow_once: 'allow', allow_always: 'allow-always', reject_once: 'reject',
})
const CHOICE_ORDER = ['allow', 'allow-always', 'reject']

/**
 * session/request_permission → 审批。选项里没有 allow_once 或 reject_once 时无法按协议表达（choices 必须包含这两项），返回 undefined。
 * @param {Record<string, any>} params
 * @param {ToolState | undefined} known 之前收到的同一个工具调用（params.toolCall 只带一部分字段时用它补全）
 * @returns {{ approval: { toolName: string, reason: string, summary: string, input: Record<string, unknown>, choices: string[] }, optionIds: Record<string, string> } | undefined}
 */
export function approvalOf(params, known) {
  const options = Array.isArray(params.options) ? params.options : []
  /** @type {Record<string, string>} */
  const optionIds = {}
  for (const option of options) {
    if (!isObject(option) || typeof option.optionId !== 'string') continue
    const choice = CHOICE_OF_KIND[option.kind]
    if (choice && !optionIds[choice]) optionIds[choice] = option.optionId
  }
  if (!optionIds.allow || !optionIds.reject) return undefined
  const tool = mergeTool(known, isObject(params.toolCall) ? params.toolCall : {})
  const part = toolPart(tool)
  const reason = tool.kind === 'execute' ? '要运行一条命令' : tool.kind === 'edit' ? '要修改文件' : tool.kind === 'delete' ? '要删除文件' : '要使用一个工具'
  return {
    approval: {
      toolName: part.name,
      reason,
      summary: part.summary,
      input: part.input,
      choices: CHOICE_ORDER.filter((c) => optionIds[c]),
    },
    optionIds,
  }
}

// ------------------------------------------------------------------ 提问（elicitation/create，form 模式）

/**
 * @typedef {object} QuestionField 一个问题对应的表单字段
 * @property {string} id 问题的 id（给 App）
 * @property {string} [key] 选项字段的键（单选或多选）
 * @property {boolean} multi
 * @property {Map<string, string>} constOfLabel 选项的 label → 表单里的值
 * @property {string} [customKey] 自由填写的字段
 */

/**
 * JSON Schema 表单 → protocol.md 5.3 的提问。按 schema 的形状解析，不按字段名（两个 agent 的字段名不同）：
 * - 有 oneOf（每项 const + title）的字符串字段是单选；`type: array` 且 items.anyOf 的是多选；
 * - 没有选项的字符串字段，键以某个选项字段的键加 `_` 开头时，是那一题的自由填写（Claude Code 的 `question_0_custom`、
 *   Antigravity 的 `q1_other`）；否则自己是一道只能自由填写的题。
 * 其他类型的字段（数字、布尔、对象）没法在手机上回答，返回 undefined，调用方回 decline。
 *
 * 问题的文字：按表单的约定，字段的 title 是简短的标题（Claude Code 的 header），问题本身在字段的 description 里，
 * 只有一题时在 message 里。Antigravity 不按这个约定：问题写在 title 里，message 是固定的一句英文，
 * 这种 agent 在配置里写 `questionInTitle: true`。
 * @param {Record<string, any>} params
 * @param {{ questionInTitle?: boolean }} [style]
 * @returns {{ question: { questions: Array<{ id: string, question: string, header: string, options: Array<{ label: string, description?: string }>, multiSelect: boolean }> }, fields: QuestionField[] } | undefined}
 */
export function questionOf(params, style = {}) {
  if (params.mode !== undefined && params.mode !== 'form') return undefined
  const schema = params.requestedSchema
  if (!isObject(schema) || !isObject(schema.properties)) return undefined
  const entries = Object.entries(schema.properties)
  if (entries.length === 0 || entries.length > 40) return undefined
  /** @type {{ key: string, prop: Record<string, any>, options: Array<{ label: string, value: string, description?: string }>, multi: boolean }[]} */
  const choiceFields = []
  /** @type {[string, Record<string, any>][]} */
  const textFields = []
  for (const [key, prop] of entries) {
    if (!isObject(prop)) return undefined
    const list = prop.type === 'array' && isObject(prop.items) ? (prop.items.anyOf ?? prop.items.oneOf) : prop.oneOf
    if (Array.isArray(list)) {
      const options = list.filter(isObject).filter((o) => typeof o.const === 'string')
        .map((o) => ({ label: truncate(str(o.title) ?? o.const, LABEL_LIMIT).text, value: o.const, ...(str(o.description) ? { description: truncate(o.description, LABEL_LIMIT).text } : {}) }))
      if (options.length === 0 || new Set(options.map((o) => o.label)).size !== options.length) return undefined
      choiceFields.push({ key, prop, options, multi: prop.type === 'array' })
    } else if (prop.type === 'string' && prop.enum === undefined) {
      textFields.push([key, prop])
    } else {
      return undefined
    }
  }
  /** @type {QuestionField[]} */
  const fields = []
  const questions = []
  let n = 0
  const single = choiceFields.length + textFields.filter(([k]) => !choiceFields.some((f) => k.startsWith(`${f.key}_`))).length === 1
  /** @param {Record<string, any>} prop @returns {{ question: string, header: string }} */
  const texts = (prop) => {
    const title = str(prop.title)
    const description = str(prop.description)
    const message = str(params.message)
    if (style.questionInTitle) return { question: title ?? description ?? message ?? '', header: '' }
    const question = description ?? (single ? message : undefined) ?? title ?? message ?? ''
    return { question, header: title && title !== question ? title : '' }
  }
  for (const f of choiceFields) {
    const id = `q${++n}`
    const custom = textFields.find(([k]) => k.startsWith(`${f.key}_`))
    if (custom) textFields.splice(textFields.indexOf(custom), 1)
    fields.push({ id, key: f.key, multi: f.multi, constOfLabel: new Map(f.options.map((o) => [o.label, o.value])), ...(custom ? { customKey: custom[0] } : {}) })
    const t = texts(f.prop)
    questions.push({
      id,
      question: truncate(t.question, 2000).text,
      header: truncate(t.header, LABEL_LIMIT).text,
      options: f.options.map(({ label, description }) => (description ? { label, description } : { label })),
      multiSelect: f.multi,
    })
  }
  for (const [key, prop] of textFields) {
    const id = `q${++n}`
    fields.push({ id, multi: false, constOfLabel: new Map(), customKey: key })
    const t = texts(prop)
    questions.push({ id, question: truncate(t.question, 2000).text, header: truncate(t.header, LABEL_LIMIT).text, options: [], multiSelect: false })
  }
  return { question: { questions }, fields }
}

/**
 * 校验 App 的回答（protocol.md 5.3），转换成表单内容。格式不对时返回错误说明。
 * @param {QuestionField[]} fields @param {unknown} body
 * @returns {{ content: Record<string, unknown> } | { error: string }}
 */
export function answerContent(fields, body) {
  const answers = isObject(body) ? body.answers : undefined
  if (!Array.isArray(answers) || answers.length === 0) return { error: 'answers 必须是非空数组' }
  /** @type {Record<string, unknown>} */
  const content = {}
  const seen = new Set()
  for (const answer of answers) {
    if (!isObject(answer) || typeof answer.id !== 'string') return { error: '回答格式不对' }
    const field = fields.find((f) => f.id === answer.id)
    if (!field || seen.has(field.id)) return { error: '回答的问题不存在或重复' }
    seen.add(field.id)
    const selected = answer.selected === undefined ? [] : answer.selected
    if (!Array.isArray(selected) || selected.some((s) => typeof s !== 'string' || !field.constOfLabel.has(s))) return { error: '选项不存在' }
    if (!field.multi && selected.length > 1) return { error: '单选题只能选一项' }
    const custom = answer.custom === undefined ? undefined : answer.custom
    if (custom !== undefined && (typeof custom !== 'string' || custom.length > 4000)) return { error: 'custom 格式不对' }
    const hasCustom = typeof custom === 'string' && custom.trim() !== ''
    if (selected.length === 0 && !hasCustom) return { error: '每个问题至少选一项或填写内容' }
    if (hasCustom && !field.customKey) return { error: '这个问题不能自由填写' }
    if (field.key && selected.length > 0) {
      const values = selected.map((s) => /** @type {string} */ (field.constOfLabel.get(s)))
      content[field.key] = field.multi ? values : values[0]
    }
    if (hasCustom && field.customKey) content[field.customKey] = custom
  }
  return { content }
}

// ------------------------------------------------------------------ 计划、轮次、用量

/** @typedef {{ text: string, status: 'pending' | 'in_progress' | 'completed' }} PlanStep */

/** @param {unknown} status @returns {PlanStep['status']} */
const stepStatus = (status) => (status === 'completed' || status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending')

/**
 * ACP 的 plan 推送（entries: [{ content, status }]），或配置的计划工具的参数（[{ title, status }]）→ 计划的 steps。
 * @param {unknown} entries
 * @returns {PlanStep[] | null}
 */
export function planSteps(entries) {
  if (!Array.isArray(entries)) return null
  const steps = []
  for (const entry of entries.slice(0, 100)) {
    if (!isObject(entry)) continue
    const text = str(entry.content) ?? str(entry.title) ?? str(entry.text)
    if (text) steps.push({ text: truncate(text, 500).text, status: stepStatus(entry.status) })
  }
  return steps
}

/**
 * prompt 的 stopReason → 轮次结果（protocol.md 5.4）。
 * @param {unknown} stopReason @param {boolean} stoppedByUser
 * @returns {{ result: 'completed' | 'stopped' | 'failed' | 'other', stoppedBy?: 'user' | 'other', error?: string }}
 */
export function turnResult(stopReason, stoppedByUser) {
  switch (stopReason) {
    case 'end_turn': case 'max_tokens': case 'max_turn_requests': return { result: 'completed' }
    case 'cancelled': return { result: 'stopped', stoppedBy: stoppedByUser ? 'user' : 'other' }
    case 'refusal': return { result: 'failed', error: '模型拒绝了这个请求' }
    default: return { result: 'other' }
  }
}

/**
 * @typedef {object} TurnUsage protocol.md 5.4
 * @property {number} totalTokens
 * @property {number} uncachedInputTokens
 * @property {number} outputTokens
 * @property {number} [cacheReadTokens]
 * @property {number} [cacheWriteTokens]
 */

/** @param {unknown} n */
const count = (n) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined)

/**
 * prompt 返回的 usage → 轮次用量。实测两个 agent 的 inputTokens 都不含缓存（总数 = 输入 + 输出 + 缓存读写），
 * 思考 token 含在 outputTokens 里。缺少必需的数时返回 undefined（不给不完整的数）。
 * @param {unknown} usage
 * @returns {TurnUsage | undefined}
 */
export function turnUsage(usage) {
  if (!isObject(usage)) return undefined
  const input = count(usage.inputTokens)
  const output = count(usage.outputTokens)
  if (input === undefined || output === undefined) return undefined
  const read = count(usage.cachedReadTokens)
  const write = count(usage.cachedWriteTokens)
  /** @type {TurnUsage} */
  const out = { totalTokens: count(usage.totalTokens) ?? input + output + (read ?? 0) + (write ?? 0), uncachedInputTokens: input, outputTokens: output }
  if (read !== undefined) out.cacheReadTokens = read
  if (write !== undefined) out.cacheWriteTokens = write
  return out
}

/**
 * 发给 agent 的内容块：图片在前、文字在后（和 DSH 插件一致）。
 * @param {string} text @param {{ mediaType: string, data: string }[]} images
 */
export function promptBlocks(text, images) {
  const blocks = images.map((image) => ({ type: 'image', mimeType: image.mediaType, data: image.data }))
  if (text !== '') blocks.push(/** @type {any} */ ({ type: 'text', text }))
  return blocks
}
