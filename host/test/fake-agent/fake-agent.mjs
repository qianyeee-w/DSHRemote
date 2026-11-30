// @ts-check
/**
 * 假 ACP agent（测试用）：说 ACP v1，按消息里的关键词回放各种场景。消息格式照着两份调研里真实 agent 的记录写。
 *
 * 环境变量：
 * - FAKE_DEFAULT_MODE：新会话的权限模式（默认 auto，模拟 Claude Code 继承了用户本机设置）
 * - FAKE_STYLE=antigravity：模拟 Antigravity（审批没有 allow_always、提问字段名 q1/q1_other、计划走 update_steps 工具）
 * - FAKE_LOG：把收到的每条消息追加写进这个文件（测试检查 host 发了什么）
 *
 * 关键词（消息文字里出现即可）：
 * - STREAM：思考 + 分几段输出；SLOW：慢慢输出 3 秒，可以被停止；SHELL：一次命令审批；ASK：一次提问；
 *   PLAN：计划；CRASH：进程直接退出；其他：回复「收到：<文字>」并带上当前的权限模式。
 */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const STYLE = process.env.FAKE_STYLE ?? 'claude'
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))
let nextId = 0 // 和 Claude Code 的适配器一样，从 0 开始
/** @type {Map<number, (value: any) => void>} */
const waiting = new Map()
/** @type {Map<string, { mode: string, model: string, thought: string, cancelled: boolean }>} */
const sessions = new Map()

/** @param {unknown} message */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
/** @param {string} method @param {unknown} params */
function ask(method, params) {
  const id = nextId++
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => waiting.set(id, resolve))
}
/** @param {string} sessionId @param {Record<string, unknown>} update */
const update = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

/** @param {{ mode: string, model: string, thought: string }} s */
function configOptions(s) {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large', description: '更聪明' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: s.thought, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode, options: ['default', 'acceptEdits', 'auto', 'bypassPermissions'].map((v) => ({ value: v, name: v })) },
  ]
}

let sessionCounter = 0

/** @param {any} id @param {string} method @param {any} params */
async function handle(id, method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'fake', version: '9.9.9' },
        authMethods: [],
      }
    case 'session/new': {
      const sessionId = `fake-${process.pid}-${++sessionCounter}`
      const s = { mode: process.env.FAKE_DEFAULT_MODE ?? 'auto', model: 'small', thought: 'high', cancelled: false }
      sessions.set(sessionId, s)
      return { sessionId, configOptions: configOptions(s) }
    }
    case 'session/resume': {
      // 重新打开时权限模式回到默认值（和真实 agent 一样不保证保留）
      const s = { mode: process.env.FAKE_DEFAULT_MODE ?? 'auto', model: 'small', thought: 'high', cancelled: false }
      sessions.set(params.sessionId, s)
      return { configOptions: configOptions(s) }
    }
    case 'session/close':
      sessions.delete(params.sessionId)
      return {}
    case 'session/set_config_option': {
      const s = sessions.get(params.sessionId)
      if (!s) throw { code: -32002, message: 'Resource not found' }
      const key = params.configId === 'effort' ? 'thought' : params.configId
      s[/** @type {'mode' | 'model' | 'thought'} */ (key)] = params.value
      return { configOptions: configOptions(s) }
    }
    case 'session/prompt':
      return prompt(params.sessionId, params.prompt)
    default:
      throw { code: -32601, message: 'Method not found' }
  }
}

