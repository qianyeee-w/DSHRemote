// @ts-check
/**
 * /v1/* 路由表：外观层操作的白名单（安全红线第 8 条）。
 *
 * 不在表中的路径一律 404，不在表中的方法一律 405。
 * `auth: true` 的接口必须带有效的设备 token（protocol.md 第 3 节），否则 401。
 */
import { hostname } from 'node:os'
import { readJsonBody, requireString, BodyError } from './body.js'
import { DeviceLimitError } from '../pairing/devices.js'
import { BackendUnavailableError, FacadeError } from '../backend.js'
import { isLanRequest } from './origin.js'

export const PROTOCOL_VERSION = 1

/** 所有 JSON 响应都带的响应头。 */
const BASE_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
})

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { ...BASE_HEADERS, 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * 统一的错误格式（protocol.md 第 7 节）。message 中不得包含 token、配对码、路径等敏感信息。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
export function sendError(res, status, code, message, headers = {}) {
  const text = JSON.stringify({ error: { code, message } })
  res.writeHead(status, { ...BASE_HEADERS, ...headers, 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * @typedef {object} RouteContext
 * @property {string} pluginVersion 插件版本，出现在 /v1/info 和配对结果中
 * @property {import('../backend.js').BackendDescriptor} backend /v1/info 中属于后端的字段，以及后端不可用时的说明
 * @property {import('../pairing/codes.js').PairingCodes} codes
 * @property {import('../pairing/devices.js').DeviceRegistry} devices
 * @property {import('../backend.js').Backend} facade 外观层，路由只通过它访问后端
 * @property {(event: string, detail?: Record<string, string>) => void} [audit] 记录安全相关事件（不含任何秘密）
 * @property {() => readonly ConnectionAddress[]} [addresses] 除局域网外还能通过哪些地址连接（GET /v1/addresses）。
 *   没有提供时为空列表
 * @property {(sessionId: string) => void} [sessionChanged] 切换模型或权限模式成功后调用。后端不一定为这些操作发出事件，
 *   由它通知实时流立即重新读取会话列表，手机上的会话摘要才能马上更新（否则要等定时刷新）
 */

/**
 * 连接地址（protocol.md 第 4 节「连接地址」）。目前只有中继。
 * @typedef {{ kind: 'relay', host: string, port: number }} ConnectionAddress
 */

/**
 * @typedef {object} RequestAuth
 * @property {import('../pairing/devices.js').DeviceInfo} [device] 已认证的设备（仅 auth: true 的接口有）
 * @property {Record<string, string>} params 路径参数，例如 /v1/sessions/{id}/messages 中的 id
 * @property {URLSearchParams} query
 */

/**
 * @typedef {object} Route
 * @property {string} method
 * @property {string} path 可以包含 `{name}` 形式的路径参数，只匹配一个路径段（字母、数字、_、-）
 * @property {boolean} auth 是否需要设备 token。只有 protocol.md 中标注「无需认证」的接口才能为 false
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, ctx: RouteContext, auth: RequestAuth) => void | Promise<void>} handle
 */

const PAIR_BODY_LIMIT = 4 * 1024
/**
 * 发消息的请求体上限：100,000 个字符的文本按 UTF-8 最多约 400 KB，
 * 加上 4 张图片（单张最多 8 MB，base64 后约 10.7 MB），一共约 43 MB（protocol.md 第 4 节「图片」）
 */
const PROMPT_BODY_LIMIT = 45 * 1024 * 1024

/** @param {import('node:http').ServerResponse} res @param {import('../pairing/devices.js').DeviceInfo} device */
const sendDevice = (res, device) => sendJson(res, 200, {
  deviceId: device.deviceId, name: device.name, platform: device.platform, createdAt: device.createdAt,
})

/** @type {readonly Route[]} */
export const ROUTES = Object.freeze([
  {
    method: 'GET',
    path: '/v1/info',
    auth: false,
    handle(_req, res, ctx) {
      sendJson(res, 200, { protocol: PROTOCOL_VERSION, pluginVersion: ctx.pluginVersion, ...ctx.backend.info() })
    },
  },
  {
    method: 'POST',
    path: '/v1/pair',
    auth: false,
    async handle(req, res, ctx) {
      // 配对只在局域网提供（protocol.md 1.1）：经中继的请求不读请求体、不检查配对码、不计入输错次数
      if (!isLanRequest(req)) {
        req.resume()
        ctx.audit?.('pair.rejected', { reason: 'not-lan' })
        sendError(res, 403, 'PAIRING_LAN_ONLY', '配对只能在局域网内进行，请让手机连上和电脑相同的网络后再配对')
        return
      }
      const body = await readJsonBody(req, { limit: PAIR_BODY_LIMIT })
      // 先校验所有字段，格式不对的请求不消耗配对码的尝试次数
      const code = requireString(body, 'code', { max: 32 })
      const name = requireString(body, 'deviceName', { max: 64 })
      const platform = requireString(body, 'platform', { max: 16, pattern: /^[a-z][a-z0-9-]*$/ })
      const appVersion = requireString(body, 'appVersion', { max: 32, pattern: /^[0-9A-Za-z.+-]+$/ })

      const result = ctx.codes.verify(code)
      if (!result.ok) {
        ctx.audit?.('pair.rejected', { reason: result.reason })
        if (result.reason === 'locked') {
          const seconds = String(Math.max(1, Math.ceil((result.retryAfterMs ?? 0) / 1000)))
          sendError(res, 429, 'PAIRING_LOCKED', '输错次数过多，配对暂时锁定，请稍后在电脑上重新生成配对码', { 'retry-after': seconds })
        } else {
          sendError(res, 400, 'PAIRING_CODE_INVALID', '配对码错误或已过期')
        }
        return
      }
      let registered
      try {
        registered = await ctx.devices.register({ name, platform, appVersion })
      } catch (error) {
        if (error instanceof DeviceLimitError) {
          sendError(res, 409, 'PAIRING_DEVICE_LIMIT', error.message)
          return
        }
        throw error
      }
      ctx.audit?.('pair.accepted', { deviceId: registered.device.deviceId, name })
      sendJson(res, 200, {
        deviceId: registered.device.deviceId,
        token: registered.token,
        host: { name: hostname(), pluginVersion: ctx.pluginVersion },
      })
    },
  },
  {
    method: 'GET',
    path: '/v1/me',
    auth: true,
    handle(_req, res, _ctx, auth) {
      sendDevice(res, /** @type {import('../pairing/devices.js').DeviceInfo} */ (auth.device))
    },
  },
  {
    method: 'DELETE',
    path: '/v1/me',
    auth: true,
    async handle(_req, res, ctx, auth) {
      const device = /** @type {import('../pairing/devices.js').DeviceInfo} */ (auth.device)
      await ctx.devices.revoke(device.deviceId)
      ctx.audit?.('device.self-revoked', { deviceId: device.deviceId })
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
    },
  },
  {
    method: 'GET',
    path: '/v1/addresses',
    auth: true,
    handle(_req, res, ctx) {
      sendJson(res, 200, { addresses: ctx.addresses?.() ?? [] })
    },
  },
  {
    method: 'GET',
    path: '/v1/workspaces',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.workspaces(deviceIdOf(auth)))
    },
  },
  {
    method: 'GET',
    path: '/v1/directories',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.directories(deviceIdOf(auth), auth.query.get('path') ?? undefined))
    },
  },
  {
    method: 'POST',
    path: '/v1/directories',
    auth: true,
    async handle(req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.createDirectory(deviceIdOf(auth), await readJsonBody(req)))
    },
  },
  {
    method: 'POST',
    path: '/v1/workspaces',
    auth: true,
    async handle(req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.registerWorkspace(deviceIdOf(auth), await readJsonBody(req)))
    },
  },
  {
    method: 'GET',
    path: '/v1/sessions',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.sessions(deviceIdOf(auth)))
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      sendJson(res, 200, await ctx.facade.createSession(deviceIdOf(auth), body))
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/prompt',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req, { limit: PROMPT_BODY_LIMIT })
      sendJson(res, 200, await ctx.facade.prompt(deviceIdOf(auth), auth.params.id ?? '', body))
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/fork',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      const result = await ctx.facade.fork(deviceIdOf(auth), auth.params.id ?? '', body)
      // 新会话改过名：让实时流马上重读会话列表
      ctx.sessionChanged?.(result.sessionId)
      sendJson(res, 200, result)
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/cancel',
    auth: true,
    async handle(req, res, ctx, auth) {
      req.resume() // 不需要请求体
      sendJson(res, 200, await ctx.facade.cancel(deviceIdOf(auth), auth.params.id ?? ''))
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/model',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      const result = await ctx.facade.selectModel(deviceIdOf(auth), auth.params.id ?? '', body)
      ctx.sessionChanged?.(auth.params.id ?? '')
      sendJson(res, 200, result)
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/permission-preset',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      const result = await ctx.facade.setPermissionPreset(deviceIdOf(auth), auth.params.id ?? '', body)
      ctx.sessionChanged?.(auth.params.id ?? '')
      sendJson(res, 200, result)
    },
  },
  {
    method: 'POST',
    path: '/v1/sessions/{id}/thinking-level',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      const result = await ctx.facade.setThinkingLevel(deviceIdOf(auth), auth.params.id ?? '', body)
      ctx.sessionChanged?.(auth.params.id ?? '')
      sendJson(res, 200, result)
    },
  },
  {
    method: 'POST',
    path: '/v1/attention/{id}/answer',
    auth: true,
    async handle(req, res, ctx, auth) {
      const body = await readJsonBody(req)
      const device = /** @type {import('../pairing/devices.js').DeviceInfo} */ (auth.device)
      const result = await ctx.facade.answerAttention(device.deviceId, auth.params.id ?? '', body)
      ctx.audit?.('attention.answered', { deviceId: device.deviceId, attentionId: result.attentionId })
      sendJson(res, 200, result)
    },
  },
  {
    method: 'GET',
    path: '/v1/sessions/{id}/messages',
    auth: true,
    async handle(_req, res, ctx, auth) {
      const before = auth.query.get('before') ?? undefined
      const limitText = auth.query.get('limit')
      if (limitText !== null && !/^[1-9][0-9]{0,3}$/.test(limitText)) {
        sendError(res, 400, 'BAD_REQUEST', 'limit 必须是正整数')
        return
      }
      const limit = limitText === null ? undefined : Number(limitText)
      sendJson(res, 200, await ctx.facade.messages(deviceIdOf(auth), auth.params.id ?? '', { before, limit }))
    },
  },
  {
    method: 'GET',
    path: '/v1/sessions/{id}/images/{imageId}',
    auth: true,
    async handle(_req, res, ctx, auth) {
      const image = await ctx.facade.image(deviceIdOf(auth), auth.params.id ?? '', auth.params.imageId ?? '')
      // 同一个 id 的内容永远不变（id 就是内容的 sha256），手机可以一直缓存
      res.writeHead(200, {
        'content-type': image.mediaType,
        'content-length': image.data.length,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      })
      res.end(image.data)
    },
  },
  {
    method: 'GET',
    path: '/v1/sessions/{id}/plan',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.plan(deviceIdOf(auth), auth.params.id ?? ''))
    },
  },
  {
    method: 'GET',
    path: '/v1/sessions/{id}/usage',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.usage(deviceIdOf(auth), auth.params.id ?? ''))
    },
  },
  {
    method: 'GET',
    path: '/v1/models',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.models(deviceIdOf(auth), agentOf(auth)))
    },
  },
  {
    method: 'GET',
    path: '/v1/permission-presets',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.permissionPresets(deviceIdOf(auth), agentOf(auth)))
    },
  },
  {
    method: 'GET',
    path: '/v1/thinking-levels',
    auth: true,
    async handle(_req, res, ctx, auth) {
      sendJson(res, 200, await ctx.facade.thinkingLevels(deviceIdOf(auth), agentOf(auth)))
    },
  },
])

