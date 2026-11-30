// @ts-check
/**
 * 生成 host 的安装包 kite-host-<版本>.tgz（docs/plans/host.md 第 10 节）。
 *
 *   npm run pack [-- --out <目录>]      默认输出到 host/dist/
 *
 * 安装：`npm install -g <安装包的完整路径>`，之后命令行里有 kite-host。
 * - 仓库内的 @kite/core 和它的依赖 ws 打包在里面（@kite/core 没有发布到 npm）；
 * - Claude Code 的 ACP 适配器是普通依赖，安装时从 npm 下载（带 Claude Code 二进制，体积大，不打进安装包）。
 * 检查包里的文件：不能有测试、开发脚本、密钥和证书；不通过时删除安装包并失败。
 * 输出：stdout 最后一行 JSON {file, version, sha256}；在 GitHub Actions 中还写入步骤输出 package。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkPackFiles, stagedManifest, BUNDLED } from './pack-lib.mjs'

const HOST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = resolve(HOST_DIR, '..')
const MODULE_DIRS = [join(HOST_DIR, 'node_modules'), join(ROOT, 'node_modules')]

/** @param {string} name */
function packageDir(name) {
  for (const dir of MODULE_DIRS) if (existsSync(join(dir, name, 'package.json'))) return join(dir, name)
  throw new Error(`node_modules 中没有 ${name}，先在仓库根目录运行 npm ci`)
}
/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** 打包的依赖及其依赖 @param {readonly string[]} direct */
function closure(direct) {
  const seen = new Set()
  const queue = [...direct]
  while (queue.length > 0) {
    const name = /** @type {string} */ (queue.shift())
    if (seen.has(name)) continue
    seen.add(name)
    queue.push(...Object.keys(readJson(join(packageDir(name), 'package.json')).dependencies ?? {}))
  }
  return [...seen].sort()
}

/** @param {string[]} npmArgs @param {string} cwd */
function npm(npmArgs, cwd) {
  const npmCli = process.env.npm_execpath
  if (npmCli && npmCli.endsWith('.js')) return execFileSync(process.execPath, [npmCli, ...npmArgs], { cwd, encoding: 'utf8' })
  return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd, encoding: 'utf8', shell: process.platform === 'win32' })
}

const { values: args } = parseArgs({ options: { out: { type: 'string' } } })
const outDir = resolve(args.out ?? join(HOST_DIR, 'dist'))
const manifest = readJson(join(HOST_DIR, 'package.json'))
/** @type {string[]} */
const files = manifest.files ?? []
const bundled = closure(BUNDLED)
const staging = mkdtempSync(join(tmpdir(), 'kite-host-pack-'))
try {
  for (const entry of files) {
    const from = join(HOST_DIR, entry)
    if (!existsSync(from)) throw new Error(`package.json 的 files 中的 ${entry} 不存在`)
    cpSync(from, join(staging, entry), { recursive: true })
  }
  for (const name of bundled) {
    const from = packageDir(name)
    const to = join(staging, 'node_modules', name)
    if (realpathSync(from).startsWith(`${ROOT}${sep}packages${sep}`)) {
      const pkg = readJson(join(from, 'package.json'))
      mkdirSync(to, { recursive: true })
      cpSync(join(from, 'package.json'), join(to, 'package.json'))
      for (const entry of pkg.files ?? []) cpSync(join(from, entry), join(to, entry), { recursive: true, dereference: true })
    } else {
      cpSync(from, to, { recursive: true, dereference: true })
    }
  }
  writeFileSync(join(staging, 'package.json'), `${JSON.stringify(stagedManifest(manifest), null, 2)}\n`)
  mkdirSync(outDir, { recursive: true })
  const [packed] = JSON.parse(npm(['pack', '--json', '--pack-destination', outDir], staging))
  const packedPath = join(outDir, packed.filename)
  const problems = checkPackFiles(packed.files.map((/** @type {{ path: string }} */ f) => f.path), { files, bundled })
  if (problems.length > 0) {
    rmSync(packedPath, { force: true })
    throw new Error(`安装包内容检查不通过：\n  ${problems.join('\n  ')}`)
  }
  const target = join(outDir, `kite-host-${manifest.version}.tgz`)
  if (packedPath !== target) renameSync(packedPath, target)
  const sha256 = createHash('sha256').update(readFileSync(target)).digest('hex')
  console.error(`[pack] ${target}（${packed.files.length} 个文件，打包的依赖：${bundled.join('、')}）`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `package=${target}\nsha256=${sha256}\n`)
  console.log(JSON.stringify({ file: target, version: manifest.version, sha256 }))
} finally {
  rmSync(staging, { recursive: true, force: true })
}
