// @ts-check
/**
 * 外观层：把 protocol.md 第 4 节的操作翻译成 DSH 的接口调用，并把结果转换成 protocol.md 第 5 节的结构。
 *
 * 路由（src/server/routes.js）只调用这里，不知道 DSH 的接口名、参数名和数据格式（ADR 0007）。
 * DSH 的数据格式见 docs/research/dsh-session-api.md，测试数据是从真实 DSH 录制的（test/fixtures/）。
 */
import { convertPlan } from './plan.js'
import { convertUsage } from './usage.js'
import { FacadeError } from '@kite/core/backend.js'
import { DshUnavailableError } from './connection.js'
import { convertPage, turnBefore, turnDigest } from './transcript.js'
import { canonicalDirectory, createDirectory, DirectoryError, listDirectories } from '@kite/core/directories.js'
import { IMAGE_ID, ImageInputError, ImageRefCache, imageRefs, imagesFromModalities, parseOutgoingImages } from './images.js'

/** 历史消息分页：默认条数和上限 */
export const MESSAGES_DEFAULT_LIMIT = 50
export const MESSAGES_MAX_LIMIT = 200
/** 计算最近一轮的结果时读取的消息数：一轮通常不会超过这么多条 */
const DIGEST_PAGE_SIZE = 40

/** 找图片引用时，每次往回读多少条消息、最多读多少页 */
const IMAGE_SCAN_PAGE_SIZE = 200
const IMAGE_SCAN_MAX_PAGES = 100
/** 向 DSH 模型服务查询一个服务商的模型列表时最多等多久 */
const LIST_MODELS_TIMEOUT_MS = 3_000

/** 读取工作区列表时，等待 workspace/follow 首帧的时间 */
const WORKSPACE_TIMEOUT_MS = 10_000

/**
 * 外观层的业务错误：路由把它原样转成 HTTP 错误（protocol.md 第 7 节）。
 * message 是给人看的说明，不包含 DSH 的原始错误信息。
 */
export { FacadeError }

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value */
const stringOrNull = (value) => (typeof value === 'string' ? value : null)

/**
 * @typedef {object} AttentionSummary
 * @property {string} attentionId
 * @property {'approval' | 'question'} kind
 */

/**
 * @typedef {object} SessionSummary
 * @property {string} sessionId
 * @property {'dsh'} agent 会话属于哪个 agent（protocol.md 5.1），插件里只有 dsh
 * @property {string | null} title
 * @property {string | null} workspaceId
 * @property {string | null} cwd
 * @property {'running' | 'waiting' | 'idle'} status
 * @property {AttentionSummary[]} attention
 * @property {{ provider: string, model: string } | null} model 下一条消息会使用的模型
 * @property {string | null} permissionPreset 当前的权限模式
 * @property {number} updatedAt
 * @property {TurnDigest['lastTurn']} lastTurn 最近一轮已经结束的结果（protocol.md 5.1）
 * @property {string | null} lastReply 那一轮模型最后一段回复的开头
 */

/** @typedef {ReturnType<typeof turnDigest>} TurnDigest */

/**
 * @typedef {object} WorkspaceState
 * @property {{ workspaceId: string, title: string, path: string, sessionIds: string[] }[]} items
 * @property {Set<string>} archived
 */

/**
 * 解析 workspace/follow 的 baseline 帧。
 * @param {unknown} frame
 * @returns {WorkspaceState}
 */
export function parseWorkspaceBaseline(frame) {
  const value = isObject(frame) && frame.type === 'baseline' && isObject(frame.value) ? frame.value : {}
  const items = (Array.isArray(value.items) ? value.items : []).filter(isObject)
    .filter((item) => typeof item.workspaceId === 'string')
    .map((item) => ({
      workspaceId: String(item.workspaceId),
      title: typeof item.title === 'string' ? item.title : '',
      path: typeof item.path === 'string' ? item.path : '',
      sessionIds: (Array.isArray(item.sessionIds) ? item.sessionIds : []).filter((id) => typeof id === 'string'),
    }))
  const archived = new Set((Array.isArray(value.archivedSessionIds) ? value.archivedSessionIds : []).filter((id) => typeof id === 'string'))
  return { items, archived }
}

/**
 * projections.values.modelSelection → 下一条消息会使用的模型（next 优先，其次 lastUsed）。
 * @param {unknown} selection
 */
function modelOf(selection) {
  const s = isObject(selection) ? selection : {}
  for (const candidate of [s.next, s.lastUsed]) {
    if (isObject(candidate) && typeof candidate.provider === 'string' && typeof candidate.model === 'string') {
      return { provider: candidate.provider, model: candidate.model }
    }
  }
  return null
}

/** @type {Record<SessionSummary['status'], number>} */
const STATUS_ORDER = { waiting: 0, running: 1, idle: 2 }

