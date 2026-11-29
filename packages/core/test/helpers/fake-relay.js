// @ts-check
/**
 * 测试用的假中继：只实现 docs/relay-protocol.md 中电脑端会用到的部分（/v1/host、/v1/conn/<connId>），
 * 用来检查 src/relay/tunnel.js 的协议行为。真实中继的测试在 relay/（Go），两边一起的端到端测试是 plugin/scripts/relay-e2e.mjs。
 *
 * 它不按 SNI 分流，手机一侧由测试通过 phone() 直接拿到数据连接，在上面和电脑端完成 TLS。
 */
import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'
import { createHash } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { generatePrivateKeyPem, issueSelfSignedCertificate, spkiFingerprint } from '../../src/tls/certificate.js'
import { wsDuplex } from '../../src/relay/tunnel.js'

export const RELAY_HOST = 'relay.test'

/** 把任何域名都解析到 127.0.0.1（RelayTunnel 的 lookup 选项） @type {import('node:net').LookupFunction} */
export const lookupLocal = (_hostname, options, callback) => {
  const cb = /** @type {any} */ (callback)
  if (/** @type {any} */ (options)?.all) cb(null, [{ address: '127.0.0.1', family: 4 }])
  else cb(null, '127.0.0.1', 4)
}

/**
 * @typedef {object} UpgradeRecord
 * @property {string} path
 * @property {string | undefined} authorization
 */

export async function startFakeRelay() {
  const keyPem = generatePrivateKeyPem()
  const certPem = issueSelfSignedCertificate(keyPem)
  const server = https.createServer({ key: keyPem, cert: certPem })
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  /** @type {UpgradeRecord[]} 收到的所有 HTTP 请求（包括被拒绝的） */
  const requests = []
  let tcpConnections = 0
  /** @type {number | undefined} 设置后，所有 upgrade 都用这个 HTTP 状态码拒绝 */
  let rejectStatus
  /** @type {import('ws').WebSocket[]} */
  const controls = []
  /** @type {((ws: import('ws').WebSocket) => void)[]} */
  const controlWaiters = []
  /** @type {Map<string, (ws: import('ws').WebSocket) => void>} */
  const dataWaiters = new Map()

  server.on('connection', () => { tcpConnections++ })
  server.on('request', (req, res) => {
    requests.push({ path: req.url ?? '', authorization: req.headers.authorization })
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket, head) => {
    const path = req.url ?? ''
    requests.push({ path, authorization: req.headers.authorization })
    if (rejectStatus !== undefined) {
      socket.end(`HTTP/1.1 ${rejectStatus} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (path === '/v1/host') {
        controls.push(ws)
        controlWaiters.shift()?.(ws)
        return
      }
      const connId = path.replace('/v1/conn/', '')
      const waiter = dataWaiters.get(connId)
      dataWaiters.delete(connId)
      if (waiter) waiter(ws)
      else ws.close()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())

  const relay = {
    fingerprint: spkiFingerprint(certPem),
    port: address.port,
    url: `wss://${RELAY_HOST}:${address.port}`,
    requests,
    tcpConnections: () => tcpConnections,
    /** @param {number | undefined} status */
    reject: (status) => { rejectStatus = status },
    /** 等下一条控制连接 @returns {Promise<import('ws').WebSocket>} */
    nextControl() {
      return new Promise((resolve) => {
        controlWaiters.push(resolve)
      })
    },
    /** 等控制连接上的下一条消息 @param {import('ws').WebSocket} ws @returns {Promise<any>} */
    nextMessage(ws) {
      return new Promise((resolve) => ws.once('message', (data) => resolve(JSON.parse(String(data)))))
    },
    /** 回复登记成功 @param {import('ws').WebSocket} ws @param {string} relayId */
    registered(ws, relayId) {
      ws.send(JSON.stringify({ type: 'registered', v: 1, relayId, host: `${relayId}.${RELAY_HOST}`, port: 443 }))
    },
    /**
     * 模拟一部手机连进来：发 incoming，等电脑端打开数据连接，在上面和电脑端完成 TLS（按 fingerprint 校验）。
     * @param {import('ws').WebSocket} control @param {string} fingerprint 手机固定的电脑指纹
     * @param {string} [connId]
     * @returns {Promise<{ socket: tls.TLSSocket, data: import('ws').WebSocket }>}
     */
    async phone(control, fingerprint, connId = `c${Math.random().toString(36).slice(2, 12)}`) {
      const data = await new Promise((resolve) => {
        dataWaiters.set(connId, resolve)
        control.send(JSON.stringify({ type: 'incoming', connId }))
      })
      const socket = await new Promise((resolve, reject) => {
        const s = tls.connect({ socket: wsDuplex(data), rejectUnauthorized: false, servername: 'phone.test' })
        s.once('error', reject)
        s.once('secureConnect', () => {
          const cert = s.getPeerX509Certificate()
          const actual = cert && createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
          if (actual !== fingerprint) { s.destroy(); reject(new Error('fingerprint mismatch')); return }
          resolve(s)
        })
      })
      return { socket, data }
    },
    /** 被动等待某个数据连接 @param {string} connId @returns {Promise<import('ws').WebSocket>} */
    waitData(connId) {
      return new Promise((resolve) => dataWaiters.set(connId, resolve))
    },
    close: () => new Promise((resolve) => {
      for (const c of wss.clients) c.terminate()
      wss.close()
      server.closeAllConnections()
      server.close(() => resolve(undefined))
    }),
  }
  return relay
}

/**
 * 在一条已经建立的 TLS 连接上发一个 HTTP 请求。
 * @param {tls.TLSSocket} socket
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: string }} options
 * @returns {Promise<{ status: number, body: string, json: () => any }>}
 */
export function requestOver(socket, options) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      method: options.method ?? 'GET',
      path: options.path,
      headers: { host: 'phone.test', ...options.headers },
      createConnection: () => socket,
    }, (res) => {
      /** @type {Buffer[]} */
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) })
      })
    })
    req.on('error', reject)
    req.end(options.body)
  })
}
