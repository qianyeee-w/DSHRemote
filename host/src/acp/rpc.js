// @ts-check
/**
 * JSON-RPC 2.0 over stdio（ACP 的传输层）：每行一条 JSON 消息。
 *
 * - 判断请求、通知、响应只看有没有 `id`、`method` 字段，不看真假：Claude Code 的适配器发来的请求 `id` 可以是 0
 *   （docs/plans/host.md 第 4 节）。
 * - 对方发来的请求交给 onRequest；没有处理函数或处理函数抛出 RpcError 以外的错误时，回一个不带细节的错误。
 * - 连接关闭（进程退出）时，所有还没收到响应的请求以 RpcClosedError 失败。
 */
import { createInterface } from 'node:readline'

/** 单条消息的上限：agent 回放历史时一条更新可能很大，但不能无限大 */
const MAX_LINE_CHARS = 32 * 1024 * 1024

/** agent 返回的 JSON-RPC 错误。message 来自 agent，**不能直接给 App 看**。 */
export class RpcError extends Error {
  /** @param {number} code @param {string} message @param {unknown} [data] */
  constructor(code, message, data) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }
}

/** 连接已关闭（agent 进程退出），或者请求超时。 */
export class RpcClosedError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'RpcClosedError'
  }
}

/** @typedef {(method: string, params: any) => Promise<unknown>} RequestHandler */
/** @typedef {(method: string, params: any) => void} NotificationHandler */

export class JsonRpcConnection {
  /** @type {NodeJS.WritableStream} */
  #output
  #nextId = 1
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout | undefined }>} */
  #pending = new Map()
  /** @type {RequestHandler | undefined} */
  #onRequest
  /** @type {NotificationHandler | undefined} */
  #onNotification
  /** @type {string | undefined} 关闭原因；关闭后不再收发 */
  #closed

  /**
   * @param {NodeJS.ReadableStream} input 对方的输出（子进程的 stdout）
   * @param {NodeJS.WritableStream} output 对方的输入（子进程的 stdin）
   * @param {{ onRequest?: RequestHandler, onNotification?: NotificationHandler, onProtocolError?: (detail: string) => void }} [handlers]
   */
  constructor(input, output, handlers = {}) {
    this.#output = output
    this.#onRequest = handlers.onRequest
    this.#onNotification = handlers.onNotification
    const lines = createInterface({ input, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (line.length > MAX_LINE_CHARS) { handlers.onProtocolError?.('消息过大'); return }
      if (line.trim() === '') return
      /** @type {unknown} */
      let message
      try { message = JSON.parse(line) } catch { handlers.onProtocolError?.('不是 JSON'); return }
      this.#dispatch(message, handlers.onProtocolError)
    })
    lines.on('close', () => this.close('连接已关闭'))
    output.on?.('error', () => this.close('写入失败'))
  }

  /** @param {unknown} message @param {((detail: string) => void) | undefined} onProtocolError */
  #dispatch(message, onProtocolError) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) { onProtocolError?.('不是对象'); return }
    const m = /** @type {Record<string, any>} */ (message)
    const hasId = Object.hasOwn(m, 'id') && (typeof m.id === 'number' || typeof m.id === 'string')
    if (typeof m.method === 'string') {
      if (hasId) this.#handleRequest(m.id, m.method, m.params)
      else this.#onNotification?.(m.method, m.params)
      return
    }
    if (!hasId) { onProtocolError?.('没有 id 也没有 method'); return }
    const pending = typeof m.id === 'number' ? this.#pending.get(m.id) : undefined
    if (!pending) return
    this.#pending.delete(/** @type {number} */ (m.id))
    if (pending.timer) clearTimeout(pending.timer)
    if (m.error !== undefined) {
      const e = m.error ?? {}
      pending.reject(new RpcError(typeof e.code === 'number' ? e.code : -32603, typeof e.message === 'string' ? e.message : '未知错误', e.data))
    } else {
      pending.resolve(m.result)
    }
  }

  /** @param {number | string} id @param {string} method @param {unknown} params */
  #handleRequest(id, method, params) {
    const handler = this.#onRequest
    if (!handler) { this.#write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }); return }
    handler(method, params).then(
      (result) => this.#write({ jsonrpc: '2.0', id, result: result ?? null }),
      (error) => {
        const e = error instanceof RpcError ? { code: error.code, message: error.message } : { code: -32603, message: 'Internal error' }
        this.#write({ jsonrpc: '2.0', id, error: e })
      },
    )
  }

  /** @param {unknown} message */
  #write(message) {
    if (this.#closed !== undefined) return
    this.#output.write(`${JSON.stringify(message)}\n`)
  }

  /**
   * @param {string} method @param {unknown} params
   * @param {{ timeoutMs?: number }} [options] 不给时不超时（session/prompt 可能运行很久）
   * @returns {Promise<any>}
   */
  request(method, params, options = {}) {
    if (this.#closed !== undefined) return Promise.reject(new RpcClosedError(this.#closed))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
        this.#pending.delete(id)
        reject(new RpcClosedError(`${method} 超时`))
      }, options.timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** @param {string} method @param {unknown} params */
  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  get closed() { return this.#closed !== undefined }

  /** @param {string} reason */
  close(reason) {
    if (this.#closed !== undefined) return
    this.#closed = reason
    for (const { reject, timer } of this.#pending.values()) {
      if (timer) clearTimeout(timer)
      reject(new RpcClosedError(reason))
    }
    this.#pending.clear()
  }
}
