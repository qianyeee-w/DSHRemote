// @ts-check
/**
 * host 的外观层：实现 core 的 Backend（路由）和 StreamHub（实时流），按会话找到所属的 agent（protocol.md 第 4 节「多个 agent」）。
 *
 * - 只列 host 自己建的会话（用户的决定，docs/plans/host.md 第 7 节）。
 * - 某个 agent 不可用时只影响它的请求（503 AGENT_UNAVAILABLE），实时流不断开。
 * - 调用了 agent 没有的功能返回 501 NOT_SUPPORTED（另开对话、插话；没有图片能力时的图片）。
 * - 状态文件：sessions.json（会话记录）、workspaces.json（工作区）、agents.json（每个 agent 最近一次的配置项，给模型列表用）。
 */
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { FacadeError } from '@kite/core/backend.js'
import { canonicalDirectory, createDirectory, DirectoryError, listDirectories } from '@kite/core/directories.js'
import { ImageInputError, parseOutgoingImages, imageSize } from '@kite/core/content/images.js'
import { HostSession, DEFAULT_MODE } from './session.js'
import { AgentUnavailableError } from './acp/agent.js'
import { RpcError } from './acp/rpc.js'
import { configLists, isObject, safeModes } from './acp/mapping.js'
import { isCompatible } from './versions.js'

const SESSIONS_FILE = 'sessions.json'
const WORKSPACES_FILE = 'workspaces.json'
const AGENTS_FILE = 'agents.json'
const SAVE_DELAY_MS = 300
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/
const DEDUPE_MS = 10 * 60_000
const TEXT_LIMIT = 100_000
const STATUS_ORDER = /** @type {Record<string, number>} */ ({ waiting: 0, running: 1, idle: 2 })
/** 记住发出过的 attentionId，区分「已处理」（409）和「从来没有」（404） */
const SEEN_ATTENTION_LIMIT = 2_000

/** @param {string} message */
const badRequest = (message) => new FacadeError(400, 'BAD_REQUEST', message)
const notFound = () => new FacadeError(404, 'NOT_FOUND', '会话不存在')
const notSupported = () => new FacadeError(501, 'NOT_SUPPORTED', '这个 agent 没有这项功能')

/**
 * @typedef {object} AgentCache 每个 agent 最近一次拿到的配置项
 * @property {unknown} [configOptions]
 * @property {{ model: string | null, mode: string | null, thought: string | null }} [defaults] 新会话的默认值（session/new 的结果）
 * @property {boolean} [sawPlan]
 * @property {boolean} [images] 上次启动时 agent 声明能收图片（agent 按需启动，还没启动时用它）
 */

/** @typedef {{ workspaceId: string, title: string, path: string }} Workspace */

/**
 * @typedef {object} AgentEntry
 * @property {import('./acp/agent.js').AcpAgent} agent
 * @property {AgentCache} cache
 */

export class HostFacade {
  /** @type {Map<string, AgentEntry>} 按配置的顺序，第一个是默认 agent */
  #agents = new Map()
  /** @type {Map<string, HostSession>} */
  #sessions = new Map()
  /** @type {Workspace[]} */
  #workspaces = []
  /** @type {import('@kite/core/storage.js').Storage} */
  #storage
  /** @type {import('./transcript.js').TranscriptStore} */
  #transcript
  #maxActive
  #idleMs
  /** @type {Set<(event: any) => void>} */
  #listeners = new Set()
  /** @type {Map<string, Set<(event: any) => void>>} */
  #subscribers = new Map()
  /** @type {Map<string, number>} `${sessionId}\n${requestId}` → 过期时间 */
  #recentRequests = new Map()
  /** @type {Set<string>} */
  #seenAttention = new Set()
  /** @type {Set<string>} 正在运行的会话 */
  #running = new Set()
  /** @type {Map<string, NodeJS.Timeout>} */
  #saveTimers = new Map()
  /** @type {NodeJS.Timeout | undefined} */
  #reaper
  /** @type {(level: 'info' | 'warn' | 'error', message: string) => void} */
  #log

