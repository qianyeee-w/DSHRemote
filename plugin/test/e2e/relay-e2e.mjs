// @ts-check
/**
 * 中继的端到端测试（ADR 0016）：真实的 Go 中继（relay/）+ 真实的 dsh web 和插件，测试代码模拟手机。
 *
 *   在配对页上填中继配置 → 插件登记到中继 → 局域网配对，/v1/addresses 返回中继地址
 *   → 手机经中继（SNI = <relayId>.relay.test）调用接口、打开实时流 → 经中继配对被拒绝
 *   → 指纹不对、未登记的 relayId 被拒绝 → 中继重启后自动重连 → 停用中继后连不上 → 日志中没有 token
 *
 * 需要 Go（PATH 上的 go，或 GO 环境变量；开发机上装在 ~/.local/go）。用法：npm run relay-e2e（其他环境变量同 e2e）。
 * stdout 最后一行是 JSON 结果，退出码 0 表示全部通过。
 */
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import tls from 'node:tls'
import { DEFAULT_CONFIG } from '@kite/core/config.js'
import { spkiFingerprint } from '@kite/core/tls/certificate.js'
import { CERT_FILE } from '@kite/core/tls/identity.js'
import { startDshWeb, DSH_VERSION, log, freePort, PLUGIN_DIR } from '../helpers/dsh-runtime.mjs'
import { pinnedRequest, pinnedWebSocket, collectMessages } from '../../../packages/core/test/helpers/pinned-client.js'

const LAN_PORT = await freePort()
const ADMIN_PORT = await freePort()
const RELAY_PORT = await freePort()
const RELAY_DOMAIN = 'relay.test'
const RELAY_DIR = resolve(PLUGIN_DIR, '..', 'relay')
const STEP_TIMEOUT_MS = 30_000
const relayToken = randomBytes(32).toString('base64url')

/** @type {{ name: string, ok: boolean, detail?: string }[]} */
const results = []
/** @param {string} name @param {() => Promise<string | void>} fn */
async function step(name, fn) {
  try {
    const detail = await fn()
    results.push(detail ? { name, ok: true, detail } : { name, ok: true })
    log(`PASS  ${name}${detail ? `  ${detail}` : ''}`)
    return true
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    results.push({ name, ok: false, detail })
    log(`FAIL  ${name}  ${detail}`)
    return false
  }
}
const wait = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))
/** @template T @param {() => Promise<T | undefined | false> | T | undefined | false} fn @param {string} label @param {number} [ms] @returns {Promise<T>} */
async function until(fn, label, ms = STEP_TIMEOUT_MS) {
  const end = Date.now() + ms
  let lastError
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (error) { lastError = error }
    await wait(200)
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError instanceof Error ? lastError.message : String(lastError)}）` : ''}`)
}

// ---------------------------------------------------------------- 中继（真实的 Go 程序）

function goBinary() {
  if (process.env.GO) return process.env.GO
  const local = join(homedir(), '.local', 'go', 'bin', process.platform === 'win32' ? 'go.exe' : 'go')
  return existsSync(local) ? local : 'go'
}

/** 编译中继，生成指纹。 @param {string} work */
function buildRelay(work) {
  const bin = join(work, process.platform === 'win32' ? 'kite-relay.exe' : 'kite-relay')
  log('编译中继 ...')
  execFileSync(goBinary(), ['build', '-o', bin, './cmd/kite-relay'], { cwd: RELAY_DIR, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, CGO_ENABLED: '0' } })
  const env = relayEnv(work)
  const fingerprint = execFileSync(bin, ['fingerprint'], { env, encoding: 'utf8' }).trim()
  return { bin, fingerprint }
}

/** @param {string} work */
function relayEnv(work) {
  return {
    ...process.env,
    KITE_RELAY_DOMAIN: RELAY_DOMAIN,
    KITE_RELAY_LISTEN: `127.0.0.1:${RELAY_PORT}`,
    KITE_RELAY_DATA: join(work, 'relay-data'),
    KITE_RELAY_TOKEN_HASHES: createHash('sha256').update(relayToken).digest('hex'),
  }
}

