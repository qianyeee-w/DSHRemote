// @ts-check
/**
 * ACP → Kite 的转换。输入照着两份调研里真实 agent 的消息写（docs/research/claude-code-acp.md、antigravity-acp.md）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  answerContent, approvalOf, configLists, mergeTool, planSteps, questionOf, safeModes, toolPart, turnResult, turnUsage, promptBlocks,
} from '../../src/acp/mapping.js'

test('配置项：按 category 找出模型、权限模式、思考强度；分组的选项摊平', () => {
  const lists = configLists([
    { id: 'model', category: 'model', type: 'select', currentValue: 'b', options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B', description: 'd' }] }] },
    { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'default', name: 'Manual' }, { value: 'bypassPermissions', name: 'Bypass' }] },
    { id: 'other', category: 'x', type: 'select', currentValue: 'y', options: [] },
  ])
  assert.deepEqual(lists.model, { configId: 'model', current: 'b', choices: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B', description: 'd' }] })
  assert.equal(lists.thought?.configId, 'effort')
  assert.equal(lists.mode?.current, 'auto')
  assert.deepEqual(configLists(undefined), {})
})

test('【反向】「全部放行」类的权限模式不给手机', () => {
  const modes = safeModes([{ value: 'default', name: 'Manual' }, { value: 'bypassPermissions', name: 'Bypass' }, { value: 'auto', name: 'Auto' }])
  assert.deepEqual(modes.map((m) => m.value), ['default', 'auto'])
})

test('工具：Claude Code 的命令，先空参数后补全；输出去掉代码围栏；完成和失败', () => {
  let tool = mergeTool(undefined, { toolCallId: 't1', title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {}, _meta: { claudeCode: { toolName: 'Bash' } } })
  tool = mergeTool(tool, { toolCallId: 't1', title: 'npm test', rawInput: { command: 'npm test' } })
  assert.deepEqual(toolPart(tool), { type: 'tool', callId: 't1', name: 'bash', summary: '运行命令：npm test', status: 'running', input: { command: 'npm test' } })
  tool = mergeTool(tool, { toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '```console\nok\n```' } }] })
  assert.equal(toolPart(tool).output, 'ok')
  assert.equal(toolPart(tool).status, 'done')
  assert.equal(toolPart(mergeTool(tool, { status: 'failed' })).status, 'error')
  assert.equal(toolPart({ ...mergeTool(tool, { status: 'failed' }), rejected: true }).status, 'rejected')
  assert.equal(toolPart(mergeTool(undefined, { toolCallId: 'x', kind: 'execute', status: 'in_progress' }), { turnEnded: true }).status, 'error')
})

test('工具：Antigravity 的读文件用 locations；不认识的工具显示名字；长输出截断，命令输出保留开头和末尾', () => {
  const read = mergeTool(undefined, { toolCallId: 'r', kind: 'read', name: 'view_file', title: 'Read', locations: [{ path: '/a/b.js' }] })
  assert.equal(toolPart(read).summary, '读取：/a/b.js')
  assert.equal(toolPart(read).name, 'read')
  const other = mergeTool(undefined, { toolCallId: 'o', kind: 'other', name: 'Browser_Open' })
  assert.equal(toolPart(other).name, 'browser_open')
  assert.equal(toolPart(other).summary, 'Browser_Open')
  const long = 'x\n'.repeat(10_000)
  const bash = toolPart(mergeTool(undefined, { toolCallId: 'b', kind: 'execute', title: 'yes', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: long } }] }))
  assert.equal(bash.truncated, true)
  assert.ok(bash.omitted && bash.omitted.chars > 0)
  const big = toolPart(mergeTool(undefined, { toolCallId: 'g', kind: 'search', title: 'x', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: long } }] }))
  assert.equal(big.truncated, true)
  assert.ok(big.output?.endsWith('…'))
})

test('审批：选项按 kind 映射成 choices，回答时找回 optionId', () => {
  const params = {
    toolCall: { toolCallId: 't1', title: 'rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' } },
    options: [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'ya', kind: 'allow_always' }, { optionId: 'n', kind: 'reject_once' }, { optionId: 'na', kind: 'reject_always' }],
  }
  const mapped = approvalOf(params, undefined)
  assert.ok(mapped)
  assert.deepEqual(mapped.approval.choices, ['allow', 'allow-always', 'reject'])
  assert.equal(mapped.approval.summary, '运行命令：rm -rf build')
  assert.deepEqual(mapped.optionIds, { allow: 'y', 'allow-always': 'ya', reject: 'n' })
})

test('【反向】审批：没有 allow_always 时不出现 allow-always；缺少允许或拒绝时无法表达', () => {
  const agy = approvalOf({ toolCall: { toolCallId: 't', kind: 'execute' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] }, undefined)
  assert.deepEqual(agy?.approval.choices, ['allow', 'reject'])
  assert.equal(approvalOf({ options: [{ optionId: 'a', kind: 'allow_always' }, { optionId: 'n', kind: 'reject_once' }] }, undefined), undefined)
  assert.equal(approvalOf({ options: [] }, undefined), undefined)
})

/** 两种 agent 的提问表单，照着实测记录（Claude Code 的 elicitation.js、Antigravity 的探测记录） */
const claudeForm = {
  mode: 'form',
  message: '你喜欢红色还是蓝色？',
  requestedSchema: {
    type: 'object',
    properties: {
      question_0: { type: 'string', title: '颜色', oneOf: [{ const: '红色', title: '红色', description: '选择红色' }, { const: '蓝色', title: '蓝色' }] },
      question_0_custom: { type: 'string', title: 'Other', description: 'Type your own answer, or add a note to the option you chose above (optional).' },
    },
  },
}
const agyForm = {
  mode: 'form',
  message: 'The agent has a question.',
  requestedSchema: {
    type: 'object',
    properties: {
      q1: { type: 'string', title: '你喜欢红色还是蓝色？', oneOf: [{ const: '1', title: '红色' }, { const: '2', title: '蓝色' }] },
      q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 你喜欢红色还是蓝色？' },
    },
  },
}

