// @ts-check
/**
 * 中继的配置和 relayId（ADR 0016、docs/relay-protocol.md）。
 *
 * 保存在状态目录的 relay.json（POSIX 上 0600，src/storage.js）。登记 token 是机密（安全红线第 5 条）：
 * 只在这个文件里、只在连接中继时放进请求头，不进日志、不进错误信息、不在配对页上显示。
 * 配置由用户在本机配对页上填写，不放进 DSH 的配置文件（那里的内容可能被 Desktop 的设置界面显示出来）。
 */
import { randomBytes } from 'node:crypto'

export const RELAY_FILE = 'relay.json'
const FILE_VERSION = 1

/**
 * @typedef {object} RelayConfig 用户填写的三项
 * @property {string} url 规范化后的 wss://<中继域名>[:<端口>]
 * @property {string} fingerprint 中继证书的公钥指纹
 * @property {string} token 登记 token
 */

/** @typedef {{ host: string, port: number }} RelayEndpoint 中继在登记成功时告诉我们的、手机要连的地址 */

/**
 * @typedef {object} RelayState
 * @property {string} relayId
 * @property {RelayConfig} [config] 没有配置时不连接中继
 * @property {RelayEndpoint} [registered] 最近一次登记成功时的地址；中继暂时断开时 /v1/addresses 照样返回它
 */

/** 给用户看的配置错误（配对页上显示）。不包含 token。 */
export class RelaySettingsError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'RelaySettingsError'
  }
}

const RELAY_ID = /^[a-z2-7]{26}$/
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** @param {string} id */
export const isRelayId = (id) => RELAY_ID.test(id)

/** 26 个字符的小写 base32（128 位随机数），protocol.md 1.1。 */
export function newRelayId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  const bytes = randomBytes(16)
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
    value &= (1 << bits) - 1
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
  return out
}

/**
 * 主机名：至少两段，每段是字母、数字和连字符；不接受 IP（中继按 SNI 分流，必须用域名）。
 * @param {string} host
 */
export function isDomainName(host) {
  if (host.length === 0 || host.length > 253) return false
  const labels = host.split('.')
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && !/^[0-9]+$/.test(labels[labels.length - 1] ?? '')
}

/**
 * 解析用户填写的中继地址。只接受 wss://<域名>[:<端口>]，可以带结尾的 /。
 * @param {string} text
 * @returns {{ url: string, host: string, port: number }}
 */
export function parseRelayUrl(text) {
  const bad = new RelaySettingsError('中继地址的格式应为 wss://relay.example.com（可以带端口，例如 wss://relay.example.com:8443）')
  let u
  try { u = new URL(text.trim()) } catch { throw bad }
  if (u.protocol !== 'wss:' || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw bad
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!isDomainName(host) || host.length > 253 - 27) {
    throw new RelaySettingsError('中继地址必须是域名（例如 relay.example.com），不能是 IP：中继按域名区分每台电脑')
  }
  const port = u.port === '' ? 443 : Number(u.port)
  return { url: port === 443 ? `wss://${host}` : `wss://${host}:${port}`, host, port }
}

/**
 * 校验配对页提交的配置。
 * @param {{ url: string, fingerprint: string, token: string }} input
 * @returns {RelayConfig}
 */
export function validateRelayConfig(input) {
  const { url } = parseRelayUrl(input.url)
  const fingerprint = input.fingerprint.trim().replace(/\s+/g, '')
  if (!BASE64URL_43.test(fingerprint)) {
    throw new RelaySettingsError('中继指纹应为 43 个字符（部署中继时 kite-relay 打印的 fingerprint）')
  }
  const token = input.token.trim()
  if (!BASE64URL_43.test(token)) {
    throw new RelaySettingsError('登记 token 应为 43 个字符（kite-relay token 打印的 token，不是 sha256）')
  }
  return { url, fingerprint, token }
}

/**
 * @param {unknown} raw
 * @returns {RelayState}
 */