/** @param {string} bin @param {string} work */
async function startRelay(bin, work) {
  const child = spawn(bin, ['serve'], { env: relayEnv(work), stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (c) => { output += c })
  child.stderr.on('data', (c) => { output += c })
  await until(() => output.includes('kite-relay started'), '中继启动', 15_000)
  return {
    output: () => output,
    stop: async () => {
      if (child.exitCode !== null) return
      const exited = new Promise((r) => child.once('exit', r))
      child.kill(process.platform === 'win32' ? undefined : 'SIGTERM')
      await Promise.race([exited, wait(5000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    },
  }
}

// ---------------------------------------------------------------- 本机配对页

/** @param {string} path @param {{ method?: string, body?: string, headers?: Record<string, string> }} [options] @returns {Promise<{ status: number, body: string }>} */
function admin(path, options = {}) {
  return new Promise((resolvePage, reject) => {
    const req = http.request({ host: '127.0.0.1', port: ADMIN_PORT, path, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${ADMIN_PORT}`, ...options.headers } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolvePage({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

/** @param {string} action @param {Record<string, string>} [fields] */
async function adminPost(action, fields = {}) {
  const csrf = (await admin('/')).body.match(/name="csrf" value="([^"]+)"/)?.[1]
  if (!csrf) throw new Error('配对页上没有 CSRF token')
  const body = new URLSearchParams({ csrf, ...fields }).toString()
  const res = await admin(action, {
    method: 'POST', body,
    headers: { origin: `http://127.0.0.1:${ADMIN_PORT}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) },
  })
  if (res.status !== 303) throw new Error(`提交 ${action} 返回 ${res.status}`)
}

const relayState = async () => (await admin('/')).body.match(/id="relay-state" data-state="([a-z]+)"/)?.[1]

// ---------------------------------------------------------------- 手机

const phone = { fingerprint: '', token: '', relayHost: '' }

/** 局域网 @param {string} method @param {string} path @param {unknown} [body] */
function lan(method, path, body) {
  return pinnedRequest({
    host: '127.0.0.1', port: LAN_PORT, fingerprint: phone.fingerprint, method, path,
    headers: { ...(phone.token ? { authorization: `Bearer ${phone.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/**
 * 中继按 IP 限速（平均每秒 5 条新连接，relay-protocol.md 第 6 节）。测试里手机和电脑都从 127.0.0.1 连接，
 * 经中继的每个请求要两条连接（手机一条、电脑的数据连接一条），所以每次之前稍等一下。
 */
const pace = () => wait(450)

/** 经中继：TCP 连到中继，SNI 是 <relayId>.relay.test，按电脑的指纹校验 @param {string} method @param {string} path @param {unknown} [body] @param {{ fingerprint?: string, servername?: string }} [o] */
async function viaRelay(method, path, body, o = {}) {
  await pace()
  return pinnedRequest({
    host: '127.0.0.1', port: RELAY_PORT, servername: o.servername ?? phone.relayHost, fingerprint: o.fingerprint ?? phone.fingerprint, method, path,
    headers: { host: phone.relayHost, ...(phone.token ? { authorization: `Bearer ${phone.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** 一条 TLS 连接能否完成握手（不发送任何数据） @param {string} servername */
async function handshake(servername) {
  await pace()
  return new Promise((resolveHs) => {
    const socket = tls.connect({ host: '127.0.0.1', port: RELAY_PORT, servername, rejectUnauthorized: false })
    socket.setTimeout(10_000, () => { socket.destroy(); resolveHs('timeout') })
    socket.once('secureConnect', () => { socket.destroy(); resolveHs('connected') })
    socket.once('error', () => resolveHs('rejected'))
    socket.once('close', () => resolveHs('rejected'))
  })
}

/** 读出目录下所有文件的内容（拼在一起） @param {string} dir */
function readTree(dir) {
  if (!existsSync(dir)) return ''
  let text = ''
  for (const name of readdirSync(dir, { recursive: true })) {
    const file = join(dir, String(name))
    if (statSync(file).isFile()) text += readFileSync(file, 'utf8')
  }
  return text
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'kite-relay-e2e-'))
  const { bin, fingerprint: relayFingerprint } = buildRelay(work)
  let relay = await startRelay(bin, work)
  const pluginConfig = { ...DEFAULT_CONFIG, lanPort: LAN_PORT, adminPort: ADMIN_PORT, openAdminOnFirstRun: false }
  const preload = pathToFileURL(join(PLUGIN_DIR, 'test', 'e2e', 'relay-dns.mjs')).href
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' ')
  /** @type {import('../helpers/dsh-runtime.mjs').DshWeb | undefined} */
  let web
  try {
    web = await startDshWeb({ withPlugin: true, pluginConfig, env: { NODE_OPTIONS: nodeOptions } })
    const home = web.dshHome
    phone.fingerprint = spkiFingerprint(await until(() => { try { return readFileSync(join(home, 'kite', CERT_FILE), 'utf8') } catch { return undefined } }, '插件生成证书'))
    await until(async () => (await admin('/')).body.includes('id="backend-state" data-state="ready"'), '插件连上 DSH')

    if (!await step('配对页：填写中继配置后登记成功，页面上不显示 token', async () => {
      if (await relayState() !== 'off') throw new Error('没有配置时中继状态应为 off')
      await adminPost('/relay/save', { url: `wss://${RELAY_DOMAIN}:${RELAY_PORT}`, fingerprint: relayFingerprint, token: relayToken })
      await until(async () => await relayState() === 'online', '中继状态变为 online')
      const page = (await admin('/')).body
      if (page.includes(relayToken)) throw new Error('配对页上出现了 token')
      const host = page.match(/([a-z2-7]{26}\.relay\.test):(\d+)/)
      if (!host) throw new Error('配对页上没有显示手机连接的地址')
      phone.relayHost = /** @type {string} */ (host[1])
      if (Number(host[2]) !== RELAY_PORT) throw new Error(`对外端口应为 ${RELAY_PORT}，页面上是 ${host[2]}`)
      return phone.relayHost
    })) throw new Error('中继没有登记成功，后续步骤跳过')

    if (!await step('局域网配对；/v1/addresses 返回中继地址', async () => {
      await adminPost('/pair-code')
      const code = (await admin('/')).body.match(/class="mono big">([A-Z0-9 ]+)</)?.[1]?.replace(/ /g, '')
      if (!code) throw new Error('配对页上没有配对码')
      const paired = await lan('POST', '/v1/pair', { code, deviceName: 'relay-e2e', platform: 'android', appVersion: '0.0.0-e2e' })
      if (paired.status !== 200) throw new Error(`局域网配对失败：${paired.status}`)
      phone.token = paired.json().token
      const addresses = await lan('GET', '/v1/addresses')
      const expected = [{ kind: 'relay', host: phone.relayHost, port: RELAY_PORT }]
      if (JSON.stringify(addresses.json().addresses) !== JSON.stringify(expected)) throw new Error(JSON.stringify(addresses.json()))
    })) throw new Error('配对失败，后续步骤跳过')

    await step('经中继：/v1/info、认证后的 /v1/sessions、/v1/addresses 都可用；没有 token 时 401', async () => {
      const info = await viaRelay('GET', '/v1/info')
      if (info.status !== 200 || info.json().protocol !== 1) throw new Error(`/v1/info：${info.status}`)
      const sessions = await viaRelay('GET', '/v1/sessions')
      if (sessions.status !== 200 || !Array.isArray(sessions.json().sessions)) throw new Error(`/v1/sessions：${sessions.status}`)
      if ((await viaRelay('GET', '/v1/addresses')).status !== 200) throw new Error('/v1/addresses 失败')
      const saved = phone.token
      phone.token = ''
      const anonymous = await viaRelay('GET', '/v1/sessions')
      phone.token = saved
      if (anonymous.status !== 401) throw new Error(`没有 token 时应为 401，实际 ${anonymous.status}`)
    })

    await step('经中继：实时流连接后收到 hello', async () => {
      await pace()
      const ws = await pinnedWebSocket({
        host: '127.0.0.1', port: RELAY_PORT, servername: phone.relayHost, fingerprint: phone.fingerprint,
        headers: { authorization: `Bearer ${phone.token}`, host: phone.relayHost },
      })
      const inbox = collectMessages(ws)
      const hello = await inbox.waitFor((m) => m.type === 'hello')
      ws.close()
      return `sessions=${hello.sessions.length}`
    })

    await step('【反向】经中继调用配对接口返回 403 PAIRING_LAN_ONLY，不消耗配对码', async () => {
      await adminPost('/pair-code')
      const code = (await admin('/')).body.match(/class="mono big">([A-Z0-9 ]+)</)?.[1]?.replace(/ /g, '')
      if (!code) throw new Error('配对页上没有配对码')
      for (let i = 0; i < 6; i++) {
        const res = await viaRelay('POST', '/v1/pair', { code, deviceName: 'x', platform: 'android', appVersion: '0' })
        if (res.status !== 403 || res.json().error?.code !== 'PAIRING_LAN_ONLY') throw new Error(`第 ${i + 1} 次：${res.status}`)
      }
      if ((await admin('/')).body.includes('配对接口已锁定')) throw new Error('经中继的请求不应计入输错次数')
      await adminPost('/pair-code/cancel')
    })

    await step('【反向】经中继时指纹不对照样拒绝；未登记的 relayId 被中继直接关闭', async () => {
      const wrong = await viaRelay('GET', '/v1/info', undefined, { fingerprint: relayFingerprint }).then(() => 'connected', (e) => e.name)
      if (wrong !== 'PinMismatchError') throw new Error(`应为 PinMismatchError，实际 ${wrong}`)
      const unknown = await handshake(`${'a'.repeat(26)}.${RELAY_DOMAIN}`)
      if (unknown !== 'rejected') throw new Error(`未登记的 relayId：${unknown}`)
    })

    await step('中继重启后插件自动重连；断开期间 /v1/addresses 照样返回中继地址', async () => {
      await relay.stop()
      await until(async () => await relayState() === 'retrying', '中继状态变为 retrying')
      const addresses = await lan('GET', '/v1/addresses')
      if (addresses.json().addresses.length !== 1) throw new Error('断开期间应返回最近一次的中继地址')
      relay = await startRelay(bin, work)
      await until(async () => await relayState() === 'online', '中继重启后重新登记', 90_000)
      const info = await viaRelay('GET', '/v1/info')
      if (info.status !== 200) throw new Error(`重连后经中继访问失败：${info.status}`)
    })

    await step('停止使用中继：断开登记，经中继连不上，/v1/addresses 为空', async () => {
      await adminPost('/relay/clear')
      await until(async () => await relayState() === 'off', '中继状态变为 off')
      await until(async () => await handshake(phone.relayHost) === 'rejected', '中继上的登记被释放')
      const addresses = await lan('GET', '/v1/addresses')
      if (addresses.json().addresses.length !== 0) throw new Error(JSON.stringify(addresses.json()))
    })

    await step('【反向】DSH 和中继的日志中都没有出现登记 token', async () => {
      // dsh web 默认不输出插件的 info 日志（plugin/AGENTS.md），这里检查它的全部输出和日志目录；
      // 插件日志中不出现 token 由 packages/core 的单元测试（relay-tunnel.test.js）覆盖
      const dshLogs = (web?.output() ?? '') + readTree(join(home, 'logs'))
      if (dshLogs.includes(relayToken)) throw new Error('DSH 的输出中出现了 token')
      const relayLog = relay.output()
      if (relayLog.includes(relayToken)) throw new Error('中继的输出中出现了 token')
      if (!relayLog.includes('host registered')) throw new Error('中继的输出里没有登记记录，检查是否读到了中继日志')
      if (relayLog.includes(phone.relayHost.slice(0, 26))) throw new Error('中继日志中出现了完整的 relayId（应只有前 6 位）')
    })
  } finally {
    await web?.stop()
    await relay.stop()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch { /* Windows 上文件可能仍被占用 */ }
  }
  return web.version
}

let version = DSH_VERSION
let fatal
try {
  version = await main()
} catch (error) {
  fatal = error instanceof Error ? error.message : String(error)
  log(`ERROR ${fatal}`)
}
const ok = !fatal && results.length > 0 && results.every((r) => r.ok)
console.log(JSON.stringify({ ok, dsh: version, results, ...(fatal ? { fatal } : {}) }))
process.exit(ok ? 0 : 1)