test('提问：Claude Code 的表单（title 是标题，问题在 message）；自由填写的字段归到对应的题', () => {
  const mapped = questionOf(claudeForm)
  assert.ok(mapped)
  assert.deepEqual(mapped.question.questions, [{ id: 'q1', question: '你喜欢红色还是蓝色？', header: '颜色', options: [{ label: '红色', description: '选择红色' }, { label: '蓝色' }], multiSelect: false }])
  assert.deepEqual(answerContent(mapped.fields, { answers: [{ id: 'q1', selected: ['蓝色'] }] }), { content: { question_0: '蓝色' } })
  assert.deepEqual(answerContent(mapped.fields, { answers: [{ id: 'q1', selected: ['红色'], custom: '深一点' }] }), { content: { question_0: '红色', question_0_custom: '深一点' } })
})

test('提问：Antigravity 的表单（questionInTitle：问题在 title，message 是固定的英文）', () => {
  const mapped = questionOf(agyForm, { questionInTitle: true })
  assert.ok(mapped)
  assert.deepEqual(mapped.question.questions, [{ id: 'q1', question: '你喜欢红色还是蓝色？', header: '', options: [{ label: '红色' }, { label: '蓝色' }], multiSelect: false }])
  assert.deepEqual(answerContent(mapped.fields, { answers: [{ id: 'q1', selected: ['蓝色'] }] }), { content: { q1: '2' } })
  assert.deepEqual(answerContent(mapped.fields, { answers: [{ id: 'q1', custom: '绿色' }] }), { content: { q1_other: '绿色' } })
  // 不写 questionInTitle 时问题文字不丢：按约定 title 当标题，message 当问题
  const plain = questionOf(agyForm)
  assert.equal(plain?.question.questions[0]?.header, '你喜欢红色还是蓝色？')
})

