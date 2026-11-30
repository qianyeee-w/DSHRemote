// @ts-check
/**
 * 一个 host 托管的会话：把 agent 的 ACP 更新变成 Kite 的消息、轮次、待处理事项和计划（protocol.md 第 5、6 节），
 * 并记进 transcript（ACP 没有「读历史」接口，docs/plans/host.md 第 4 节）。
 *
 * - 一次 session/prompt 是一轮。轮次进行中再发的消息由 host 排队，这一轮结束后再发（两种 agent 行为一致）。
 * - 模型输出先作为草稿推送（id 以 draft: 开头，约 0.1 秒一次），遇到工具调用或这一轮结束时写成正式消息并 replaces 草稿。
 * - 每次打开会话（新建、进程重启或空闲关闭后重新打开）都显式设置权限模式，不继承用户本机的设置（两份调研 4.1）。
 */
import { randomBytes } from 'node:crypto'
import { markdownToPlainLine } from '@kite/core/content/plain-text.js'
import { truncate } from '@kite/core/content/clip.js'
import { FacadeError } from '@kite/core/backend.js'
import {
  approvalOf, answerContent, configLists, isObject, mergeTool, planSteps, promptBlocks, questionOf, safeModes, toolPart, turnResult, turnUsage,
} from './acp/mapping.js'
import { AgentUnavailableError } from './acp/agent.js'
import { RpcError } from './acp/rpc.js'

/** 草稿推送的间隔 */
const DRAFT_INTERVAL_MS = 100
/** 从运行变为空闲后多久发「任务结束」（protocol.md 6.1 session.idle） */
const IDLE_NOTICE_MS = 8_000
const LAST_REPLY_LIMIT = 120
/** 新会话默认的权限模式：每次询问（两种 agent 都叫 default） */
export const DEFAULT_MODE = 'default'

