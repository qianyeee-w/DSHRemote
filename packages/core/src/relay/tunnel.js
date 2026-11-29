// @ts-check
/**
 * 电脑端的中继隧道（docs/relay-protocol.md 第 4、5 节，ADR 0016）。
 *
 * - 先建立 TLS 连接并核对中继的证书指纹，**一致之后才发出带登记 token 的请求**；不一致就断开，token 不会离开这台电脑。
 *   和 App 校验电脑指纹的做法相同：不用系统证书链，不比对主机名。
 * - 一条控制连接：登记 relayId、接收 incoming。断开后按协议退避重连。
 * - 每个 incoming 开一条数据连接，包装成字节流交给 onConnection（server/https.js 的 createRelayServer）。
 *   TLS 在手机和电脑之间完成，这里看到的仍然是密文。
 */
import tls from 'node:tls'
import { createHash } from 'node:crypto'
import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import { parseRelayUrl, isDomainName } from './settings.js'

const PROTOCOL_VERSION = 1
/** 中继发来的控制消息上限（relay-protocol.md 第 4 节） */
const MAX_CONTROL_MESSAGE = 4 * 1024
const CONN_ID = /^[A-Za-z0-9_-]{1,64}$/
/** 数据连接上电脑端发出的单帧上限是 64 KB（relay-protocol.md 第 5 节），这里按 32 KB 切 */
const DATA_FRAME = 32 * 1024

/**
 * @typedef {object} TunnelTiming 都可以在测试里调小
 * @property {number} initialBackoffMs
 * @property {number} maxBackoffMs
 * @property {number} replacedDelayMs 被同一个 token 的新登记替换后，至少等这么久再重连（4.4）
 * @property {number} idleTimeoutMs 这么久没有收到中继的任何数据就断开重连
 * @property {number} connectTimeoutMs 建立 TLS 和 WebSocket 握手的时限
 * @property {number} maxConnections 同时经中继的手机连接数
 */

/** @type {Readonly<TunnelTiming>} */
export const DEFAULT_TIMING = Object.freeze({
  initialBackoffMs: 1000,
  maxBackoffMs: 60_000,
  replacedDelayMs: 60_000,
  idleTimeoutMs: 60_000,
  connectTimeoutMs: 10_000,
  maxConnections: 16,
})

/**
 * 隧道的状态，配对页上显示。
 * - off：没有配置中继
 * - connecting：正在连接或登记
 * - online：已登记，手机可以经中继连接
 * - retrying：连接失败或断开，稍后重试（problem 是原因）
 * - stopped：不会自动重试，要修改配置（problem 是原因）
 * @typedef {{ state: 'off' | 'connecting' | 'online' | 'retrying' | 'stopped', problem?: string, retryAt?: number, endpoint?: import('./settings.js').RelayEndpoint }} TunnelStatus
 */

/** @param {import('node:tls').TLSSocket} socket */
function peerFingerprint(socket) {
  const cert = socket.getPeerX509Certificate()
  if (!cert) return undefined
  return createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
}

class PinMismatchError extends Error {}

/**
 * 建立一条已经通过指纹校验的 TLS 连接（SNI 为中继域名）。
 * @param {{ host: string, port: number, fingerprint: string, timeoutMs: number, lookup?: import('node:net').LookupFunction | undefined }} options
 * @returns {Promise<import('node:tls').TLSSocket>}
 */
