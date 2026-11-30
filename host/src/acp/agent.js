// @ts-check
/**
 * 一个 ACP agent：管理它的子进程（一个 agent 一个进程，托管它的所有会话，docs/plans/host.md 第 4 节），
 * 封装 host 用到的几个 ACP 方法，把会话更新和 agent 发来的请求交给上层。
 *
 * - 子进程直接启动，不经过 shell；环境变量 = host 的环境 + 配置里的 env，不额外注入，也不改写请求来源。
 * - stderr 不进日志（里面可能有账号信息），只保留最后一小段，启动失败时也不显示给手机。
 * - 进程退出后，所有会话都要重新打开（session/resume）；下次用到时自动重启进程，失败后至少等 RESTART_DELAY_MS。
 * - agent 发来的 fs/*、terminal/* 请求一律拒绝，能力声明里也不声明（docs/plans/host.md 第 5 节）。
 */
import { spawn } from 'node:child_process'
import { JsonRpcConnection, RpcClosedError, RpcError } from './rpc.js'
import { isObject } from './mapping.js'

const RESTART_DELAY_MS = 5_000
const INIT_TIMEOUT_MS = 60_000
/** 新建、打开会话、切换配置等一次性请求的超时 */
const CALL_TIMEOUT_MS = 120_000

/**
 * @typedef {object} AgentConfig
 * @property {string} id
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {Record<string, string>} env
 * @property {{ name: string, stepsField: string }} [planTool] 计划工具（docs/plans/host.md 第 4 节「计划」）
 * @property {boolean} [questionInTitle] 提问表单的问题写在字段的 title 里（Antigravity），见 mapping.js 的 questionOf
 */

/**
 * @typedef {object} AgentFeatures 从 initialize 的结果得出
 * @property {string | null} name agentInfo.name（用来认出是哪个 agent，src/versions.js）
 * @property {string | null} version
 * @property {boolean} images
 * @property {boolean} resume session/resume
 * @property {boolean} load session/load
 * @property {boolean} close session/close
 */

/** @typedef {'stopped' | 'starting' | 'ready' | 'failed'} AgentState */

/** agent 不可用（没装、启动失败、进程刚退出）。外观层转成 503 AGENT_UNAVAILABLE。 */
export class AgentUnavailableError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'AgentUnavailableError'
  }
}

export class AcpAgent {
  /** @type {AgentConfig} */
  config
  /** @type {AgentState} */
  #state = 'stopped'
  /** @type {string | undefined} 最近一次失败的原因（给配对页看，不含 stderr） */
  #error
  #failedAt = 0
  /** @type {AgentFeatures} */
  #features = { name: null, version: null, images: false, resume: false, load: false, close: false }
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child
  /** @type {JsonRpcConnection | undefined} */
  #rpc
  /** @type {Promise<JsonRpcConnection> | undefined} */
  #starting
  /** @type {Set<string>} 当前进程里打开着的会话 */
  #open = new Set()
  /** @type {Set<string>} 正在 session/load 回放历史的会话：回放的更新不交给上层（host 自己有记录） */
  #replaying = new Set()
  #stopped = false
  /** @type {(sessionId: string, update: Record<string, any>) => void} */
  #onUpdate = () => {}
  /** @type {(method: string, params: Record<string, any>) => Promise<unknown>} */
  #onRequest = async () => { throw new RpcError(-32601, 'Method not found') }
  /** @type {() => void} */
  #onExit = () => {}
  /** @type {(level: 'info' | 'warn' | 'error', message: string) => void} */
  #log
  /** @type {typeof spawn} */
  #spawn
  #clientVersion

  /**
   * @param {AgentConfig} config
   * @param {{ log: (level: 'info' | 'warn' | 'error', message: string) => void, clientVersion: string, spawn?: typeof spawn }} options
   */
  constructor(config, options) {
    this.config = config
    this.#log = options.log
    this.#spawn = options.spawn ?? spawn
    this.#clientVersion = options.clientVersion
  }

  get id() { return this.config.id }

  /**
   * @param {{
   *   onUpdate?: (sessionId: string, update: Record<string, any>) => void,
   *   onRequest?: (method: string, params: Record<string, any>) => Promise<unknown>,
   *   onExit?: () => void,
   * }} handlers
   */
  setHandlers(handlers) {
    if (handlers.onUpdate) this.#onUpdate = handlers.onUpdate
    if (handlers.onRequest) this.#onRequest = handlers.onRequest
    if (handlers.onExit) this.#onExit = handlers.onExit
  }

