// @ts-check
/**
 * 组装 host：core 的局域网服务、配对、中继、实时流、配对页 + HostFacade + 各 agent（对照 plugin/index.js）。
 * index.js 是命令行入口；测试直接调用 startHost。
 */
import { readFileSync } from 'node:fs'
import { openStorage } from '@kite/core/storage.js'
import { loadOrCreateIdentity } from '@kite/core/tls/identity.js'
import { startLanServer, createRelayServer } from '@kite/core/server/https.js'
import { RelayStore } from '@kite/core/relay/settings.js'
import { RelayTunnel } from '@kite/core/relay/tunnel.js'
import { createRouter } from '@kite/core/server/routes.js'
import { PairingCodes } from '@kite/core/pairing/codes.js'
import { DeviceRegistry } from '@kite/core/pairing/devices.js'
import { startAdminServer } from '@kite/core/admin/server.js'
import { openInBrowser } from '@kite/core/admin/open-browser.js'
import { attachStream } from '@kite/core/server/stream.js'
import { listenError } from '@kite/core/listen-error.js'
import { CONFIG_FILE, defaultConfig, parseConfig } from './config.js'
import { AcpAgent } from './acp/agent.js'
import { HostFacade } from './facade.js'
import { TranscriptStore } from './transcript.js'

export const HOST_VERSION = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
const STATE_FILE = 'state.json'
const CONFLICT_HINT = '另一个正在运行的 kite-host'

/** @type {import('@kite/core/backend.js').UnavailableText} */
export const HOST_UNAVAILABLE = Object.freeze({
  code: 'AGENT_UNAVAILABLE',
  message: '电脑上的 agent 暂时不可用',
  streamMessage: '电脑上的 agent 暂时不可用，请稍后重连',
  closeReason: 'host unavailable',
})

/** @type {Record<import('./acp/agent.js').AgentState, import('@kite/core/backend.js').BackendState>} */
const VIEW_STATE = { stopped: 'closed', starting: 'connecting', ready: 'ready', failed: 'unavailable' }

/**
 * @param {{
 *   home: string,
 *   log: (level: 'info' | 'warn' | 'error', message: string) => void,
 *   spawn?: typeof import('node:child_process').spawn,
 *   openBrowser?: boolean,
 * }} options
 */
