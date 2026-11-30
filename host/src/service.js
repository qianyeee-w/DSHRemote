// @ts-check
/**
 * 开机自启（docs/plans/host.md 第 10 节）：`kite-host service install | uninstall | status`。
 *
 * - Linux：systemd 用户服务 `~/.config/systemd/user/kite-host.service`，登录后启动，崩溃后 5 秒重启。
 *   想在没有登录时也运行，要用户自己执行 `loginctl enable-linger`（会影响整个账户，不替用户做）。
 * - Windows：在「启动」文件夹放一个 `kite-host.vbs`，登录后用隐藏窗口运行 host（不弹黑框，不需要管理员；
 *   计划任务的「登录时运行」在普通账户下常常没有权限创建）。
 * 两种方式都以 `--service` 运行：日志写进数据目录的 kite-host.log，进程号写进 kite-host.pid（Windows 上卸载时用它结束进程）。
 * 外部命令一律直接执行（execFile），不经过 shell。
 */
import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const UNIT_NAME = 'kite-host.service'
export const PID_FILE = 'kite-host.pid'
export const LOG_FILE = 'kite-host.log'

/**
 * @typedef {object} ServiceTarget 要自启的命令
 * @property {string} node node 的完整路径
 * @property {string} entry index.js 的完整路径
 * @property {string | undefined} home 用户用 KITE_HOST_HOME 指定的数据目录（没指定时 undefined）
 */

/** systemd 的参数要加双引号，里面的 \ " 转义，% 写成 %% @param {string} value */
const systemdQuote = (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`

/** @param {ServiceTarget} target */
export function systemdUnit(target) {
  return [
    '[Unit]',
    'Description=Kite host（让手机操控电脑上的 Claude Code、Antigravity）',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${systemdQuote(target.node)} ${systemdQuote(target.entry)} --service`,
    ...(target.home ? [`Environment=${systemdQuote(`KITE_HOST_HOME=${target.home}`)}`] : []),
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

/** VBScript 字符串里的 " 写成 "" @param {string} value */
const vbsQuote = (value) => `"${value.replace(/"/g, '""')}"`

/**
 * Windows「启动」文件夹里的脚本：用隐藏窗口（0）运行 host，不等它结束。
 * @param {ServiceTarget} target
 */
export function windowsLauncher(target) {
  const command = `${vbsQuote(target.node)} ${vbsQuote(target.entry)} --service`
  return [
    "' Kite host：登录后在后台运行（kite-host service uninstall 删除）",
    'Set shell = CreateObject("WScript.Shell")',
    ...(target.home ? [`shell.Environment("PROCESS")("KITE_HOST_HOME") = ${vbsQuote(target.home)}`] : []),
    `shell.Run ${vbsQuote(command)}, 0, False`,
    '',
  ].join('\r\n')
}

/** @param {NodeJS.ProcessEnv} env */
export function unitPath(env = process.env) {
  const config = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : join(homedir(), '.config')
  return join(config, 'systemd', 'user', UNIT_NAME)
}

/** @param {NodeJS.ProcessEnv} env */
export function startupScriptPath(env = process.env) {
  const appData = env.APPDATA && env.APPDATA !== '' ? env.APPDATA : join(homedir(), 'AppData', 'Roaming')
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'kite-host.vbs')
}

/**
 * @param {ServiceTarget} target
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options] dryRun：只写文件，不调用 systemctl、不启动（测试用）
 * @returns {Promise<string[]>} 给用户看的结果
 */
export async function installService(target, options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform === 'win32') {
    const path = startupScriptPath(env)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, windowsLauncher(target), 'utf8')
    if (!options.dryRun) spawn('wscript.exe', [path], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    return [`已在「启动」文件夹放好 ${path}，以后登录 Windows 时自动在后台运行。`, options.dryRun ? '' : '现在已经在后台启动。'].filter(Boolean)
  }
  if (platform !== 'linux') throw new Error('开机自启只支持 Linux 和 Windows')
  const path = unitPath(env)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, systemdUnit(target), 'utf8')
  if (!options.dryRun) {
    await run('systemctl', ['--user', 'daemon-reload'])
    await run('systemctl', ['--user', 'enable', '--now', UNIT_NAME])
  }
  return [
    `已安装 systemd 用户服务 ${path}，登录后自动运行，崩溃后自动重启。`,
    '查看日志：journalctl --user -u kite-host 或数据目录下的 kite-host.log。',
    '想在没有登录时也运行：loginctl enable-linger（会影响整个账户，需要时自己执行）。',
  ]
}

/**
 * @param {string} home 数据目录（Windows 上从这里读进程号，结束正在运行的 host）
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, dryRun?: boolean }} [options]
 */
export async function uninstallService(home, options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform === 'win32') {
    await rm(startupScriptPath(env), { force: true })
    const stopped = options.dryRun ? false : await stopByPidFile(home)
    return ['已从「启动」文件夹删除，以后登录时不再自动运行。', stopped ? '正在运行的 host 已结束。' : '']
      .filter(Boolean)
  }
  if (platform !== 'linux') throw new Error('开机自启只支持 Linux 和 Windows')
  if (!options.dryRun) await run('systemctl', ['--user', 'disable', '--now', UNIT_NAME]).catch(() => {})
  await rm(unitPath(env), { force: true })
  if (!options.dryRun) await run('systemctl', ['--user', 'daemon-reload']).catch(() => {})
  return ['已停止并删除 systemd 用户服务。']
}

/** @param {string} home */
async function stopByPidFile(home) {
  let pid
  try { pid = Number((await readFile(join(home, PID_FILE), 'utf8')).trim()) } catch { return false }
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid); return true } catch { return false }
}

/**
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string>}
 */
export async function serviceStatus(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform === 'win32') {
    const path = startupScriptPath(env)
    const installed = await readFile(path).then(() => true, () => false)
    return installed ? `已设置开机自启（${path}）` : '没有设置开机自启'
  }
  const active = await run('systemctl', ['--user', 'is-active', UNIT_NAME]).then((r) => r.stdout.trim(), (e) => String(e.stdout ?? '').trim() || 'unknown')
  const enabled = await run('systemctl', ['--user', 'is-enabled', UNIT_NAME]).then((r) => r.stdout.trim(), (e) => String(e.stdout ?? '').trim() || 'unknown')
  return `systemd 用户服务：${enabled === 'enabled' ? '已设置开机自启' : '没有设置开机自启'}，当前${active === 'active' ? '正在运行' : '没有运行'}`
}