  /** @returns {{ state: AgentState, error?: string, features: AgentFeatures }} */
  status() {
    return { state: this.#state, ...(this.#error ? { error: this.#error } : {}), features: { ...this.#features } }
  }

  /** @param {string} sessionId */
  isOpen(sessionId) { return this.#open.has(sessionId) && this.#rpc !== undefined && !this.#rpc.closed }

  /** 启动进程并 initialize；已经在运行时直接返回。 @returns {Promise<JsonRpcConnection>} */
  async #connection() {
    if (this.#stopped) throw new AgentUnavailableError('host 正在退出')
    if (this.#rpc && !this.#rpc.closed && this.#state === 'ready') return this.#rpc
    if (this.#starting) return this.#starting
    if (this.#state === 'failed' && Date.now() - this.#failedAt < RESTART_DELAY_MS) {
      throw new AgentUnavailableError(this.#error ?? '启动失败')
    }
    this.#starting = this.#start().finally(() => { this.#starting = undefined })
    return this.#starting
  }

  /** 预先启动（host 启动时调用），失败只记录。 */
  async warmUp() {
    try { await this.#connection() } catch { /* 状态里已记下原因 */ }
  }

  async #start() {
    this.#state = 'starting'
    const { command, args, env } = this.config
    /** @type {import('node:child_process').ChildProcess} */
    let child
    try {
      child = this.#spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch {
      return this.#fail('无法启动程序，请检查配置里的 command')
    }
    this.#child = child
    const spawnError = new Promise((_, reject) => {
      child.once('error', (error) => {
        reject(new AgentUnavailableError(/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? '找不到程序，请检查配置里的 command' : '无法启动程序'))
      })
    })
    spawnError.catch(() => {})
    child.stderr?.resume() // 不读内容（可能有账号信息），只防止管道写满卡住子进程
    const rpc = new JsonRpcConnection(/** @type {NodeJS.ReadableStream} */ (child.stdout), /** @type {NodeJS.WritableStream} */ (child.stdin), {
      onNotification: (method, params) => this.#notification(method, params),
      onRequest: (method, params) => this.#request(method, params),
      onProtocolError: (detail) => this.#log('warn', `agent ${this.id} 发来无法解析的消息（${detail}）`),
    })
    this.#rpc = rpc
    child.once('exit', (code, signal) => {
      rpc.close('agent 进程已退出')
      if (this.#child !== child) return
      this.#child = undefined
      this.#open.clear()
      this.#replaying.clear()
      if (!this.#stopped) {
        this.#state = 'failed'
        this.#failedAt = Date.now()
        this.#error = 'agent 进程意外退出'
        this.#log('warn', `agent ${this.id} 进程退出（${signal ?? `退出码 ${code}`}）`)
      }
      this.#onExit()
    })
    /** @type {any} */
    let init
    try {
      init = await Promise.race([
        rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
          clientInfo: { name: 'kite-host', version: this.#clientVersion },
        }, { timeoutMs: INIT_TIMEOUT_MS }),
        spawnError,
      ])
    } catch (error) {
      child.kill()
      return this.#fail(error instanceof AgentUnavailableError ? error.message : '程序启动了，但没有按 ACP 协议回应')
    }
    if (!isObject(init) || init.protocolVersion !== 1) {
      child.kill()
      return this.#fail('程序不支持 ACP 协议 v1')
    }
    const caps = isObject(init.agentCapabilities) ? init.agentCapabilities : {}
    const sessionCaps = isObject(caps.sessionCapabilities) ? caps.sessionCapabilities : {}
    this.#features = {
      name: isObject(init.agentInfo) && typeof init.agentInfo.name === 'string' ? init.agentInfo.name.slice(0, 128) : null,
      version: isObject(init.agentInfo) && typeof init.agentInfo.version === 'string' ? init.agentInfo.version.slice(0, 64) : null,
      images: isObject(caps.promptCapabilities) && caps.promptCapabilities.image === true,
      resume: isObject(sessionCaps.resume),
      load: caps.loadSession === true,
      close: isObject(sessionCaps.close),
    }
    this.#state = 'ready'
    this.#error = undefined
    this.#log('info', `agent ${this.id} 已启动（${this.#features.version ?? '未知版本'}）`)
    return rpc
  }

  /** @param {string} message @returns {never} */
  #fail(message) {
    this.#state = 'failed'
    this.#failedAt = Date.now()
    this.#error = message
    this.#log('warn', `agent ${this.id} 不可用：${message}`)
    throw new AgentUnavailableError(message)
  }

  /** @param {string} method @param {any} params */
  #notification(method, params) {
    if (method !== 'session/update' || !isObject(params) || typeof params.sessionId !== 'string' || !isObject(params.update)) return
    if (this.#replaying.has(params.sessionId)) return
    this.#onUpdate(params.sessionId, params.update)
  }

  /** @param {string} method @param {any} params */
  async #request(method, params) {
    if (method === 'session/request_permission' || method === 'elicitation/create') {
      if (!isObject(params)) throw new RpcError(-32602, 'Invalid params')
      return this.#onRequest(method, params)
    }
    throw new RpcError(-32601, 'Method not found')
  }

  /**
   * @param {string} method @param {unknown} params @param {number | undefined} [timeoutMs]
   * @returns {Promise<any>}
   */
  async #call(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    const rpc = await this.#connection()
    try {
      return await rpc.request(method, params, timeoutMs === undefined ? {} : { timeoutMs })
    } catch (error) {
      if (error instanceof RpcClosedError) throw new AgentUnavailableError(rpc.closed ? 'agent 进程已退出' : '请求超时')
      throw error
    }
  }

  /**
   * @param {string} cwd
   * @returns {Promise<{ sessionId: string, configOptions: unknown }>}
   */
  async newSession(cwd) {
    const result = await this.#call('session/new', { cwd, mcpServers: [] })
    if (!isObject(result) || typeof result.sessionId !== 'string') throw new RpcError(-32603, 'session/new 没有返回会话 id')
    this.#open.add(result.sessionId)
    return { sessionId: result.sessionId, configOptions: result.configOptions }
  }

  /**
   * 重新打开会话（进程重启、空闲关闭之后）。优先 session/resume（不回放历史）；只支持 load 时用 load，回放的内容丢掉。
   * @param {string} sessionId @param {string} cwd
   * @returns {Promise<{ configOptions: unknown }>}
   */
  async openSession(sessionId, cwd) {
    await this.#connection()
    const { resume, load } = this.#features
    if (!resume && !load) throw new AgentUnavailableError('agent 不支持重新打开会话')
    /** @type {any} */
    let result
    if (resume) {
      result = await this.#call('session/resume', { sessionId, cwd, mcpServers: [] })
    } else {
      this.#replaying.add(sessionId)
      try { result = await this.#call('session/load', { sessionId, cwd, mcpServers: [] }) } finally { this.#replaying.delete(sessionId) }
    }
    this.#open.add(sessionId)
    return { configOptions: isObject(result) ? result.configOptions : undefined }
  }

  /**
   * 发消息，一直等到这一轮结束（可能很久，不设超时）。
   * @param {string} sessionId @param {unknown[]} prompt
   * @returns {Promise<{ stopReason: unknown, usage: unknown }>}
   */
  async prompt(sessionId, prompt) {
    const result = await this.#call('session/prompt', { sessionId, prompt }, undefined)
    return { stopReason: isObject(result) ? result.stopReason : undefined, usage: isObject(result) ? result.usage : undefined }
  }

  /** @param {string} sessionId */
  cancel(sessionId) {
    if (this.#rpc && !this.#rpc.closed) this.#rpc.notify('session/cancel', { sessionId })
  }

  /**
   * @param {string} sessionId @param {string} configId @param {string} value
   * @returns {Promise<unknown>} 新的 configOptions
   */
  async setConfigOption(sessionId, configId, value) {
    const result = await this.#call('session/set_config_option', { sessionId, configId, value })
    return isObject(result) ? result.configOptions : undefined
  }

  /** 释放空闲会话。agent 不支持 close 时什么都不做（会话留在进程里，直到进程退出）。 @param {string} sessionId */
  async closeSession(sessionId) {
    if (!this.isOpen(sessionId) || !this.#features.close) return
    this.#open.delete(sessionId)
    await this.#call('session/close', { sessionId }).catch(() => {})
  }

  stop() {
    this.#stopped = true
    this.#state = 'stopped'
    this.#rpc?.close('host 正在退出')
    this.#child?.kill()
    this.#child = undefined
  }
}