/** agent 的 id（protocol.md 第 4 节「多个 agent」） */
export const AGENT_ID = /^[a-z][a-z0-9-]{0,31}$/

/**
 * `?agent=` 查询参数。省略时为 undefined；格式不对时 400。
 * @param {RequestAuth} auth
 */
function agentOf(auth) {
  const agent = auth.query.get('agent')
  if (agent === null) return undefined
  if (!AGENT_ID.test(agent)) throw new FacadeError(400, 'BAD_REQUEST', 'agent 格式不对')
  return agent
}

/** @param {RequestAuth} auth */
const deviceIdOf = (auth) => /** @type {import('../pairing/devices.js').DeviceInfo} */ (auth.device).deviceId

/**
 * 把路由路径编译成正则，路径参数只匹配一个路径段。
 * @param {string} path
 * @returns {{ regex: RegExp, names: string[] }}
 */
function compilePath(path) {
  /** @type {string[]} */
  const names = []
  const pattern = path.split('/').map((segment) => {
    const param = /^\{([a-zA-Z]+)\}$/.exec(segment)
    if (param) { names.push(/** @type {string} */ (param[1])); return '([A-Za-z0-9_-]{1,128})' }
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('/')
  return { regex: new RegExp(`^${pattern}$`), names }
}

/**
 * 从 Authorization 头取出 Bearer token。格式不对时返回 undefined。
 * @param {import('node:http').IncomingMessage} req
 */
export function bearerToken(req) {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header)
  return match?.[1]
}

/**
 * 根据路由表创建请求处理函数。
 * @param {RouteContext} ctx
 * @param {{ routes?: readonly Route[], onError?: (error: unknown) => void }} [options]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createRouter(ctx, options = {}) {
  const routes = (options.routes ?? ROUTES).map((route) => ({ route, ...compilePath(route.path) }))
  return (req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'https://kite.invalid')
    } catch {
      sendError(res, 400, 'BAD_REQUEST', '请求路径无效')
      return
    }
    const matched = routes.filter((entry) => entry.regex.test(url.pathname))
    const candidates = matched.map((entry) => entry.route)
    if (candidates.length === 0) {
      sendError(res, 404, 'NOT_FOUND', '接口不存在')
      return
    }
    const entry = matched.find((e) => e.route.method === req.method)
    if (!entry) {
      sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持该请求方法', { allow: candidates.map((r) => r.method).join(', ') })
      return
    }
    const route = entry.route
    const values = entry.regex.exec(url.pathname) ?? []
    /** @type {Record<string, string>} */
    const params = Object.fromEntries(entry.names.map((name, i) => [name, values[i + 1] ?? '']))
    /** @type {RequestAuth} */
    const auth = { params, query: url.searchParams }
    if (route.auth) {
      const device = ctx.devices.authenticate(bearerToken(req))
      if (!device) {
        req.resume()
        sendError(res, 401, 'TOKEN_INVALID', '设备 token 无效或已被撤销，请重新配对', { 'www-authenticate': 'Bearer' })
        return
      }
      auth.device = device
    }
    Promise.resolve()
      .then(() => route.handle(req, res, ctx, auth))
      .catch((error) => {
        if (res.headersSent) { res.destroy(); return }
        if (error instanceof BodyError || error instanceof FacadeError) {
          sendError(res, error.status, error.code, error.message)
          return
        }
        if (error instanceof BackendUnavailableError) {
          sendError(res, 503, ctx.backend.unavailable.code, ctx.backend.unavailable.message)
          return
        }
        options.onError?.(error)
        sendError(res, 500, 'INTERNAL', '插件内部错误')
      })
  }
}