test('提问：多题时问题在每个字段的 description 里', () => {
  const mapped = questionOf({
    message: 'Please answer the following questions.',
    requestedSchema: {
      properties: {
        question_0: { type: 'string', title: '颜色', description: '喜欢什么颜色？', oneOf: [{ const: '红', title: '红' }] },
        question_1: { type: 'string', title: '大小', description: '要多大？', oneOf: [{ const: '大', title: '大' }] },
      },
    },
  })
  assert.deepEqual(mapped?.question.questions.map((q) => [q.question, q.header]), [['喜欢什么颜色？', '颜色'], ['要多大？', '大小']])
})

test('提问：多选题；只能填写的题', () => {
  const mapped = questionOf({
    requestedSchema: {
      properties: {
        langs: { type: 'array', title: '用哪些语言？', items: { anyOf: [{ const: 'js', title: 'JS' }, { const: 'go', title: 'Go' }] } },
        note: { type: 'string', title: '还有什么要说的？' },
      },
    },
  })
  assert.ok(mapped)
  assert.equal(mapped.question.questions[0]?.multiSelect, true)
  assert.deepEqual(mapped.question.questions[1]?.options, [])
  assert.deepEqual(answerContent(mapped.fields, { answers: [{ id: 'q1', selected: ['JS', 'Go'] }, { id: 'q2', custom: '无' }] }), { content: { langs: ['js', 'go'], note: '无' } })
})

test('【反向】提问：表单里有手机答不了的字段时无法表达；回答不合规时报错', () => {
  assert.equal(questionOf({ requestedSchema: { properties: { n: { type: 'number' } } } }), undefined)
  assert.equal(questionOf({ requestedSchema: { properties: { b: { type: 'boolean' } } } }), undefined)
  assert.equal(questionOf({ mode: 'url', requestedSchema: { properties: {} } }), undefined)
  const mapped = questionOf(agyForm, { questionInTitle: true })
  assert.ok(mapped)
  for (const body of [
    {}, { answers: [] }, { answers: [{ id: 'q9', selected: ['红色'] }] }, { answers: [{ id: 'q1', selected: ['绿色'] }] },
    { answers: [{ id: 'q1', selected: ['红色', '蓝色'] }] }, { answers: [{ id: 'q1' }] }, { answers: [{ id: 'q1', custom: 'x'.repeat(4001) }] },
    { answers: [{ id: 'q1', selected: ['红色'] }, { id: 'q1', selected: ['蓝色'] }] },
  ]) {
    assert.ok('error' in answerContent(mapped.fields, body), JSON.stringify(body))
  }
})

test('计划：ACP 的 entries 和 update_steps 的 steps 都转成 steps', () => {
  assert.deepEqual(planSteps([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }]), [{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }])
  assert.deepEqual(planSteps([{ title: 'a', status: 'done' }, { title: 'b', status: 'pending' }]), [{ text: 'a', status: 'completed' }, { text: 'b', status: 'pending' }])
  assert.equal(planSteps('x'), null)
})

test('轮次结果和用量', () => {
  assert.deepEqual(turnResult('end_turn', false), { result: 'completed' })
  assert.deepEqual(turnResult('cancelled', true), { result: 'stopped', stoppedBy: 'user' })
  assert.deepEqual(turnResult('refusal', false).result, 'failed')
  assert.deepEqual(turnResult('something-new', false), { result: 'other' })
  assert.deepEqual(turnUsage({ inputTokens: 2, outputTokens: 121, cachedReadTokens: 10994, cachedWriteTokens: 10690, totalTokens: 21807 }),
    { totalTokens: 21807, uncachedInputTokens: 2, outputTokens: 121, cacheReadTokens: 10994, cacheWriteTokens: 10690 })
  assert.equal(turnUsage({ outputTokens: 1 }), undefined)
})

test('发给 agent 的内容：图片在前、文字在后，只有图片时不放文字块', () => {
  assert.deepEqual(promptBlocks('hi', [{ mediaType: 'image/png', data: 'AA==' }]), [{ type: 'image', mimeType: 'image/png', data: 'AA==' }, { type: 'text', text: 'hi' }])
  assert.deepEqual(promptBlocks('', [{ mediaType: 'image/png', data: 'AA==' }]), [{ type: 'image', mimeType: 'image/png', data: 'AA==' }])
})
