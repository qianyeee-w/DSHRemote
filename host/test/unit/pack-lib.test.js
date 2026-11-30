// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkPackFiles, stagedManifest } from '../../scripts/pack-lib.mjs'

const ok = ['package.json', 'index.js', 'LICENSE', 'src/host.js', 'src/acp/agent.js', 'node_modules/@kite/core/package.json', 'node_modules/@kite/core/src/backend.js', 'node_modules/ws/package.json']
const manifest = { files: ['index.js', 'src', 'LICENSE'], bundled: ['@kite/core', 'ws'] }

test('安装包的 package.json：包名 kite-host，去掉开发依赖和脚本，core 和 ws 打包', () => {
  const staged = stagedManifest({ name: '@kite/host', version: '0.1.0', scripts: { test: 'x' }, devDependencies: { eslint: '1' }, dependencies: { a: '1' } })
  assert.deepEqual(staged, { name: 'kite-host', version: '0.1.0', dependencies: { a: '1' }, bundleDependencies: ['@kite/core', 'ws'] })
  assert.deepEqual(checkPackFiles(ok, manifest), [])
})

test('【反向】安装包里不能有测试、脚本、密钥、没声明打包的依赖、core 的测试', () => {
  for (const bad of ['test/unit/x.test.js', 'scripts/pack.mjs', 'src/tls-key.pem', '.env', 'node_modules/eslint/package.json', 'node_modules/@kite/core/test/x.js', 'docs/a.md']) {
    assert.equal(checkPackFiles([...ok, bad], manifest).length, 1, bad)
  }
  assert.ok(checkPackFiles(ok.filter((p) => p !== 'src/host.js'), manifest).length > 0)
})
