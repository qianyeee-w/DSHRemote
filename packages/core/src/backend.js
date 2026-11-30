// @ts-check
/**
 * 外观层和具体 agent 之间的约定（ADR 0017）。
 *
 * 路由（server/routes.js）、实时流（server/stream.js）和配对页（admin/）只通过这里定义的接口访问后端，
 * 不知道后端是 DSH 还是别的 agent。每种 agent 的适配层（例如 src/dsh/）实现这些接口，
 * 并提供一个 BackendDescriptor，说明 /v1/info 里属于它的字段、不可用时给用户看的文字、配对页上显示的状态。
 *
 * 这里只放和具体 agent 无关的东西。
 */

/**
 * 外观层的操作出错，需要以 `{ error: { code, message } }` 的形式返回给 App（protocol.md 第 7 节）。
 * message 会直接显示给用户，不能包含秘密。
 */
export class FacadeError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message)
    this.name = 'FacadeError'
    this.status = status
    this.code = code
  }
}

/**
 * 后端暂时不可用（例如 agent 没在运行、连接断开）。路由把它转成 503，实时流把它转成 error 事件后断开，
 * 给用户看的文字来自 BackendDescriptor.unavailable，不使用这个错误自己的 message（可能包含内部细节）。
 */
export class BackendUnavailableError extends Error {
  /** @param {string} message @param {unknown} [cause] */
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'BackendUnavailableError'
  }
}

/**
 * 路由用到的外观层操作（protocol.md 第 4 节列出的接口，安全红线第 8 条）。第一个参数都是调用方的 deviceId。
 * `agent` 是 `?agent=` 查询参数（路由已校验格式，省略时为 undefined）；不认识的 agent 由实现抛 400，没有这项能力抛 501 NOT_SUPPORTED。
 * 请求体一律是 `unknown`，由实现自己校验；返回值除了路由要读的字段外，原样作为 JSON 返回给 App。
 * @typedef {{
 *   workspaces(actor: string): Promise<unknown>,
 *   directories(actor: string, path?: unknown): Promise<unknown>,
 *   createDirectory(actor: string, body: unknown): Promise<unknown>,
 *   registerWorkspace(actor: string, body: unknown): Promise<unknown>,
 *   sessions(actor: string): Promise<unknown>,
 *   createSession(actor: string, body: unknown): Promise<unknown>,
 *   prompt(actor: string, sessionId: string, body: unknown): Promise<unknown>,
 *   fork(actor: string, sessionId: string, body: unknown): Promise<{ sessionId: string }>,
 *   cancel(actor: string, sessionId: string): Promise<unknown>,
 *   selectModel(actor: string, sessionId: string, body: unknown): Promise<unknown>,
 *   setPermissionPreset(actor: string, sessionId: string, body: unknown): Promise<unknown>,
 *   setThinkingLevel(actor: string, sessionId: string, body: unknown): Promise<unknown>,
 *   answerAttention(actor: string, attentionId: string, body: unknown): Promise<{ attentionId: string }>,
 *   messages(actor: string, sessionId: string, options?: { before?: string | undefined, limit?: number | undefined }): Promise<unknown>,
 *   image(actor: string, sessionId: string, imageId: string): Promise<{ mediaType: string, data: Buffer }>,
 *   plan(actor: string, sessionId: string): Promise<unknown>,
 *   usage(actor: string, sessionId: string): Promise<unknown>,
 *   models(actor: string, agent?: string): Promise<unknown>,
 *   permissionPresets(actor: string, agent?: string): Promise<unknown>,
 *   thinkingLevels(actor: string, agent?: string): Promise<unknown>,
 * }} Backend
 */

/**
 * 实时流推给 App 的事件（protocol.md 第 6 节）。实时流只读 type，以及 attention.resolved 的 by，其余字段原样转发。
 * @typedef {{ type: string, eventId: string, by?: string | null }} StreamEvent
 */

/**
 * 实时流用到的后端部分。
 * @typedef {{
 *   onEvent(listener: (event: StreamEvent) => void): () => void,
 *   snapshot(actor: string): Promise<{ sessions: unknown, attention: unknown }>,
 *   subscribe(sessionId: string, listener: (event: StreamEvent) => void): () => void,
 * }} StreamHub
 */

/**
 * 后端到 agent 的连接状态，配对页上显示。
 * @typedef {'connecting' | 'ready' | 'unavailable' | 'closed'} BackendState
 */

/**
 * 配对页「这台电脑」表格中描述后端的一行。
 * @typedef {object} BackendView
 * @property {string} label 行标题，例如「DeepSeek Harness」
 * @property {string} versionText 版本说明，例如「0.2.2-rc.1」或「未知版本」
 * @property {BackendState} state
 */

/**
 * 后端不可用时给用户看的文字。
 * @typedef {object} UnavailableText
 * @property {string} code 错误码，例如 DSH_UNAVAILABLE（protocol.md 第 7 节）
 * @property {string} message 接口返回 503 时的说明
 * @property {string} streamMessage 实时流 error 事件的说明
 * @property {string} closeReason 实时流关闭时的原因（WebSocket close reason，不显示给用户）
 */

/**
 * 某种 agent 的适配层对外观层的描述。
 * @typedef {object} BackendDescriptor
 * @property {() => Record<string, unknown>} info /v1/info 中属于这个后端的字段，接在 protocol、pluginVersion 之后
 * @property {UnavailableText} unavailable
 */
