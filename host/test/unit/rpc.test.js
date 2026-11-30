// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { JsonRpcConnection, RpcClosedError, RpcError } from '../../src/acp/rpc.js'

function pair() {
  const fromAgent = new PassThrough()
  const toAgent = new PassThrough()
  /** @type {any[]} */
  const sent = []
  toAgent.on('data', (chunk) => { for (const line of String(chunk).split('\n')) if (line) sent.push(JSON.parse(line)) })
  return { fromAgent, toAgent, sent, write: (/** @type {unknown} */ m) => fromAgent.write(`${JSON.stringify(m)}\n`) }
}
const tick = () => new Promise((r) => setTimeout(r, 10))

test('对方的请求 id 为 0 时照样当成请求处理并回应（Claude Code 的适配器从 0 开始编号）', async () => {
  const p = pair()
  /** @type {string[]} */
  const notifications = []
  new JsonRpcConnection(p.fromAgent, p.toAgent, {
    onRequest: async (method) => ({ handled: method }),
    onNotification: (method) => notifications.push(method),
  })
  p.write({ jsonrpc: '2.0', id: 0, method: 'session/request_permission', params: {} })
  p.write({ jsonrpc: '2.0', method: 'session/update', params: {} })
  await tick()
  assert.deepEqual(p.sent, [{ jsonrpc: '2.0', id: 0, result: { handled: 'session/request_permission' } }])
  assert.deepEqual(notifications, ['session/update'])
})

test('请求和响应按 id 对应；错误响应变成 RpcError', async () => {
  const p = pair()
  const rpc = new JsonRpcConnection(p.fromAgent, p.toAgent)
  const a = rpc.request('a', {})
  const b = rpc.request('b', {})
  await tick()
  const [ra, rb] = p.sent
  p.write({ jsonrpc: '2.0', id: rb.id, error: { code: -32002, message: 'nope' } })
  p.write({ jsonrpc: '2.0', id: ra.id, result: { ok: 1 } })
  assert.deepEqual(await a, { ok: 1 })
  await assert.rejects(b, (e) => e instanceof RpcError && e.code === -32002)
})

test('【反向】处理函数抛出普通错误时，回应里不带错误细节', async () => {
  const p = pair()
  new JsonRpcConnection(p.fromAgent, p.toAgent, { onRequest: async () => { throw new Error('/home/me/secret 路径') } })
  p.write({ jsonrpc: '2.0', id: 5, method: 'x', params: {} })
  await tick()
  assert.deepEqual(p.sent, [{ jsonrpc: '2.0', id: 5, error: { code: -32603, message: 'Internal error' } }])
})

test('连接关闭时，还没收到响应的请求失败；之后的请求直接失败；超时', async () => {
  const p = pair()
  const rpc = new JsonRpcConnection(p.fromAgent, p.toAgent)
  const pending = rpc.request('slow', {})
  await assert.rejects(rpc.request('t', {}, { timeoutMs: 20 }), RpcClosedError)
  p.fromAgent.end()
  await assert.rejects(pending, RpcClosedError)
  await assert.rejects(rpc.request('after', {}), RpcClosedError)
})

test('【反向】不是 JSON、不是对象的行报告为协议错误，不影响后面的消息', async () => {
  const p = pair()
  /** @type {string[]} */
  const errors = []
  /** @type {string[]} */
  const notes = []
  new JsonRpcConnection(p.fromAgent, p.toAgent, { onProtocolError: (d) => errors.push(d), onNotification: (m) => notes.push(m) })
  p.fromAgent.write('not json\n[1,2]\n\n')
  p.write({ jsonrpc: '2.0', method: 'ok' })
  await tick()
  assert.equal(errors.length, 2)
  assert.deepEqual(notes, ['ok'])
})
