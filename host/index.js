#!/usr/bin/env node
// @ts-check
/**
 * kite-host 的命令行入口。
 *
 *   kite-host                     前台运行，日志输出到终端
 *   kite-host --service           后台运行（开机自启用）：日志写进数据目录的 kite-host.log，进程号写进 kite-host.pid
 *   kite-host service install     设置开机自启（Linux：systemd 用户服务；Windows：「启动」文件夹）
 *   kite-host service uninstall   取消开机自启，并停止后台运行的 host
 *   kite-host service status      查看开机自启的状态
 *   kite-host config              显示数据目录和配置文件的位置
 *   kite-host --version
 *
 * 启动失败（配置错误、端口被占用）时打印原因，以退出码 1 结束。
 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostHome } from './src/paths.js'
import { startHost, HOST_VERSION } from './src/host.js'
import { CONFIG_FILE } from './src/config.js'
import { fileLogger } from './src/log-file.js'
import { installService, uninstallService, serviceStatus, LOG_FILE, PID_FILE } from './src/service.js'

const args = process.argv.slice(2)
const home = hostHome()

/** @param {string} text */
const out = (text) => process.stdout.write(`${text}\n`)

async function main() {
  const [command, sub] = args
  if (command === '--version' || command === '-v') { out(HOST_VERSION); return }
  if (command === 'config') {
    out(`数据目录：${home}`)
    out(`配置文件：${join(home, CONFIG_FILE)}（第一次启动时生成，改完重启 host）`)
    return
  }
  if (command === 'service') {
    const target = { node: process.execPath, entry: fileURLToPath(import.meta.url), home: process.env.KITE_HOST_HOME || undefined }
    if (sub === 'install') {
      for (const line of await installService(target)) out(line)
      out(`配对页：http://127.0.0.1:<adminPort>/（默认 3193，见 ${join(home, CONFIG_FILE)}）`)
    }
    else if (sub === 'uninstall') for (const line of await uninstallService(home)) out(line)
    else if (sub === 'status') out(await serviceStatus())
    else { out('用法：kite-host service install | uninstall | status'); process.exitCode = 2 }
    return
  }
  if (command !== undefined && command !== '--service') {
    out('用法：kite-host [--service] | service install|uninstall|status | config | --version')
    process.exitCode = 2
    return
  }
  await run(command === '--service')
}

/** @param {boolean} background */
async function run(background) {
  if (background) mkdirSync(home, { recursive: true, mode: 0o700 })
  const toFile = background ? fileLogger(join(home, LOG_FILE)) : undefined
  /** @param {'info' | 'warn' | 'error'} level @param {string} message */
  const log = (level, message) => {
    const line = `${new Date().toISOString()} [kite-host] ${level === 'info' ? '' : `${level}: `}${message}`
    if (toFile) toFile(line)
    else process.stderr.write(`${line}\n`)
  }
  const pidFile = join(home, PID_FILE)
  let host
  try {
    host = await startHost({ home, log, openBrowser: !background })
  } catch (error) {
    log('error', error instanceof Error ? error.message : String(error))
    if (toFile) process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
  if (background) writeFileSync(pidFile, `${process.pid}\n`)
  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    log('info', '正在退出…')
    host.close().finally(() => {
      if (background) rmSync(pidFile, { force: true })
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