  /**
   * @param {{
   *   agents: import('./acp/agent.js').AcpAgent[],
   *   storage: import('@kite/core/storage.js').Storage,
   *   transcript: import('./transcript.js').TranscriptStore,
   *   maxActiveSessions: number,
   *   idleMinutes: number,
   *   log: (level: 'info' | 'warn' | 'error', message: string) => void,
   * }} options
   */
  constructor(options) {
    this.#storage = options.storage
    this.#transcript = options.transcript
    this.#maxActive = options.maxActiveSessions
    this.#idleMs = options.idleMinutes * 60_000
    this.#log = options.log
    for (const agent of options.agents) {
      this.#agents.set(agent.id, { agent, cache: {} })
      agent.setHandlers({
        onUpdate: (sessionId, update) => this.#ownedBy(agent.id, sessionId)?.handleUpdate(update),
        onRequest: (method, params) => {
          const session = this.#ownedBy(agent.id, typeof params.sessionId === 'string' ? params.sessionId : '')
          if (!session) return Promise.resolve(method === 'elicitation/create' ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } })
          return session.handleRequest(method, params)
        },
        onExit: () => { for (const s of this.#sessions.values()) if (s.record.agent === agent.id) s.agentExited() },
      })
    }
  }

  /** @param {string} agentId @param {string} sessionId */
  #ownedBy(agentId, sessionId) {
    const session = this.#sessions.get(sessionId)
    return session && session.record.agent === agentId ? session : undefined
  }

  /** 读状态文件；上次没结束的轮次记为 interrupted。文件损坏时抛出，host 不启动（不静默丢数据）。 */
  async load() {
    const agents = /** @type {any} */ (await this.#storage.readJson(AGENTS_FILE))
    if (isObject(agents) && isObject(agents.agents)) {
      for (const [id, cache] of Object.entries(agents.agents)) {
        const entry = this.#agents.get(id)
        if (entry && isObject(cache)) entry.cache = /** @type {AgentCache} */ (cache)
      }
    }
    const workspaces = /** @type {any} */ (await this.#storage.readJson(WORKSPACES_FILE))
    if (workspaces !== undefined) {
      if (!isObject(workspaces) || !Array.isArray(workspaces.workspaces)) throw new Error(`${WORKSPACES_FILE} 格式不正确`)
      this.#workspaces = workspaces.workspaces.filter((/** @type {any} */ w) => isObject(w) && typeof w.workspaceId === 'string' && typeof w.path === 'string' && typeof w.title === 'string')
    }
    const sessions = /** @type {any} */ (await this.#storage.readJson(SESSIONS_FILE))
    if (sessions !== undefined) {
      if (!isObject(sessions) || !Array.isArray(sessions.sessions)) throw new Error(`${SESSIONS_FILE} 格式不正确`)
      for (const record of sessions.sessions) {
        if (!isObject(record) || typeof record.sessionId !== 'string' || typeof record.agent !== 'string' || typeof record.cwd !== 'string') continue
        // 配置里去掉了的 agent，它的会话不显示（记录保留，加回来后恢复）
        if (!this.#agents.has(record.agent)) continue
        const session = this.#newSession(/** @type {import('./session.js').SessionRecord} */ (record))
        for (const turn of await this.#transcript.unfinishedTurns(record.sessionId)) {
          const endedAt = Date.now()
          await this.#transcript.putTurn(record.sessionId, { ...turn, endedAt, result: 'interrupted' })
          if (turn.turn === record.turns) session.record.lastTurn = { result: 'interrupted', endedAt }
        }
      }
    }
    this.#saveSoon(SESSIONS_FILE)
  }

  /** 定期释放空闲的会话（session/close），减少 agent 进程的内存。 */
  startReaper() {
    this.#reaper = setInterval(() => {
      const now = Date.now()
      for (const session of this.#sessions.values()) {
        const { agent } = /** @type {AgentEntry} */ (this.#agents.get(session.record.agent))
        if (session.status() === 'idle' && now - session.lastActivity > this.#idleMs && agent.isOpen(session.sessionId)) {
          agent.closeSession(session.sessionId).catch(() => {})
        }
      }
    }, 60_000)
    this.#reaper.unref?.()
  }

  async close() {
    if (this.#reaper) clearInterval(this.#reaper)
    for (const { agent } of this.#agents.values()) agent.stop()
    for (const [file, timer] of this.#saveTimers) { clearTimeout(timer); await this.#save(file).catch(() => {}) }
  }

  // ---------------------------------------------------------------- 保存

  /** @param {string} file */
  #saveSoon(file) {
    if (this.#saveTimers.has(file)) return
    const timer = setTimeout(() => {
      this.#saveTimers.delete(file)
      this.#save(file).catch((error) => this.#log('error', `保存 ${file} 失败：${error instanceof Error ? error.message : String(error)}`))
    }, SAVE_DELAY_MS)
    this.#saveTimers.set(file, timer)
  }

  /** @param {string} file */
  async #save(file) {
    if (file === SESSIONS_FILE) {
      await this.#storage.writeJson(file, { version: 1, sessions: [...this.#sessions.values()].map((s) => s.record) })
    } else if (file === WORKSPACES_FILE) {
      await this.#storage.writeJson(file, { version: 1, workspaces: this.#workspaces })
    } else {
      await this.#storage.writeJson(file, { version: 1, agents: Object.fromEntries([...this.#agents].map(([id, e]) => [id, e.cache])) })
    }
  }

  // ---------------------------------------------------------------- 事件（StreamHub）

  /** @param {Record<string, unknown>} event */
  #broadcast(event) {
    const full = { ...event, eventId: randomBytes(12).toString('base64url') }
    for (const listener of this.#listeners) listener(full)
  }

  /** @param {string} sessionId @param {Record<string, unknown>} event */
  #publish(sessionId, event) {
    const set = this.#subscribers.get(sessionId)
    if (!set) return
    const full = { ...event, eventId: randomBytes(12).toString('base64url') }
    for (const listener of set) listener(full)
  }

  /** @param {(event: any) => void} listener */
  onEvent(listener) {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** @param {string} _actor */
  async snapshot(_actor) {
    return { sessions: this.#summaries(), attention: [...this.#sessions.values()].flatMap((s) => s.attentionItems()) }
  }

  /** @param {string} sessionId @param {(event: any) => void} listener */
  subscribe(sessionId, listener) {
    let set = this.#subscribers.get(sessionId)
    if (!set) { set = new Set(); this.#subscribers.set(sessionId, set) }
    set.add(listener)
    const draft = this.#sessions.get(sessionId)?.draftEvent()
    if (draft) listener({ ...draft, eventId: randomBytes(12).toString('base64url') })
    return () => {
      set.delete(listener)
      if (set.size === 0) this.#subscribers.delete(sessionId)
    }
  }

  // ---------------------------------------------------------------- agent 和能力

  /** /v1/info 的 agents（protocol.md 第 4 节「多个 agent」） */
  agentsInfo() {
    return [...this.#agents.values()].map(({ agent }) => {
      const { features } = agent.status()
      return { id: agent.id, name: agent.config.name, version: features.version, compatible: isCompatible(features.name, features.version), capabilities: this.#capabilities(agent.id) }
    })
  }

  /** 配对页上每个 agent 的状态 */
  agentViews() {
    return [...this.#agents.values()].map(({ agent }) => {
      const status = agent.status()
      return { id: agent.id, name: agent.config.name, ...status, compatible: isCompatible(status.features.name, status.features.version) }
    })
  }

  /** @param {string} agentId */
  #capabilities(agentId) {
    const { agent, cache } = /** @type {AgentEntry} */ (this.#agents.get(agentId))
    const lists = cache.configOptions === undefined ? undefined : configLists(cache.configOptions)
    return {
      workspaces: true,
      directories: true,
      fork: false,
      plan: agent.config.planTool !== undefined || cache.sawPlan === true,
      usage: true,
      steer: false,
      // 还没建过会话时不知道，先当作有（两种 agent 都有），建过一次后以实际为准
      models: lists ? lists.model !== undefined : true,
      permissionPresets: lists ? lists.mode !== undefined : true,
      thinkingLevels: lists ? lists.thought !== undefined : true,
      images: agent.status().state === 'ready' ? agent.status().features.images : cache.images === true,
    }
  }

  /** @param {string | undefined} agentId @returns {AgentEntry} */
  #agentEntry(agentId) {
    if (agentId === undefined) return /** @type {AgentEntry} */ (this.#agents.values().next().value)
    const entry = this.#agents.get(agentId)
    if (!entry) throw badRequest('没有这个 agent')
    return entry
  }

  /** @param {string} agentId @param {unknown} configOptions */
  #sawConfig(agentId, configOptions) {
    if (configOptions === undefined) return
    const entry = /** @type {AgentEntry} */ (this.#agents.get(agentId))
    entry.cache.configOptions = configOptions
    entry.cache.images = entry.agent.status().features.images
    this.#saveSoon(AGENTS_FILE)
  }

  // ---------------------------------------------------------------- 会话

  /** @param {import('./session.js').SessionRecord} record */
  #newSession(record) {
    const entry = /** @type {AgentEntry} */ (this.#agents.get(record.agent))
    const session = new HostSession(record, {
      agent: entry.agent,
      transcript: this.#transcript,
      broadcast: (event) => {
        if (event.type === 'attention.requested') {
          this.#seenAttention.add(String(/** @type {any} */ (event.attention).attentionId))
          if (this.#seenAttention.size > SEEN_ATTENTION_LIMIT) this.#seenAttention.delete(/** @type {string} */ (this.#seenAttention.values().next().value))
        }
        this.#broadcast(event)
      },
      sessionChanged: (sessionId) => {
        const s = this.#sessions.get(sessionId)
        if (s) this.#broadcast({ type: 'session.updated', session: s.summary({ thinkingLevels: this.#capabilities(s.record.agent).thinkingLevels }) })
      },
      publish: (sessionId, event) => this.#publish(sessionId, event),
      changed: () => this.#saveSoon(SESSIONS_FILE),
      sawConfig: (options) => this.#sawConfig(record.agent, options),
      sawPlan: () => { if (!entry.cache.sawPlan) { entry.cache.sawPlan = true; this.#saveSoon(AGENTS_FILE) } },
      runningChanged: (sessionId, running) => { if (running) this.#running.add(sessionId); else this.#running.delete(sessionId) },
      log: this.#log,
    })
    this.#sessions.set(record.sessionId, session)
    return session
  }

  #summaries() {
    return [...this.#sessions.values()]
      .map((s) => s.summary({ thinkingLevels: this.#capabilities(s.record.agent).thinkingLevels }))
      .sort((a, b) => (STATUS_ORDER[String(a.status)] ?? 3) - (STATUS_ORDER[String(b.status)] ?? 3) || Number(b.updatedAt) - Number(a.updatedAt))
  }

  /** @param {string} sessionId */
  #session(sessionId) {
    const session = this.#sessions.get(sessionId)
    if (!session) throw notFound()
    return session
  }

  /**
   * agent 的错误转成外观层错误：不带 agent 的原始信息（安全红线第 8 条、protocol.md 第 7 节）。
   * @template T @param {string} agentId @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  async #agentCall(agentId, fn) {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof FacadeError) throw error
      const name = this.#agents.get(agentId)?.agent.config.name ?? agentId
      if (error instanceof AgentUnavailableError) throw new FacadeError(503, 'AGENT_UNAVAILABLE', `${name} 暂时不可用：${error.message}`)
      if (error instanceof RpcError) throw new FacadeError(502, 'AGENT_ERROR', `${name} 拒绝了这个操作`)
      throw error
    }
  }

  // ---------------------------------------------------------------- Backend：工作区和目录

  /** @param {string} _actor */
  async workspaces(_actor) {
    return { workspaces: this.#workspaces.map(({ workspaceId, title, path }) => ({ workspaceId, title, path })) }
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

  /** @param {string} _actor @param {unknown} body */
  async registerWorkspace(_actor, body) {
    const b = isObject(body) ? body : {}
    const path = await directoryOperation(() => canonicalDirectory(b.path))
    const existing = this.#workspaces.find((w) => w.path === path)
    if (existing) return { workspace: { ...existing }, created: false }
    const workspace = { workspaceId: `w_${randomBytes(9).toString('base64url')}`, title: basename(path) || path, path }
    this.#workspaces.push(workspace)
    await this.#save(WORKSPACES_FILE)
    return { workspace: { ...workspace }, created: true }
  }

  // ---------------------------------------------------------------- Backend：会话

  /** @param {string} _actor */
  async sessions(_actor) {
    return { sessions: this.#summaries() }
  }

  /** @param {string} _actor @param {unknown} body `{ workspaceId?, agent? }` */
  async createSession(_actor, body) {
    const b = isObject(body) ? body : {}
    if (b.agent !== undefined && (typeof b.agent !== 'string' || b.agent.length > 32)) throw badRequest('agent 格式不对')
    const entry = this.#agentEntry(b.agent)
    /** @type {Workspace | undefined} */
    let workspace
    if (b.workspaceId !== undefined) {
      workspace = this.#workspaces.find((w) => w.workspaceId === b.workspaceId)
      if (!workspace) throw badRequest('没有这个工作区')
    }
    const cwd = workspace?.path ?? homedir()
    const agentId = entry.agent.id
    const { sessionId, configOptions } = await this.#agentCall(agentId, () => entry.agent.newSession(cwd))
    if (this.#sessions.has(sessionId)) throw new FacadeError(502, 'AGENT_ERROR', 'agent 返回了重复的会话 id')
    const lists = configLists(configOptions)
    entry.cache.defaults = { model: lists.model?.current ?? null, mode: lists.mode?.current ?? null, thought: lists.thought?.current ?? null }
    const now = Date.now()
    const session = this.#newSession({
      sessionId, agent: agentId, cwd, workspaceId: workspace?.workspaceId ?? null, title: null, createdAt: now, updatedAt: now,
      model: null, permissionPreset: null, thinkingLevel: null, turns: 0, lastTurn: null, lastReply: null, total: null, context: null, plan: null,
    })
    try {
      await this.#agentCall(agentId, () => session.ensureOpen(configOptions))
    } catch (error) {
      // 没能设成「每次询问」：这个会话不能交给手机
      this.#sessions.delete(sessionId)
      entry.agent.closeSession(sessionId).catch(() => {})
      throw error
    }
    this.#saveSoon(SESSIONS_FILE)
    this.#saveSoon(AGENTS_FILE)
    this.#broadcast({ type: 'session.updated', session: session.summary({ thinkingLevels: this.#capabilities(agentId).thinkingLevels }) })
    return { sessionId }
  }

  /**
   * 发消息（protocol.md 第 4 节「发消息」「图片」）。轮次进行中时排队。
   * @param {string} _actor @param {string} sessionId @param {unknown} body
   */
  async prompt(_actor, sessionId, body) {
    const session = this.#session(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.requestId !== 'string' || !REQUEST_ID.test(b.requestId)) throw badRequest('requestId 格式不对')
    if (typeof b.text !== 'string' || b.text.length > TEXT_LIMIT) throw badRequest('text 必须是字符串，最多 100,000 个字符')
    if (b.mode !== undefined && b.mode !== 'queue' && b.mode !== 'steer') throw badRequest('mode 只能是 queue 或 steer')
    if (b.mode === 'steer') throw notSupported()
    /** @type {{ mediaType: string, data: string }[]} */
    let images
    try { images = parseOutgoingImages(b.images) } catch (error) {
      if (error instanceof ImageInputError) throw badRequest(error.message)
      throw error
    }
    if (images.length > 0 && !this.#capabilities(session.record.agent).images) throw notSupported()
    if (images.length === 0 && b.text.trim() === '') throw badRequest('消息不能为空')

    this.#pruneRequests()
    const key = `${sessionId}\n${b.requestId}`
    if (this.#recentRequests.has(key)) return { accepted: true }
    if (!session.running && this.#running.size >= this.#maxActive) {
      throw new FacadeError(503, 'AGENT_UNAVAILABLE', `同时运行的任务已经有 ${this.#maxActive} 个，等其中一个结束后再发`)
    }
    this.#recentRequests.set(key, Date.now() + DEDUPE_MS)
    const imageParts = []
    for (const image of images) {
      const bytes = Buffer.from(image.data, 'base64')
      const size = imageSize(bytes, image.mediaType)
      if (!size) { this.#recentRequests.delete(key); throw new FacadeError(400, 'IMAGE_INVALID', '图片已损坏或不是支持的格式') }
      const id = await this.#transcript.saveImage(bytes, image.mediaType)
      imageParts.push({ type: 'image', id, mediaType: image.mediaType, width: size.width, height: size.height })
    }
    session.enqueue({ text: b.text, images, imageParts })
    return { accepted: true }
  }

  #pruneRequests() {
    const now = Date.now()
    for (const [key, expires] of this.#recentRequests) if (expires < now) this.#recentRequests.delete(key)
  }

  /** @param {string} _actor @param {string} sessionId */
  async cancel(_actor, sessionId) {
    this.#session(sessionId).cancel()
    return { accepted: true }
  }

  /**
   * 另开对话：ACP 的 session/fork 只能整个会话分支，不能「从某一轮之前」（docs/plans/host.md 第 4 节），B1 不提供。
   * @param {string} _actor @param {string} _sessionId @param {unknown} _body
   * @returns {Promise<{ sessionId: string }>}
   */
  async fork(_actor, _sessionId, _body) {
    throw notSupported()
  }

  /**
   * @param {string} _actor @param {string} sessionId
   * @param {{ before?: string | undefined, limit?: number | undefined }} [options]
   */
  async messages(_actor, sessionId, options = {}) {
    this.#session(sessionId)
    if (options.limit !== undefined && (options.limit < 1 || options.limit > 200)) throw badRequest('limit 必须在 1 到 200 之间')
    const page = await this.#transcript.page(sessionId, options)
    if (!page) throw badRequest('cursor 无效')
    return page
  }

  /** @param {string} _actor @param {string} sessionId @param {string} imageId */
  async image(_actor, sessionId, imageId) {
    this.#session(sessionId)
    const mediaType = await this.#transcript.imageType(sessionId, imageId)
    const data = mediaType === undefined ? undefined : await this.#transcript.readImage(imageId, mediaType)
    if (mediaType === undefined || !data) throw new FacadeError(404, 'NOT_FOUND', '图片不存在')
    return { mediaType, data }
  }

  /** @param {string} _actor @param {string} sessionId */
  async plan(_actor, sessionId) { return this.#session(sessionId).plan() }

  /** @param {string} _actor @param {string} sessionId */
  async usage(_actor, sessionId) { return this.#session(sessionId).usage() }

  // ---------------------------------------------------------------- Backend：模型、权限模式、思考强度

  /** @param {string} _actor @param {string} [agent] */
  async models(_actor, agent) {
    const entry = this.#agentEntry(agent)
    if (!this.#capabilities(entry.agent.id).models) throw notSupported()
    const list = configLists(entry.cache.configOptions).model
    const id = entry.agent.id
    const fallback = entry.cache.defaults?.model ?? null
    return {
      default: fallback === null ? null : { provider: id, model: fallback },
      models: (list?.choices ?? []).map((c) => ({ provider: id, providerName: entry.agent.config.name, model: c.value, name: c.name, ...(c.description ? { description: c.description } : {}) })),
      imageInput: this.#capabilities(id).images,
    }
  }

  /** @param {string} _actor @param {string} [agent] */
  async permissionPresets(_actor, agent) {
    const entry = this.#agentEntry(agent)
    if (!this.#capabilities(entry.agent.id).permissionPresets) throw notSupported()
    const presets = safeModes(configLists(entry.cache.configOptions).mode?.choices ?? []).map((c) => ({ id: c.value, name: c.name }))
    return { default: presets.some((p) => p.id === DEFAULT_MODE) ? DEFAULT_MODE : null, presets }
  }

  /** @param {string} _actor @param {string} [agent] */
  async thinkingLevels(_actor, agent) {
    const entry = this.#agentEntry(agent)
    if (!this.#capabilities(entry.agent.id).thinkingLevels) throw notSupported()
    const levels = (configLists(entry.cache.configOptions).thought?.choices ?? []).map((c) => ({ id: c.value, name: c.name }))
    return { default: entry.cache.defaults?.thought ?? null, levels }
  }

  /** @param {string} _actor @param {string} sessionId @param {unknown} body `{ provider, model }` */
  async selectModel(_actor, sessionId, body) {
    const session = this.#session(sessionId)
    const b = isObject(body) ? body : {}
    if (b.provider !== session.record.agent) throw badRequest('provider 不是这个会话的 agent')
    if (typeof b.model !== 'string' || b.model.length > 128) throw badRequest('model 格式不对')
    const model = await this.#agentCall(session.record.agent, () => session.setConfig('model', /** @type {string} */ (b.model)))
    return { model: { provider: session.record.agent, model } }
  }

  /** @param {string} _actor @param {string} sessionId @param {unknown} body `{ preset }` */
  async setPermissionPreset(_actor, sessionId, body) {
    const session = this.#session(sessionId)
    const b = isObject(body) ? body : {}
    if (typeof b.preset !== 'string' || b.preset.length > 64) throw badRequest('preset 格式不对')
    return { permissionPreset: await this.#agentCall(session.record.agent, () => session.setConfig('mode', /** @type {string} */ (b.preset))) }
  }

  /** @param {string} _actor @param {string} sessionId @param {unknown} body `{ level }` */
  async setThinkingLevel(_actor, sessionId, body) {
    const session = this.#session(sessionId)
    if (!this.#capabilities(session.record.agent).thinkingLevels) throw notSupported()
    const b = isObject(body) ? body : {}
    if (typeof b.level !== 'string' || b.level.length > 64) throw badRequest('level 格式不对')
    return { thinkingLevel: await this.#agentCall(session.record.agent, () => session.setConfig('thought', /** @type {string} */ (b.level))) }
  }

  // ---------------------------------------------------------------- Backend：审批和提问

  /** @param {string} actor @param {string} attentionId @param {unknown} body */
  async answerAttention(actor, attentionId, body) {
    for (const session of this.#sessions.values()) {
      if (session.hasAttention(attentionId)) return session.answer(attentionId, body, actor)
    }
    if (this.#seenAttention.has(attentionId)) throw new FacadeError(409, 'ATTENTION_RESOLVED', '这项已经处理过了')
    throw new FacadeError(404, 'NOT_FOUND', '没有这项审批或提问')
  }
}

/** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
async function directoryOperation(fn) {
  try { return await fn() } catch (error) {
    if (error instanceof DirectoryError) throw new FacadeError(error.status, error.code, error.message)
    throw error
  }
}
