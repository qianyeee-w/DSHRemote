// @ts-check
/**
 * 电脑端中继隧道（src/relay/tunnel.js）对着假中继（test/helpers/fake-relay.js）的协议行为，
 * 以及经中继进来的连接在电脑端的处理：TLS 在手机和电脑之间完成、配对只在局域网提供（ADR 0016）。
 */
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer, WebSocket } from 'ws'
import { generatePrivateKeyPem, issueSelfSignedCertificate, spkiFingerprint } from '../../src/tls/certificate.js'
import { startLanServer, createRelayServer } from '../../src/server/https.js'
import { createRouter } from '../../src/server/routes.js'
import { PairingCodes } from '../../src/pairing/codes.js'
import { DeviceRegistry } from '../../src/pairing/devices.js'
import { openStorage } from '../../src/storage.js'
import { RelayTunnel, wsDuplex } from '../../src/relay/tunnel.js'
import { newRelayId } from '../../src/relay/settings.js'
import { unusedFacade } from '../helpers/stub-facade.js'
import { TEST_BACKEND, TEST_PLUGIN_VERSION } from '../helpers/backend.js'
import { pinnedRequest } from '../helpers/pinned-client.js'
import { startFakeRelay, lookupLocal, requestOver, RELAY_HOST } from '../helpers/fake-relay.js'

const keyPem = generatePrivateKeyPem()
const certPem = issueSelfSignedCertificate(keyPem)
const pcFingerprint = spkiFingerprint(certPem)
const TOKEN = 'T'.repeat(43)

const TIMING = { initialBackoffMs: 20, maxBackoffMs: 80, replacedDelayMs: 400, idleTimeoutMs: 5000, connectTimeoutMs: 2000, maxConnections: 16 }

/**
 * @type {{
 *   home: string, relay: Awaited<ReturnType<typeof startFakeRelay>>, tunnel: RelayTunnel, codes: PairingCodes, devices: DeviceRegistry,
 *   lan: import('../../src/server/https.js').LanServer, relayServer: import('../../src/server/https.js').RelayServer,
 *   registered: import('../../src/relay/settings.js').RelayEndpoint[], relayId: string, logs: string[],
 * }}
 */
let env

/** @param {Partial<typeof TIMING>} [timing] */
async function setup(timing = {}) {
  const home = await mkdtemp(join(tmpdir(), 'kite-relay-'))
  const storage = await openStorage({ dir: join(home, 'kite') })
  const codes = new PairingCodes()
  const devices = await DeviceRegistry.open(storage)
  const router = createRouter({
    pluginVersion: TEST_PLUGIN_VERSION, backend: TEST_BACKEND, facade: unusedFacade, codes, devices,
    addresses: () => [{ kind: 'relay', host: `x.${RELAY_HOST}`, port: 443 }],
  })
  const identity = { keyPem, certPem }
  const lan = await startLanServer({ identity, host: '127.0.0.1', port: 0, handler: router })
  const relayServer = createRelayServer({ identity, handler: router })
  const relay = await startFakeRelay()
  /** @type {import('../../src/relay/settings.js').RelayEndpoint[]} */
  const registered = []
  /** @type {string[]} */
  const logs = []
  const tunnel = new RelayTunnel({
    onConnection: relayServer.accept,
    onRegistered: (e) => registered.push(e),
    log: (_level, message) => logs.push(message),
    timing: { ...TIMING, ...timing },
    lookup: lookupLocal,
  })
  env = { home, relay, tunnel, codes, devices, lan, relayServer, registered, relayId: newRelayId(), logs }
}

/** @param {{ fingerprint?: string, token?: string }} [o] */
function configure(o = {}) {
  env.tunnel.configure({
    relayId: env.relayId,
    config: { url: env.relay.url, fingerprint: o.fingerprint ?? env.relay.fingerprint, token: o.token ?? TOKEN },
  })
}

/** 等到条件成立 @param {() => boolean} check @param {number} [timeoutMs] */
async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end) throw new Error('等待超时')
    await sleep(10)
  }
}

/** 连上并登记，返回控制连接（中继一侧） */
async function connectAndRegister() {
  const next = env.relay.nextControl()
  configure()
  const control = await next
  const register = await env.relay.nextMessage(control)
  assert.deepEqual(register, { type: 'register', v: 1, relayId: env.relayId })
  env.relay.registered(control, env.relayId)
  await until(() => env.tunnel.status().state === 'online')
  return control
}

beforeEach(async () => { await setup() })

async function teardown() {
  env.tunnel.close()
  env.relayServer.close()
  await env.lan.close()
  await env.relay.close()
  await env.devices.flush()
  await rm(env.home, { recursive: true, force: true })
}

afterEach(teardown)

