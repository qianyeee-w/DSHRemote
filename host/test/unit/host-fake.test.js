// @ts-check
/**
 * 用假 ACP agent 跑整个 host：真实的 TLS 服务、配对、按指纹固定的客户端（和 App 的校验方式一致）。
 * 两个 agent：claude（模拟 Claude Code：新会话默认 auto 模式、有「以后都允许」）和 agy（模拟 Antigravity：计划走 update_steps）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHost } from '../../src/host.js'
import { pinnedRequest, pinnedWebSocket, collectMessages } from '../../../packages/core/test/helpers/pinned-client.js'

const FAKE = fileURLToPath(new URL('../fake-agent/fake-agent.mjs', import.meta.url))
const HOST = '127.0.0.1'
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))

/** @type {{ home: string, host: Awaited<ReturnType<typeof startHost>>, token: string, logs: string[] }} */
let env

/** @param {string} home */
async function writeConfig(home) {
  await writeFile(join(home, 'config.json'), JSON.stringify({
    lanPort: 0, lanBind: HOST, adminPort: 0, openAdminOnFirstRun: false, maxActiveSessions: 2, idleMinutes: 60,
    agents: [
      { id: 'claude', name: 'Fake Claude', command: process.execPath, args: [FAKE], env: { FAKE_DEFAULT_MODE: 'auto' } },
      { id: 'agy', name: 'Fake Agy', command: process.execPath, args: [FAKE], env: { FAKE_STYLE: 'antigravity', FAKE_DEFAULT_MODE: 'default' }, planTool: { name: 'update_steps', stepsField: 'steps' }, questionInTitle: true },
    ],
  }))
}

async function start() {
  /** @type {string[]} */
  const logs = env?.logs ?? []
  return startHost({ home: env.home, log: (level, message) => logs.push(`${level} ${message}`), openBrowser: false })
}

before(async () => {
  const home = await mkdtemp(join(tmpdir(), 'kite-host-'))
  env = /** @type {any} */ ({ home, logs: [] })
  await writeConfig(home)
  env.host = await start()
  const { code } = env.host.codes.generate()
  const paired = await call('/v1/pair', { body: { code, deviceName: 'Pixel', platform: 'android', appVersion: '0.1.0' }, token: null })
  assert.equal(paired.status, 200)
  env.token = paired.json.token
})

after(async () => {
  await env.host.close()
  await rm(env.home, { recursive: true, force: true })
})

/** @param {string} path @param {{ body?: unknown, method?: string, token?: string | null }} [options] */
async function call(path, options = {}) {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  const token = options.token === undefined ? env.token : options.token
  const res = await pinnedRequest({
    host: HOST, port: env.host.lanPort(), fingerprint: env.host.fingerprint, path,
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body }),
  })
  const text = res.body
  return { status: res.status, json: text && res.headers['content-type']?.includes('json') ? JSON.parse(text) : undefined, raw: res.raw, headers: res.headers }
}

async function stream() {
  const ws = await pinnedWebSocket({ host: HOST, port: env.host.lanPort(), fingerprint: env.host.fingerprint, headers: { authorization: `Bearer ${env.token}` } })
  const c = collectMessages(ws)
  await c.waitFor((m) => m.type === 'hello')
  return { ws, ...c }
}

let requestNo = 0
/** @param {string} sessionId @param {string} text @param {Record<string, unknown>} [extra] */
const send = (sessionId, text, extra = {}) => call(`/v1/sessions/${sessionId}/prompt`, { body: { requestId: `r${++requestNo}`, text, ...extra } })

/** @param {string} agent */
async function newSession(agent) {
  const res = await call('/v1/sessions', { body: { agent } })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return /** @type {string} */ (res.json.sessionId)
}

