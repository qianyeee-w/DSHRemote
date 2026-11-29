// @ts-check
/** 中继配置的校验和 relay.json 的读写（src/relay/settings.js）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '../../src/storage.js'
import { RelayStore, RelaySettingsError, newRelayId, isRelayId, parseRelayUrl, validateRelayConfig, RELAY_FILE } from '../../src/relay/settings.js'

const FP = 'onRXnIKST6CoT_Aqk15z8HpQgWkqcKhyzgEVVJ8pn14'
const TOKEN = 'A'.repeat(43)

/** @param {(dir: string, storage: Awaited<ReturnType<typeof openStorage>>) => Promise<void>} fn */
async function withStorage(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'kite-relay-settings-'))
  try { await fn(dir, await openStorage({ dir })) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('relayId：26 个字符的小写 base32，每次不同', () => {
  const ids = new Set(Array.from({ length: 200 }, newRelayId))
  assert.equal(ids.size, 200)
  for (const id of ids) assert.ok(isRelayId(id), id)
  assert.equal(isRelayId('k7m2q3xpa3b4c5d6e7f2g3h4i8'), false)
})

test('中继地址：只接受 wss://<域名>[:<端口>]', () => {
  assert.deepEqual(parseRelayUrl('wss://Relay.Example.com/'), { url: 'wss://relay.example.com', host: 'relay.example.com', port: 443 })
  assert.deepEqual(parseRelayUrl(' wss://relay.example.com:8443 '), { url: 'wss://relay.example.com:8443', host: 'relay.example.com', port: 8443 })
  assert.equal(parseRelayUrl('wss://relay.example.com:443').url, 'wss://relay.example.com')
  for (const bad of ['ws://relay.example.com', 'https://relay.example.com', 'wss://relay.example.com/v1/host', 'wss://u:p@relay.example.com',
    'wss://relay.example.com?x=1', 'wss://127.0.0.1', 'wss://[::1]', 'wss://localhost', 'relay.example.com', '', 'wss://a_b.example.com']) {
    assert.throws(() => parseRelayUrl(bad), RelaySettingsError, bad)
  }
})

test('配置校验：指纹和 token 都是 43 个 base64url 字符；错误信息里不出现 token', () => {
  assert.deepEqual(validateRelayConfig({ url: 'wss://relay.example.com', fingerprint: ` ${FP.slice(0, 20)} ${FP.slice(20)} `, token: TOKEN }),
    { url: 'wss://relay.example.com', fingerprint: FP, token: TOKEN })
  assert.throws(() => validateRelayConfig({ url: 'wss://relay.example.com', fingerprint: 'short', token: TOKEN }), /指纹/)
  const sha = 'ab'.repeat(32)
  assert.throws(() => validateRelayConfig({ url: 'wss://relay.example.com', fingerprint: FP, token: sha }), (error) => {
    assert.ok(error instanceof RelaySettingsError)
    assert.match(error.message, /不是 sha256/)
    assert.ok(!error.message.includes(sha))
    return true
  })
})

test('RelayStore：第一次打开不写文件；保存配置后写入 0600 的 relay.json，重新打开读出同样的内容', async () => {
  await withStorage(async (dir, storage) => {
    const store = await RelayStore.open(storage)
    const relayId = store.state.relayId
    assert.equal(store.state.config, undefined)
    await assert.rejects(stat(join(dir, RELAY_FILE)), { code: 'ENOENT' })

    await assert.rejects(store.saveConfig({ url: 'wss://relay.example.com', fingerprint: FP, token: '' }), /必须填写登记 token/)
    await store.saveConfig({ url: 'wss://relay.example.com', fingerprint: FP, token: TOKEN })
    await store.setRegistered({ host: `${relayId}.relay.example.com`, port: 443 })
    if (process.platform !== 'win32') assert.equal((await stat(join(dir, RELAY_FILE))).mode & 0o777, 0o600)

    const again = await RelayStore.open(storage)
    assert.deepEqual(again.state, {
      relayId, config: { url: 'wss://relay.example.com', fingerprint: FP, token: TOKEN },
      registered: { host: `${relayId}.relay.example.com`, port: 443 },
    })
  })
})

test('RelayStore：token 留空沿用原来的；地址变了清掉登记地址；清除配置保留 relayId；重置换新的 relayId', async () => {
  await withStorage(async (_dir, storage) => {
    const store = await RelayStore.open(storage)
    const relayId = store.state.relayId
    await store.saveConfig({ url: 'wss://relay.example.com', fingerprint: FP, token: TOKEN })
    await store.setRegistered({ host: `${relayId}.relay.example.com`, port: 443 })

    await store.saveConfig({ url: 'wss://relay.example.com', fingerprint: FP, token: '  ' })
    assert.equal(store.state.config?.token, TOKEN)
    assert.ok(store.state.registered, '地址没变，保留登记地址')

    await store.saveConfig({ url: 'wss://other.example.com', fingerprint: FP, token: '' })
    assert.equal(store.state.registered, undefined)

    await store.resetRelayId()
    assert.notEqual(store.state.relayId, relayId)
    assert.ok(store.state.config, '重置 relayId 不清除配置')

    await store.clearConfig()
    assert.equal(store.state.config, undefined)
    assert.equal((await RelayStore.open(storage)).state.config, undefined)
  })
})

test('【反向】relay.json 损坏时报错，不静默重置，也不覆盖文件', async () => {
  await withStorage(async (dir, storage) => {
    for (const content of ['not json', '[]', '{"version":1,"relayId":"BAD"}', `{"version":1,"relayId":"${newRelayId()}","config":{"url":"http://x","fingerprint":"${FP}","token":"${TOKEN}"}}`,
      `{"version":2,"relayId":"${newRelayId()}"}`]) {
      await writeFile(join(dir, RELAY_FILE), content)
      await assert.rejects(RelayStore.open(storage), (error) => {
        assert.ok(!String(/** @type {Error} */ (error).message).includes(TOKEN))
        return true
      }, content)
      assert.equal(await readFile(join(dir, RELAY_FILE), 'utf8'), content)
    }
  })
})
