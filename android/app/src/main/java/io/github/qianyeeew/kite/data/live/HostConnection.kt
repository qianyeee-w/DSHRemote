package io.github.qianyeeew.kite.data.live

import io.github.qianyeeew.kite.data.api.ApiException
import io.github.qianyeeew.kite.data.api.ErrorCode
import io.github.qianyeeew.kite.data.api.PluginApi
import io.github.qianyeeew.kite.data.api.PluginInfo
import io.github.qianyeeew.kite.data.api.effectiveAgents
import io.github.qianyeeew.kite.data.host.Credentials
import io.github.qianyeeew.kite.data.host.DeviceToken
import io.github.qianyeeew.kite.data.host.Host
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.net.Fingerprint
import io.github.qianyeeew.kite.data.net.isFingerprintMismatch
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/** 实时连接用到的时间参数。测试里会调小。 */
data class LiveTiming(
    /** 从发起 WebSocket 握手到收到 `hello` 的最长时间。 */
    val helloTimeoutMillis: Long = 20_000,
    /**
     * App 主动发 ping 的间隔。插件每 20 秒也会 ping 一次，但只有 App 自己发 ping，
     * 才能在网络已经断了、却没有收到任何错误时（例如切换 Wi-Fi）发现连接已死。
     */
    val pingIntervalMillis: Long = 30_000,
    /** 先单独试 [Host.lastGoodAddress]，这么久还没连上（或者它已经失败了）就同时试其他地址。 */
    val preferredHeadStartMillis: Long = 500,
    /** 中继地址先连上时，再等这么久看局域网地址能不能也连上：局域网优先（ADR 0016）。 */
    val lanGraceMillis: Long = 500,
    /** 经中继在线时，每隔这么久在后台试一次局域网地址，能连上就切过去。 */
    val lanProbeIntervalMillis: Long = 60_000,
    /** 后台检查线路（网络变化后、经中继时试局域网）时，每个地址的探测时限。 */
    val routeCheckTimeoutMillis: Long = 5_000,
)

/**
 * 一台主机的 `/v1/stream` 连接（m2-android.md 3.3）。由 [ConnectionManager] 创建，界面和前台服务共用，
 * **每台主机只有一条连接**。
 *
 * 连接过程：
 * 1. 用无需认证的 `/v1/info` 选地址：先试 [Host.lastGoodAddress]，它失败或 [LiveTiming.preferredHeadStartMillis] 内
 *    没有结果时同时试其他地址，第一个通过指纹校验并返回正确内容的地址获胜。**局域网优先**：中继地址先成功时，
 *    再等 [LiveTiming.lanGraceMillis] 看局域网地址能不能也成功。token 只发给通过了指纹校验的地址。
 * 2. 检查协议版本和 DSH 兼容性，再用 token 打开 WebSocket，收到 `hello` 后变为 [LinkStatus.Online]。
 * 3. 断开后按 [Backoff] 重连；[retryNow]（网络变化）跳过等待。
 * 4. 在线后读取 `GET /v1/addresses`，用电脑提供的中继地址更新主机记录（[updateRelayAddresses]）。
 * 5. 在线时检查线路：经中继时每隔 [LiveTiming.lanProbeIntervalMillis] 试一次局域网，能连上就切过去；
 *    网络变化时（[retryNow]）立即检查，当前地址不通就重新选路，不等 ping 超时。切换时状态保持在线，
 *    新连接收到 `hello` 后整体覆盖（和重连相同）。
 *
 * 不再重连的情况（[LinkStatus.isTerminal]）：握手 `401`、关闭码 `4401`、指纹不匹配、协议版本不认识、凭据无法解密。
 * 日志中只有主机 id、关闭码和错误码，没有 token 和消息内容（红线第 5 条）。
 */
