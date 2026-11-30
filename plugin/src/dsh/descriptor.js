// @ts-check
/**
 * DSH 适配层对外观层的描述（src/backend.js 的 BackendDescriptor），以及配对页上 DSH 的那一行。
 * 这里的文字会显示给用户，改动时同步 protocol.md 和 App 的提示。
 */
import { DSH_BASELINE_VERSION } from './versions.js'

/** @typedef {{ version: string | null, compatible: boolean | null }} DshVersionStatus */

/** 插件里唯一的 agent 的 id（protocol.md 第 4 节「多个 agent」），会话摘要的 agent 也是它 */
export const DSH_AGENT_ID = 'dsh'

/** DSH 的能力表：protocol.md 能力表里的功能都有，思考强度没有（返回 501） */
export const DSH_CAPABILITIES = Object.freeze({
  workspaces: true, directories: true, fork: true, plan: true, usage: true, steer: true,
  models: true, permissionPresets: true, thinkingLevels: false, images: true,
})

/** 端口被占用时，除 VS Code 端口转发外另一个常见的占用者 */
export const DSH_CONFLICT_HINT = '另一个装了本插件的 DSH'

/** @type {import('@kite/core/backend.js').UnavailableText} */
export const DSH_UNAVAILABLE = Object.freeze({
  code: 'DSH_UNAVAILABLE',
  message: 'DSH 暂时不可用，请确认电脑上的 DeepSeek Harness 正在运行',
  streamMessage: 'DSH 暂时不可用，请稍后重连',
  closeReason: 'dsh unavailable',
})

/**
 * @param {() => DshVersionStatus} status 当前 DSH 的版本信息
 * @returns {import('@kite/core/backend.js').BackendDescriptor}
 */
export function dshDescriptor(status) {
  return {
    info: () => {
      const dsh = status()
      return {
        dsh: { baseline: DSH_BASELINE_VERSION, version: dsh.version, compatible: dsh.compatible },
        // 多个 agent（protocol.md 第 4 节）：插件只有 DSH 一个，功能全有，只是没有思考强度
        agents: [{ id: DSH_AGENT_ID, name: 'DeepSeek Harness', version: dsh.version, compatible: dsh.compatible, capabilities: DSH_CAPABILITIES }],
      }
    },
    unavailable: DSH_UNAVAILABLE,
  }
}

/**
 * 配对页「这台电脑」表格中 DSH 的一行。
 * @param {DshVersionStatus} dsh
 * @param {import('@kite/core/backend.js').BackendState} state 插件到 DSH 的连接状态
 * @returns {import('@kite/core/backend.js').BackendView}
 */
export function dshView(dsh, state) {
  const versionText = dsh.version === null
    ? '未知版本'
    : dsh.compatible ? dsh.version : `${dsh.version}（不在支持的版本范围内）`
  return { label: 'DeepSeek Harness', versionText, state }
}
