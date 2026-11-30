// @ts-check
/**
 * 本机配对页服务：只监听 127.0.0.1。
 *
 * 访问控制（docs/plans/m1-plugin.md 4.2、docs/security.md）：
 * 1. 只接受来自回环地址的连接。
 * 2. Host 必须是 127.0.0.1:<端口> 或 localhost:<端口>：挡住 DNS rebinding（恶意网页把自己的域名解析到 127.0.0.1）。
 * 3. 会改变状态的请求（POST）还必须同时满足：
 *    - Origin 是配对页自己的地址（浏览器跨站提交表单时一定会带上真实的 Origin）；
 *    - 表单里带有正确的 CSRF token（每次插件启动随机生成，只出现在配对页里）；
 *    - Content-Type 是 application/x-www-form-urlencoded。
 * 4. 响应禁止被嵌入框架（防点击劫持），禁止缓存，禁止发送 Referer。
 */
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hostname } from 'node:os'
import { renderAdminPage } from './page.js'
import { lanAddresses } from './addresses.js'
import { RelaySettingsError } from '../relay/settings.js'

const FORM_BODY_LIMIT = 4 * 1024
const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  // 不能用 no-referrer：按 Fetch 标准，页面的 Referrer-Policy 为 no-referrer 时，浏览器提交表单（POST）发出的
  // Origin 是 "null"，会被下面的来源校验拒绝（T10 在 Edge 上实测）。same-origin 只对本页发送来源信息，
  // 跳到其他网站时仍然不带 Referer，效果相同。
  'referrer-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
})

/** @param {string | undefined} address */
const isLoopback = (address) => address === '127.0.0.1' || address === '::ffff:127.0.0.1' || address === '::1'

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string>} [headers]
 */
function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', ...headers })
  res.end(text)
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<URLSearchParams | undefined>} 超过大小限制时返回 undefined
 */