/** 等到这一轮结束，返回这一页的消息 @param {string} sessionId @param {number} turn */
async function waitTurn(sessionId, turn, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const page = await call(`/v1/sessions/${sessionId}/messages?limit=200`)
    const t = page.json.turns.find((/** @type {any} */ x) => x.turn === turn)
    if (t?.endedAt) return { turn: t, messages: page.json.messages }
    await sleep(30)
  }
  throw new Error(`第 ${turn} 轮没有结束`)
}

/** @param {any[]} messages */
const lastText = (messages) => messages.filter((m) => m.role === 'assistant').flatMap((m) => m.parts).filter((p) => p.type === 'text').map((p) => p.text).at(-1)

test('/v1/info 列出 agent 和能力；没有 dsh 字段', async () => {
  const info = await call('/v1/info', { token: null })
  assert.equal(info.status, 200)
  assert.equal(info.json.dsh, undefined)
  assert.deepEqual(info.json.agents.map((/** @type {any} */ a) => a.id), ['claude', 'agy'])
  const caps = info.json.agents[1].capabilities
  assert.equal(caps.plan, true)
  assert.equal(caps.fork, false)
  assert.equal(caps.steer, false)
})

test('新会话：权限模式显式设成「每次询问」，不继承 agent 的默认值（auto）；流式输出、轮次、用量', async () => {
  const s = await stream()
  const sessionId = await newSession('claude')
  const created = await s.waitFor((m) => m.type === 'session.updated' && m.session.sessionId === sessionId)
  assert.equal(created.session.agent, 'claude')
  assert.equal(created.session.permissionPreset, 'default')
  assert.equal(created.session.thinkingLevel, 'high')
  s.ws.send(JSON.stringify({ type: 'subscribe', sessionId }))
  await sleep(50)

  assert.equal((await send(sessionId, 'hello')).status, 200)
  const first = await waitTurn(sessionId, 1)
  assert.match(lastText(first.messages), /模式 default/)

  assert.equal((await send(sessionId, 'STREAM TITLE')).status, 200)
  const { turn, messages } = await waitTurn(sessionId, 2)
  assert.equal(turn.result, 'completed')
  assert.deepEqual(turn.usage, { totalTokens: 116, uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 1 })
  const reply = messages.at(-1)
  assert.deepEqual(reply.parts, [{ type: 'thinking', text: '想一想。' }, { type: 'text', text: '第一段，第二段，**结束**。' }])
  // 推送过草稿，正式消息替换草稿
  await s.waitFor((m) => m.type === 'message.upsert' && m.message.draft === true)
  const final = await s.waitFor((m) => m.type === 'message.upsert' && m.message.id === reply.id)
  assert.equal(final.replaces, `draft:${reply.id}`)
  const summary = await s.waitFor((m) => m.type === 'session.updated' && m.session.sessionId === sessionId && m.session.lastReply === '第一段，第二段，结束。')
  assert.equal(summary.session.title, '假的标题')
  assert.equal(summary.session.lastTurn.result, 'completed')
  const usage = await call(`/v1/sessions/${sessionId}/usage`)
  assert.deepEqual(usage.json, { context: { tokens: 1234, window: 200000 }, total: { uncachedInputTokens: 20, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 2 } })
  s.ws.close()
})