test('登记：带 token 连接 /v1/host，发 register，收到 registered 后在线并记下手机要连的地址', async () => {
  await connectAndRegister()
  assert.deepEqual(env.relay.requests, [{ path: '/v1/host', authorization: `Bearer ${TOKEN}` }])
  assert.deepEqual(env.registered, [{ host: `${env.relayId}.${RELAY_HOST}`, port: 443 }])
  assert.deepEqual(env.tunnel.status().endpoint, env.registered[0])
})

test('【反向】中继的证书指纹不对时，TLS 之后立刻断开，token 没有发出', async () => {
  configure({ fingerprint: 'A'.repeat(43) })
  await until(() => env.tunnel.status().state === 'retrying')
  assert.match(env.tunnel.status().problem ?? '', /指纹不对/)
  await until(() => env.relay.tcpConnections() >= 2) // 会退避重试
  assert.deepEqual(env.relay.requests, [], '中继一个 HTTP 请求都没有收到')
  assert.ok(env.logs.every((line) => !line.includes(TOKEN)))
})

test('【反向】token 被中继拒绝（401）时停止重连，提示核对 token', async () => {
  env.relay.reject(401)
  configure()
  await until(() => env.tunnel.status().state === 'stopped')
  assert.match(env.tunnel.status().problem ?? '', /token/)
  await sleep(300) // 远大于退避时间
  assert.equal(env.relay.requests.length, 1, '401 之后不再重连')
  assert.ok(env.logs.every((line) => !line.includes(TOKEN)), '日志中不出现 token')
})

test('中继暂时拒绝（429）、断开时退避重连，登记成功后恢复在线', async () => {
  env.relay.reject(429)
  configure()
  await until(() => env.relay.requests.length >= 3)
  // 这时可能在等待重试，也可能正在发起下一次连接
  assert.ok(['retrying', 'connecting'].includes(env.tunnel.status().state))
  env.relay.reject(undefined)
  const control = await env.relay.nextControl()
  await env.relay.nextMessage(control)
  env.relay.registered(control, env.relayId)
  await until(() => env.tunnel.status().state === 'online')

  // 中继断开：重新连接、重新登记
  const again = env.relay.nextControl()
  control.terminate()
  const control2 = await again
  assert.equal((await env.relay.nextMessage(control2)).type, 'register')
})

test('关闭码：4000 被替换时至少等 replacedDelayMs，4409 继续重试，4426 停止', async () => {
  let control = await connectAndRegister()
  let next = env.relay.nextControl()
  const closedAt = Date.now()
  control.close(4000, 'replaced')
  control = await next
  assert.ok(Date.now() - closedAt >= TIMING.replacedDelayMs * 0.9, '被替换后不能马上重连')
  await env.relay.nextMessage(control)

  next = env.relay.nextControl()
  control.send(JSON.stringify({ type: 'error', code: 'RELAY_ID_TAKEN', message: 'x' }))
  control.close(4409, 'RELAY_ID_TAKEN')
  await until(() => env.tunnel.status().state === 'retrying')
  assert.match(env.tunnel.status().problem ?? '', /relayId/)
  control = await next
  await env.relay.nextMessage(control)

  control.close(4426, 'VERSION_UNSUPPORTED')
  await until(() => env.tunnel.status().state === 'stopped')
})

test('【反向】registered 中的地址不是 <relayId>.<中继域名> 时不当作登记成功', async () => {
  const next = env.relay.nextControl()
  configure()
  const control = await next
  await env.relay.nextMessage(control)
  const again = env.relay.nextControl()
  control.send(JSON.stringify({ type: 'registered', v: 1, relayId: env.relayId, host: 'evil.example.com', port: 443 }))
  await again // 断开重连
  assert.deepEqual(env.registered, [])
})

test('不认识的消息、格式不对的 incoming 被忽略', async () => {
  const control = await connectAndRegister()
  control.send(JSON.stringify({ type: 'something-new', x: 1 }))
  control.send('not json')
  control.send(JSON.stringify({ type: 'incoming', connId: '../etc' }))
  await sleep(100)
  assert.equal(env.tunnel.status().state, 'online')
  assert.equal(env.relay.requests.length, 1, '没有为格式不对的 connId 开数据连接')
})

