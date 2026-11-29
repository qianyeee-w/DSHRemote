// @ts-check
/**
 * Kite 电脑端插件入口。
 *
 * 只负责组装各模块和管理生命周期；具体逻辑在 src/ 下。
 * 必需的 DSH 服务只有 webServer 和 connection；模型服务 llm 是可选的，只用来读模型能否看图（见 plugin/AGENTS.md、ADR 0014）。
 */
import { parseConfig } from '@kite/core/config.js'
import { openPluginStorage } from './src/dsh/home.js'
import { DSH_CONFLICT_HINT, dshDescriptor, dshView } from './src/dsh/descriptor.js'
import { loadOrCreateIdentity } from '@kite/core/tls/identity.js'
import { startLanServer, createRelayServer } from '@kite/core/server/https.js'
import { RelayStore } from '@kite/core/relay/settings.js'
import { RelayTunnel } from '@kite/core/relay/tunnel.js'
import { createRouter } from '@kite/core/server/routes.js'
import { PairingCodes } from '@kite/core/pairing/codes.js'
import { DeviceRegistry } from '@kite/core/pairing/devices.js'
import { startAdminServer } from '@kite/core/admin/server.js'
import { openInBrowser } from '@kite/core/admin/open-browser.js'
import { DshConnection } from './src/dsh/connection.js'
import { Facade } from './src/dsh/facade.js'
import { AttentionTracker } from './src/dsh/attention.js'
import { LiveHub } from './src/dsh/live.js'
import { attachStream } from '@kite/core/server/stream.js'
import { dshVersionStatus } from './src/dsh/versions.js'
import { listenError } from '@kite/core/listen-error.js'
import { readFileSync } from 'node:fs'

export const name = 'kite'
export const inject = ['webServer', 'connection']

/** 日志前缀，便于在 DSH 的输出中筛选。 */
const LOG_PREFIX = '[kite]'
const PLUGIN_VERSION = String(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version)
/** 记录「是否已经自动打开过配对页」等不敏感的状态 */
const STATE_FILE = 'state.json'

/**
 * 配置非法、启动失败（例如端口被占用）时，返回的 Promise 被拒绝，DSH 把插件标记为失败（插件列表中显示错误信息），
 * DSH 本身继续运行。
 *
 * 两处 cordis 的行为决定了这里的写法（DSH 0.2.2-rc.1 内置的 cordis 4.1.0）：
 * - 只有 apply 本身失败，插件才会被标记为失败。`ctx.effect` 里的异步错误只会被记进日志，插件仍然显示为 active，
 *   所以要等 effect 启动完成（类型声明中，async effect 返回的清理函数可以 await）。
 * - **apply 必须是 async 函数**。普通的 `function` 有 prototype，cordis 会把它当构造函数 `new apply(...)` 调用并丢掉返回值，
 *   返回的 Promise 被拒绝时就成了未处理的拒绝，DSH 会因此直接退出（app-boot 的 fail-loud）。
 *
 * @param {any} ctx Cordis 插件上下文
 * @param {unknown} [rawConfig] cordis.patch.yml 中的配置
 * @returns {Promise<void>}
 */
export async function apply(ctx, rawConfig) {
  // 配置非法时直接抛出（Promise 被拒绝）：DSH 会把插件标记为加载失败，用户能在插件列表里看到
  const config = parseConfig(rawConfig)
  /** @param {'info' | 'warn' | 'error'} level @param {string} message */
  const log = (level, message) => ctx.logger?.[level]?.(`${LOG_PREFIX} ${message}`)

  if (!config.enabled) {
    log('info', '已安装但未启用（enabled: false）')
    return
  }

  await start(ctx, config, log)
}

/**
 * @param {any} ctx
 * @param {import('@kite/core/config.js').PluginConfig} config
 * @param {(level: 'info' | 'warn' | 'error', message: string) => void} log
 */