test('审批：choices 含「以后都允许」；拒绝后工具记为 rejected；回答过的再回答 409', async () => {
  const s = await stream()
  const sessionId = await newSession('claude')
  await send(sessionId, 'SHELL')
  const requested = await s.waitFor((m) => m.type === 'attention.requested' && m.attention.sessionId === sessionId)
  const { attentionId, approval } = requested.attention
  assert.deepEqual(approval.choices, ['allow', 'allow-always', 'reject'])
  assert.equal(approval.summary, '运行命令：echo hi > a.txt')
  const waiting = await s.waitFor((m) => m.type === 'session.updated' && m.session.sessionId === sessionId && m.session.status === 'waiting')
  assert.deepEqual(waiting.session.attention, [{ attentionId, kind: 'approval' }])
  assert.equal((await call(`/v1/attention/${attentionId}/answer`, { body: { decision: 'maybe' } })).status, 400)
  assert.equal((await call(`/v1/attention/${attentionId}/answer`, { body: { decision: 'reject' } })).status, 200)
  const resolved = await s.waitFor((m) => m.type === 'attention.resolved' && m.attentionId === attentionId)
  assert.equal(resolved.by, 'this-device')
  const { messages } = await waitTurn(sessionId, 1)
  const tool = messages.flatMap((/** @type {any} */ m) => m.parts).find((/** @type {any} */ p) => p.type === 'tool')
  assert.equal(tool.status, 'rejected')
  assert.equal((await call(`/v1/attention/${attentionId}/answer`, { body: { decision: 'allow' } })).status, 409)
  assert.equal((await call('/v1/attention/att_never/answer', { body: { decision: 'allow' } })).status, 404)

  await send(sessionId, 'SHELL again')
  const second = await s.waitFor((m) => m.type === 'attention.requested' && m.attention.attentionId !== attentionId && m.attention.sessionId === sessionId)
  await call(`/v1/attention/${second.attention.attentionId}/answer`, { body: { decision: 'allow-always' } })
  assert.match(lastText((await waitTurn(sessionId, 2)).messages), /已运行（always）/)
  s.ws.close()
})

test('Antigravity：审批没有「以后都允许」，送来也拒绝；提问；计划来自 update_steps，不显示成工具', async () => {
  const s = await stream()
  const sessionId = await newSession('agy')
  await send(sessionId, 'SHELL')
  const approval = await s.waitFor((m) => m.type === 'attention.requested' && m.attention.sessionId === sessionId)
  assert.deepEqual(approval.attention.approval.choices, ['allow', 'reject'])
  assert.equal((await call(`/v1/attention/${approval.attention.attentionId}/answer`, { body: { decision: 'allow-always' } })).status, 400)
  await call(`/v1/attention/${approval.attention.attentionId}/answer`, { body: { decision: 'allow' } })
  await waitTurn(sessionId, 1)

  await send(sessionId, 'ASK')
  const question = await s.waitFor((m) => m.type === 'attention.requested' && m.attention.kind === 'question' && m.attention.sessionId === sessionId)
  assert.equal(question.attention.question.questions[0].question, '喜欢什么颜色？')
  assert.equal(question.attention.question.questions[0].header, '')
  const answered = await call(`/v1/attention/${question.attention.attentionId}/answer`, { body: { answers: [{ id: 'q1', selected: ['蓝色'], custom: '偏深一点' }] } })
  assert.equal(answered.status, 200)
  assert.equal(lastText((await waitTurn(sessionId, 2)).messages), '回答：{"action":"accept","content":{"q1":"2","q1_other":"偏深一点"}}')

  s.ws.send(JSON.stringify({ type: 'subscribe', sessionId }))
  await sleep(50)
  await send(sessionId, 'PLAN')
  const { messages } = await waitTurn(sessionId, 3)
  assert.equal(messages.flatMap((/** @type {any} */ m) => m.parts).filter((/** @type {any} */ p) => p.type === 'tool' && p.name === 'update_steps').length, 0)
  const plan = await call(`/v1/sessions/${sessionId}/plan`)
  assert.deepEqual(plan.json, { goal: null, steps: [{ text: '第一步', status: 'completed' }, { text: '第二步', status: 'pending' }] })
  await s.waitFor((m) => m.type === 'plan.updated' && m.sessionId === sessionId)
  s.ws.close()
})

