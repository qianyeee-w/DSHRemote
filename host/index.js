#!/usr/bin/env node
// @ts-check
/**
 * kite-host 的命令行入口：读数据目录（src/paths.js）里的配置，启动服务，收到 SIGINT / SIGTERM 时关闭。
 * 启动失败（配置错误、端口被占用）时打印原因，以退出码 1 结束。
 */
import { hostHome } from './src/paths.js'
import { startHost } from './src/host.js'

/** @param {'info' | 'warn' | 'error'} level @param {string} message */
function log(level, message) {
  process.stderr.write(`${new Date().toISOString()} [kite-host] ${level === 'info' ? '' : `${level}: `}${message}\n`)
}

try {
  const host = await startHost({ home: hostHome(), log })
  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    log('info', '正在退出…')
    host.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
} catch (error) {
  log('error', error instanceof Error ? error.message : String(error))
  process.exit(1)
}
