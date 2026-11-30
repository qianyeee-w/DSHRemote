// @ts-check
/**
 * host 的配置文件 `<数据目录>/config.json`（docs/plans/host.md 第 3 节）。
 *
 * - 第一次启动时生成默认内容；之后由用户手动编辑。配对页上不提供编辑：网页不能改要启动的命令。
 * - 非法值、未知的键直接报错，host 不启动（不静默回退，和 DSH 插件一样）。
 * - env 是用户自己写的，只传给对应的 agent 进程，不打日志。
 */
import { isIP } from 'node:net'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { AGENT_ID } from '@kite/core/server/routes.js'

export const CONFIG_FILE = 'config.json'

/**
 * @typedef {object} HostConfig
 * @property {number} lanPort
 * @property {string} lanBind
 * @property {number} adminPort
 * @property {boolean} openAdminOnFirstRun
 * @property {number} maxActiveSessions 同时运行的任务上限
 * @property {number} idleMinutes 会话空闲多久后从 agent 进程里释放
 * @property {import('./acp/agent.js').AgentConfig[]} agents
 */

export class ConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(`kite-host 配置错误：${message}`)
    this.name = 'ConfigError'
  }
}

/**
 * Claude Code 的 ACP 适配器装在 host 的依赖里（锁定版本，docs/plans/host.md 第 7 节）。
 * 用 node 直接启动它的脚本，不经过 npm 的 .cmd 包装（Windows 上不能直接 spawn）。
 */
export function bundledClaudeAdapter() {
  const require = createRequire(import.meta.url)
  const pkg = require.resolve('@agentclientprotocol/claude-agent-acp/package.json')
  return join(dirname(pkg), 'dist', 'index.js')
}

/**
 * command 写这个值时，用运行 host 的 node 启动 host 自带的 Claude Code 适配器（路径在运行时解析，
 * 换了 node 或挪了 host 的目录不用改配置）。
 */
export const BUILTIN_CLAUDE = 'builtin:claude-agent-acp'

/** 第一次启动时写进 config.json 的内容 */
export function defaultConfig() {
  return {
    lanPort: 3192,
    lanBind: '0.0.0.0',
    adminPort: 3193,
    openAdminOnFirstRun: true,
    maxActiveSessions: 4,
    idleMinutes: 15,
    agents: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        command: BUILTIN_CLAUDE,
        args: [],
        // 显示思考过程的摘要（默认只有空的思考块），docs/research/claude-code-acp.md 第 2 节
        env: { CLAUDE_CODE_THINKING_DISPLAY: 'summarized', CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
      },
      {
        id: 'antigravity',
        name: 'Antigravity',
        command: 'agy',
        args: ['acp'],
        env: {},
        planTool: { name: 'update_steps', stepsField: 'steps' },
        questionInTitle: true,
      },
    ],
  }
}

const TOP_KEYS = new Set(['lanPort', 'lanBind', 'adminPort', 'openAdminOnFirstRun', 'maxActiveSessions', 'idleMinutes', 'agents'])
const AGENT_KEYS = new Set(['id', 'name', 'command', 'args', 'env', 'planTool', 'questionInTitle'])
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** @param {unknown} value @param {string} key @param {number} min @param {number} max */
function int(value, key, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${key} 必须是 ${min} 到 ${max} 之间的整数`)
  }
  return value
}

/** @param {unknown} value @param {string} key @param {number} max */
function text(value, key, max) {
  // 这里有意匹配控制字符，以拒绝包含它们的值。
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value === '' || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new ConfigError(`${key} 必须是不含控制字符的字符串，最多 ${max} 个字符`)
  }
  return value
}

/**
 * @param {unknown} raw
 * @returns {HostConfig}
 */
export function parseConfig(raw) {
  if (!isObject(raw)) throw new ConfigError('顶层必须是一个对象')
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) throw new ConfigError(`未知的配置项 ${JSON.stringify(key)}`)
  const d = defaultConfig()
  const merged = { ...d, ...raw }
  if (typeof merged.lanBind !== 'string' || isIP(merged.lanBind) === 0) throw new ConfigError('lanBind 必须是 IP 地址')
  if (typeof merged.openAdminOnFirstRun !== 'boolean') throw new ConfigError('openAdminOnFirstRun 必须是 true 或 false')
  // 0 表示由系统分配（测试用）
  const lanPort = int(merged.lanPort, 'lanPort', 0, 65535)
  const adminPort = int(merged.adminPort, 'adminPort', 0, 65535)
  if (lanPort !== 0 && lanPort === adminPort) throw new ConfigError('lanPort 和 adminPort 不能相同')
  if (!Array.isArray(merged.agents) || merged.agents.length === 0 || merged.agents.length > 8) throw new ConfigError('agents 必须是 1 到 8 项的数组')
  const ids = new Set()
  const agents = merged.agents.map((/** @type {unknown} */ a, /** @type {number} */ i) => {
    const at = `agents[${i}]`
    if (!isObject(a)) throw new ConfigError(`${at} 必须是对象`)
    for (const key of Object.keys(a)) if (!AGENT_KEYS.has(key)) throw new ConfigError(`${at} 有未知的配置项 ${JSON.stringify(key)}`)
    const id = text(a.id, `${at}.id`, 32)
    if (!AGENT_ID.test(id)) throw new ConfigError(`${at}.id 只能是小写字母开头的 [a-z0-9-]`)
    if (id === 'dsh') throw new ConfigError(`${at}.id 不能是 dsh（留给 DSH 插件）`)
    if (ids.has(id)) throw new ConfigError(`${at}.id 重复`)
    ids.add(id)
    const args = a.args ?? []
    if (!Array.isArray(args) || args.length > 64) throw new ConfigError(`${at}.args 必须是数组`)
    const env = a.env ?? {}
    if (!isObject(env)) throw new ConfigError(`${at}.env 必须是对象`)
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k) || typeof v !== 'string' || v.length > 4096) throw new ConfigError(`${at}.env 的每一项必须是「变量名: 字符串」`)
    }
    /** @type {import('./acp/agent.js').AgentConfig} */
    const agent = {
      id,
      name: text(a.name, `${at}.name`, 64),
      command: text(a.command, `${at}.command`, 4096),
      args: args.map((/** @type {unknown} */ x, /** @type {number} */ j) => text(x, `${at}.args[${j}]`, 4096)),
      env: /** @type {Record<string, string>} */ ({ ...env }),
    }
    if (a.questionInTitle !== undefined) {
      if (typeof a.questionInTitle !== 'boolean') throw new ConfigError(`${at}.questionInTitle 必须是 true 或 false`)
      agent.questionInTitle = a.questionInTitle
    }
    if (agent.command === BUILTIN_CLAUDE) {
      agent.command = process.execPath
      agent.args = [bundledClaudeAdapter(), ...agent.args]
    }
    if (a.planTool !== undefined) {
      const p = a.planTool
      if (!isObject(p)) throw new ConfigError(`${at}.planTool 必须是对象`)
      agent.planTool = { name: text(p.name, `${at}.planTool.name`, 128), stepsField: text(p.stepsField, `${at}.planTool.stepsField`, 128) }
    }
    return agent
  })
  return {
    lanPort,
    lanBind: merged.lanBind,
    adminPort,
    openAdminOnFirstRun: merged.openAdminOnFirstRun,
    maxActiveSessions: int(merged.maxActiveSessions, 'maxActiveSessions', 1, 32),
    idleMinutes: int(merged.idleMinutes, 'idleMinutes', 1, 24 * 60),
    agents,
  }
}
