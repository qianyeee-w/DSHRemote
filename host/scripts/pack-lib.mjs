// @ts-check
/**
 * host 安装包的纯函数：安装包里的 package.json、内容检查（和插件的 plugin/scripts/pack-lib.mjs 同样的规则）。
 */

/** 打进安装包的依赖（其余依赖安装时从 npm 下载） */
export const BUNDLED = Object.freeze(['@kite/core', 'ws'])

/** 安装包里必须有的文件 */
export const REQUIRED_FILES = ['package.json', 'index.js', 'LICENSE', 'src/host.js']

/** 无论放在哪里都不能进安装包的文件：私钥、证书、签名密钥、环境变量文件 */
const SECRET_FILE = /(^|\/)(\.env(\..*)?|[^/]*\.(pem|key|p12|pfx|jks|keystore))$/i

/**
 * 安装包里的 package.json：包名改成 kite-host（@kite/host 只在仓库里用），去掉开发依赖和脚本，
 * 打包的依赖声明为 bundleDependencies。
 * @param {Record<string, unknown>} manifest
 */
export function stagedManifest(manifest) {
  const { devDependencies: _dev, scripts: _scripts, name: _name, ...rest } = manifest
  return { name: 'kite-host', ...rest, bundleDependencies: [...BUNDLED].sort() }
}

/**
 * @param {string[]} paths npm pack --json 的 files[].path
 * @param {{ files: string[], bundled: string[] }} manifest
 * @returns {string[]} 问题列表，空数组表示通过
 */
export function checkPackFiles(paths, manifest) {
  const problems = []
  const allowedRoots = new Set(['package.json', 'README.md', ...manifest.files])
  for (const raw of paths) {
    const path = raw.replace(/\\/g, '/')
    const top = path.split('/')[0] ?? ''
    if (SECRET_FILE.test(path)) problems.push(`不能包含密钥或证书文件：${path}`)
    else if (top === 'test' || top === 'scripts') problems.push(`不能包含测试和开发脚本：${path}`)
    else if (top === 'node_modules') {
      const segments = path.split('/')
      const name = segments[1]?.startsWith('@') ? `${segments[1]}/${segments[2]}` : segments[1]
      if (!name || !manifest.bundled.includes(name)) problems.push(`不能包含没有声明打包的依赖：${path}`)
      else if (name.startsWith('@kite/') && /^(test|scripts|node_modules)$/.test(segments[3] ?? '')) problems.push(`仓库内的包不能带测试、脚本和依赖目录：${path}`)
    } else if (!allowedRoots.has(path) && !allowedRoots.has(top)) problems.push(`不在 package.json 的 files 中：${path}`)
  }
  const normalized = new Set(paths.map((p) => p.replace(/\\/g, '/')))
  for (const file of REQUIRED_FILES) if (!normalized.has(file)) problems.push(`缺少必需的文件：${file}`)
  for (const name of manifest.bundled) if (!normalized.has(`node_modules/${name}/package.json`)) problems.push(`缺少打包的依赖：${name}`)
  return problems
}
