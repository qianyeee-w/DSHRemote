// @ts-check
/**
 * DSH 适配层给外观层的描述。这些文字和字段以前直接写在路由、实时流和配对页里，
 * 抽出 core 时逐字搬了过来；这里固定住，防止改动影响 App 和用户看到的内容。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DSH_CONFLICT_HINT, DSH_UNAVAILABLE, dshDescriptor, dshView } from '../../src/dsh/descriptor.js'
import { DSH_BASELINE_VERSION } from '../../src/dsh/versions.js'
import { listenError } from '@kite/core/listen-error.js'

test('/v1/info 中 DSH 的字段：基线、当前版本、是否兼容', () => {
  let status = { version: /** @type {string | null} */ (null), compatible: /** @type {boolean | null} */ (null) }
  const descriptor = dshDescriptor(() => status)
  assert.deepEqual(descriptor.info().dsh, { baseline: DSH_BASELINE_VERSION, version: null, compatible: null })
  // 每次读取当前状态
  status = { version: '0.2.2-rc.1', compatible: true }
  assert.deepEqual(descriptor.info().dsh, { baseline: DSH_BASELINE_VERSION, version: '0.2.2-rc.1', compatible: true })
  // 多个 agent：只有 dsh，版本同上，思考强度没有
  const [agent, ...rest] = /** @type {any[]} */ (descriptor.info().agents)
  assert.equal(rest.length, 0)
  assert.deepEqual({ ...agent, capabilities: undefined }, { id: 'dsh', name: 'DeepSeek Harness', version: '0.2.2-rc.1', compatible: true, capabilities: undefined })
  assert.equal(agent.capabilities.thinkingLevels, false)
  assert.equal(agent.capabilities.steer, true)
  assert.deepEqual(Object.keys(descriptor.info().dsh ?? {}), ['baseline', 'version', 'compatible'])
})

test('DSH 不可用时的错误码和文字（protocol.md 第 7 节，App 按 DSH_UNAVAILABLE 处理）', () => {
  assert.deepEqual({ ...DSH_UNAVAILABLE }, {
    code: 'DSH_UNAVAILABLE',
    message: 'DSH 暂时不可用，请确认电脑上的 DeepSeek Harness 正在运行',
    streamMessage: 'DSH 暂时不可用，请稍后重连',
    closeReason: 'dsh unavailable',
  })
  assert.equal(dshDescriptor(() => ({ version: null, compatible: null })).unavailable, DSH_UNAVAILABLE)
})

test('配对页上 DSH 的一行：未知版本、不兼容、正常', () => {
  assert.deepEqual(dshView({ version: null, compatible: null }, 'connecting'), { label: 'DeepSeek Harness', versionText: '未知版本', state: 'connecting' })
  assert.deepEqual(dshView({ version: '0.3.0', compatible: false }, 'ready'), { label: 'DeepSeek Harness', versionText: '0.3.0（不在支持的版本范围内）', state: 'ready' })
  assert.deepEqual(dshView({ version: '0.2.2-rc.1', compatible: true }, 'unavailable'), { label: 'DeepSeek Harness', versionText: '0.2.2-rc.1', state: 'unavailable' })
})

test('端口被占用时提示另一个装了本插件的 DSH（和改动前的文字一致）', () => {
  const error = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })
  assert.equal(
    listenError('lan', 3190, error, { conflictHint: DSH_CONFLICT_HINT }).message,
    '局域网端口 3190 已被其他程序占用，插件没能启动。请关闭占用它的程序（常见的是 VS Code 的端口转发，或者另一个装了本插件的 DSH），或在插件配置中修改 lanPort',
  )
})
