// @ts-check
/**
 * DSH 插件的状态目录：<DSH_HOME>/kite/。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from '@kite/core/storage.js'

/**
 * DSH 的数据目录：优先使用 DSH_HOME 环境变量，否则为 ~/.dsh。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  return fromEnv && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
}

/**
 * 打开插件的状态目录 <DSH_HOME>/kite/。
 * @param {{ dshHome?: string }} [options]
 */
export function openPluginStorage(options = {}) {
  return openStorage({ dir: join(options.dshHome ?? resolveDshHome(), 'kite'), restartHint: '重启 DSH' })
}
