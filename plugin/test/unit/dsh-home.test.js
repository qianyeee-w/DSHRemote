// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { openPluginStorage, resolveDshHome } from '../../src/dsh/home.js'

test('resolveDshHome：优先使用 DSH_HOME，否则为 ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/data/dsh' }), '/data/dsh')
  assert.equal(resolveDshHome({}), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '  ' }), join(homedir(), '.dsh'))
})

test('插件的状态目录位于 <DSH_HOME>/kite', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kite-dsh-home-'))
  try {
    const storage = await openPluginStorage({ dshHome: home })
    assert.equal(storage.dir, join(home, 'kite'))
    assert.ok((await stat(storage.dir)).isDirectory())
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
