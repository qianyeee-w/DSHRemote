// @ts-check
/**
 * 后台运行（--service）时的日志文件：数据目录的 kite-host.log，超过 MAX_BYTES 时改名为 kite-host.log.1（只留一份旧的）。
 * 日志里不写 token、配对码、agent 的输出（调用方保证）。写失败时忽略，不影响 host 运行。
 */
import { appendFileSync, renameSync, statSync } from 'node:fs'

const MAX_BYTES = 5 * 1024 * 1024

/** @param {string} path @returns {(line: string) => void} */
export function fileLogger(path) {
  let size = 0
  try { size = statSync(path).size } catch { size = 0 }
  return (line) => {
    try {
      if (size > MAX_BYTES) {
        renameSync(path, `${path}.1`)
        size = 0
      }
      const text = `${line}\n`
      appendFileSync(path, text, { mode: 0o600 })
      size += Buffer.byteLength(text)
    } catch {
      // 磁盘满、文件被占用：放弃这一行
    }
  }
}