/** @param {string} sessionId @param {any[]} blocks */
async function prompt(sessionId, blocks) {
  const s = sessions.get(sessionId)
  if (!s) throw { code: -32002, message: `Session not found: ${sessionId}` }
  s.cancelled = false
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const images = blocks.filter((b) => b.type === 'image').length
  const usage = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100, cachedWriteTokens: 1, totalTokens: 116 }
  if (text.includes('CRASH')) process.exit(3)
  if (text.includes('TITLE')) update(sessionId, { sessionUpdate: 'session_info_update', title: '假的标题' })
  if (text.includes('STREAM')) {
    update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想。' } })
    for (const piece of ['第一段', '，第二段', '，**结束**。']) {
      await sleep(30)
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } })
    }
    update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 200000 })
    return { stopReason: 'end_turn', usage }
  }
  if (text.includes('SLOW')) {
    for (let i = 0; i < 60; i++) {
      if (s.cancelled) return { stopReason: 'cancelled' }
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } })
      await sleep(50)
    }
    return { stopReason: 'end_turn', usage }
  }
  if (text.includes('SHELL')) {
    const toolCallId = 'call_1'
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {}, _meta: { claudeCode: { toolName: 'Bash' } } })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, title: 'echo hi > a.txt', rawInput: { command: 'echo hi > a.txt' } })
    const options = [{ optionId: 'allow', name: 'Yes', kind: 'allow_once' }]
    if (STYLE !== 'antigravity') options.push({ optionId: 'always', name: 'Yes, always', kind: 'allow_always' })
    options.push({ optionId: 'reject', name: 'No', kind: 'reject_once' })
    const answer = await ask('session/request_permission', { sessionId, toolCall: { toolCallId, title: 'echo hi > a.txt', kind: 'execute', rawInput: { command: 'echo hi > a.txt' } }, options })
    const outcome = answer?.outcome
    if (outcome?.outcome === 'cancelled') return { stopReason: 'cancelled' }
    if (outcome?.optionId === 'reject') {
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'User refused permission to run tool' } }] })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，不运行。' } })
    } else {
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '```console\nhi\n```' } }] })
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `已运行（${outcome?.optionId}）。` } })
    }
    return { stopReason: 'end_turn', usage }
  }
  if (text.includes('ASK')) {
    const [single, custom] = STYLE === 'antigravity' ? ['q1', 'q1_other'] : ['question_0', 'question_0_custom']
    // Claude Code：问题在 message，title 是简短的标题；Antigravity：问题在 title，message 是固定的英文
    const [message, title] = STYLE === 'antigravity' ? ['The agent has a question.', '喜欢什么颜色？'] : ['喜欢什么颜色？', '颜色']
    const answer = await ask('elicitation/create', {
      sessionId, mode: 'form', message,
      requestedSchema: {
        type: 'object',
        properties: {
          [single]: { type: 'string', title, oneOf: [{ const: '1', title: '红色' }, { const: '2', title: '蓝色' }] },
          [custom]: { type: 'string', title: 'Other', description: 'Optional free-form answer' },
        },
      },
    })
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `回答：${JSON.stringify(answer)}` } })
    return { stopReason: 'end_turn', usage }
  }
  if (text.includes('PLAN')) {
    if (STYLE === 'antigravity') {
      const steps = [{ status: 'done', title: '第一步' }, { status: 'pending', title: '第二步' }]
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_steps', name: 'update_steps', kind: 'other', title: 'Run update_steps', status: 'in_progress', rawInput: { steps } })
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_steps', name: 'update_steps', status: 'completed', rawInput: { steps } })
    } else {
      update(sessionId, { sessionUpdate: 'plan', entries: [{ content: '第一步', status: 'completed', priority: 'high' }, { content: '第二步', status: 'in_progress', priority: 'medium' }] })
    }
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '计划好了。' } })
    return { stopReason: 'end_turn', usage }
  }
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `收到：${text}（图片 ${images} 张，模式 ${s.mode}，模型 ${s.model}，强度 ${s.thought}）` } })
  return { stopReason: 'end_turn', usage }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${line}\n`)
  const m = JSON.parse(line)
  if (m.method === undefined) {
    waiting.get(m.id)?.(m.result)
    waiting.delete(m.id)
    return
  }
  if (m.id === undefined) {
    if (m.method === 'session/cancel') {
      const s = sessions.get(m.params.sessionId)
      if (s) s.cancelled = true
      // 正在等的审批由客户端回 cancelled
    }
    return
  }
  handle(m.id, m.method, m.params).then(
    (result) => send({ jsonrpc: '2.0', id: m.id, result }),
    (error) => send({ jsonrpc: '2.0', id: m.id, error: { code: error.code ?? -32603, message: error.message ?? 'error' } }),
  )
})
