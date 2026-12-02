package io.github.qianyeeew.kite.data.live

import io.github.qianyeeew.kite.data.api.PluginApi
import io.github.qianyeeew.kite.data.host.Credentials
import io.github.qianyeeew.kite.data.host.Host
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.net.Fingerprint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

/**
 * 所有主机的实时连接（Application 作用域，m2-android.md 3.3）。
 *
 * - 跟随 [hosts]（来自 HostRepository）：新增主机时建立连接，删除时关闭；局域网地址、凭据或设备 id 变化时
 *   先关闭旧连接再建新连接（每台主机始终只有一条连接）。lastGoodAddress、名称和中继地址的变化不重建连接：
 *   中继地址是连接自己读到后保存的（[setRelayAddresses]），下次选路时用新的。
 * - 只有存在 [hold] 时才连接：界面可见时和前台服务运行时各持有一个（T7、T11）。最后一个释放后断开所有连接。
 * - 网络变化时调用 [onNetworkAvailable]，正在退避等待的连接立即重试。
 */
class ConnectionManager(
    hosts: Flow<List<Host>>,
    private val scope: CoroutineScope,
    /** 每台主机的 OkHttpClient，必须来自 ClientFactory.forPin（证书指纹校验）。 */
    private val clientFor: (Fingerprint) -> OkHttpClient,
    private val markGoodAddress: suspend (hostId: String, address: HostAddress) -> Unit,
    /** 日志输出。传进来的内容不含 token、配对码和消息内容。 */
    private val log: (String) -> Unit,
    private val timing: LiveTiming = LiveTiming(),
    private val newBackoff: () -> Backoff = { Backoff() },
    /** 保存电脑提供的中继地址（HostRepository.setRelayAddresses）。 */
    private val setRelayAddresses: suspend (hostId: String, addresses: List<HostAddress>) -> Unit = { _, _ -> },
) {
    private val lock = Any()
    private val connections = LinkedHashMap<String, Entry>()
    private var holds = 0

    private val _states = MutableStateFlow<Map<String, HostLiveState>>(emptyMap())

    /** 每台主机的实时状态，key 是 hostId。 */
    val states: StateFlow<Map<String, HostLiveState>> = _states.asStateFlow()

    private val _events = MutableSharedFlow<LiveEvent>(extraBufferCapacity = EVENT_BUFFER)

    /** 所有主机的通知类事件（任务完成、新的待处理事项、待处理事项已处理），供前台服务发通知（T11）。 */
    val events: SharedFlow<LiveEvent> = _events.asSharedFlow()

    init {
        scope.launch { hosts.collect { sync(it) } }
    }

    fun connection(hostId: String): HostConnection? = synchronized(lock) { connections[hostId]?.connection }

    /** 所有连接的「事项已处理」事件（首页合并显示几条连接时用，ADR 0018）。 */
    fun resolvedEvents(): Flow<LiveEvent.AttentionResolved> = events.filterIsInstance<LiveEvent.AttentionResolved>()

    /** 一台主机的 `attention.resolved` 事件（审批和提问的界面据此收起）。 */
    fun resolvedEvents(hostId: String): Flow<LiveEvent.AttentionResolved> =
        events.filterIsInstance<LiveEvent.AttentionResolved>().filter { it.hostId == hostId }

    /** 这台主机在线时调用 REST 接口用的客户端，见 [HostConnection.api]。 */
    fun api(hostId: String): PluginApi? = connection(hostId)?.api()

    /** 需要保持连接时持有，不再需要时调用 [Hold.release]（可以重复调用，只生效一次）。 */
    fun hold(): Hold {
        val first =
            synchronized(lock) {
                holds++
                holds == 1
            }
        if (first) forEach { it.start() }
        return Hold()
    }

    /** 网络变化（有新的可用网络）：所有连接立即重试。 */
    fun onNetworkAvailable() = forEach { it.retryNow(afterNetworkChange = true) }

    /** 用户手动重试一台主机（包括不再自动重连的状态）。 */
    fun retry(hostId: String) = connection(hostId)?.retryNow()

    inner class Hold internal constructor() {
        private var released = false

        fun release() {
            val last =
                synchronized(lock) {
                    if (released) return
                    released = true
                    holds--
                    holds == 0
                }
            if (last) forEach { it.stop() }
        }
    }

    private suspend fun sync(list: List<Host>) {
        val byId = list.associateBy { it.hostId }
        val toClose = mutableListOf<Entry>()
        val toStart = mutableListOf<HostConnection>()
        synchronized(lock) {
            val iterator = connections.entries.iterator()
            while (iterator.hasNext()) {
                val (hostId, entry) = iterator.next()
                val host = byId[hostId]
                if (host == null || host.connectionKey() != entry.key) {
                    toClose += entry
                    iterator.remove()
                } else {
                    entry.connection.updateHost(host)
                }
            }
            for (host in list) {
                if (host.hostId in connections) continue
                // 地址或凭据变了而重建：界面上继续显示上次的会话（标为未连接），不要突然变空
                val previous =
                    toClose
                        .firstOrNull { it.connection.hostId == host.hostId }
                        ?.connection
                        ?.state
                        ?.value
                val connection =
                    HostConnection(
                        host = host,
                        scope = scope,
                        clientFor = clientFor,
                        markGoodAddress = { address -> markGoodAddress(host.hostId, address) },
                        updateRelayAddresses = { addresses -> setRelayAddresses(host.hostId, addresses) },
                        liveEvents = _events,
                        log = log,
                        timing = timing,
                        backoff = newBackoff(),
                        initial = previous?.copy(status = LinkStatus.Stopped) ?: HostLiveState(),
                    )
                val watcher = scope.launch { connection.state.collect { s -> _states.update { it + (host.hostId to s) } } }
                connections[host.hostId] = Entry(host.connectionKey(), connection, watcher)
                if (holds > 0) toStart += connection
            }
        }
        // 先关闭旧连接，再启动新连接
        for (entry in toClose) {
            entry.watcher.cancel()
            entry.connection.close()
            val hostId = entry.connection.hostId
            if (connection(hostId) == null) _states.update { it - hostId }
        }
        toStart.forEach { it.start() }
    }

    private fun forEach(action: (HostConnection) -> Unit) {
        val all = synchronized(lock) { connections.values.map { it.connection } }
        all.forEach(action)
    }

    private class Entry(
        val key: ConnectionKey,
        val connection: HostConnection,
        val watcher: Job,
    )

    /** 决定连接的字段：这些变化时要重建连接。中继地址不在里面（见类的说明）。 */
    private data class ConnectionKey(
        val lanAddresses: List<HostAddress>,
        val deviceId: String,
        val credentials: Credentials?,
    )

    private fun Host.connectionKey() = ConnectionKey(lanAddresses, deviceId, credentials)

    private companion object {
        const val EVENT_BUFFER = 64
    }
}