async function start(ctx, config, log) {
  /** @type {import('./src/dsh/facade.js').LlmService | undefined} 可选的模型服务：出现时记下，卸载时清掉（ADR 0014） */
  let llm
  // 和 DSH 自己的插件（dsh-session-query）声明可选依赖的写法一致；不写进 inject，拿不到时插件照常加载
  if (typeof ctx.inject === 'function') {
    const fiber = ctx.inject(['llm'], (/** @type {any} */ child) => {
      const service = child.llm
      llm = service
      child.effect(() => () => { if (llm === service) llm = undefined }, 'kite llm binding')
    })
    ctx.effect(() => () => fiber?.dispose?.(), 'kite optional llm')
  }
  await ctx.effect(async () => {
    const storage = await openPluginStorage()
    const identity = await loadOrCreateIdentity(storage)
    if (identity.status === 'created') log('warn', '已生成新的 TLS 身份。之前配对过的手机需要重新配对')
    if (identity.status === 'renewed') log('info', `证书已用原私钥重新签发（${identity.renewReason}），指纹不变`)

    const dshVersion = dshVersionStatus()
    if (dshVersion.version === null) log('warn', '读不到 DSH 的版本，无法确认兼容性')
    else if (!dshVersion.compatible) log('warn', `DSH ${dshVersion.version} 不在插件支持的版本范围内，部分功能可能无法使用`)
    // DSH 的端口每次启动都可能变化，每次请求都实时读取。连接层只支持 http，DSH 自己开了 TLS 时视为不可用
    const dsh = new DshConnection({
      getPort: () => (ctx.webServer.protocol === 'http:' ? ctx.webServer.port : undefined),
      authenticatedUrl: (baseUrl) => ctx.connection.authenticatedUrl(baseUrl),
      log,
    })
    // 跟踪审批和提问；它订阅 DSH 的应用事件，也让插件和 DSH 一直保持连接
    const attention = new AttentionTracker(dsh)
    const facade = new Facade(dsh, { attention, llm: () => llm })
    const hub = new LiveHub(dsh, facade, attention)

    const backend = dshDescriptor(() => dshVersion)
    const codes = new PairingCodes()
    const devices = await DeviceRegistry.open(storage)
    // 中继（ADR 0016）：配置由用户在配对页上填写，保存在 relay.json；没有配置时不连接
    const relayStore = await RelayStore.open(storage)
    /** @param {string} event @param {Record<string, string>} [detail] */
    const audit = (event, detail) => log('info', `${event}${detail ? ` ${JSON.stringify(detail)}` : ''}`)
    const router = createRouter(
      {
        pluginVersion: PLUGIN_VERSION,
        backend,
        facade,
        codes,
        devices,
        // 审计信息只记录事件和设备标识，不包含 token 或配对码
        audit,
        // GET /v1/addresses：最近一次登记成功时中继给出的地址，中继暂时断开时照样返回
        addresses: () => {
          const { config, registered } = relayStore.state
          return config && registered ? [{ kind: /** @type {const} */ ('relay'), host: registered.host, port: registered.port }] : []
        },
        // 切换模型和权限模式后立即推送新的会话摘要
        sessionChanged: () => hub.refreshSoon(),
      },
      { onError: (error) => log('error', `处理请求出错：${error instanceof Error ? error.message : String(error)}`) },
    )
    let lan
    try {
      lan = await startLanServer({ identity, host: config.lanBind, port: config.lanPort, handler: router })
    } catch (error) {
      hub.close()
      attention.close()
      dsh.close()
      const failure = listenError('lan', config.lanPort, error, { conflictHint: DSH_CONFLICT_HINT })
      log('error', failure.message)
      throw failure
    }
    // 经中继进来的连接用单独的服务对象处理（不监听端口），它收到的请求都是非局域网连接，不提供配对
    const relayServer = createRelayServer({ identity, handler: router })
    const tunnel = new RelayTunnel({
      onConnection: relayServer.accept,
      onRegistered: (endpoint) => {
        relayStore.setRegistered(endpoint).catch((error) => log('warn', `保存中继地址失败：${error instanceof Error ? error.message : String(error)}`))
      },
      log: (level, message) => log(level, message),
    })
    const stream = attachStream({ server: [lan.server, relayServer.server], devices, hub, unavailable: backend.unavailable, audit })
    let admin
    try {
      admin = await startAdminServer({
        port: config.adminPort,
        codes,
        devices,
        audit,
        info: () => ({
          fingerprint: identity.fingerprint,
          lanPort: lan.port(),
          lanBind: config.lanBind,
          pluginVersion: PLUGIN_VERSION,
          backend: dshView(dshVersion, dsh.status().state),
        }),
        relay: {
          view: () => {
            const { config, relayId } = relayStore.state
            return { url: config?.url, fingerprint: config?.fingerprint, hasToken: config !== undefined, relayId, status: tunnel.status() }
          },
          save: async (input) => { await relayStore.saveConfig(input); tunnel.configure(relayStore.state) },
          clear: async () => { await relayStore.clearConfig(); tunnel.configure(relayStore.state) },
          resetId: async () => { await relayStore.resetRelayId(); tunnel.configure(relayStore.state) },
        },
      })
    } catch (error) {
      stream.close()
      relayServer.close()
      hub.close()
      attention.close()
      await lan.close()
      dsh.close()
      const failure = listenError('admin', config.adminPort, error, { conflictHint: DSH_CONFLICT_HINT })
      log('error', failure.message)
      throw failure
    }
    tunnel.configure(relayStore.state)
    log('info', `已加载。局域网 HTTPS：${config.lanBind}:${lan.port()}，证书指纹：${identity.fingerprint}，配对页：${admin.url}${relayStore.state.config ? `，中继：${relayStore.state.config.url}` : ''}`)

    if (config.openAdminOnFirstRun) {
      const state = /** @type {{ adminOpenedAt?: number } | undefined} */ (await storage.readJson(STATE_FILE))
      if (!state?.adminOpenedAt) {
        // 浏览器进程启动成功后才记下「已经打开过」，启动失败时下次加载还会再试
        const opened = await openInBrowser(admin.url).catch(() => false)
        if (opened) await storage.writeJson(STATE_FILE, { ...state, adminOpenedAt: Date.now() })
        else log('warn', `无法自动打开配对页，请手动访问 ${admin.url}`)
      }
    }

    const adminServer = admin
    return async () => {
      tunnel.close()
      relayServer.close()
      stream.close()
      hub.close()
      attention.close()
      dsh.close()
      await adminServer.close()
      await lan.close()
      await devices.flush()
      log('info', '已卸载')
    }
  }, 'kite lifecycle')
}