class HostConnection internal constructor(
    host: Host,
    private val scope: CoroutineScope,
    private val clientFor: (Fingerprint) -> OkHttpClient,
    private val markGoodAddress: suspend (HostAddress) -> Unit,
    /** 电脑提供的中继地址（`GET /v1/addresses`）有变化时调用，由 HostRepository 保存。 */
    private val updateRelayAddresses: suspend (List<HostAddress>) -> Unit,
    /** 通知类事件发到这里，[ConnectionManager.events] 汇总所有主机的事件。 */
    private val liveEvents: MutableSharedFlow<LiveEvent>,
    private val log: (String) -> Unit,
    private val timing: LiveTiming = LiveTiming(),
    private val backoff: Backoff = Backoff(),
    /** 初始状态：重建连接（例如改了地址）时沿用上一条连接最后的会话和待处理事项，收到 `hello` 后整体覆盖。 */
    initial: HostLiveState = HostLiveState(),
) {
    val hostId: String = host.hostId

    @Volatile
    private var host: Host = host

    private val _state = MutableStateFlow(initial)
    val state: StateFlow<HostLiveState> = _state.asStateFlow()

    private val sessionEvents = MutableSharedFlow<SessionEvent>(extraBufferCapacity = EVENT_BUFFER)

    private val lock = Any()
    private var job: Job? = null
    private var started = false
    private val wake = Channel<Unit>(Channel.CONFLATED)

    /** 在线时网络变化了：让 [watchRoute] 立即检查线路。 */
    private val recheck = Channel<Unit>(Channel.CONFLATED)

    /** 每个会话的订阅计数，以及收到 `hello` 之后的当前连接（之前为 null）。都由 [lock] 保护。 */
    private val subscriptions = HashMap<String, Int>()
    private var ready: WebSocket? = null

    /** 最近一次 `/v1/info` 估算的时钟差，收到 `hello` 时写进状态。只在连接协程中访问。 */
    private var clockOffsetMillis = 0L

    /** 最近一次连接时 `/v1/info` 给出的 agent 列表，hello 时放进状态。 */
    private var agents = initial.agents

    /** 只在连接协程中访问。 */
    private val recentEvents = RecentIds()

    // ---------------------------------------------------------------- 控制

    /** 开始连接（已经在连接、或者处于不再重连的状态时什么都不做）。 */
    fun start() {
        synchronized(lock) {
            started = true
            if (job?.isActive == true || _state.value.status.isTerminal) return
            launchLoop()
        }
    }

    /** 断开并停止重连。不再重连的状态（例如需要重新配对）保留，其他状态变为 [LinkStatus.Stopped]。 */
    fun stop() {
        val running =
            synchronized(lock) {
                started = false
                job.also { job = null }
            }
        // 等连接协程真正结束后再标记，避免它在被取消前最后一次写入的状态（例如 Online）覆盖掉 Stopped
        if (running == null) markStopped() else running.invokeOnCompletion { markStopped() }
        running?.cancel()
    }

    private fun markStopped() {
        synchronized(lock) {
            // 期间又调用了 start()：新的连接协程负责状态
            if (job != null) return
            _state.update { if (it.status.isTerminal) it else it.copy(status = LinkStatus.Stopped) }
        }
    }

    /** 关闭连接并等它真正断开（主机被删除或者地址、凭据改变时，[ConnectionManager] 先关旧连接再建新连接）。 */
    internal suspend fun close() {
        val running =
            synchronized(lock) {
                started = false
                job.also { job = null }
            }
        running?.cancelAndJoin()
    }

    /**
     * 立即重试：在退避等待中时跳过等待。[afterNetworkChange] 为 true 时，指纹不匹配的主机也重新尝试
     * （换了网络后，同一个地址可能已经指向另一台设备）；用户手动重试时所有不再重连的状态都重新尝试。
     */
    fun retryNow(afterNetworkChange: Boolean = false) {
        synchronized(lock) {
            if (!started) return
            val status = _state.value.status
            if (job?.isActive == true) {
                if (afterNetworkChange && status is LinkStatus.Online) recheck.trySend(Unit) else wake.trySend(Unit)
            } else if (!afterNetworkChange || status == LinkStatus.FingerprintMismatch) {
                launchLoop()
            }
        }
    }

    /** 主机记录中和连接无关的字段变了（例如 lastGoodAddress、名称）。地址或凭据变化时由 [ConnectionManager] 重建连接。 */
    internal fun updateHost(newHost: Host) {
        require(newHost.hostId == hostId)
        host = newHost
    }

    /**
     * 调用 REST 接口（新建会话、读取历史、发消息等）用的客户端。只在在线时可用：地址是这条连接正在用的、
     * 已经通过指纹校验的地址，客户端同样固定这台主机的指纹。不在线时返回 null。
     */
    fun api(): PluginApi? {
        val address = (_state.value.status as? LinkStatus.Online)?.address ?: return null
        val credentials = host.credentials ?: return null
        return PluginApi(clientFor(credentials.fingerprint), address, credentials.token)
    }

    // ---------------------------------------------------------------- 订阅

    /**
     * 订阅一个会话的消息（会话详情页打开期间收集这个 Flow）。按引用计数管理：第一个收集者开始时发送 `subscribe`，
     * 最后一个结束时发送 `unsubscribe`。每次订阅在连接上生效（包括重连后）都会先收到 [SessionEvent.Resync]。
     */
    fun subscribe(sessionId: String): Flow<SessionEvent> {
        require(SESSION_ID.matches(sessionId)) { "sessionId 格式不对" }
        return flow {
            sessionEvents
                .onSubscription { if (acquire(sessionId)) emit(SessionEvent.Resync(sessionId)) }
                .onCompletion { release(sessionId) }
                .filter { it.sessionId == sessionId }
                .collect { emit(it) }
        }
    }

    /** 返回订阅是否已经在当前连接上生效。 */
    private fun acquire(sessionId: String): Boolean =
        synchronized(lock) {
            val count = (subscriptions[sessionId] ?: 0) + 1
            subscriptions[sessionId] = count
            if (count == 1) ready?.send(StreamCommands.subscribe(sessionId))
            ready != null
        }

    private fun release(sessionId: String) {
        synchronized(lock) {
            val count = (subscriptions[sessionId] ?: return) - 1
            if (count > 0) {
                subscriptions[sessionId] = count
            } else {
                subscriptions.remove(sessionId)
                ready?.send(StreamCommands.unsubscribe(sessionId))
            }
        }
    }

    // ---------------------------------------------------------------- 连接循环

    private fun launchLoop() {
        job?.cancel()
        job = scope.launch { runLoop() }
    }

    private suspend fun runLoop() {
        backoff.reset()
        // 切换线路时要连的地址（已经确认能连上）。切换期间界面上保持在线，不显示「正在连接」
        var switchTo: HostAddress? = null
        while (true) {
            val current = host
            val credentials = current.credentials
            if (credentials == null) {
                setStatus(LinkStatus.NeedsPairing(PairingReason.CREDENTIALS_LOST))
                return
            }
            if (switchTo == null) setStatus(LinkStatus.Connecting)
            val outcome = connectOnce(current, credentials, preferred = switchTo ?: current.lastGoodAddress)
            switchTo = null
            when (outcome) {
                // 立即重连，不等待
                is Outcome.Switch -> switchTo = outcome.to
                is Outcome.Stop -> {
                    setStatus(outcome.status)
                    return
                }
                is Outcome.Retry -> {
                    val wait = if (outcome.slow) backoff.maxMillis else backoff.next()
                    setStatus(outcome.dshIncompatible ?: LinkStatus.Offline(outcome.reason, wait))
                    withTimeoutOrNull(wait) { wake.receive() }
                }
            }
        }
    }

    private suspend fun connectOnce(
        current: Host,
        credentials: Credentials,
        preferred: HostAddress?,
    ): Outcome {
        val client = clientFor(credentials.fingerprint)
        val (address, info) =
            when (val picked = pickAddress(client, current, preferred)) {
                is Probe.Ok -> picked.address to picked.info
                Probe.Mismatch -> return Outcome.Stop(LinkStatus.FingerprintMismatch)
                is Probe.Failed -> return Outcome.Retry(picked.reason)
            }
        if (info.protocol != PluginApi.PROTOCOL) return Outcome.Stop(LinkStatus.AppTooOld(info.protocol))
        clockOffsetMillis = info.clockOffsetMillis ?: 0
        agents = info.effectiveAgents
        // DSH 插件：DSH 版本不兼容时整台电脑不可用。host 里某个 agent 不兼容只影响它（protocol.md 第 4 节「多个 agent」）
        val dsh = info.dsh
        if (dsh != null && dsh.compatible == false) {
            return Outcome.Retry(OfflineReason.DSH_UNAVAILABLE, dshIncompatible = LinkStatus.DshIncompatible(dsh.version))
        }
        return stream(client, address, credentials.token)
    }

    // ---------------------------------------------------------------- 选地址

    private suspend fun pickAddress(
        client: OkHttpClient,
        current: Host,
        preferred: HostAddress?,
    ): Probe {
        val first = preferred?.takeIf { it in current.addresses }
        val candidates = listOfNotNull(first) + current.addresses.filter { it != first }
        return race(client, candidates, headStart = first != null)
    }

    /**
     * 同时探测多个地址，局域网优先：第一个成功的局域网地址获胜；中继地址先成功时，再等 [LiveTiming.lanGraceMillis]
     * 看局域网地址能不能也成功（没有还在探测的局域网地址时不等）。其余的探测取消。
     *
     * [headStart] 为 true 时，第一个地址先单独试：它失败了、它是中继地址并且成功了、或者过了
     * [LiveTiming.preferredHeadStartMillis]，才开始其他地址。它是局域网地址并且很快成功时，其他地址一个请求都不会收到。
     * [timeoutMillis] 不为 null 时，每个地址的探测超过这个时间就算失败（后台检查线路用）。
     */
    private suspend fun race(
        client: OkHttpClient,
        candidates: List<HostAddress>,
        headStart: Boolean = false,
        timeoutMillis: Long? = null,
    ): Probe =
        coroutineScope {
            if (candidates.isEmpty()) return@coroutineScope Probe.Failed(OfflineReason.UNREACHABLE)
            val results = Channel<Pair<HostAddress, Probe>>(candidates.size)
            val othersMayStart = CompletableDeferred<Unit>()
            val probes =
                candidates.mapIndexed { index, address ->
                    launch {
                        if (headStart && index > 0) withTimeoutOrNull(timing.preferredHeadStartMillis) { othersMayStart.await() }
                        val result =
                            if (timeoutMillis == null) {
                                probe(client, address)
                            } else {
                                withTimeoutOrNull(timeoutMillis) { probe(client, address) } ?: Probe.Failed(OfflineReason.UNREACHABLE)
                            }
                        if (index == 0 && !(result is Probe.Ok && !result.address.isRelay)) othersMayStart.complete(Unit)
                        results.send(address to result)
                    }
                }
            try {
                val failures = mutableListOf<Probe>()
                var pendingLan = candidates.count { !it.isRelay }
                var relayWinner: Probe.Ok? = null
                var graceEnds = 0L
                repeat(candidates.size) {
                    val winner = relayWinner
                    val (address, result) =
                        if (winner == null) {
                            results.receive()
                        } else {
                            val left = TimeUnit.NANOSECONDS.toMillis(graceEnds - System.nanoTime())
                            if (left <= 0 || pendingLan == 0) return@coroutineScope winner
                            withTimeoutOrNull(left) { results.receive() } ?: return@coroutineScope winner
                        }
                    val lan = !address.isRelay
                    if (lan) pendingLan--
                    when {
                        result is Probe.Ok && lan -> return@coroutineScope result
                        result is Probe.Ok -> {
                            if (relayWinner == null) {
                                relayWinner = result
                                graceEnds = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timing.lanGraceMillis)
                            }
                        }
                        else -> failures += result
                    }
                }
                relayWinner ?: combine(failures)
            } finally {
                probes.forEach { it.cancel() }
            }
        }

    private suspend fun probe(
        client: OkHttpClient,
        address: HostAddress,
    ): Probe =
        try {
            Probe.Ok(address, PluginApi(client, address, token = null).info())
        } catch (_: ApiException.FingerprintMismatch) {
            Probe.Mismatch
        } catch (_: ApiException.Network) {
            Probe.Failed(OfflineReason.UNREACHABLE)
        } catch (e: ApiException.Http) {
            Probe.Failed(if (e.code == ErrorCode.DSH_UNAVAILABLE) OfflineReason.DSH_UNAVAILABLE else OfflineReason.PROTOCOL_ERROR)
        } catch (_: ApiException.BadResponse) {
            Probe.Failed(OfflineReason.PROTOCOL_ERROR)
        }

    /** 所有地址都失败时的结论：只要有一个地址指纹不匹配，就报告指纹不匹配；其次是能连上但内容不对的地址。 */
    private fun combine(failures: List<Probe>): Probe =
        failures.firstOrNull { it == Probe.Mismatch }
            ?: failures.firstOrNull { it is Probe.Failed && it.reason != OfflineReason.UNREACHABLE }
            ?: Probe.Failed(OfflineReason.UNREACHABLE)

    // ---------------------------------------------------------------- WebSocket

    private suspend fun stream(
        client: OkHttpClient,
        address: HostAddress,
        token: DeviceToken,
    ): Outcome {
        val signals = Channel<Signal>(Channel.UNLIMITED)
        val request =
            Request
                .Builder()
                .url(streamUrl(address))
                .header("Authorization", "Bearer ${token.value}")
                .build()
        val socket =
            client
                .newBuilder()
                .pingInterval(timing.pingIntervalMillis, TimeUnit.MILLISECONDS)
                .build()
                .newWebSocket(request, SignalListener(signals))
        var greeted = false
        // 在线期间的后台任务（读取连接地址、检查线路），这条连接结束时一起取消
        val side = CoroutineScope(currentCoroutineContext() + Job(currentCoroutineContext()[Job]))
        try {
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timing.helloTimeoutMillis)
            while (true) {
                val signal =
                    if (greeted) {
                        signals.receive()
                    } else {
                        val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
                        withTimeoutOrNull(remaining.coerceAtLeast(1)) { signals.receive() }
                            ?: run {
                                log("主机 $hostId：等待 hello 超时")
                                return Outcome.Retry(OfflineReason.PROTOCOL_ERROR)
                            }
                    }
                when (signal) {
                    Signal.Open -> Unit
                    is Signal.Text -> {
                        val event = StreamEvent.parse(signal.text)
                        if (event == null) {
                            log("主机 $hostId：无法解析的消息，已忽略")
                            continue
                        }
                        // hello 之前插件只会发 error（例如 DSH 不可用，随后以 1013 关闭），其他消息不应出现，忽略
                        if (!greeted && event !is StreamEvent.Hello && event !is StreamEvent.Error) continue
                        if (!recentEvents.add(event.eventId)) continue
                        if (event is StreamEvent.Hello) {
                            if (event.protocol != PluginApi.PROTOCOL) return Outcome.Stop(LinkStatus.AppTooOld(event.protocol))
                            greeted = true
                            onHello(event, address, socket)
                            side.launch { refreshRelayAddresses(client, address, token) }
                            side.launch { watchRoute(client, address, signals) }
                        } else {
                            handle(event)
                        }
                    }
                    is Signal.Closing -> return closed(signal.code)
                    is Signal.Failure -> return failed(signal, greeted)
                    is Signal.SwitchTo -> return Outcome.Switch(signal.to)
                }
            }
        } finally {
            side.cancel()
            synchronized(lock) { if (ready === socket) ready = null }
            if (!socket.close(NORMAL_CLOSURE, null)) socket.cancel()
        }
    }

    private suspend fun onHello(
        hello: StreamEvent.Hello,
        address: HostAddress,
        socket: WebSocket,
    ) {
        backoff.reset()
        wake.tryReceive()
        recheck.tryReceive()
        _state.value =
            HostLiveState(
                status = LinkStatus.Online(address),
                sessions = hello.sessions.associateBy { it.sessionId },
                attention = hello.attention.associateBy { it.attentionId },
                clockOffsetMillis = clockOffsetMillis,
                agents = agents,
            )
        // 重新订阅所有正在收集的会话，并让它们重新读取最新一页历史
        val resubscribed =
            synchronized(lock) {
                ready = socket
                subscriptions.keys.toList().onEach { socket.send(StreamCommands.subscribe(it)) }
            }
        resubscribed.forEach { sessionEvents.emit(SessionEvent.Resync(it)) }
        if (host.lastGoodAddress != address) {
            try {
                markGoodAddress(address)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // 例如主机刚好被删除了（连接马上会被 ConnectionManager 关闭），或者写文件失败。只影响下次先试哪个地址
                log("主机 $hostId：记录地址失败（${e.javaClass.simpleName}）")
            }
        }
    }

    // ---------------------------------------------------------------- 在线后：连接地址和线路

    /** 读取电脑提供的中继地址，有变化时保存。失败（包括旧插件的 404）时保留原来的。 */
    private suspend fun refreshRelayAddresses(
        client: OkHttpClient,
        address: HostAddress,
        token: DeviceToken,
    ) {
        val relay =
            try {
                PluginApi(client, address, token).addresses()
            } catch (e: CancellationException) {
                throw e
            } catch (_: ApiException.Http) {
                return // 旧插件没有这个接口
            } catch (e: Exception) {
                log("主机 $hostId：读取连接地址失败（${e.javaClass.simpleName}）")
                return
            }
        if (relay == host.relayAddresses) return
        try {
            updateRelayAddresses(relay)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            log("主机 $hostId：保存中继地址失败（${e.javaClass.simpleName}）")
        }
    }

    /**
     * 在线期间检查线路。经中继时每隔 [LiveTiming.lanProbeIntervalMillis] 试一次局域网；网络变化时（[recheck]）立即检查。
     * 需要切换时发出 [Signal.SwitchTo]，由连接协程关闭当前连接并重连。
     */
    private suspend fun watchRoute(
        client: OkHttpClient,
        current: HostAddress,
        signals: Channel<Signal>,
    ) {
        while (true) {
            val networkChanged =
                if (current.isRelay) {
                    withTimeoutOrNull(timing.lanProbeIntervalMillis) { recheck.receive() } != null
                } else {
                    recheck.receive()
                    true
                }
            val target = checkRoute(client, current, networkChanged) ?: continue
            signals.send(target)
            return
        }
    }

    /** 需要切换线路时返回 [Signal.SwitchTo]，否则返回 null。 */
    private suspend fun checkRoute(
        client: OkHttpClient,
        current: HostAddress,
        networkChanged: Boolean,
    ): Signal.SwitchTo? =
        coroutineScope {
            val timeout = timing.routeCheckTimeoutMillis
            // 网络变化后，当前连接可能已经死了，但要等 ping 超时才会发现：直接探测一次当前地址
            val alive = if (networkChanged) async { withTimeoutOrNull(timeout) { probe(client, current) } is Probe.Ok } else null
            val lan = host.addresses.filter { !it.isRelay && it != current }
            if (current.isRelay && lan.isNotEmpty()) {
                val found = race(client, lan, timeoutMillis = timeout)
                if (found is Probe.Ok) {
                    alive?.cancel()
                    log("主机 $hostId：局域网可以连上，从中继切换到局域网")
                    return@coroutineScope Signal.SwitchTo(found.address)
                }
            }
            if (alive == null || alive.await()) return@coroutineScope null
            log("主机 $hostId：网络变化后当前地址连不上，重新选路")
            Signal.SwitchTo(null)
        }

    private suspend fun handle(event: StreamEvent) {
        when (event) {
            is StreamEvent.SessionUpdated ->
                _state.update { it.copy(sessions = it.sessions + (event.session.sessionId to event.session)) }
            is StreamEvent.SessionRemoved -> _state.update { it.copy(sessions = it.sessions - event.sessionId) }
            is StreamEvent.SessionIdle -> liveEvents.emit(LiveEvent.SessionIdle(hostId, event.sessionId, event.title, event.result))
            is StreamEvent.AttentionRequested -> {
                _state.update { it.copy(attention = it.attention + (event.attention.attentionId to event.attention)) }
                liveEvents.emit(LiveEvent.AttentionRequested(hostId, event.attention))
            }
            is StreamEvent.AttentionResolved -> {
                _state.update { it.copy(attention = it.attention - event.attentionId) }
                liveEvents.emit(LiveEvent.AttentionResolved(hostId, event.attentionId, event.sessionId, event.by))
            }
            is StreamEvent.MessageUpsert ->
                sessionEvents.emit(SessionEvent.Upsert(event.sessionId, event.rev, event.message, event.replaces))
            is StreamEvent.MessageRemoved -> sessionEvents.emit(SessionEvent.Removed(event.sessionId, event.messageId))
            is StreamEvent.TurnUpdated -> sessionEvents.emit(SessionEvent.TurnUpdated(event.sessionId, event.turn))
            is StreamEvent.PlanUpdated -> sessionEvents.emit(SessionEvent.PlanUpdated(event.sessionId, event.plan))
            is StreamEvent.Error -> log("主机 $hostId：插件报告错误 ${event.code.name}")
            is StreamEvent.Unknown, is StreamEvent.Hello -> Unit
        }
    }

    private fun closed(code: Int): Outcome =
        when (code) {
            CLOSE_REVOKED -> Outcome.Stop(LinkStatus.NeedsPairing(PairingReason.TOKEN_REVOKED))
            CLOSE_TRY_AGAIN -> Outcome.Retry(OfflineReason.DSH_UNAVAILABLE)
            CLOSE_POLICY -> {
                log("主机 $hostId：插件以 1008 关闭了连接，App 违反了协议（App 的 bug）")
                Outcome.Retry(OfflineReason.PROTOCOL_ERROR)
            }
            else -> Outcome.Retry(OfflineReason.DISCONNECTED)
        }

    private fun failed(
        failure: Signal.Failure,
        greeted: Boolean,
    ): Outcome =
        when {
            failure.fingerprintMismatch -> Outcome.Stop(LinkStatus.FingerprintMismatch)
            failure.status == HTTP_UNAUTHORIZED -> Outcome.Stop(LinkStatus.NeedsPairing(PairingReason.TOKEN_REVOKED))
            failure.status == HTTP_TOO_MANY_REQUESTS -> Outcome.Retry(OfflineReason.TOO_MANY_CONNECTIONS)
            failure.status == HTTP_UNAVAILABLE -> Outcome.Retry(OfflineReason.DSH_UNAVAILABLE)
            failure.status != null -> {
                log("主机 $hostId：WebSocket 握手失败，HTTP ${failure.status}")
                Outcome.Retry(OfflineReason.PROTOCOL_ERROR)
            }
            greeted -> Outcome.Retry(OfflineReason.DISCONNECTED)
            else -> Outcome.Retry(OfflineReason.UNREACHABLE)
        }

    private fun setStatus(status: LinkStatus) = _state.update { it.copy(status = status) }

    private fun streamUrl(address: HostAddress): HttpUrl =
        HttpUrl
            .Builder()
            .scheme("https")
            .host(address.host)
            .port(address.port)
            .addPathSegments("v1/stream")
            .build()

    // ---------------------------------------------------------------- 内部类型

    private sealed interface Outcome {
        data class Stop(
            val status: LinkStatus,
        ) : Outcome

        /** 切换线路：立即重连，不等待。[to] 是已经确认能连上的地址；为 null 时重新选路（当前地址不通了）。 */
        data class Switch(
            val to: HostAddress?,
        ) : Outcome

        /** [slow] 为 true 时按最长的退避间隔等待（DSH 版本不兼容时不需要频繁探测）。 */
        data class Retry(
            val reason: OfflineReason,
            val dshIncompatible: LinkStatus.DshIncompatible? = null,
        ) : Outcome {
            val slow: Boolean get() = dshIncompatible != null
        }
    }

    private sealed interface Probe {
        data class Ok(
            val address: HostAddress,
            val info: PluginInfo,
        ) : Probe

        data object Mismatch : Probe

        data class Failed(
            val reason: OfflineReason,
        ) : Probe
    }

    private sealed interface Signal {
        data object Open : Signal

        class Text(
            val text: String,
        ) : Signal {
            override fun toString(): String = "Text(length=${text.length})"
        }

        data class Closing(
            val code: Int,
        ) : Signal

        data class Failure(
            /** 握手时插件返回的 HTTP 状态码（没有收到响应时为 null）。 */
            val status: Int?,
            val fingerprintMismatch: Boolean,
        ) : Signal

        /** [watchRoute] 发现应该换一条线路。 */
        data class SwitchTo(
            val to: HostAddress?,
        ) : Signal
    }

    /** 把 OkHttp 线程上的回调转成 [Signal]，由连接协程按顺序处理。 */
    private class SignalListener(
        private val signals: Channel<Signal>,
    ) : WebSocketListener() {
        override fun onOpen(
            webSocket: WebSocket,
            response: Response,
        ) {
            signals.trySend(Signal.Open)
        }

        override fun onMessage(
            webSocket: WebSocket,
            text: String,
        ) {
            signals.trySend(Signal.Text(text))
        }

        override fun onClosing(
            webSocket: WebSocket,
            code: Int,
            reason: String,
        ) {
            webSocket.close(NORMAL_CLOSURE, null)
            signals.trySend(Signal.Closing(code))
        }

        override fun onFailure(
            webSocket: WebSocket,
            t: Throwable,
            response: Response?,
        ) {
            signals.trySend(Signal.Failure(response?.code, t.isFingerprintMismatch()))
        }
    }

    internal companion object {
        /** protocol.md 6.0 的关闭码。 */
        const val CLOSE_REVOKED = 4401
        const val CLOSE_TRY_AGAIN = 1013
        const val CLOSE_POLICY = 1008
        private const val NORMAL_CLOSURE = 1000
        private const val HTTP_UNAUTHORIZED = 401
        private const val HTTP_TOO_MANY_REQUESTS = 429
        private const val HTTP_UNAVAILABLE = 503
        private const val EVENT_BUFFER = 256
        private val SESSION_ID = Regex("^[A-Za-z0-9_-]{1,128}$")
    }
}
