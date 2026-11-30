// @ts-check
/**
 * host 支持的 agent 版本（docs/plans/host.md 第 10 节「兼容性」）。按 ACP initialize 返回的 agentInfo.name 认出是哪个 agent：
 * 配置里的 id、名字由用户写，不能用来判断。
 *
 * - Claude Code 的适配器锁定在 host/package.json，这里的范围和它一致；
 * - agy 由用户自己升级：实测过的版本在范围内，升级到范围外时配对页和 /v1/info 标出「不在支持的范围内」，照样可以用。
 * 升级范围前先跑 `npm run smoke`。不认识的 agent（用户自己加的）：compatible 为 null。
 */

/** @type {Readonly<Record<string, { min: string, below: string, label: string }>>} */
export const SUPPORTED = Object.freeze({
  'Antigravity ACP Server': { min: '1.5.19', below: '1.6.0', label: 'agy' },
  '@agentclientprotocol/claude-agent-acp': { min: '0.113.0', below: '0.114.0', label: 'Claude Code 的 ACP 适配器' },
})

/** @param {string} version @returns {[number, number, number] | undefined} */
function parse(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

/** @param {[number, number, number]} a @param {[number, number, number]} b */
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return /** @type {number} */ (a[i]) - /** @type {number} */ (b[i])
  return 0
}

/**
 * @param {string | null} name agentInfo.name
 * @param {string | null} version agentInfo.version
 * @returns {boolean | null} 不认识的 agent 或读不到版本时为 null
 */
export function isCompatible(name, version) {
  const range = name === null ? undefined : SUPPORTED[name]
  const v = version === null ? undefined : parse(version)
  if (!range || !v) return null
  return compare(v, /** @type {[number, number, number]} */ (parse(range.min))) >= 0 && compare(v, /** @type {[number, number, number]} */ (parse(range.below))) < 0
}
