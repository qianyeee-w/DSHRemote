// @ts-check
/** 外观层登记目录为工作区：目录检查来自 core，登记走 DSH 的 workspace/create（ADR 0013）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalDirectory } from '@kite/core/directories.js'
import { Facade, FacadeError } from '../../src/dsh/facade.js'

/** @param {import('node:test').TestContext} t */
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'kite-projects-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return realpath(root)
}

test('登记只通过 workspace/create 公开接口、带设备身份且只返回允许字段；失败保留目录', async (t) => {
  const root = await temporary(t)
  const recorded = JSON.parse(await readFile(new URL('../fixtures/dsh-0.2.2-rc.1/workspace-create.json', import.meta.url), 'utf8'))
  /** @type {unknown[]} */
  const calls = []
  let fail = false
  const dsh = /** @type {import('../../src/dsh/connection.js').DshConnection} */ (/** @type {unknown} */ ({
    async call(/** @type {string} */ endpoint, /** @type {unknown} */ args, /** @type {unknown} */ context) {
      calls.push({ endpoint, args, context })
      return fail ? { ok: false, error: { code: 'workspace/invalid-path', message: root } }
        : { ok: true, value: { workspace: { ...recorded, path: root, private: '禁止透传' }, created: calls.length === 1 } }
    },
  }))
  const facade = new Facade(dsh)
  assert.deepEqual(await facade.registerWorkspace('d1', { path: root }), { workspace: { workspaceId: recorded.workspaceId, path: root, title: recorded.title }, created: true })
  assert.deepEqual(calls[0], { endpoint: 'workspace/create', args: { request: { path: root } }, context: { actor: 'd1' } })
  assert.equal((await facade.registerWorkspace('d1', { path: root })).created, false)
  fail = true
  await assert.rejects(facade.registerWorkspace('d1', { path: root }), (error) => error instanceof FacadeError && !error.message.includes(root))
  assert.equal(await canonicalDirectory(root), root)
  await assert.rejects(facade.registerWorkspace('d1', { path: '../escape' }), { code: 'DIRECTORY_INVALID' })
  assert.equal(calls.length, 3)
})
