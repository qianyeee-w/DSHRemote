// @ts-check
/**
 * 局域网 HTTPS 服务。
 *
 * 安全红线：局域网端口只提供 TLS（TLS 1.2 及以上）。收到明文 HTTP 时，TLS 握手失败，
 * 连接直接关闭，不返回任何明文内容。
 */
import https from 'node:https'
import { markNonLan } from './origin.js'

/** 单个请求头总大小上限，防止超大请求头消耗内存。 */
const MAX_HEADER_SIZE = 16 * 1024

/**
 * @typedef {object} LanServer
 * @property {import('node:https').Server} server
 * @property {() => number} port 实际监听的端口（测试中用 0 让系统分配）
 * @property {() => Promise<void>} close
 */

/**
 * 局域网服务和中继服务共用的 HTTPS 配置。
 * @param {{ keyPem: string, certPem: string }} identity
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
 */
function createTlsServer(identity, handler) {
  const server = https.createServer({
    key: identity.keyPem,
    cert: identity.certPem,
    minVersion: 'TLSv1.2',
    maxHeaderSize: MAX_HEADER_SIZE,
    // 整个请求（含请求体）的时限。带 4 张图片的消息最多约 43 MB，慢的 Wi-Fi 上要几十秒（protocol.md 第 4 节「图片」）
    requestTimeout: 120_000,
    headersTimeout: 15_000,
  }, handler)
  // 握手失败（包括明文 HTTP、错误的协议版本）只关闭这条连接，不影响服务
  server.on('tlsClientError', (_error, socket) => { socket.destroy() })
  server.on('clientError', (_error, socket) => { socket.destroy() })
  /** @type {Set<import('node:stream').Duplex>} */
  const sockets = new Set()
  return { server, sockets }
}

/** @param {Set<import('node:stream').Duplex>} sockets @param {import('node:stream').Duplex} socket */
function track(sockets, socket) {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
}

/**
 * @param {{
 *   identity: { keyPem: string, certPem: string },
 *   host: string,
 *   port: number,
 *   handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
 * }} options
 * @returns {Promise<LanServer>}
 */
export async function startLanServer({ identity, host, port, handler }) {
  const { server, sockets } = createTlsServer(identity, handler)
  server.on('connection', (socket) => track(sockets, socket))

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })

  return {
    server,
    port: () => {
      const address = server.address()
      return typeof address === 'object' && address !== null ? address.port : port
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    }),
  }
}

/**
 * @typedef {object} RelayServer
 * @property {import('node:https').Server} server 不监听任何端口；实时流也挂在它上面
 * @property {(socket: import('node:stream').Duplex) => void} accept 交给它一条经中继进来的连接（还没开始 TLS 握手）
 * @property {() => number} connections 正在处理的连接数
 * @property {() => void} close 断开所有连接
 */

/**
 * 经中继进来的连接用的 HTTPS 服务（ADR 0016）：和局域网服务用同一张证书、同一个请求处理函数，
 * 但它收到的请求一律标记为非局域网连接（server/origin.js），不提供配对接口。
 * TLS 在手机和这里之间完成，中继只转发密文。
 * @param {{
 *   identity: { keyPem: string, certPem: string },
 *   handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
 * }} options
 * @returns {RelayServer}
 */
export function createRelayServer({ identity, handler }) {
  const { server, sockets } = createTlsServer(identity, (req, res) => {
    markNonLan(req)
    handler(req, res)
  })
  // 实时流的 upgrade 请求也标记，保证所有经中继的请求都能被识别
  server.prependListener('upgrade', (req) => markNonLan(req))
  return {
    server,
    accept: (socket) => {
      track(sockets, socket)
      socket.on('error', () => socket.destroy())
      server.emit('connection', socket)
    },
    connections: () => sockets.size,
    close: () => { for (const socket of sockets) socket.destroy() },
  }
}