/** @param {string} prefix */
const newId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`

/**
 * @typedef {object} UsageTotal protocol.md 第 4 节「用量」的 total
 * @property {number} uncachedInputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} cacheWriteTokens
 */

/**
 * 会话在 sessions.json 里的记录。
 * @typedef {object} SessionRecord
 * @property {string} sessionId
 * @property {string} agent
 * @property {string} cwd
 * @property {string | null} workspaceId
 * @property {string | null} title
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string | null} model 想要的模型（ACP 配置项的值）
 * @property {string | null} permissionPreset
 * @property {string | null} thinkingLevel
 * @property {number} turns 已经开始过的轮数
 * @property {{ result: string, endedAt: number, error?: string } | null} lastTurn
 * @property {string | null} lastReply
 * @property {UsageTotal | null} total
 * @property {{ tokens?: number, window?: number } | null} context
 * @property {import('./acp/mapping.js').PlanStep[] | null} plan
 */

/**
 * @typedef {object} Message protocol.md 5.2
 * @property {string} id
 * @property {'user' | 'assistant'} role
 * @property {any[]} parts
 * @property {number} createdAt
 * @property {number} [turn]
 * @property {boolean} [draft]
 */

/**
 * @typedef {object} Turn protocol.md 5.4
 * @property {number} turn
 * @property {number} startedAt
 * @property {number} [endedAt]
 * @property {string} [result]
 * @property {string} [error]
 * @property {string} [stoppedBy]
 * @property {import('./acp/mapping.js').TurnUsage} [usage]
 */

/**
 * @typedef {object} PendingAttention
 * @property {string} attentionId
 * @property {'approval' | 'question'} kind
 * @property {Record<string, unknown>} item protocol.md 5.3 的整个事项
 * @property {(body: unknown) => unknown} answer 校验回答并返回给 agent 的结果；格式不对时抛 400
 * @property {(result: unknown) => void} resolve
 * @property {unknown} cancelResult 停止或进程退出时给 agent 的结果
 */

/**
 * @typedef {object} QueuedPrompt
 * @property {string} text
 * @property {{ mediaType: string, data: string }[]} images
 * @property {any[]} imageParts 用户消息里的图片部件（protocol.md 5.2）
 */

/** @typedef {{ id: string, parts: any[], createdAt: number, timer: NodeJS.Timeout | undefined }} Draft 正在输出的回复 */

/**
 * @typedef {object} SessionDeps
 * @property {import('./acp/agent.js').AcpAgent} agent
 * @property {import('./transcript.js').TranscriptStore} transcript
 * @property {(event: Record<string, unknown>) => void} broadcast 所有连接都收到的事件
 * @property {(sessionId: string) => void} sessionChanged 会话摘要变了：推送 session.updated
 * @property {(sessionId: string, event: Record<string, unknown>) => void} publish 只发给订阅了这个会话的连接
 * @property {() => void} changed 记录变了，需要保存 sessions.json
 * @property {(configOptions: unknown) => void} sawConfig 拿到了新的 configOptions（给模型列表等用）
 * @property {() => void} sawPlan agent 推送过计划
 * @property {(sessionId: string, running: boolean) => void} runningChanged
 * @property {(level: 'info' | 'warn' | 'error', message: string) => void} log
 */

export class HostSession {
  /** @type {SessionRecord} */
  record
  /** @type {SessionDeps} */
  #deps
  /** @type {QueuedPrompt[]} */
  #queue = []
  /** @type {Turn | undefined} 正在进行的一轮 */
  #turn
  #stoppedByUser = false
  /** @type {Draft | undefined} */
  #draft
  /** @type {Map<string, { state: import('./acp/mapping.js').ToolState, messageId: string, createdAt: number }>} */
  #tools = new Map()
  /** @type {Map<string, PendingAttention>} */
  #attention = new Map()
  /** @type {Promise<void> | undefined} */
  #opening
  /** @type {NodeJS.Timeout | undefined} */
  #idleTimer
  #rev = 0
  /** @type {string | undefined} 这一轮最后一段回复 */
  #lastText
  lastActivity = Date.now()

  /** @param {SessionRecord} record @param {SessionDeps} deps */
  constructor(record, deps) {
    this.record = record
    this.#deps = deps
  }

  get sessionId() { return this.record.sessionId }
  get running() { return this.#turn !== undefined }

  /** @returns {'running' | 'waiting' | 'idle'} */
  status() {
    if (this.#attention.size > 0) return 'waiting'
    return this.#turn || this.#queue.length > 0 ? 'running' : 'idle'
  }

  /** 会话摘要（protocol.md 5.1） @param {{ thinkingLevels: boolean }} capabilities */
  summary(capabilities) {
    const r = this.record
    /** @type {Record<string, unknown>} */
    const summary = {
      sessionId: r.sessionId,
      agent: r.agent,
      title: r.title,
      workspaceId: r.workspaceId,
      cwd: r.cwd,
      status: this.status(),
      attention: [...this.#attention.values()].map((a) => ({ attentionId: a.attentionId, kind: a.kind })),
      model: r.model === null ? null : { provider: r.agent, model: r.model },
      permissionPreset: r.permissionPreset,
      updatedAt: r.updatedAt,
      lastTurn: r.lastTurn,
      lastReply: r.lastReply,
    }
    if (capabilities.thinkingLevels) summary.thinkingLevel = r.thinkingLevel
    return summary
  }

  /** @returns {Record<string, unknown>[]} 未处理的待处理事项 */
  attentionItems() { return [...this.#attention.values()].map((a) => a.item) }

  /** @param {string} attentionId */
  hasAttention(attentionId) { return this.#attention.has(attentionId) }

  /** 订阅时立即推送的当前草稿（protocol.md 6.4） @returns {Record<string, unknown> | undefined} */
  draftEvent() {
    const draft = this.#draft
    if (!draft || draft.parts.length === 0) return undefined
    return { type: 'message.upsert', sessionId: this.sessionId, rev: ++this.#rev, message: this.#draftMessage(draft) }
  }

  #touch() {
    this.record.updatedAt = Date.now()
    this.lastActivity = Date.now()
    this.#deps.changed()
  }

  #summaryChanged() {
    this.#touch()
    this.#deps.sessionChanged(this.sessionId)
  }

  // ---------------------------------------------------------------- 打开会话、配置项

  /**
   * 确保会话在 agent 进程里是打开的，并按记录设置权限模式、模型和思考强度。
   * @param {unknown} [configOptions] 刚新建会话时 session/new 返回的配置项；不给时先 session/resume
   */
  async ensureOpen(configOptions) {
    if (configOptions === undefined && this.#deps.agent.isOpen(this.sessionId)) return
    if (!this.#opening) {
      this.#opening = this.#open(configOptions).finally(() => { this.#opening = undefined })
    }
    return this.#opening
  }

  /** @param {unknown} configOptions */
  async #open(configOptions) {
    let options = configOptions
    if (options === undefined) options = (await this.#deps.agent.openSession(this.sessionId, this.record.cwd)).configOptions
    this.#sawOptions(options)
    const lists = configLists(options)
    const r = this.record
    // 权限模式一定要设：不设时会继承用户本机的设置（例如 Claude Code 的 auto，审批不会弹出）
    if (lists.mode) {
      const modes = safeModes(lists.mode.choices)
      const wanted = r.permissionPreset !== null && modes.some((m) => m.value === r.permissionPreset)
        ? r.permissionPreset
        : modes.some((m) => m.value === DEFAULT_MODE) ? DEFAULT_MODE : undefined
      if (wanted === undefined) throw new AgentUnavailableError('agent 没有「每次询问」的权限模式，host 不能安全地打开这个会话')
      if (lists.mode.current !== wanted) options = await this.#setOption(lists.mode.configId, wanted)
      r.permissionPreset = wanted
    }
    for (const key of /** @type {const} */ (['model', 'thought'])) {
      const list = configLists(options)[key]
      if (!list) continue
      const field = key === 'model' ? 'model' : 'thinkingLevel'
      const wanted = r[field]
      if (wanted !== null && wanted !== list.current && list.choices.some((c) => c.value === wanted)) {
        options = await this.#setOption(list.configId, wanted).catch(() => options)
      }
      r[field] = configLists(options)[key]?.current ?? wanted
    }
    this.#deps.changed()
  }

  /** @param {string} configId @param {string} value */
  async #setOption(configId, value) {
    const options = await this.#deps.agent.setConfigOption(this.sessionId, configId, value)
    this.#sawOptions(options)
    return options ?? this.#lastOptions
  }

  /**
   * 切换模型、权限模式或思考强度。取值必须在 agent 给出的列表里（权限模式另外排除「全部放行」类）。
   * @param {'model' | 'mode' | 'thought'} key @param {string} value
   * @returns {Promise<string>} 切换后的值
   */
  async setConfig(key, value) {
    await this.ensureOpen()
    const lists = configLists(this.#lastOptions)
    const list = lists[key]
    if (!list) throw new FacadeError(501, 'NOT_SUPPORTED', '这个 agent 没有这项设置')
    const choices = key === 'mode' ? safeModes(list.choices) : list.choices
    if (!choices.some((c) => c.value === value)) throw new FacadeError(400, 'BAD_REQUEST', '不在可选的列表中')
    const options = await this.#setOption(list.configId, value)
    const now = configLists(options)[key]?.current ?? value
    if (key === 'model') this.record.model = now
    else if (key === 'mode') this.record.permissionPreset = now
    else this.record.thinkingLevel = now
    this.#summaryChanged()
    return now
  }

  /** @type {unknown} 这个会话最近一次拿到的 configOptions */
  #lastOptions

  /** @param {unknown} options */
  #sawOptions(options) {
    if (options === undefined) return
    this.#lastOptions = options
    this.#deps.sawConfig(options)
  }

  // ---------------------------------------------------------------- 发消息、停止

  /** @param {QueuedPrompt} item */
  enqueue(item) {
    this.#queue.push(item)
    this.#clearIdleTimer()
    if (!this.#turn) this.#next()
    else this.#summaryChanged()
  }

  #next() {
    const item = this.#queue.shift()
    if (!item) return
    this.#runTurn(item).catch((error) => this.#deps.log('error', `会话轮次出错：${error instanceof Error ? error.message : String(error)}`))
  }

  /** @param {QueuedPrompt} item */
  async #runTurn(item) {
    const r = this.record
    const turn = ++r.turns
    const startedAt = Date.now()
    /** @type {Turn} */
    const current = { turn, startedAt }
    this.#turn = current
    this.#stoppedByUser = false
    this.#lastText = undefined
    this.#deps.runningChanged(this.sessionId, true)
    const parts = [...item.imageParts, ...(item.text === '' ? [] : [{ type: 'text', text: item.text }])]
    await this.#putMessage({ id: newId('u-'), role: 'user', parts, createdAt: startedAt, turn })
    await this.#deps.transcript.putTurn(this.sessionId, current)
    this.#deps.publish(this.sessionId, { type: 'turn.updated', sessionId: this.sessionId, turn: { ...current } })
    this.#summaryChanged()

    /** @type {{ result: string, stoppedBy?: string, error?: string }} */
    let outcome
    /** @type {import('./acp/mapping.js').TurnUsage | undefined} */
    let usage
    try {
      await this.ensureOpen()
      const result = await this.#deps.agent.prompt(this.sessionId, promptBlocks(item.text, item.images))
      outcome = turnResult(result.stopReason, this.#stoppedByUser)
      usage = turnUsage(result.usage)
    } catch (error) {
      if (error instanceof AgentUnavailableError) outcome = { result: 'interrupted' }
      else if (error instanceof RpcError) outcome = { result: 'failed', error: 'agent 返回了错误' }
      else throw error
    }
    await this.#endTurn(current, outcome, usage)
  }

  /**
   * @param {Turn} current
   * @param {{ result: string, stoppedBy?: string, error?: string }} outcome
   * @param {import('./acp/mapping.js').TurnUsage | undefined} usage
   */
  async #endTurn(current, outcome, usage) {
    await this.#work // prompt 的结果在这一轮所有更新之后到达，先处理完它们
    await this.#finishDraft()
    for (const [callId, tool] of this.#tools) {
      if (tool.state.status !== 'completed' && tool.state.status !== 'failed') await this.#putTool(callId, tool, true)
    }
    this.#tools.clear()
    this.#cancelAttention()
    const endedAt = Date.now()
    Object.assign(current, { endedAt, ...outcome, ...(usage ? { usage } : {}) })
    const r = this.record
    r.lastTurn = { result: outcome.result, endedAt, ...(outcome.error ? { error: outcome.error } : {}) }
    if (this.#lastText !== undefined) {
      const line = markdownToPlainLine(this.#lastText)
      r.lastReply = line === '' ? r.lastReply : truncate(line, LAST_REPLY_LIMIT).text
    }
    if (usage) {
      const t = r.total ?? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
      t.uncachedInputTokens += usage.uncachedInputTokens
      t.outputTokens += usage.outputTokens
      t.cacheReadTokens += usage.cacheReadTokens ?? 0
      t.cacheWriteTokens += usage.cacheWriteTokens ?? 0
      r.total = t
    }
    await this.#deps.transcript.putTurn(this.sessionId, current)
    this.#turn = undefined
    this.#deps.runningChanged(this.sessionId, false)
    this.#deps.publish(this.sessionId, { type: 'turn.updated', sessionId: this.sessionId, turn: { ...current } })
    this.#summaryChanged()
    if (this.#queue.length > 0) { this.#next(); return }
    const result = { result: outcome.result, ...(outcome.error ? { error: outcome.error } : {}), ...(outcome.stoppedBy ? { stoppedBy: outcome.stoppedBy } : {}) }
    this.#clearIdleTimer()
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.status() === 'idle') this.#deps.broadcast({ type: 'session.idle', sessionId: this.sessionId, title: this.record.title, result })
    }, IDLE_NOTICE_MS)
    this.#idleTimer.unref?.()
  }

  #clearIdleTimer() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer)
    this.#idleTimer = undefined
  }

  /** 停止当前任务：取消这一轮、收起待处理事项、丢掉还没发出的排队消息（用户要的是停下来）。 */
  cancel() {
    const dropped = this.#queue.length
    this.#queue = []
    if (this.#turn) {
      this.#stoppedByUser = true
      this.#deps.agent.cancel(this.sessionId)
      this.#cancelAttention()
    } else if (dropped > 0) {
      this.#summaryChanged()
    }
  }

  /** agent 进程退出：正在等的请求会以 AgentUnavailableError 结束，这一轮记为 interrupted；这里收起待处理事项。 */
  agentExited() {
    this.#cancelAttention()
  }

  #cancelAttention() {
    if (this.#attention.size === 0) return
    for (const a of this.#attention.values()) {
      a.resolve(a.cancelResult)
      this.#deps.broadcast({ type: 'attention.resolved', attentionId: a.attentionId, sessionId: this.sessionId, by: null })
    }
    this.#attention.clear()
    this.#summaryChanged()
  }

  // ---------------------------------------------------------------- agent 的更新

  /** @type {Promise<void>} 按到达的顺序处理 agent 的更新（工具调用的更新要等前一条写完） */
  #work = Promise.resolve()

  /** @param {Record<string, any>} update */
  handleUpdate(update) {
    this.lastActivity = Date.now()
    this.#work = this.#work.then(() => this.#applyUpdate(update)).catch((error) => {
      this.#deps.log('error', `处理 agent 的更新出错：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /** @param {Record<string, any>} update */
  async #applyUpdate(update) {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = isObject(update.content) && update.content.type === 'text' && typeof update.content.text === 'string' ? update.content.text : ''
        if (text !== '' && this.#turn) this.#appendDraft(update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking', text)
        break
      }
      case 'tool_call':
      case 'tool_call_update':
        if (typeof update.toolCallId === 'string' && this.#turn) await this.#toolUpdate(update)
        break
      case 'plan':
        this.#deps.sawPlan()
        this.#setPlan(planSteps(update.entries))
        break
      case 'session_info_update':
        if (typeof update.title === 'string' && update.title.trim() !== '') {
          this.record.title = truncate(update.title.trim(), 200).text
          this.#summaryChanged()
        }
        break
      case 'usage_update': {
        const used = typeof update.used === 'number' ? update.used : undefined
        const size = typeof update.size === 'number' ? update.size : undefined
        if (used !== undefined || size !== undefined) {
          this.record.context = { ...(used !== undefined ? { tokens: used } : {}), ...(size !== undefined ? { window: size } : {}) }
        }
        break
      }
      case 'current_mode_update':
        if (typeof update.currentModeId === 'string' && update.currentModeId !== this.record.permissionPreset) {
          this.record.permissionPreset = update.currentModeId
          this.#summaryChanged()
        }
        break
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) {
          this.#sawOptions(update.configOptions)
          const lists = configLists(update.configOptions)
          this.record.model = lists.model?.current ?? this.record.model
          this.record.permissionPreset = lists.mode?.current ?? this.record.permissionPreset
          this.record.thinkingLevel = lists.thought?.current ?? this.record.thinkingLevel
          this.#summaryChanged()
        }
        break
      default:
        break
    }
  }

  /** @param {import('./acp/mapping.js').PlanStep[] | null} steps */
  #setPlan(steps) {
    this.record.plan = steps
    this.#deps.changed()
    this.#deps.publish(this.sessionId, { type: 'plan.updated', sessionId: this.sessionId, plan: this.plan() })
  }

  /** protocol.md 第 4 节「计划」 */
  plan() { return { goal: null, steps: this.record.plan } }

  /** protocol.md 第 4 节「用量」 */
  usage() {
    const c = this.record.context
    return { context: c && (c.tokens !== undefined || c.window !== undefined) ? c : null, total: this.record.total }
  }

  /** @param {'text' | 'thinking'} type @param {string} text */
  #appendDraft(type, text) {
    let draft = this.#draft
    const fresh = !draft
    if (!draft) {
      draft = { id: newId('a-'), parts: [], createdAt: Date.now(), timer: undefined }
      this.#draft = draft
    }
    const last = draft.parts[draft.parts.length - 1]
    if (last && last.type === type) last.text += text
    else draft.parts.push({ type, text })
    // 第一段立即推送，之后最多每 DRAFT_INTERVAL_MS 推送一次
    if (fresh) this.#deps.publish(this.sessionId, { type: 'message.upsert', sessionId: this.sessionId, rev: ++this.#rev, message: this.#draftMessage(draft) })
    else if (!draft.timer) {
      const d = draft
      d.timer = setTimeout(() => {
        d.timer = undefined
        if (this.#draft === d) this.#deps.publish(this.sessionId, { type: 'message.upsert', sessionId: this.sessionId, rev: ++this.#rev, message: this.#draftMessage(d) })
      }, DRAFT_INTERVAL_MS)
    }
  }

  /** @param {Draft} draft */
  #draftMessage(draft) {
    return { id: `draft:${draft.id}`, role: 'assistant', parts: draft.parts.map((p) => ({ ...p })), createdAt: draft.createdAt, turn: this.#turn?.turn, draft: true }
  }

  async #finishDraft() {
    const draft = this.#draft
    if (!draft) return
    this.#draft = undefined
    if (draft.timer) clearTimeout(draft.timer)
    if (draft.parts.length === 0) return
    const text = draft.parts.filter((p) => p.type === 'text').map((p) => p.text).join('')
    if (text.trim() !== '') this.#lastText = text
    /** @type {Message} */
    const message = { id: draft.id, role: 'assistant', parts: draft.parts, createdAt: draft.createdAt }
    if (this.#turn) message.turn = this.#turn.turn
    await this.#putMessage(message, `draft:${draft.id}`)
  }

  /** @param {Record<string, any>} update */
  async #toolUpdate(update) {
    const callId = String(update.toolCallId)
    const known = this.#tools.get(callId)
    const state = mergeTool(known?.state, update)
    const planTool = this.#deps.agent.config.planTool
    if (planTool && state.rawName === planTool.name) {
      // 计划工具（例如 Antigravity 的 update_steps）：参数就是计划，不在聊天里显示
      const steps = isObject(state.rawInput) ? planSteps(state.rawInput[planTool.stepsField]) : null
      if (steps && JSON.stringify(steps) !== JSON.stringify(this.record.plan)) this.#setPlan(steps)
      this.#tools.delete(callId)
      return
    }
    if (!known) await this.#finishDraft()
    const tool = known ?? { state, messageId: newId('t-'), createdAt: Date.now() }
    tool.state = { ...state, ...(known?.state.rejected ? { rejected: true } : {}) }
    this.#tools.set(callId, tool)
    await this.#putTool(callId, tool, false)
  }

  /** @param {string} _callId @param {{ state: import('./acp/mapping.js').ToolState, messageId: string, createdAt: number }} tool @param {boolean} turnEnded */
  async #putTool(_callId, tool, turnEnded) {
    /** @type {Message} */
    const message = { id: tool.messageId, role: 'assistant', parts: [toolPart(tool.state, { turnEnded })], createdAt: tool.createdAt }
    if (this.#turn) message.turn = this.#turn.turn
    await this.#putMessage(message)
  }

  /** @param {Message} message @param {string} [replaces] */
  async #putMessage(message, replaces) {
    await this.#deps.transcript.putMessage(this.sessionId, message)
    this.#deps.publish(this.sessionId, { type: 'message.upsert', sessionId: this.sessionId, rev: ++this.#rev, message, ...(replaces ? { replaces } : {}) })
  }

  // ---------------------------------------------------------------- 审批和提问

  /**
   * agent 发来的 session/request_permission、elicitation/create。等用户回答（不设超时：实测挂 20 秒以上照样有效）。
   * @param {string} method @param {Record<string, any>} params
   * @returns {Promise<unknown>}
   */
  handleRequest(method, params) {
    if (method === 'session/request_permission') {
      const toolCallId = isObject(params.toolCall) && typeof params.toolCall.toolCallId === 'string' ? params.toolCall.toolCallId : undefined
      const known = toolCallId ? this.#tools.get(toolCallId)?.state : undefined
      const mapped = approvalOf(params, known)
      if (!mapped) {
        this.#deps.log('warn', '审批请求缺少「允许一次」或「拒绝」选项，已取消')
        return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      }
      return this.#waitFor('approval', { approval: mapped.approval }, (body) => {
        const decision = isObject(body) ? body.decision : undefined
        if (typeof decision !== 'string' || !mapped.approval.choices.includes(decision)) throw new FacadeError(400, 'BAD_REQUEST', 'decision 不是这个审批的选项')
        if (decision === 'reject' && toolCallId) {
          const tool = this.#tools.get(toolCallId)
          if (tool) tool.state = { ...tool.state, rejected: true }
        }
        return { outcome: { outcome: 'selected', optionId: mapped.optionIds[decision] } }
      }, { outcome: { outcome: 'cancelled' } })
    }
    const mapped = questionOf(params, { questionInTitle: this.#deps.agent.config.questionInTitle === true })
    if (!mapped) {
      this.#deps.log('warn', '提问的表单无法在手机上回答，已跳过')
      return Promise.resolve({ action: 'decline' })
    }
    return this.#waitFor('question', { question: mapped.question }, (body) => {
      const result = answerContent(mapped.fields, body)
      if ('error' in result) throw new FacadeError(400, 'BAD_REQUEST', result.error)
      return { action: 'accept', content: result.content }
    }, { action: 'cancel' })
  }

  /**
   * @param {'approval' | 'question'} kind @param {Record<string, unknown>} payload
   * @param {(body: unknown) => unknown} answer @param {unknown} cancelResult
   */
  #waitFor(kind, payload, answer, cancelResult) {
    return new Promise((resolve) => {
      const attentionId = newId('att_')
      const item = { attentionId, sessionId: this.sessionId, kind, ...payload, createdAt: Date.now() }
      this.#attention.set(attentionId, { attentionId, kind, item, answer, resolve, cancelResult })
      this.#deps.broadcast({ type: 'attention.requested', attention: item })
      this.#summaryChanged()
    })
  }

  /**
   * App 的回答（protocol.md 5.3）。
   * @param {string} attentionId @param {unknown} body @param {string} deviceId
   */
  answer(attentionId, body, deviceId) {
    const pending = this.#attention.get(attentionId)
    if (!pending) throw new FacadeError(409, 'ATTENTION_RESOLVED', '这项已经处理过了')
    const result = pending.answer(body)
    this.#attention.delete(attentionId)
    pending.resolve(result)
    this.#deps.broadcast({ type: 'attention.resolved', attentionId, sessionId: this.sessionId, by: deviceId })
    this.#summaryChanged()
    return { attentionId }
  }
}