async function readForm(req) {
  /** @type {Buffer[]} */
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += /** @type {Buffer} */ (chunk).length
    if (size > FORM_BODY_LIMIT) { req.resume(); return undefined }
    chunks.push(/** @type {Buffer} */ (chunk))
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

/**
 * @typedef {object} AdminServerOptions
 * @property {number} port
 * @property {import('../pairing/codes.js').PairingCodes} codes
 * @property {import('../pairing/devices.js').DeviceRegistry} devices
 * @property {() => { fingerprint: string, lanPort: number, lanBind: string, pluginVersion: string, versionLabel?: string, backend: import('../backend.js').BackendView | readonly import('../backend.js').BackendView[] }} info
 * @property {(event: string, detail?: Record<string, string>) => void} [audit]
 * @property {AdminRelay} [relay] 中继一栏；没有时配对页不显示中继
 * @property {() => import('./addresses.js').LanAddress[]} [addresses] 测试时注入
 * @property {string} [host] 监听地址，只用于测试；默认且只应为 127.0.0.1
 */

/**
 * 配对页对中继配置的操作。保存的配置不合法时抛出 RelaySettingsError，它的 message 直接显示在页面上（不含 token）。
 * @typedef {object} AdminRelay
 * @property {() => import('./page.js').RelayView} view
 * @property {(input: { url: string, fingerprint: string, token: string }) => Promise<void>} save
 * @property {() => Promise<void>} clear
 * @property {() => Promise<void>} resetId
 */

/**
 * @typedef {object} AdminServer
 * @property {string} url 配对页地址，例如 http://127.0.0.1:3191/
 * @property {() => number} port
 * @property {() => Promise<void>} close
 */

/**
 * 中继一栏的三个操作，返回给用户看的提示。
 * @param {AdminRelay} relay @param {string} path @param {URLSearchParams} form
 * @param {((event: string, detail?: Record<string, string>) => void) | undefined} audit
 * @returns {Promise<string>}
 */
async function relayAction(relay, path, form, audit) {
  try {
    if (path === '/relay/save') {
      await relay.save({ url: form.get('url') ?? '', fingerprint: form.get('fingerprint') ?? '', token: form.get('token') ?? '' })
      audit?.('admin.relay-saved')
      return '已保存中继配置，正在连接'
    }
    if (path === '/relay/clear') {
      await relay.clear()
      audit?.('admin.relay-cleared')
      return '已停止使用中继'
    }
    await relay.resetId()
    audit?.('admin.relay-id-reset')
    return '已重置 relayId。手机要先在局域网里连上一次电脑，才能拿到新的中继地址'
  } catch (error) {
    if (error instanceof RelaySettingsError) return error.message
    throw error
  }
}

/**
 * @param {AdminServerOptions} options
 * @returns {Promise<AdminServer>}
 */
export async function startAdminServer(options) {
  const csrfToken = randomBytes(32).toString('base64url')
  const csrfBuffer = Buffer.from(csrfToken, 'utf8')
  const listenHost = options.host ?? '127.0.0.1'
  /** 操作结果提示，只显示一次 */
  /** @type {string | undefined} */
  let notice

  const server = http.createServer({ maxHeaderSize: 8 * 1024 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendText(res, 500, '配对页内部错误')
      else res.destroy()
    })
  })

  const port = () => {
    const address = server.address()
    return typeof address === 'object' && address !== null ? address.port : options.port
  }
  const allowedHosts = () => [`127.0.0.1:${port()}`, `localhost:${port()}`]
  const allowedOrigins = () => allowedHosts().map((h) => `http://${h}`)

  /** @param {string | undefined} candidate */
  function csrfMatches(candidate) {
    if (typeof candidate !== 'string') return false
    const buffer = Buffer.from(candidate, 'utf8')
    return buffer.length === csrfBuffer.length && timingSafeEqual(buffer, csrfBuffer)
  }

  /** @param {URL} url @param {import('./addresses.js').LanAddress[]} list */
  function selectedAddress(url, list) {
    const requested = url.searchParams.get('addr')
    if (requested && list.some((a) => a.address === requested)) return requested
    return list[0]?.address
  }

  /** @param {URL} url */
  const redirectHome = (url) => {
    const addr = url.searchParams.get('addr')
    return addr ? `/?addr=${encodeURIComponent(addr)}` : '/'
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handle(req, res) {
    // 1. 只接受回环连接
    if (!isLoopback(req.socket.remoteAddress)) { req.resume(); sendText(res, 403, 'forbidden'); return }
    // 2. Host 校验（DNS rebinding）
    const hostHeader = String(req.headers.host ?? '').toLowerCase()
    if (!allowedHosts().includes(hostHeader)) { req.resume(); sendText(res, 403, '请通过 http://127.0.0.1 访问配对页'); return }

    const url = new URL(req.url ?? '/', `http://${hostHeader}`)

    if (req.method === 'GET' && url.pathname === '/') {
      const info = options.info()
      const list = (options.addresses ?? (() => lanAddresses(info.lanBind)))()
      const html = renderAdminPage({
        csrfToken,
        pluginVersion: info.pluginVersion,
        backend: info.backend,
        ...(info.versionLabel ? { versionLabel: info.versionLabel } : {}),
        hostName: hostname(),
        fingerprint: info.fingerprint,
        lanPort: info.lanPort,
        lanBind: info.lanBind,
        addresses: list,
        selectedAddress: selectedAddress(url, list),
        pairing: options.codes.status(),
        devices: options.devices.list(),
        notice,
        ...(options.relay ? { relay: options.relay.view() } : {}),
      })
      notice = undefined
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }

    const relayActions = options.relay ? ['/relay/save', '/relay/clear', '/relay/reset-id'] : []
    const actions = ['/pair-code', '/pair-code/cancel', '/devices/revoke', ...relayActions]
    if (!actions.includes(url.pathname)) { req.resume(); sendText(res, 404, 'not found'); return }
    if (req.method !== 'POST') { req.resume(); sendText(res, 405, 'method not allowed', { allow: 'POST' }); return }

    // 3. CSRF：Origin + Content-Type + token，三项都要满足
    const origin = req.headers.origin
    if (typeof origin !== 'string' || !allowedOrigins().includes(origin.toLowerCase())) {
      req.resume()
      options.audit?.('admin.csrf-rejected', { reason: 'origin' })
      sendText(res, 403, '请求来源不正确')
      return
    }
    const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/x-www-form-urlencoded') { req.resume(); sendText(res, 415, 'unsupported media type'); return }
    const form = await readForm(req)
    if (!form) { sendText(res, 413, 'payload too large'); return }
    if (!csrfMatches(form.get('csrf') ?? undefined)) {
      options.audit?.('admin.csrf-rejected', { reason: 'token' })
      sendText(res, 403, '页面已过期，请刷新配对页后重试')
      return
    }

    if (url.pathname === '/pair-code') {
      options.codes.generate()
      options.audit?.('admin.pair-code-generated')
      notice = '已生成新的配对码'
    } else if (url.pathname === '/pair-code/cancel') {
      options.codes.clear()
      notice = '已取消配对码'
    } else if (options.relay && url.pathname.startsWith('/relay/')) {
      notice = await relayAction(options.relay, url.pathname, form, options.audit)
    } else {
      const deviceId = form.get('deviceId') ?? ''
      const removed = await options.devices.revoke(deviceId)
      if (removed) options.audit?.('admin.device-revoked', { deviceId })
      notice = removed ? '已撤销该设备，它将无法再连接' : '设备不存在，可能已经被撤销'
    }
    // POST 之后重定向回页面，避免刷新时重复提交
    res.writeHead(303, { ...SECURITY_HEADERS, location: redirectHome(url) })
    res.end()
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, listenHost, () => { server.off('error', reject); resolve(undefined) })
  })

  return {
    get url() { return `http://127.0.0.1:${port()}/` },
    port,
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
