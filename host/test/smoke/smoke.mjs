// @ts-check
/**
 * 真实 agent 的冒烟测试（花额度，手动跑，不进 CI）：npm run smoke -- claude-code | antigravity
 *
 * 用临时数据目录启动 host（只接指定的那个 agent，用本机已有的登录），像手机一样配对，然后：
 * 新建会话 → 确认权限模式是「每次询问」→ 换成便宜的模型 → 简单回复 → 触发一次命令审批并允许 → 让 agent 提问并回答 →
 * 停止一个长任务 → 检查用量和历史。最后关掉 host、删掉临时目录；agent 自己保存的会话记录不删（列出 id，需要时手动清理）。
 */
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHost } from '../../src/host.js'
import { BUILTIN_CLAUDE } from '../../src/config.js'
import { pinnedRequest, pinnedWebSocket, collectMessages } from '../../../packages/core/test/helpers/pinned-client.js'

const which = process.argv[2]
const AGENTS = {
  'claude-code': { id: 'claude-code', name: 'Claude Code', command: BUILTIN_CLAUDE, args: [], env: { CLAUDE_CODE_THINKING_DISPLAY: 'summarized', CLAUDE_AGENT_ACP_PROTOCOL: 'v1' }, cheap: 'haiku' },
  antigravity: { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, planTool: { name: 'update_steps', stepsField: 'steps' }, questionInTitle: true, cheap: 'gemini-3.8-flash' },
}
const spec = AGENTS[/** @type {keyof typeof AGENTS} */ (which)]
if (!spec) {
  console.error('用法：npm run smoke -- claude-code | antigravity')
  process.exit(2)
}
const { cheap, ...agentConfig } = spec
// 用本机装的 claude 代替适配器自带的（例如自带的还没下载完）：CLAUDE_CODE_EXECUTABLE=<路径> npm run smoke -- claude-code
if (which === 'claude-code' && process.env.CLAUDE_CODE_EXECUTABLE) agentConfig.env = { ...agentConfig.env, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }
const HOST = '127.0.0.1'
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))
const home = await mkdtemp(join(tmpdir(), 'kite-host-smoke-'))
const work = await mkdtemp(join(tmpdir(), 'kite-host-smoke-work-'))
await writeFile(join(home, 'config.json'), JSON.stringify({ lanPort: 0, lanBind: HOST, adminPort: 0, openAdminOnFirstRun: false, agents: [agentConfig] }))
const host = await startHost({ home, log: (level, message) => console.log(`  [host ${level}] ${message}`), openBrowser: false })
let token = ''
/** @type {string[]} */
const failures = []

/** @param {string} path @param {unknown} [body] */
async function call(path, body) {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const res = await pinnedRequest({
    host: HOST, port: host.lanPort(), fingerprint: host.fingerprint, path, method: text === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(text === undefined ? {} : { body: text }),
  })
  return { status: res.status, json: res.headers['content-type']?.includes('json') ? res.json() : undefined }
}
/** @param {string} name @param {() => Promise<void>} fn */
async function step(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`✓ ${name}（${Date.now() - t} ms）`) } catch (error) {
    failures.push(name)
    console.log(`✗ ${name}：${error instanceof Error ? error.message : String(error)}`)
  }
}
/** @param {boolean} ok @param {string} message */
const check = (ok, message) => { if (!ok) throw new Error(message) }
let n = 0
/** @param {string} sessionId @param {string} text */
const send = (sessionId, text) => call(`/v1/sessions/${sessionId}/prompt`, { requestId: `smoke-${++n}`, text })
/** @param {string} sessionId @param {number} turn */
async function waitTurn(sessionId, turn, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const page = await call(`/v1/sessions/${sessionId}/messages?limit=200`)
    const t = page.json.turns.find((/** @type {any} */ x) => x.turn === turn)
    if (t?.endedAt) return { turn: t, messages: page.json.messages }
    await sleep(300)
  }
  throw new Error(`第 ${turn} 轮超时`)
}
/** @param {any[]} messages */
const lastText = (messages) => messages.filter((m) => m.role === 'assistant').flatMap((m) => m.parts).filter((p) => p.type === 'text').map((p) => p.text).at(-1) ?? ''

