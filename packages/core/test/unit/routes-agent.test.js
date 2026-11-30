// @ts-check
/**
 * 多个 agent 的路由部分（protocol.md 第 4 节「多个 agent」「思考强度」）：`?agent=` 的校验和传递、思考强度的两个接口。
 */
import { unusedFacade } from '../helpers/stub-facade.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKeyPem, issueSelfSignedCertificate, spkiFingerprint } from '../../src/tls/certificate.js'
import { startLanServer } from '../../src/server/https.js'
import { createRouter } from '../../src/server/routes.js'
import { PairingCodes } from '../../src/pairing/codes.js'
import { DeviceRegistry } from '../../src/pairing/devices.js'
import { openStorage } from '../../src/storage.js'
import { FacadeError } from '../../src/backend.js'
import { TEST_BACKEND, TEST_PLUGIN_VERSION } from '../helpers/backend.js'
import { pinnedRequest } from '../helpers/pinned-client.js'

const keyPem = generatePrivateKeyPem()
const certPem = issueSelfSignedCertificate(keyPem)
const fingerprint = spkiFingerprint(certPem)
const HOST = '127.0.0.1'

/** @type {{ method: string, args: unknown[] }[]} */
const calls = []
/** @type {string[]} */
const changed = []
/** @type {{ home: string, devices: DeviceRegistry, server: import('../../src/server/https.js').LanServer, token: string }} */
let env

/** @param {string} method */
const record = (method) => async (/** @type {unknown[]} */ ...args) => {
  calls.push({ method, args: args.slice(1) })
  if (args[1] === 'none') throw new FacadeError(501, 'NOT_SUPPORTED', '这个 agent 没有这项功能')
  return { ok: method }
}

before(async () => {
  const home = await mkdtemp(join(tmpdir(), 'kite-routes-agent-'))
  const devices = await DeviceRegistry.open(await openStorage({ dir: home }))
  const { token } = await devices.register({ name: 'test', platform: 'android', appVersion: '0.0.0' })
  const router = createRouter({
    pluginVersion: TEST_PLUGIN_VERSION,
    backend: TEST_BACKEND,
    facade: {
      ...unusedFacade,
      models: record('models'),
      permissionPresets: record('permissionPresets'),
      thinkingLevels: record('thinkingLevels'),
      setThinkingLevel: record('setThinkingLevel'),
    },
    codes: new PairingCodes(),
    devices,
    sessionChanged: (id) => changed.push(id),
  })
  const server = await startLanServer({ identity: { keyPem, certPem }, host: HOST, port: 0, handler: router })
  env = { home, devices, server, token }
})

after(async () => {
  await env.server.close()
  await env.devices.flush()
  await rm(env.home, { recursive: true, force: true })
})

/** @param {string} path @param {unknown} [body] */
async function call(path, body) {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const res = await pinnedRequest({
    host: HOST, port: env.server.port(), fingerprint, path,
    method: text === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${env.token}`, ...(text === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(text === undefined ? {} : { body: text }),
  })
  return { status: res.status, json: res.json() }
}

test('?agent= 原样传给外观层，省略时为 undefined', async () => {
  for (const [path, method] of /** @type {const} */ ([['/v1/models', 'models'], ['/v1/permission-presets', 'permissionPresets'], ['/v1/thinking-levels', 'thinkingLevels']])) {
    calls.length = 0
    assert.equal((await call(`${path}?agent=claude-code`)).status, 200)
    assert.equal((await call(path)).status, 200)
    assert.deepEqual(calls, [{ method, args: ['claude-code'] }, { method, args: [undefined] }])
  }
})

test('agent 格式不对时 400，不调用外观层', async () => {
  calls.length = 0
  for (const bad of ['Claude', '1abc', '', 'a'.repeat(33), 'a_b', '%2e%2e']) {
    const res = await call(`/v1/models?agent=${bad}`)
    assert.equal(res.status, 400, bad)
    assert.equal(res.json.error.code, 'BAD_REQUEST')
  }
  assert.deepEqual(calls, [])
})

test('外观层抛 501 NOT_SUPPORTED 时原样返回', async () => {
  const res = await call('/v1/thinking-levels?agent=none')
  assert.equal(res.status, 501)
  assert.equal(res.json.error.code, 'NOT_SUPPORTED')
})

test('切换思考强度：请求体交给外观层，成功后通知会话变化', async () => {
  calls.length = 0
  changed.length = 0
  const res = await call('/v1/sessions/s-1/thinking-level', { level: 'high' })
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [{ method: 'setThinkingLevel', args: ['s-1', { level: 'high' }] }])
  assert.deepEqual(changed, ['s-1'])
})