function parseFile(raw) {
  const corrupt = () => new RelaySettingsError(`中继配置文件 ${RELAY_FILE} 已损坏。删除这个文件后，在配对页上重新填写中继配置`)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw corrupt()
  const r = /** @type {Record<string, unknown>} */ (raw)
  if (r.version !== FILE_VERSION || typeof r.relayId !== 'string' || !isRelayId(r.relayId)) throw corrupt()
  /** @type {RelayState} */
  const state = { relayId: r.relayId }
  if (r.config !== undefined) {
    const c = /** @type {Record<string, unknown>} */ (r.config)
    if (typeof c !== 'object' || c === null || typeof c.url !== 'string' || typeof c.fingerprint !== 'string' || typeof c.token !== 'string') throw corrupt()
    try { state.config = validateRelayConfig({ url: c.url, fingerprint: c.fingerprint, token: c.token }) } catch { throw corrupt() }
  }
  if (r.registered !== undefined) {
    const e = /** @type {Record<string, unknown>} */ (r.registered)
    if (typeof e !== 'object' || e === null || typeof e.host !== 'string' || !isDomainName(e.host) ||
      typeof e.port !== 'number' || !Number.isInteger(e.port) || e.port < 1 || e.port > 65535) throw corrupt()
    state.registered = { host: e.host, port: e.port }
  }
  return state
}

/**
 * relay.json 的读写。所有修改都先写文件，成功后才改内存中的状态。
 */
export class RelayStore {
  /** @type {{ readJson: (name: string) => Promise<unknown>, writeJson: (name: string, value: unknown) => Promise<void> }} */
  #storage
  /** @type {RelayState} */
  #state

  /** @param {any} storage @param {RelayState} state */
  constructor(storage, state) {
    this.#storage = storage
    this.#state = state
  }

  /**
   * 读出 relay.json；还没有时生成 relayId（先不写文件，第一次保存配置时才写）。文件损坏时报错，不静默重置。
   * @param {{ readJson: (name: string) => Promise<unknown>, writeJson: (name: string, value: unknown) => Promise<void> }} storage
   */
  static async open(storage) {
    const raw = await storage.readJson(RELAY_FILE)
    return new RelayStore(storage, raw === undefined ? { relayId: newRelayId() } : parseFile(raw))
  }

  /** @returns {Readonly<RelayState>} */
  get state() { return this.#state }

  /** @param {RelayState} next */
  async #write(next) {
    await this.#storage.writeJson(RELAY_FILE, { version: FILE_VERSION, ...next })
    this.#state = next
  }

  /**
   * 保存配置。token 留空表示沿用已保存的 token（改地址或指纹时不用重新粘贴）。
   * 地址变了时清掉旧的登记地址。
   * @param {{ url: string, fingerprint: string, token: string }} input
   */
  async saveConfig(input) {
    const token = input.token.trim() === '' ? this.#state.config?.token : input.token
    if (token === undefined) throw new RelaySettingsError('第一次配置中继时必须填写登记 token')
    const config = validateRelayConfig({ ...input, token })
    const { registered, ...rest } = this.#state
    const keepRegistered = registered && this.#state.config?.url === config.url
    await this.#write({ ...rest, config, ...(keepRegistered ? { registered } : {}) })
  }

  /** 清除配置，不再连接中继。relayId 保留。 */
  async clearConfig() {
    await this.#write({ relayId: this.#state.relayId })
  }

  /** 换一个新的 relayId：手机下次在局域网连上电脑时才能拿到新的中继地址。 */
  async resetRelayId() {
    const { config } = this.#state
    await this.#write({ relayId: newRelayId(), ...(config ? { config } : {}) })
  }

  /** @param {RelayEndpoint} endpoint */
  async setRegistered(endpoint) {
    const current = this.#state.registered
    if (current && current.host === endpoint.host && current.port === endpoint.port) return
    await this.#write({ ...this.#state, registered: endpoint })
  }
}
