// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installService, uninstallService, systemdUnit, windowsLauncher, unitPath, startupScriptPath } from '../../src/service.js'
import { isCompatible } from '../../src/versions.js'

const target = { node: '/opt/node 22/bin/node', entry: '/home/me/kite-host/index.js', home: undefined }

test('systemd 单元：路径加引号，% 转义；KITE_HOST_HOME 只在用户指定时写进去', () => {
  const unit = systemdUnit({ ...target, entry: '/home/me/100%/index.js' })
  assert.match(unit, /^ExecStart="\/opt\/node 22\/bin\/node" "\/home\/me\/100%%\/index\.js" --service$/m)
  assert.doesNotMatch(unit, /KITE_HOST_HOME/)
  assert.match(systemdUnit({ ...target, home: '/data/kite' }), /^Environment="KITE_HOST_HOME=\/data\/kite"$/m)
  assert.match(unit, /^Restart=on-failure$/m)
})

test('Windows 启动脚本：隐藏窗口运行，路径里的引号转义', () => {
  const vbs = windowsLauncher({ node: 'C:\\Program Files\\nodejs\\node.exe', entry: 'C:\\Users\\me\\a"b\\index.js', home: undefined })
  assert.ok(vbs.includes('shell.Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\me\\a""""b\\index.js"" --service", 0, False'))
  assert.ok(vbs.includes('\r\n'))
})

test('安装和卸载（只写文件，不调用 systemctl、不启动）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-service-'))
  try {
    const env = { XDG_CONFIG_HOME: join(dir, 'config'), APPDATA: join(dir, 'appdata') }
    await installService(target, { platform: 'linux', env, dryRun: true })
    assert.match(await readFile(unitPath(env), 'utf8'), /--service/)
    await uninstallService(dir, { platform: 'linux', env, dryRun: true })
    await assert.rejects(stat(unitPath(env)))
    await installService(target, { platform: 'win32', env, dryRun: true })
    assert.match(startupScriptPath(env), /Startup[\\/]kite-host\.vbs$/)
    assert.match(await readFile(startupScriptPath(env), 'utf8'), /--service/)
    await uninstallService(dir, { platform: 'win32', env, dryRun: true })
    await assert.rejects(stat(startupScriptPath(env)))
    await assert.rejects(installService(target, { platform: 'darwin', env, dryRun: true }), /只支持/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('版本范围：按 agentInfo.name 认 agent；不认识或读不到版本时为 null', () => {
  assert.equal(isCompatible('Antigravity ACP Server', '1.5.20'), true)
  assert.equal(isCompatible('Antigravity ACP Server', '1.6.0'), false)
  assert.equal(isCompatible('Antigravity ACP Server', '1.5.18'), false)
  assert.equal(isCompatible('@agentclientprotocol/claude-agent-acp', '0.113.0'), true)
  assert.equal(isCompatible('@agentclientprotocol/claude-agent-acp', '0.114.0'), false)
  assert.equal(isCompatible('fake', '9.9.9'), null)
  assert.equal(isCompatible('Antigravity ACP Server', null), null)
  assert.equal(isCompatible('Antigravity ACP Server', 'nightly'), null)
})