try {
  const { code } = host.codes.generate()
  const paired = await call('/v1/pair', { code, deviceName: 'smoke', platform: 'android', appVersion: '0.1.0' })
  token = paired.json.token
  const ws = await pinnedWebSocket({ host: HOST, port: host.lanPort(), fingerprint: host.fingerprint, headers: { authorization: `Bearer ${token}` } })
  const live = collectMessages(ws)
  await live.waitFor((m) => m.type === 'hello')

  const registered = await call('/v1/workspaces', { path: work })
  check(registered.status === 200, `登记工作区 ${registered.status}`)
  /** @type {string} */
  let sessionId = ''
  await step('新建会话：权限模式是「每次询问」', async () => {
    const res = await call('/v1/sessions', { workspaceId: registered.json.workspace.workspaceId })
    check(res.status === 200, `新建会话 ${res.status} ${JSON.stringify(res.json)}`)
    sessionId = res.json.sessionId
    const list = await call('/v1/sessions')
    const s = list.json.sessions.find((/** @type {any} */ x) => x.sessionId === sessionId)
    check(s.permissionPreset === 'default', `权限模式是 ${s.permissionPreset}`)
    console.log(`  会话 ${sessionId}，模型 ${s.model?.model}，思考强度 ${s.thinkingLevel}`)
  })
  await step('/v1/info、模型、权限模式、思考强度', async () => {
    const info = await call('/v1/info')
    console.log(`  ${JSON.stringify(info.json.agents)}`)
    const models = await call('/v1/models')
    check(models.json.models.length > 0, '没有模型')
    const presets = await call('/v1/permission-presets')
    check(!presets.json.presets.some((/** @type {any} */ p) => /bypass/i.test(p.id)), '列表里有全部放行')
    console.log(`  权限模式：${presets.json.presets.map((/** @type {any} */ p) => p.id).join(', ')}`)
    const levels = await call('/v1/thinking-levels')
    console.log(`  思考强度：${levels.json.levels.map((/** @type {any} */ p) => p.id).join(', ')}`)
    const switched = await call(`/v1/sessions/${sessionId}/model`, { provider: agentConfig.id, model: cheap })
    check(switched.status === 200, `换模型 ${switched.status} ${JSON.stringify(switched.json)}`)
  })
  await step('简单回复', async () => {
    await send(sessionId, '只回复两个字：你好。不要调用任何工具。')
    const { turn, messages } = await waitTurn(sessionId, 1)
    check(turn.result === 'completed', `结果 ${turn.result}`)
    console.log(`  回复：${lastText(messages)}；用量 ${JSON.stringify(turn.usage)}`)
  })
  await step('命令审批：允许后命令执行了', async () => {
    await send(sessionId, '用 shell 命令 `echo kite > smoke.txt` 在当前目录创建文件，然后只回复：完成。')
    const req = await live.waitFor((m) => m.type === 'attention.requested' && m.attention.kind === 'approval', 120_000)
    console.log(`  审批：${req.attention.approval.summary}，选项 ${req.attention.approval.choices.join('/')}`)
    const answered = await call(`/v1/attention/${req.attention.attentionId}/answer`, { decision: 'allow' })
    check(answered.status === 200, `回答 ${answered.status}`)
    await waitTurn(sessionId, 2)
    check((await readdir(work)).includes('smoke.txt'), '文件没有创建')
  })
  await step('提问：回答后 agent 拿到了答案', async () => {
    const tool = which === 'claude-code' ? 'AskUserQuestion' : 'ask_question'
    await send(sessionId, `在做任何事之前，必须调用 ${tool} 工具问我：喜欢红色还是蓝色（给出两个选项）。拿到回答后只复述我的选择。`)
    const req = await live.waitFor((m) => m.type === 'attention.requested' && m.attention.kind === 'question', 120_000)
    const q = req.attention.question.questions[0]
    console.log(`  提问：${q.question}，选项 ${q.options.map((/** @type {any} */ o) => o.label).join('/')}`)
    const blue = q.options.find((/** @type {any} */ o) => o.label.includes('蓝')) ?? q.options[0]
    await call(`/v1/attention/${req.attention.attentionId}/answer`, { answers: [{ id: q.id, selected: [blue.label] }] })
    const { messages } = await waitTurn(sessionId, 3)
    console.log(`  回复：${lastText(messages)}`)
    check(lastText(messages).includes('蓝'), '回复里没有「蓝」')
  })
  await step('停止长任务', async () => {
    await send(sessionId, '写一篇两千字的文章，主题是风筝。不要调用工具。')
    await sleep(4000)
    await call(`/v1/sessions/${sessionId}/cancel`, {})
    const { turn } = await waitTurn(sessionId, 4, 60_000)
    check(turn.result === 'stopped', `结果 ${turn.result}`)
  })
  await step('用量和历史', async () => {
    const usage = await call(`/v1/sessions/${sessionId}/usage`)
    console.log(`  用量：${JSON.stringify(usage.json)}`)
    const page = await call(`/v1/sessions/${sessionId}/messages?limit=5`)
    check(page.json.hasMore === true, '历史分页不对')
  })
  ws.close()
  console.log(`\nagent 保存的会话 id：${sessionId}（需要时手动清理）`)
} finally {
  await host.close()
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
}
console.log(failures.length === 0 ? '\n全部通过' : `\n失败：${failures.join('、')}`)
process.exit(failures.length === 0 ? 0 : 1)
