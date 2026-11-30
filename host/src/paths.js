// @ts-check
/**
 * host 的数据目录：配置、TLS 身份、已配对设备、中继配置、会话记录都在这里。
 * - 环境变量 KITE_HOST_HOME 优先（测试和多开用）；
 * - Windows：%LOCALAPPDATA%\kite-host；
 * - 其他：$XDG_DATA_HOME/kite-host，默认 ~/.local/share/kite-host。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** @param {NodeJS.ProcessEnv} [env] @param {NodeJS.Platform} [platform] */
export function hostHome(env = process.env, platform = process.platform) {
  const explicit = env.KITE_HOST_HOME
  if (explicit && explicit.trim() !== '') return explicit
  if (platform === 'win32') return join(env.LOCALAPPDATA && env.LOCALAPPDATA !== '' ? env.LOCALAPPDATA : join(homedir(), 'AppData', 'Local'), 'kite-host')
  const xdg = env.XDG_DATA_HOME
  return join(xdg && xdg !== '' ? xdg : join(homedir(), '.local', 'share'), 'kite-host')
}