/**
 * 把 session/list 的结果转换成会话摘要（protocol.md 5.1），并按「waiting → running → idle」、
 * 同一状态内 updatedAt 倒序排序。已归档的会话不出现在列表中（和 Desktop 的会话列表一致）。
 * @param {unknown} list session/list 的返回值
 * @param {WorkspaceState} workspaces
 * @param {(sessionId: string) => AttentionSummary[]} attentionOf 会话当前的待处理事项
 * @param {(sessionId: string) => TurnDigest | undefined} [digestOf] 会话最近一轮的结果（插件读过日志末尾时才有）
 * @returns {SessionSummary[]}
 */
export function convertSessionList(list, workspaces, attentionOf, digestOf = () => undefined) {
  /** @type {Map<string, string>} */
  const workspaceOf = new Map()
  for (const workspace of workspaces.items) {
    for (const sessionId of workspace.sessionIds) workspaceOf.set(sessionId, workspace.workspaceId)
  }
  const items = isObject(list) && Array.isArray(list.items) ? list.items : []
  /** @type {SessionSummary[]} */
  const sessions = []
  for (const item of items) {
    if (!isObject(item) || typeof item.sessionId !== 'string') continue
    if (workspaces.archived.has(item.sessionId)) continue
    const values = isObject(item.projections) && isObject(item.projections.values) ? item.projections.values : {}
    const attention = attentionOf(item.sessionId)
    sessions.push({
      sessionId: item.sessionId,
      agent: 'dsh',
      title: stringOrNull(values.title),
      workspaceId: workspaceOf.get(item.sessionId) ?? null,
      cwd: stringOrNull(item.cwd) ?? stringOrNull(values.workingDirectory),
      status: attention.length > 0 ? 'waiting' : item.running === true ? 'running' : 'idle',
      attention,
      model: modelOf(values.modelSelection),
      permissionPreset: isObject(values.permissions) ? stringOrNull(values.permissions.currentValue) : null,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      lastTurn: digestOf(item.sessionId)?.lastTurn ?? null,
      lastReply: digestOf(item.sessionId)?.lastReply ?? null,
    })
  }
  return sessions.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt - a.updatedAt)
}

/** @typedef {{ provider: string, providerName: string, model: string, name: string, description?: string, images?: boolean }} ModelEntry */

/**
 * DSH 模型服务里会用到的部分（dsh-llm README 公开的只读方法，ADR 0014）。
 * @typedef {{ listModels(provider: string): Promise<readonly { id?: unknown, inputModalities?: unknown }[]> }} LlmService
 */

/**
 * session/modelCatalog → 模型列表。
 * @param {unknown} catalog
 */
export function convertModelCatalog(catalog) {
  const value = isObject(catalog) ? catalog : {}
  const fallback = isObject(value.default) && typeof value.default.provider === 'string' && typeof value.default.model === 'string'
    ? { provider: value.default.provider, model: value.default.model }
    : null
  /** @type {ModelEntry[]} */
  const models = []
  for (const group of Array.isArray(value.groups) ? value.groups : []) {
    if (!isObject(group) || typeof group.id !== 'string') continue
    for (const model of Array.isArray(group.models) ? group.models : []) {
      if (!isObject(model) || typeof model.id !== 'string') continue
      /** @type {ModelEntry} */
      const entry = {
        provider: group.id,
        providerName: typeof group.name === 'string' ? group.name : group.id,
        model: model.id,
        name: typeof model.name === 'string' ? model.name : model.id,
      }
      if (typeof model.description === 'string') entry.description = model.description
      models.push(entry)
    }
  }
  return { default: fallback, models }
}

/**
 * permissionPresets/catalog → 权限模式列表。
 * @param {unknown} catalog
 */
export function convertPermissionPresets(catalog) {
  const value = isObject(catalog) ? catalog : {}
  const presets = (Array.isArray(value.options) ? value.options : [])
    .filter((o) => isObject(o) && typeof o.value === 'string')
    .map((o) => ({ id: String(o.value), name: typeof o.name === 'string' ? o.name : String(o.value) }))
  return { default: stringOrNull(value.defaultPreset), presets }
}

/**
 * DSH 的业务错误码 → 外观层错误。没有列出的错误码一律 502 DSH_ERROR。
 * @type {Record<string, [number, string, string]>}
 */
const DSH_ERRORS = {
  'session/not-found': [404, 'NOT_FOUND', '会话不存在'],
  'workspace/not-found': [404, 'NOT_FOUND', '工作区不存在'],
  'workspace/invalid-path': [422, 'DIRECTORY_UNAVAILABLE', 'DSH 无法使用这个目录作为工作区'],
  'session/model-unavailable': [400, 'BAD_REQUEST', '这个模型当前不可用'],
  'gateway/bad-request': [400, 'BAD_REQUEST', 'DSH 拒绝了这个请求，请检查内容'],
}