export async function startHost(options) {
  const { home, log } = options
  const storage = await openStorage({ dir: home, restartHint: '重启 kite-host' })
  let rawConfig = await storage.readJson(CONFIG_FILE)
  if (rawConfig === undefined) {
    rawConfig = defaultConfig()
    await storage.writeJson(CONFIG_FILE, rawConfig)
    log('info', `已生成配置文件 ${storage.dir}，可以按需修改后重启`)
  }
  const config = parseConfig(rawConfig)

  const identity = await loadOrCreateIdentity(storage)
  if (identity.status === 'created') log('warn', '已生成新的 TLS 身份。之前配对过的手机需要重新配对')
  const transcript = await TranscriptStore.open(storage.dir)
  const agents = config.agents.map((c) => new AcpAgent(c, { log, clientVersion: HOST_VERSION, ...(options.spawn ? { spawn: options.spawn } : {}) }))
  const facade = new HostFacade({ agents, storage, transcript, maxActiveSessions: config.maxActiveSessions, idleMinutes: config.idleMinutes, log })
  await facade.load()
  facade.startReaper()

  const codes = new PairingCodes()
  const devices = await DeviceRegistry.open(storage)
  const relayStore = await RelayStore.open(storage)
  /** @param {string} event @param {Record<string, string>} [detail] */
  const audit = (event, detail) => log('info', `${event}${detail ? ` ${JSON.stringify(detail)}` : ''}`)
  const router = createRouter(
    {
      pluginVersion: HOST_VERSION,
      backend: { info: () => ({ agents: facade.agentsInfo() }), unavailable: HOST_UNAVAILABLE },
      facade,
      codes,
      devices,
      audit,
      addresses: () => {
        const { config: relay, registered } = relayStore.state
        return relay && registered ? [{ kind: /** @type {const} */ ('relay'), host: registered.host, port: registered.port }] : []
      },
    },
    { onError: (error) => log('error', `处理请求出错：${error instanceof Error ? error.message : String(error)}`) },
  )

  /** @type {(() => Promise<void>)[]} 按相反的顺序关闭 */
  const cleanups = [() => facade.close()]
  const closeAll = async () => { for (const fn of cleanups.reverse()) await fn().catch(() => {}) }

  let lan
  try {
    lan = await startLanServer({ identity, host: config.lanBind, port: config.lanPort, handler: router })
  } catch (error) {
    await closeAll()
    throw listenError('lan', config.lanPort, error, { conflictHint: CONFLICT_HINT })
  }
  const lanServer = lan
  cleanups.push(() => lanServer.close())
  const relayServer = createRelayServer({ identity, handler: router })
  const tunnel = new RelayTunnel({
    onConnection: relayServer.accept,
    onRegistered: (endpoint) => {
      relayStore.setRegistered(endpoint).catch((error) => log('warn', `保存中继地址失败：${error instanceof Error ? error.message : String(error)}`))
    },
    log,
  })
  cleanups.push(async () => { tunnel.close(); relayServer.close() })
  const stream = attachStream({ server: [lan.server, relayServer.server], devices, hub: facade, unavailable: HOST_UNAVAILABLE, audit })
  cleanups.push(async () => stream.close())

  let admin
  try {
    admin = await startAdminServer({
      port: config.adminPort,
      codes,
      devices,
      audit,
      info: () => ({
        fingerprint: identity.fingerprint,
        lanPort: lanServer.port(),
        lanBind: config.lanBind,
        pluginVersion: HOST_VERSION,
        versionLabel: 'kite-host 版本',
        backend: facade.agentViews().map((a) => ({
          label: a.name,
          versionText: a.state === 'failed' ? `不可用：${a.error ?? '启动失败'}`
            : a.state === 'stopped' ? '未启动（第一次用到时启动）'
              : a.compatible === false ? `${a.features.version}（不在支持的版本范围内，可能有功能不正常）`
                : a.features.version ?? '未知版本',
          state: VIEW_STATE[a.state],
        })),
      }),
      relay: {
        view: () => {
          const { config: relay, relayId } = relayStore.state
          return { url: relay?.url, fingerprint: relay?.fingerprint, hasToken: relay !== undefined, relayId, status: tunnel.status() }
        },
        save: async (input) => { await relayStore.saveConfig(input); tunnel.configure(relayStore.state) },
        clear: async () => { await relayStore.clearConfig(); tunnel.configure(relayStore.state) },
        resetId: async () => { await relayStore.resetRelayId(); tunnel.configure(relayStore.state) },
      },
    })
  } catch (error) {
    await closeAll()
    throw listenError('admin', config.adminPort, error, { conflictHint: CONFLICT_HINT })
  }
  const adminServer = admin
  cleanups.push(() => adminServer.close())
  cleanups.push(() => devices.flush())
  tunnel.configure(relayStore.state)
  log('info', `已启动。局域网 HTTPS：${config.lanBind}:${lan.port()}，证书指纹：${identity.fingerprint}，配对页：${admin.url}`)

  if (config.openAdminOnFirstRun && options.openBrowser !== false) {
    const state = /** @type {{ adminOpenedAt?: number } | undefined} */ (await storage.readJson(STATE_FILE))
    if (!state?.adminOpenedAt) {
      const opened = await openInBrowser(admin.url).catch(() => false)
      if (opened) await storage.writeJson(STATE_FILE, { ...state, adminOpenedAt: Date.now() })
      else log('warn', `无法自动打开配对页，请手动访问 ${admin.url}`)
    }
  }

  return {
    lanPort: () => lanServer.port(),
    adminUrl: admin.url,
    fingerprint: identity.fingerprint,
    codes,
    devices,
    close: closeAll,
  }
}