test('排队：运行中再发的消息等这一轮结束后再发；停止时取消这一轮并丢掉排队的消息', async () => {
  const sessionId = await newSession('claude')
  await send(sessionId, 'SLOW 1')
  await sleep(100)
  await send(sessionId, 'queued')
  const second = await waitTurn(sessionId, 2, 15_000)
  assert.match(lastText(second.messages), /收到：queued/)
  const first = await waitTurn(sessionId, 1)
  assert.equal(first.turn.result, 'completed')

  await send(sessionId, 'SLOW 2')
  await sleep(100)
  await send(sessionId, 'dropped')
  assert.equal((await call(`/v1/sessions/${sessionId}/cancel`, { body: {} })).status, 200)
  const stopped = await waitTurn(sessionId, 3)
  assert.equal(stopped.turn.result, 'stopped')
  assert.equal(stopped.turn.stoppedBy, 'user')
  await sleep(300)
  const page = await call(`/v1/sessions/${sessionId}/messages`)
  assert.equal(page.json.messages.some((/** @type {any} */ m) => m.parts.some((/** @type {any} */ p) => p.text === 'dropped')), false)
})

test('模型、权限模式、思考强度：列表来自 agent，取值必须在列表里；「全部放行」不给手机', async () => {
  const sessionId = await newSession('claude')
  const models = await call('/v1/models?agent=claude')
  assert.deepEqual(models.json.models.map((/** @type {any} */ m) => [m.provider, m.model]), [['claude', 'small'], ['claude', 'large']])
  assert.equal(models.json.imageInput, true)
  const presets = await call('/v1/permission-presets?agent=claude')
  assert.deepEqual(presets.json, { default: 'default', presets: [{ id: 'default', name: 'default' }, { id: 'acceptEdits', name: 'acceptEdits' }, { id: 'auto', name: 'auto' }] })
  const levels = await call('/v1/thinking-levels?agent=claude')
  assert.deepEqual(levels.json, { default: 'high', levels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] })
  assert.equal((await call('/v1/models?agent=nope')).status, 400)

  assert.deepEqual((await call(`/v1/sessions/${sessionId}/thinking-level`, { body: { level: 'low' } })).json, { thinkingLevel: 'low' })
  assert.deepEqual((await call(`/v1/sessions/${sessionId}/model`, { body: { provider: 'claude', model: 'large' } })).json, { model: { provider: 'claude', model: 'large' } })
  assert.equal((await call(`/v1/sessions/${sessionId}/model`, { body: { provider: 'agy', model: 'large' } })).status, 400)
  assert.equal((await call(`/v1/sessions/${sessionId}/permission-preset`, { body: { preset: 'bypassPermissions' } })).status, 400)
  assert.equal((await call(`/v1/sessions/${sessionId}/thinking-level`, { body: { level: 'max' } })).status, 400)
  await send(sessionId, 'which')
  assert.match(lastText((await waitTurn(sessionId, 1)).messages), /模式 default，模型 large，强度 low/)
})

test('不支持的功能 501；格式不对的消息 400；按 requestId 去重', async () => {
  const sessionId = await newSession('claude')
  assert.equal((await call(`/v1/sessions/${sessionId}/fork`, { body: { requestId: 'f', beforeTurn: 1 } })).status, 501)
  assert.equal((await send(sessionId, 'x', { mode: 'steer' })).status, 501)
  assert.equal((await send(sessionId, '   ')).status, 400)
  assert.equal((await call(`/v1/sessions/${sessionId}/prompt`, { body: { requestId: 'bad id', text: 'x' } })).status, 400)
  assert.equal((await call('/v1/sessions/nope/prompt', { body: { requestId: 'a', text: 'x' } })).status, 404)
  const body = { requestId: 'same', text: 'once' }
  await call(`/v1/sessions/${sessionId}/prompt`, { body })
  await call(`/v1/sessions/${sessionId}/prompt`, { body })
  await waitTurn(sessionId, 1)
  await sleep(200)
  const page = await call(`/v1/sessions/${sessionId}/messages`)
  assert.equal(page.json.messages.filter((/** @type {any} */ m) => m.role === 'user').length, 1)
})

