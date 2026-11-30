// @ts-check
/**
 * 安装包检查（CI，Linux 和 Windows）：把 npm run pack 打出的安装包 `npm install -g` 到临时目录，
 * 用默认配置启动 kite-host（会生成配置文件、解析自带的 Claude Code 适配器的路径），按指纹固定连 /v1/info，然后退出。
 * agent 按需启动，这里不需要真实的 agent 和登录。
 *
 *   node test/package/package-check.mjs <安装包的路径>
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pinnedRequest } from '../../../packages/core/test/helpers/pinned-client.js'

const pkg = process.argv[2]
if (!pkg || !existsSync(pkg)) {
  console.error('用法：node test/package/package-check.mjs <kite-host-版本.tgz>')
  process.exit(2)
}
const prefix = mkdtempSync(join(tmpdir(), 'kite-host-prefix-'))
const home = mkdtempSync(join(tmpdir(), 'kite-host-home-'))
const windows = process.platform === 'win32'
/** @type {import('node:child_process').ChildProcess | undefined} */
let child
try {
  const npmCli = process.env.npm_execpath
  const npmArgs = ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', pkg]
  if (npmCli && npmCli.endsWith('.js')) execFileSync(process.execPath, [npmCli, ...npmArgs], { stdio: 'inherit' })
  else execFileSync(windows ? 'npm.cmd' : 'npm', npmArgs, { stdio: 'inherit', shell: windows })
  // 全局安装的位置：Windows 是 <prefix>/node_modules，其他是 <prefix>/lib/node_modules
  const installed = [join(prefix, 'node_modules', 'kite-host'), join(prefix, 'lib', 'node_modules', 'kite-host')].find((d) => existsSync(join(d, 'index.js')))
  if (!installed) throw new Error('安装后找不到 kite-host')
  const binary = windows ? join(prefix, 'kite-host.cmd') : join(prefix, 'bin', 'kite-host')
  if (!existsSync(binary)) throw new Error(`没有生成命令 ${binary}`)
  const entry = join(installed, 'index.js')
  const version = execFileSync(process.execPath, [entry, '--version'], { encoding: 'utf8' }).trim()
  console.log(`✓ kite-host --version：${version}`)

  const env = { ...process.env, KITE_HOST_HOME: home }
  child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (d) => { stderr += String(d) })
  const started = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时：\n${stderr}`)), 30_000)
    const poll = setInterval(() => {
      const m = /局域网 HTTPS：[^:]+:(\d+)，证书指纹：([A-Za-z0-9_-]{43})/.exec(stderr)
      if (m) { clearTimeout(timer); clearInterval(poll); resolve({ port: Number(m[1]), fingerprint: m[2] }) }
    }, 100)
    child?.once('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`kite-host 退出了（${code}）：\n${stderr}`)) })
  })
  const { port, fingerprint } = /** @type {{ port: number, fingerprint: string }} */ (started)
  console.log(`✓ 启动：端口 ${port}`)
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  if (config.agents[0].command !== 'builtin:claude-agent-acp') throw new Error('默认配置不对')
  const info = await pinnedRequest({ host: '127.0.0.1', port, fingerprint, path: '/v1/info' })
  const body = info.json()
  if (info.status !== 200 || !Array.isArray(body.agents) || body.agents.map((/** @type {any} */ a) => a.id).join() !== 'claude-code,antigravity') {
    throw new Error(`/v1/info 不对：${info.status} ${info.body}`)
  }
  console.log(`✓ /v1/info：${body.agents.map((/** @type {any} */ a) => a.name).join('、')}`)
  console.log('安装包检查通过')
} finally {
  child?.kill()
  await new Promise((r) => setTimeout(r, 500))
  rmSync(prefix, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
}