/**
 * session/attachment-invalid 的 reason → 外观层错误（protocol.md 第 4 节「图片」）。
 * @type {Record<string, [number, string, string]>}
 */
const ATTACHMENT_ERRORS = {
  MODEL_DOES_NOT_SUPPORT_IMAGES: [400, 'IMAGES_NOT_SUPPORTED', '当前模型看不了图片'],
  INVALID_IMAGE: [400, 'IMAGE_INVALID', '图片已损坏或格式不支持'],
}

/**
 * @param {import('./connection.js').RemoteResult} result
 */
function unwrap(result) {
  if (result.ok) return result.value
  const details = result.error.details
  const reason = result.error.code === 'session/attachment-invalid' && isObject(details) && typeof details.reason === 'string' ? details.reason : ''
  const mapped = ATTACHMENT_ERRORS[reason] ?? DSH_ERRORS[result.error.code]
  if (mapped) throw new FacadeError(mapped[0], mapped[1], mapped[2])
  // DSH 的原始错误信息可能包含路径等细节，不转发给 App
  throw new FacadeError(502, 'DSH_ERROR', `DSH 无法完成这个操作（${result.error.code}）`)
}

/** DSH 会话 id 的格式（只用来拦截明显非法的输入，不代表 DSH 的全部约束） */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
/** 工作区 id、请求 id 的格式 */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/
/** 单条消息的长度上限（字符） */
export const PROMPT_TEXT_LIMIT = 100_000
/** 记住最近发出的消息的 requestId，用来去重：最多多少条、保留多久 */
const PROMPT_DEDUPE_MAX = 1_000
const PROMPT_DEDUPE_TTL_MS = 10 * 60_000

/** @param {string} sessionId */
function assertSessionId(sessionId) {
  if (!SESSION_ID.test(sessionId)) throw new FacadeError(404, 'NOT_FOUND', '会话不存在')
}
/** @param {string} message */
const badRequest = (message) => new FacadeError(400, 'BAD_REQUEST', message)
const notSupported = () => new FacadeError(501, 'NOT_SUPPORTED', 'DSH 没有这项功能')

/** 插件只有一个 agent：dsh（protocol.md 第 4 节「多个 agent」）。省略时就是它。 @param {string | undefined} agent */
function assertAgent(agent) {
  if (agent !== undefined && agent !== 'dsh') throw badRequest('没有这个 agent')
}

/** 目录异常在外观层转换，不把系统错误带到路由或日志。 @template T @param {() => Promise<T>} action */
async function directoryOperation(action) {
  try { return await action() } catch (error) {
    if (error instanceof DirectoryError) throw new FacadeError(error.status, error.code, error.message)
    throw error
  }
}

/** 图片不存在和不属于这个会话不区分 */
const imageNotFound = () => new FacadeError(404, 'NOT_FOUND', '图片不存在')

/**
 * 查询一个服务商的模型列表；失败或超时都当作不知道（返回 undefined），不影响模型列表本身。
 * @param {LlmService} llm @param {string} provider
 */