test('经中继：手机和电脑之间完成 TLS，认证后的接口照常可用，/v1/addresses 返回中继地址', async () => {
  const control = await connectAndRegister()
  const { code } = env.codes.generate()
  // 先在局域网配对（配对只能在局域网）
  const paired = await pinnedRequest({
    host: '127.0.0.1', port: env.lan.port(), fingerprint: pcFingerprint, method: 'POST', path: '/v1/pair',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'Pixel', platform: 'android', appVersion: '0.1.0' }),
  })
  const token = paired.json().token

  let phone = await env.relay.phone(control, pcFingerprint)
  const info = await requestOver(phone.socket, { path: '/v1/info' })
  assert.equal(info.status, 200)
  assert.equal(info.json().protocol, 1)
  assert.equal(env.relay.requests.at(-1)?.authorization, `Bearer ${TOKEN}`, '数据连接带登记 token')

  phone = await env.relay.phone(control, pcFingerprint)
  const addresses = await requestOver(phone.socket, { path: '/v1/addresses', headers: { authorization: `Bearer ${token}` } })
  assert.equal(addresses.status, 200)
  assert.deepEqual(addresses.json(), { addresses: [{ kind: 'relay', host: `x.${RELAY_HOST}`, port: 443 }] })

  phone = await env.relay.phone(control, pcFingerprint)
  const noToken = await requestOver(phone.socket, { path: '/v1/addresses' })
  assert.equal(noToken.status, 401, '经中继同样要求设备 token')
})

test('【反向】经中继调用配对接口返回 403 PAIRING_LAN_ONLY，不消耗配对码', async () => {
  const control = await connectAndRegister()
  const { code } = env.codes.generate()
  const body = JSON.stringify({ code, deviceName: 'Pixel', platform: 'android', appVersion: '0.1.0' })
  for (let i = 0; i < 6; i++) { // 超过输错上限（5 次）也不会锁定
    const phone = await env.relay.phone(control, pcFingerprint)
    const res = await requestOver(phone.socket, { method: 'POST', path: '/v1/pair', headers: { 'content-type': 'application/json' }, body })
    assert.equal(res.status, 403)
    assert.equal(res.json().error.code, 'PAIRING_LAN_ONLY')
  }
  assert.equal(env.codes.status().lockedUntil, undefined)
  // 同一个配对码在局域网照样能用
  const lan = await pinnedRequest({
    host: '127.0.0.1', port: env.lan.port(), fingerprint: pcFingerprint, method: 'POST', path: '/v1/pair',
    headers: { 'content-type': 'application/json' }, body,
  })
  assert.equal(lan.status, 200)
})

test('【反向】经中继连接时，手机固定的指纹不对照样拒绝（中继冒充不了电脑）', async () => {
  const control = await connectAndRegister()
  await assert.rejects(env.relay.phone(control, env.relay.fingerprint), /fingerprint mismatch/)
})

test('同时经中继的手机连接有上限，超过的 incoming 不开数据连接', async () => {
  await teardown()
  await setup({ maxConnections: 1 })
  const control = await connectAndRegister()
  await env.relay.phone(control, pcFingerprint) // 占住唯一的名额
  control.send(JSON.stringify({ type: 'incoming', connId: 'second' }))
  await sleep(200)
  assert.equal(env.relay.requests.filter((r) => r.path === '/v1/conn/second').length, 0)
})

test('configure(undefined) 断开控制连接和经中继的手机连接；同样的配置重复 configure 不重连', async () => {
  const control = await connectAndRegister()
  configure() // 同样的配置
  await sleep(100)
  assert.equal(env.relay.requests.length, 1)
  const { socket } = await env.relay.phone(control, pcFingerprint)
  const closed = new Promise((resolve) => control.once('close', resolve))
  const phoneClosed = new Promise((resolve) => socket.once('close', resolve))
  env.tunnel.configure(undefined)
  await closed
  await phoneClosed
  assert.equal(env.tunnel.status().state, 'off')
  assert.equal(env.tunnel.connections(), 0)
})

test('很久没有收到中继的数据时断开重连', async () => {
  await teardown()
  await setup({ idleTimeoutMs: 200 })
  await connectAndRegister()
  const next = env.relay.nextControl()
  await next
})

test('wsDuplex：写入按 32 KB 切成二进制帧，内容和顺序不变；收到文本帧时断开', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => wss.once('listening', resolve))
  const port = /** @type {import('node:net').AddressInfo} */ (wss.address()).port
  /** @type {Promise<import('ws').WebSocket>} */
  const serverSide = new Promise((resolve) => wss.once('connection', resolve))
  const client = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise((resolve) => client.once('open', resolve))
  const server = await serverSide
  /** @type {Buffer[]} */
  const frames = []
  server.on('message', (data, isBinary) => { assert.ok(isBinary); frames.push(/** @type {Buffer} */ (data)) })

  const duplex = wsDuplex(client)
  const payload = Buffer.alloc(200 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251
  await new Promise((resolve) => duplex.write(payload, resolve))
  await until(() => frames.reduce((n, f) => n + f.length, 0) === payload.length)
  assert.ok(frames.every((f) => f.length <= 32 * 1024))
  assert.ok(Buffer.concat(frames).equals(payload))

  // 读的方向
  const received = new Promise((resolve) => duplex.once('data', resolve))
  server.send(Buffer.from('hello'), { binary: true })
  assert.equal(String(await received), 'hello')

  const destroyed = new Promise((resolve) => duplex.once('close', resolve))
  server.send('text frame')
  await destroyed
  wss.close()
})