function connectPinned({ host, port, fingerprint, timeoutMs, lookup }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: host,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
      // 不用证书链校验，改为下面的指纹校验（中继的证书是自签名的，relay-protocol.md 第 2 节）
      rejectUnauthorized: false,
      ...(lookup ? { lookup } : {}),
    })
    socket.once('error', reject)
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('连接中继超时')))
    socket.once('secureConnect', () => {
      socket.setTimeout(0)
      if (peerFingerprint(socket) !== fingerprint) {
        socket.destroy()
        reject(new PinMismatchError())
        return
      }
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

export class RelayTunnel {
  /** @type {TunnelTiming} */
  #timing
  /** @type {(socket: import('node:stream').Duplex) => void} */
  #onConnection
  /** @type {(endpoint: import('./settings.js').RelayEndpoint) => void} */
  #onRegistered
  /** @type {(level: 'info' | 'warn' | 'error', message: string) => void} */
  #log
  /** @type {import('node:net').LookupFunction | undefined} */
  #lookup

  /** @type {{ config: import('./settings.js').RelayConfig, relayId: string } | undefined} */
  #target
  /** 每次重新配置或关闭时加一，旧的回调看到代数变了就什么也不做 */
  #generation = 0
  #attempts = 0
  /** @type {TunnelStatus} */
  #status = { state: 'off' }
  /** @type {NodeJS.Timeout | undefined} */
  #retryTimer
  /** @type {WebSocket | undefined} */
  #control
  /** @type {Set<WebSocket>} */
  #data = new Set()

  /**
   * @param {{
   *   onConnection: (socket: import('node:stream').Duplex) => void,
   *   onRegistered: (endpoint: import('./settings.js').RelayEndpoint) => void,
   *   log: (level: 'info' | 'warn' | 'error', message: string) => void,
   *   timing?: Partial<TunnelTiming>,
   *   lookup?: import('node:net').LookupFunction | undefined,
   * }} options lookup 只用于测试：把中继域名解析到本机
   */
  constructor({ onConnection, onRegistered, log, timing, lookup }) {
    this.#lookup = lookup
    this.#onConnection = onConnection
    this.#onRegistered = onRegistered
    this.#log = log
    this.#timing = { ...DEFAULT_TIMING, ...timing }
  }

  /** @returns {Readonly<TunnelStatus>} */
  status() { return this.#status }

  /** 经中继、正在处理的手机连接数 */
  connections() { return this.#data.size }

  /**
   * 按新的配置连接；undefined 表示断开、不再连接。配置和 relayId 都没变时什么也不做。
   * @param {{ config?: import('./settings.js').RelayConfig, relayId: string } | undefined} state
   */
  configure(state) {
    const next = state?.config ? { config: state.config, relayId: state.relayId } : undefined
    const same = next && this.#target &&
      next.relayId === this.#target.relayId && JSON.stringify(next.config) === JSON.stringify(this.#target.config)
    if (same || (!next && !this.#target)) return
    this.#stop()
    this.#target = next
    this.#attempts = 0
    if (!next) { this.#status = { state: 'off' }; return }
    this.#connect(this.#generation)
  }

  /** 断开控制连接和所有经中继的手机连接。 */
  close() {
    this.#stop()
    this.#target = undefined
    this.#status = { state: 'off' }
  }

  #stop() {
    this.#generation++
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#control?.terminate()
    this.#control = undefined
    for (const ws of this.#data) ws.terminate()
    this.#data.clear()
  }

  /** @param {number} gen */
  async #connect(gen) {
    const target = this.#target
    if (!target || gen !== this.#generation) return
    const { host, port } = parseRelayUrl(target.config.url)
    this.#status = { state: 'connecting' }

    let socket
    try {
      socket = await connectPinned({ host, port, fingerprint: target.config.fingerprint, timeoutMs: this.#timing.connectTimeoutMs, lookup: this.#lookup })
    } catch (error) {
      if (gen !== this.#generation) return
      if (error instanceof PinMismatchError) {
        this.#log('warn', '中继的证书指纹和配置的不一致，没有发送登记 token')
        this.#retry(gen, '中继的证书指纹不对：请核对配对页上填写的指纹（也可能有人在冒充中继）')
      } else {
        this.#retry(gen, '连不上中继：请检查中继地址、服务器和网络')
      }
      return
    }
    if (gen !== this.#generation) { socket.destroy(); return }

    const ws = new WebSocket(`wss://${host}:${port}/v1/host`, {
      createConnection: () => socket,
      headers: { authorization: `Bearer ${target.config.token}` },
      perMessageDeflate: false,
      maxPayload: MAX_CONTROL_MESSAGE,
      handshakeTimeout: this.#timing.connectTimeoutMs,
      followRedirects: false,
    })
    this.#control = ws
    let settled = false
    /** @type {string | undefined} 中继在关闭前发来的 error.code */
    let errorCode
    /** @type {NodeJS.Timeout | undefined} */
    let idle
    const touch = () => {
      clearTimeout(idle)
      idle = setTimeout(() => ws.terminate(), this.#timing.idleTimeoutMs)
    }
    /** @param {() => void} next */
    const settle = (next) => {
      if (settled) return
      settled = true
      clearTimeout(idle)
      if (this.#control === ws) this.#control = undefined
      if (gen === this.#generation) next()
    }

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode
      res.resume()
      ws.terminate()
      settle(() => {
        if (status === 401) this.#halt('中继拒绝了登记 token：请核对配对页上填写的 token')
        else if (status === 429) this.#retry(gen, '中继暂时拒绝连接（认证失败次数过多），稍后自动重试')
        else this.#retry(gen, `中继返回了 HTTP ${status}`)
      })
    })
    ws.on('open', () => {
      touch()
      ws.send(JSON.stringify({ type: 'register', v: PROTOCOL_VERSION, relayId: target.relayId }))
    })
    ws.on('ping', touch)
    ws.on('message', (data, isBinary) => {
      touch()
      if (isBinary) return
      /** @type {any} */
      let message
      try { message = JSON.parse(String(data)) } catch { return }
      if (message?.type === 'registered') this.#registered(gen, target.relayId, host, message, ws)
      else if (message?.type === 'incoming' && typeof message.connId === 'string' && CONN_ID.test(message.connId)) {
        this.#openData(gen, message.connId, target, host, port)
      } else if (message?.type === 'error' && typeof message.code === 'string') errorCode = message.code
      // 不认识的消息忽略（relay-protocol.md 第 4 节）
    })
    ws.on('error', () => { /* 之后一定有 close */ })
    ws.on('close', (code) => {
      settle(() => this.#closed(gen, code, errorCode))
    })
  }

  /**
   * @param {number} gen @param {string} relayId @param {string} relayHost @param {any} message @param {WebSocket} ws
   */
  #registered(gen, relayId, relayHost, message, ws) {
    if (gen !== this.#generation) return
    const { host, port } = message
    // 手机要连的地址必须是 <relayId>.<中继域名>（relay-protocol.md 4.1）
    if (host !== `${relayId}.${relayHost}` || !isDomainName(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      this.#log('warn', '中继返回的登记结果格式不对，断开重连')
      ws.close(1002)
      return
    }
    this.#attempts = 0
    this.#status = { state: 'online', endpoint: { host, port } }
    this.#log('info', `已登记到中继：${host}:${port}`)
    this.#onRegistered({ host, port })
  }

  /** @param {number} gen @param {number} code @param {string | undefined} errorCode */
  #closed(gen, code, errorCode) {
    switch (code) {
      case 4000:
        this.#log('warn', '中继上的登记被同一个 token 的另一个连接替换了：可能同时运行了两个 Kite')
        this.#retry(gen, '被另一个使用同一 token 的连接替换（可能同时运行了两个 Kite），稍后重试', this.#timing.replacedDelayMs)
        return
      case 4409:
        this.#retry(gen, '这个 relayId 已经被另一个 token 登记：如果另一台电脑也在用它，在下面重置 relayId')
        return
      case 4429:
        this.#retry(gen, '中继上在线的电脑数已满')
        return
      case 4426:
        this.#halt('中继不支持这个版本的 Kite，请升级中继')
        return
      case 4400:
        if (errorCode === 'RELAY_ID_INVALID') this.#halt('中继认为 relayId 格式不对（Kite 的 bug）')
        else this.#retry(gen, '和中继的通信出错')
        return
      case 1001:
        this.#retry(gen, '中继正在重启，稍后重试')
        return
      default:
        this.#retry(gen, '和中继的连接断开了，稍后重试')
    }
  }

  /** 不再自动重试。 @param {string} problem */
  #halt(problem) {
    this.#status = { state: 'stopped', problem }
    this.#log('warn', `中继：${problem}`)
  }

  /**
   * 退避重连：1 秒起，每次翻倍，最长 maxBackoffMs，±20% 抖动；登记成功后重置（relay-protocol.md 4.4）。
   * @param {number} gen @param {string} problem @param {number} [minDelayMs]
   */
  #retry(gen, problem, minDelayMs = 0) {
    if (gen !== this.#generation) return
    const base = Math.min(this.#timing.maxBackoffMs, this.#timing.initialBackoffMs * 2 ** this.#attempts)
    const delay = Math.max(minDelayMs, Math.round(base * (0.8 + Math.random() * 0.4)))
    this.#attempts = Math.min(this.#attempts + 1, 30)
    this.#status = { state: 'retrying', problem, retryAt: Date.now() + delay }
    clearTimeout(this.#retryTimer)
    this.#retryTimer = setTimeout(() => this.#connect(gen), delay)
  }

  /**
   * @param {number} gen @param {string} connId
   * @param {{ config: import('./settings.js').RelayConfig }} target @param {string} host @param {number} port
   */
  async #openData(gen, connId, target, host, port) {
    // 超过上限时不打开数据连接，中继会在 10 秒后关闭这条手机连接（relay-protocol.md 4.3）
    if (this.#data.size >= this.#timing.maxConnections) return
    let socket
    try {
      socket = await connectPinned({ host, port, fingerprint: target.config.fingerprint, timeoutMs: this.#timing.connectTimeoutMs, lookup: this.#lookup })
    } catch {
      return
    }
    if (gen !== this.#generation || this.#data.size >= this.#timing.maxConnections) { socket.destroy(); return }
    const ws = new WebSocket(`wss://${host}:${port}/v1/conn/${connId}`, {
      createConnection: () => socket,
      headers: { authorization: `Bearer ${target.config.token}` },
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
      handshakeTimeout: this.#timing.connectTimeoutMs,
      followRedirects: false,
    })
    this.#data.add(ws)
    ws.on('unexpected-response', (_req, res) => { res.resume(); ws.terminate() })
    ws.on('error', () => { /* 之后一定有 close */ })
    ws.on('close', () => { this.#data.delete(ws) })
    ws.on('open', () => {
      if (gen !== this.#generation) { ws.terminate(); return }
      this.#onConnection(wsDuplex(ws))
    })
  }
}

/**
 * 把数据连接包装成字节流：读到的二进制帧按顺序拼成字节流，写入的数据切成不超过 DATA_FRAME 的二进制帧。
 * 读的一侧有背压：消费方读不过来时暂停读取 WebSocket。收到文本帧时断开（第 5 节：只用二进制帧）。
 * @param {WebSocket} ws
 * @returns {Duplex}
 */
export function wsDuplex(ws) {
  const duplex = new Duplex({
    // 一边结束就整条关闭（中继不支持半关闭，relay-protocol.md 第 5 节）
    allowHalfOpen: false,
    read() { if (ws.isPaused) ws.resume() },
    write(chunk, _encoding, callback) {
      if (ws.readyState !== WebSocket.OPEN) { callback(new Error('数据连接已关闭')); return }
      const data = /** @type {Buffer} */ (chunk)
      if (data.length === 0) { callback(); return }
      for (let i = 0; i < data.length; i += DATA_FRAME) {
        const last = i + DATA_FRAME >= data.length
        ws.send(data.subarray(i, i + DATA_FRAME), { binary: true }, last ? (error) => callback(error ?? null) : undefined)
      }
    },
    final(callback) { ws.close(1000); callback() },
    destroy(error, callback) { ws.terminate(); callback(error) },
  })
  ws.on('message', (data, isBinary) => {
    if (!isBinary) { duplex.destroy(); return }
    if (!duplex.push(data)) ws.pause()
  })
  ws.on('close', () => { duplex.push(null) })
  return duplex
}