async function listModelsQuietly(llm, provider) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  try {
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, LIST_MODELS_TIMEOUT_MS) })
    const models = await Promise.race([llm.listModels(provider), timeout])
    return Array.isArray(models) ? models.filter(isObject) : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export class Facade {
  #dsh
  #attentionOf

  #attention
  #now
  /** @type {Map<string, { at: number, done: Promise<unknown> }>} sessionId + requestId → 发送结果 */
  #recentPrompts = new Map()
  /** 最近的另开对话（requestId → 结果），去重规则同 #recentPrompts @type {Map<string, { at: number, done: Promise<{ sessionId: string, workspaceAttached: boolean }> }>} */
  #recentForks = new Map()
  /** @type {Map<string, TurnDigest>} sessionId → 最近一轮的结果（只在内存里，插件重启后重新读取） */
  #digests = new Map()
  /** 每个会话里见过的图片引用（只在内存里） */
  #imageRefs = new ImageRefCache()
  /** @type {() => LlmService | undefined} DSH 的模型服务，可选（ADR 0014） */
  #llm

  /**
   * @param {import('./connection.js').DshConnection} dsh
   * @param {{ attention?: import('./attention.js').AttentionTracker, now?: () => number, llm?: () => LlmService | undefined }} [options]
   *   attention：待处理事项的跟踪器；llm：DSH 的模型服务，拿不到时返回 undefined
   */
  constructor(dsh, options = {}) {
    this.#dsh = dsh
    this.#llm = options.llm ?? (() => undefined)
    this.#now = options.now ?? Date.now
    this.#attention = options.attention
    const tracker = options.attention
    /** @type {(sessionId: string) => AttentionSummary[]} */
    this.#attentionOf = tracker
      ? (sessionId) => tracker.list(sessionId).map(({ attentionId, kind }) => ({ attentionId, kind }))
      : () => []
  }

  /**
   * 读取 workspace/follow 的首帧（baseline）后立即关闭这条流。
   * @param {string} actor
   * @returns {Promise<WorkspaceState>}
   */
  async #workspaceState(actor) {
    return new Promise((resolve, reject) => {
      /** @type {import('./connection.js').StreamHandle | undefined} */
      let handle
      let settled = false
      /** @param {() => void} fn */
      const finish = (fn) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        handle?.cancel()
        fn()
      }
      const timer = setTimeout(() => finish(() => reject(new DshUnavailableError('读取工作区超时'))), WORKSPACE_TIMEOUT_MS)
      this.#dsh.openStream('workspace/follow', {}, {
        onItem: (value) => finish(() => resolve(parseWorkspaceBaseline(value))),
        onEnd: () => finish(() => reject(new DshUnavailableError('工作区流提前结束'))),
        onError: (error) => finish(() => reject(error.code === 'carrier-lost'
          ? new DshUnavailableError('与 DSH 的连接断开')
          : new FacadeError(502, 'DSH_ERROR', `DSH 无法完成这个操作（${error.code}）`))),
      }, { actor }).then((h) => { handle = h; if (settled) h.cancel() }, (error) => finish(() => reject(error)))
    })
  }

  /** @param {string} actor */
  async workspaces(actor) {
    const state = await this.#workspaceState(actor)
    return { workspaces: state.items.map(({ workspaceId, title, path }) => ({ workspaceId, title, path })) }
  }

  /** @param {string} _actor @param {unknown} [path] */
  async directories(_actor, path) {
    return directoryOperation(() => listDirectories(path))
  }

  /** @param {string} _actor @param {unknown} body */
  async createDirectory(_actor, body) {
    const b = isObject(body) ? body : {}
    return directoryOperation(() => createDirectory(b.path, b.name))
  }

  /** 登记实际目录；重复调用由官方接口按路径解析到已有工作区。 @param {string} actor @param {unknown} body */
  async registerWorkspace(actor, body) {
    const b = isObject(body) ? body : {}
    const path = await directoryOperation(() => canonicalDirectory(b.path))
    const value = unwrap(await this.#dsh.call('workspace/create', { request: { path } }, { actor }))
    const workspace = isObject(value) && isObject(value.workspace) ? value.workspace : undefined
    if (!isObject(value) || !workspace || typeof workspace.workspaceId !== 'string' || typeof workspace.title !== 'string'
      || typeof workspace.path !== 'string' || typeof value.created !== 'boolean') {
      throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有返回有效的工作区')
    }
    return { workspace: { workspaceId: workspace.workspaceId, title: workspace.title, path: workspace.path }, created: value.created }
  }

  /** @param {string} actor */
  async sessions(actor) {
    const [list, workspaces] = await Promise.all([
      this.#dsh.call('session/list', { _request: {} }, { actor }),
      this.#workspaceState(actor),
    ])
    return { sessions: convertSessionList(unwrap(list), workspaces, this.#attentionOf, (id) => this.#digests.get(id)) }
  }

  /**
   * 读取会话日志的末尾，更新这个会话最近一轮的结果（protocol.md 5.1 的 lastTurn、lastReply）。
   * 任务结束时调用一次；插件启动后对最近更新的会话补算。
   * @param {string} actor
   * @param {string} sessionId
   */
  async refreshDigest(actor, sessionId) {
    assertSessionId(sessionId)
    const page = unwrap(await this.#dsh.call('session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: DIGEST_PAGE_SIZE } }, { actor }))
    const records = isObject(page) && Array.isArray(page.records) ? page.records : []
    const digest = turnDigest(records)
    this.#digests.set(sessionId, digest)
    return digest
  }

  /** 已经读过的最近一轮的结果。 @param {string} sessionId */
  digest(sessionId) {
    return this.#digests.get(sessionId)
  }

  /** 是否已经读过这个会话的日志末尾。 @param {string} sessionId */
  hasDigest(sessionId) {
    return this.#digests.has(sessionId)
  }

  /**
   * 用量与上下文（protocol.md 第 4 节「用量」）。DSH 说投影暂时不可用时两项都为 null。
   * @param {string} actor @param {string} sessionId
   */
  async usage(actor, sessionId) {
    assertSessionId(sessionId)
    const result = await this.#dsh.call('session/projections', { request: { sessionId } }, { actor })
    if (!result.ok && result.error.code === 'session/projections-unavailable') return convertUsage(null)
    return convertUsage(unwrap(result))
  }

  /**
   * 计划（protocol.md 第 4 节「计划」）：目标和这一轮的任务清单。DSH 说投影暂时不可用时两项都为 null。
   * @param {string} actor @param {string} sessionId
   */
  async plan(actor, sessionId) {
    assertSessionId(sessionId)
    const result = await this.#dsh.call('session/projections', { request: { sessionId } }, { actor })
    if (!result.ok && result.error.code === 'session/projections-unavailable') return convertPlan(null)
    return convertPlan(unwrap(result))
  }

  /**
   * 模型列表（protocol.md 第 4 节）。能拿到 DSH 的模型服务时，每一项带上能否看图（images），拿不到或查询失败时不带。
   * @param {string} actor @param {string} [agent] `?agent=`：只认识 dsh
   */
  async models(actor, agent) {
    assertAgent(agent)
    const catalog = convertModelCatalog(unwrap(await this.#dsh.call('session/modelCatalog', {}, { actor })))
    const llm = this.#llm()
    if (llm) {
      const providers = [...new Set(catalog.models.map((m) => m.provider))]
      const lists = await Promise.all(providers.map((provider) => listModelsQuietly(llm, provider)))
      /** @type {Map<string, boolean>} */
      const images = new Map()
      providers.forEach((provider, i) => {
        for (const model of lists[i] ?? []) {
          const value = imagesFromModalities(model.inputModalities)
          if (typeof model.id === 'string' && value !== undefined) images.set(`${provider}\n${model.id}`, value)
        }
      })
      for (const entry of catalog.models) {
        const value = images.get(`${entry.provider}\n${entry.model}`)
        if (value !== undefined) entry.images = value
      }
    }
    return { ...catalog, imageInput: true }
  }

  /** @param {string} actor @param {string} [agent] */
  async permissionPresets(actor, agent) {
    assertAgent(agent)
    return convertPermissionPresets(unwrap(await this.#dsh.call('permissionPresets/catalog', {}, { actor })))
  }

  /**
   * 历史消息分页（protocol.md 第 4 节）。
   * @param {string} actor
   * @param {string} sessionId
   * @param {{ before?: string | undefined, limit?: number | undefined }} [options] before 是上一页返回的 cursor
   */
  async messages(actor, sessionId, options = {}) {
    assertSessionId(sessionId)
    const limit = options.limit ?? MESSAGES_DEFAULT_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MESSAGES_MAX_LIMIT) {
      throw new FacadeError(400, 'BAD_REQUEST', `limit 必须是 1 到 ${MESSAGES_MAX_LIMIT} 之间的整数`)
    }
    /** @type {Record<string, unknown>} */
    const request = { address: { kind: 'session', sessionId }, maxMessages: limit }
    if (options.before !== undefined) {
      if (!/^(0|[1-9][0-9]{0,15})$/.test(options.before)) throw new FacadeError(400, 'BAD_REQUEST', 'cursor 格式不对')
      request.beforeSeq = Number(options.before)
    }
    const page = unwrap(await this.#dsh.call('session/page', { request }, { actor }))
    if (isObject(page) && Array.isArray(page.records)) this.#imageRefs.add(sessionId, imageRefs(page.records))
    const converted = convertPage(isObject(page) ? page : {})
    if (converted.cursor === null || converted.messages.every((m) => m.turn !== undefined)) return converted
    // 这一页开头的消息推断不出轮次（同一轮前面的事件都在更早的一页）：往前多读一小段，找到最近一个带 turn 的事件
    const before = unwrap(await this.#dsh.call('session/page', {
      request: { address: { kind: 'session', sessionId }, maxMessages: 1, beforeSeq: Number(converted.cursor) },
    }, { actor }))
    const previous = isObject(before) && Array.isArray(before.records) ? before.records : []
    return convertPage(isObject(page) ? page : {}, turnBefore(previous))
  }

  // ---------------------------------------------------------------- 写操作（T8）

  /**
   * 新建会话。
   * @param {string} actor @param {unknown} body `{ workspaceId? }`
   */
  async createSession(actor, body) {
    const b = isObject(body) ? body : {}
    if (b.agent !== undefined && typeof b.agent !== 'string') throw badRequest('agent 格式不对')
    assertAgent(b.agent)
    /** @type {Record<string, unknown>} */
    const request = {}
    if (b.workspaceId !== undefined) {
      if (typeof b.workspaceId !== 'string' || !OPAQUE_ID.test(b.workspaceId)) throw badRequest('workspaceId 格式不对')
      request.workspaceId = b.workspaceId
    }
    const value = unwrap(await this.#dsh.call('session/create', { request }, { actor }))
    if (!isObject(value) || typeof value.sessionId !== 'string') throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有返回会话 id')
    return { sessionId: value.sessionId }
  }

  /**
   * 发送消息。requestId 由 App 生成，插件按它去重：App 因为网络问题重试时，同一条消息只发出一次。
   * DSH 0.2.2-rc.1 实测并不按 requestId 去重（docs/research/dsh-session-api.md 5.7），所以由插件来做。
   * 去重记录只在内存中，保留 10 分钟；DSH 返回错误时删掉记录，允许重试。
   * @param {string} actor @param {string} sessionId @param {unknown} body `{ requestId, text, images?, mode }`
   */
  async prompt(actor, sessionId, body) {
    assertSessionId(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.requestId !== 'string' || !OPAQUE_ID.test(b.requestId)) throw badRequest('requestId 格式不对')
    if (typeof b.text !== 'string') throw badRequest('text 必须是字符串')
    if (b.text.length > PROMPT_TEXT_LIMIT) throw badRequest(`text 不能超过 ${PROMPT_TEXT_LIMIT} 个字符`)
    /** @type {Record<string, unknown>[]} */
    let images
    try { images = parseOutgoingImages(b.images) } catch (error) {
      if (error instanceof ImageInputError) throw badRequest(error.message)
      throw error
    }
    if (b.text.trim() === '' && images.length === 0) throw badRequest('text 不能为空')
    // 图片在前、文字在后（和 Desktop 一样）；只有图片时不放空的文字块
    const content = b.text.trim() === '' ? images : [...images, { type: 'text', text: b.text }]
    const mode = b.mode ?? 'queue'
    if (mode !== 'queue' && mode !== 'steer') throw badRequest('mode 必须是 queue 或 steer')
    const key = `${sessionId}\n${b.requestId}`
    const now = this.#now()
    for (const [k, entry] of this.#recentPrompts) {
      if (now - entry.at <= PROMPT_DEDUPE_TTL_MS && this.#recentPrompts.size <= PROMPT_DEDUPE_MAX) break
      this.#recentPrompts.delete(k) // Map 按插入顺序，最早的在前
    }
    const existing = this.#recentPrompts.get(key)
    if (existing) {
      await existing.done
      return { accepted: true }
    }
    const done = this.#dsh.call('session/prompt', {
      request: { requestId: b.requestId, sessionId, mode, content },
    }, { actor }).then(unwrap)
    const entry = { at: now, done }
    this.#recentPrompts.set(key, entry)
    try {
      await done
    } catch (error) {
      if (this.#recentPrompts.get(key) === entry) this.#recentPrompts.delete(key)
      throw error
    }
    return { accepted: true }
  }

  /**
   * 读这个会话里的一张图片（protocol.md 第 4 节「图片」）。
   * DSH 的 session/attachment 不检查归属，所以只用这个会话记录里找到的完整引用去读；找不到一律 404。
   * @param {string} actor @param {string} sessionId @param {string} imageId
   * @returns {Promise<{ mediaType: string, data: Buffer }>}
   */
  async image(actor, sessionId, imageId) {
    assertSessionId(sessionId)
    if (!IMAGE_ID.test(imageId)) throw imageNotFound()
    const ref = this.#imageRefs.get(sessionId, imageId) ?? await this.#findImageRef(actor, sessionId, imageId)
    if (!ref) throw imageNotFound()
    const result = unwrap(await this.#dsh.call('session/attachment', { request: { sessionId, attachment: ref } }, { actor }))
    const value = isObject(result) ? result : {}
    const attachment = isObject(value.attachment) ? value.attachment : undefined
    if (!attachment || attachment.attachmentId !== ref.attachmentId || typeof value.data !== 'string' || typeof ref.mediaType !== 'string') {
      throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有返回这张图片')
    }
    return { mediaType: ref.mediaType, data: Buffer.from(value.data, 'base64') }
  }

  /**
   * 从最新的消息往回翻这个会话的记录，找图片引用（缓存里没有时，例如插件重启后）。读过的引用都记下来。
   * @param {string} actor @param {string} sessionId @param {string} imageId
   */
  async #findImageRef(actor, sessionId, imageId) {
    /** @type {number | undefined} */
    let beforeSeq
    for (let i = 0; i < IMAGE_SCAN_MAX_PAGES; i += 1) {
      /** @type {Record<string, unknown>} */
      const request = { address: { kind: 'session', sessionId }, maxMessages: IMAGE_SCAN_PAGE_SIZE }
      if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
      const page = unwrap(await this.#dsh.call('session/page', { request }, { actor }))
      const records = isObject(page) && Array.isArray(page.records) ? page.records : []
      this.#imageRefs.add(sessionId, imageRefs(records))
      const found = this.#imageRefs.get(sessionId, imageId)
      if (found) return found
      const first = records[0]
      const seq = isObject(first) && isObject(first.event) ? first.event.seq : undefined
      if (!isObject(page) || page.hasMore !== true || typeof seq !== 'number' || seq <= 0) return undefined
      beforeSeq = seq
    }
    return undefined
  }

  /**
   * 从第 beforeTurn 轮之前另开一个对话（protocol.md 第 4 节「另开对话」，落地方案 C1）。
   * 按 requestId 去重：回执丢失后用同一个 requestId 重试，返回同一个新会话。
   * @param {string} actor @param {string} sessionId @param {unknown} body `{ requestId, beforeTurn }`
   * @returns {Promise<{ sessionId: string, workspaceAttached: boolean }>}
   */
  async fork(actor, sessionId, body) {
    assertSessionId(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.requestId !== 'string' || !OPAQUE_ID.test(b.requestId)) throw badRequest('requestId 格式不对')
    const beforeTurn = b.beforeTurn
    if (typeof beforeTurn !== 'number' || !Number.isSafeInteger(beforeTurn) || beforeTurn < 1) throw badRequest('beforeTurn 必须是正整数')
    const key = `${sessionId}\n${b.requestId}`
    const now = this.#now()
    for (const [k, entry] of this.#recentForks) {
      if (now - entry.at <= PROMPT_DEDUPE_TTL_MS && this.#recentForks.size <= PROMPT_DEDUPE_MAX) break
      this.#recentForks.delete(k)
    }
    const existing = this.#recentForks.get(key)
    if (existing) return existing.done
    const done = this.#fork(actor, sessionId, beforeTurn)
    const entry = { at: now, done }
    this.#recentForks.set(key, entry)
    try {
      return await done
    } catch (error) {
      if (this.#recentForks.get(key) === entry) this.#recentForks.delete(key)
      throw error
    }
  }

  /** @param {string} actor @param {string} sessionId @param {number} beforeTurn */
  async #fork(actor, sessionId, beforeTurn) {
    const projections = unwrap(await this.#dsh.call('session/projections', { request: { sessionId } }, { actor }))
    const values = isObject(projections) && isObject(projections.values) ? projections.values : {}
    const outline = Array.isArray(values.turnOutline) ? values.turnOutline : []
    const start = outline.find((t) => isObject(t) && t.turn === beforeTurn)
    if (!isObject(start) || typeof start.seq !== 'number') throw badRequest('没有这一轮')
    const atSeq = beforeTurn === 1 ? start.seq - 1 : await this.#turnEndBefore(actor, sessionId, start.seq, beforeTurn - 1)
    if (atSeq < 0) throw new FacadeError(502, 'DSH_ERROR', 'DSH 无法完成这个操作（没有可以分支的位置）')
    const result = await this.#dsh.call('session/fork', { request: { sessionId, atSeq } }, { actor })
    /** @type {string | undefined} */
    let child
    let workspaceAttached = true
    if (result.ok) {
      child = isObject(result.value) && typeof result.value.sessionId === 'string' ? result.value.sessionId : undefined
    } else if (result.error.code === 'session/workspace-attach-failed') {
      // 部分成功：新会话已经建好，只是没有归到原来的项目。不重试（会再分出一个）
      const details = /** @type {Record<string, unknown>} */ (/** @type {any} */ (result.error).details ?? {})
      child = typeof details.sessionId === 'string' ? details.sessionId : undefined
      workspaceAttached = false
    } else {
      unwrap(result)
    }
    if (!child || !SESSION_ID.test(child)) throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有返回会话 id')
    const title = typeof values.title === 'string' ? values.title.trim() : ''
    if (title !== '') {
      try {
        await this.#renameFork(actor, child, title)
      } catch { /* 改名失败不影响分支 */ }
    }
    return { sessionId: child, workspaceAttached }
  }

  /**
   * 新会话改名为「原标题 (1)」。DSH 会把标题截到配置的字节数以内（基础配置 80 字节，约 26 个汉字），
   * 编号被截掉时把原标题缩短、加「…」再改一次，保证编号看得见。
   * @param {string} actor @param {string} child @param {string} title 原会话的标题
   */
  async #renameFork(actor, child, title) {
    const { base, suffix } = forkTitleParts(title)
    const desired = base + suffix
    const result = await this.#dsh.call('session/rename', { request: { sessionId: child, title: desired } }, { actor })
    const saved = result.ok && isObject(result.value) && typeof result.value.title === 'string' ? result.value.title : undefined
    if (saved === undefined || saved.endsWith(suffix.trim())) return
    const over = utf8Length(desired) - utf8Length(saved)
    const keep = utf8Length(base) - over - utf8Length(ELLIPSIS) - 1
    if (keep <= 0) return
    await this.#dsh.call('session/rename', { request: { sessionId: child, title: `${truncateUtf8(base, keep).trimEnd()}${ELLIPSIS}${suffix}` } }, { actor })
  }

  /**
   * 第 turn 轮的 turn/end 的序号：在第 turn+1 轮开始之前读一小段日志。
   * @param {string} actor @param {string} sessionId @param {number} beforeSeq 第 turn+1 轮 turn/start 的序号 @param {number} turn
   */
  async #turnEndBefore(actor, sessionId, beforeSeq, turn) {
    for (const maxMessages of [2, 50]) {
      const page = unwrap(await this.#dsh.call('session/page', {
        request: { address: { kind: 'session', sessionId }, maxMessages, beforeSeq },
      }, { actor }))
      const records = isObject(page) && Array.isArray(page.records) ? page.records : []
      const end = records.findLast((r) => isObject(r) && isObject(r.event) && r.event.type === 'turn/end' && isObject(r.event.data) && r.event.data.turn === turn)
      if (end && typeof end.event.seq === 'number') return end.event.seq
    }
    throw new FacadeError(409, 'DSH_ERROR', '上一轮还没有结束，不能从这里另开对话')
  }

  /**
   * 停止当前任务。会话空闲时也返回成功。
   * @param {string} actor @param {string} sessionId
   */
  async cancel(actor, sessionId) {
    assertSessionId(sessionId)
    unwrap(await this.#dsh.call('session/cancel', { request: { sessionId } }, { actor }))
    return { accepted: true }
  }

  /**
   * 切换模型。
   * @param {string} actor @param {string} sessionId @param {unknown} body `{ provider, model }`
   */
  async selectModel(actor, sessionId, body) {
    assertSessionId(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.provider !== 'string' || !OPAQUE_ID.test(b.provider)) throw badRequest('provider 格式不对')
    if (typeof b.model !== 'string' || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(b.model)) throw badRequest('model 格式不对')
    const value = unwrap(await this.#dsh.call('session/selectModel', { request: { sessionId, provider: b.provider, model: b.model } }, { actor }))
    const selected = isObject(value) ? value.selected : undefined
    return { model: modelOf({ next: selected }) }
  }

  /**
   * 切换权限模式。DSH 没有单独的接口，Web 界面是执行 `/permission <preset>` 命令（ui-permission-presets）。
   * 这里只拼出这一条命令，preset 必须在 DSH 给出的列表中，**不提供执行任意命令的能力**（安全红线第 8 条）。
   * @param {string} actor @param {string} sessionId @param {unknown} body `{ preset }`
   */
  async setPermissionPreset(actor, sessionId, body) {
    assertSessionId(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.preset !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(b.preset)) throw badRequest('preset 格式不对')
    const { presets } = await this.permissionPresets(actor)
    if (!presets.some((p) => p.id === b.preset)) throw badRequest('没有这个权限模式')
    const value = unwrap(await this.#dsh.call('commands/execute', {
      agentId: sessionId, line: `/permission ${b.preset}`, submittedAttachments: [],
    }, { actor }))
    const result = isObject(value) && isObject(value.result) ? value.result : undefined
    if (!result) throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有提供切换权限模式的命令')
    if (result.kind !== 'success') throw new FacadeError(502, 'DSH_ERROR', 'DSH 没有切换权限模式')
    return { permissionPreset: b.preset }
  }

  /**
   * 思考强度（protocol.md 第 4 节「思考强度」）：DSH 没有这项能力。
   * @param {string} _actor @param {string} [agent]
   */
  async thinkingLevels(_actor, agent) {
    assertAgent(agent)
    throw notSupported()
  }

  /** @param {string} _actor @param {string} sessionId @param {unknown} _body */
  async setThinkingLevel(_actor, sessionId, _body) {
    assertSessionId(sessionId)
    throw notSupported()
  }

  /**
   * 处理审批或回答提问（protocol.md 5.3）。
   * @param {string} actor @param {string} attentionId @param {unknown} body
   */
  async answerAttention(actor, attentionId, body) {
    if (!this.#attention) throw new DshUnavailableError('待处理事项跟踪器没有启动')
    if (!OPAQUE_ID.test(attentionId)) throw new FacadeError(404, 'NOT_FOUND', '待处理事项不存在')
    return this.#attention.answer(actor, attentionId, body)
  }

  /** 当前所有待处理事项（T9 的 hello 使用）。 */
  attention() {
    return this.#attention?.list() ?? []
  }
}

/**
 * 另开对话的标题，和 Desktop 一样：末尾已经有「(n)」或「（n）」时加一，否则加「 (1)」。
 * 参照 DSH 官方客户端的 increasedForkTitle（dsh-api-session-controller，MIT）。拆成原标题部分和编号部分。
 * @param {string} title
 * @returns {{ base: string, suffix: string }}
 */
export function forkTitleParts(title) {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) return { base: ascii[1], suffix: `(${BigInt(ascii[2]) + 1n})` }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) return { base: fullWidth[1], suffix: `（${BigInt(fullWidth[2]) + 1n}）` }
  return { base: title, suffix: ' (1)' }
}

/** @param {string} title */
export function forkTitle(title) {
  const { base, suffix } = forkTitleParts(title)
  return base + suffix
}

const ELLIPSIS = '…'

/** @param {string} text */
const utf8Length = (text) => Buffer.byteLength(text, 'utf8')

/**
 * 截到 maxBytes 个 UTF-8 字节以内，不切开字符。
 * @param {string} text @param {number} maxBytes
 */
export function truncateUtf8(text, maxBytes) {
  let bytes = 0
  let out = ''
  for (const char of text) {
    bytes += utf8Length(char)
    if (bytes > maxBytes) break
    out += char
  }
  return out
}