/** 1×1 的 PNG */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('图片：存下来、消息里带宽高；只能从这个会话读；历史分页', async () => {
  const sessionId = await newSession('claude')
  const other = await newSession('claude')
  await send(sessionId, '看图', { images: [{ mediaType: 'image/png', data: PNG.toString('base64') }] })
  const { messages } = await waitTurn(sessionId, 1)
  const image = messages[0].parts[0]
  assert.equal(image.type, 'image')
  assert.deepEqual([image.width, image.height, image.mediaType], [1, 1, 'image/png'])
  assert.match(lastText(messages), /图片 1 张/)
  const read = await call(`/v1/sessions/${sessionId}/images/${image.id}`)
  assert.equal(read.status, 200)
  assert.deepEqual(read.raw, PNG)
  assert.equal((await call(`/v1/sessions/${other}/images/${image.id}`)).status, 404)

  await send(sessionId, 'two')
  await waitTurn(sessionId, 2)
  const p1 = await call(`/v1/sessions/${sessionId}/messages?limit=2`)
  assert.equal(p1.json.hasMore, true)
  assert.equal(p1.json.messages.length, 2)
  const p2 = await call(`/v1/sessions/${sessionId}/messages?limit=2&before=${p1.json.cursor}`)
  assert.equal(p2.json.hasMore, false)
  assert.equal(p2.json.cursor, null)
  assert.equal(p2.json.messages[0].role, 'user')
  assert.equal((await call(`/v1/sessions/${sessionId}/messages?before=abc`)).status, 400)
})

test('agent 进程崩溃：这一轮记为 interrupted，其他 agent 照常；之后重启进程，重新打开会话时再设一次权限模式', async () => {
  const sessionId = await newSession('claude')
  const agySession = await newSession('agy')
  await send(sessionId, 'CRASH')
  const crashed = await waitTurn(sessionId, 1)
  assert.equal(crashed.turn.result, 'interrupted')
  await send(agySession, 'still fine')
  assert.match(lastText((await waitTurn(agySession, 1)).messages), /收到：still fine/)
  await sleep(5_200) // 进程失败后至少等 5 秒才重启
  assert.equal((await send(sessionId, 'after crash')).status, 200)
  assert.match(lastText((await waitTurn(sessionId, 2)).messages), /模式 default/)
})

test('同时运行的任务有上限', async () => {
  const a = await newSession('claude')
  const b = await newSession('agy')
  const c = await newSession('claude')
  await send(a, 'SLOW')
  await send(b, 'SLOW')
  await sleep(100)
  const third = await send(c, 'hi')
  assert.equal(third.status, 503)
  assert.equal(third.json.error.code, 'AGENT_UNAVAILABLE')
  await call(`/v1/sessions/${a}/cancel`, { body: {} })
  await call(`/v1/sessions/${b}/cancel`, { body: {} })
  await waitTurn(a, 1)
  await waitTurn(b, 1)
})

test('重启 host：会话和历史都还在，手机不用重新配对', async () => {
  const sessionId = await newSession('agy')
  await send(sessionId, 'persist me')
  await waitTurn(sessionId, 1)
  await env.host.close()
  env.host = await start()
  // agent 按需启动：重启后还没启动，能力表用上次记下的（能收图片）
  const info = await call('/v1/info', { token: null })
  assert.equal(info.json.agents[0].capabilities.images, true)
  assert.equal((await call('/v1/models?agent=claude')).json.imageInput, true)
  const list = await call('/v1/sessions')
  assert.equal(list.status, 200)
  assert.ok(list.json.sessions.some((/** @type {any} */ s) => s.sessionId === sessionId && s.agent === 'agy'))
  const page = await call(`/v1/sessions/${sessionId}/messages`)
  assert.match(lastText(page.json.messages), /收到：persist me/)
  await send(sessionId, 'after restart')
  assert.match(lastText((await waitTurn(sessionId, 2)).messages), /收到：after restart/)
})
