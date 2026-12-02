package io.github.qianyeeew.kite.ui.sessions

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.github.qianyeeew.kite.data.api.Attention
import io.github.qianyeeew.kite.data.api.ModelList
import io.github.qianyeeew.kite.data.api.ModelRef
import io.github.qianyeeew.kite.data.api.OutgoingMessage
import io.github.qianyeeew.kite.data.api.PermissionPresetList
import io.github.qianyeeew.kite.data.api.PluginApi
import io.github.qianyeeew.kite.data.api.SessionStatus
import io.github.qianyeeew.kite.data.api.SessionSummary
import io.github.qianyeeew.kite.data.api.Workspace
import io.github.qianyeeew.kite.data.host.Host
import io.github.qianyeeew.kite.data.host.machineOf
import io.github.qianyeeew.kite.data.host.machinesOf
import io.github.qianyeeew.kite.data.live.HostLiveState
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.data.live.LiveEvent
import io.github.qianyeeew.kite.data.live.OfflineException
import io.github.qianyeeew.kite.data.seen.Reconnect
import io.github.qianyeeew.kite.data.seen.SeenRecord
import io.github.qianyeeew.kite.data.seen.isUnread
import io.github.qianyeeew.kite.data.seen.offlineResults
import io.github.qianyeeew.kite.ui.attention.AttentionHandler
import io.github.qianyeeew.kite.ui.attention.AttentionResponder
import io.github.qianyeeew.kite.ui.attention.AttentionUi
import io.github.qianyeeew.kite.ui.chat.pendingAttention
import io.github.qianyeeew.kite.ui.hosts.agentsLabel
import io.github.qianyeeew.kite.ui.hosts.statusOf
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** 首页上一条不在线的连接（合并显示时状态提示要写明是哪一个，ADR 0018）。 */
data class LinkProblem(
    val hostId: String,
    val status: LinkStatus,
    /** 合并显示时写在提示前面的名字（它接的 agent）；只有一条连接时为 null。 */
    val label: String? = null,
)

/** 会话列表页的内容。首页显示的是一台电脑：一次或几次配对（合并显示，ADR 0018）。 */
data class SessionListState(
    /** 电脑名（合并显示时是领头那次配对的名字）。 */
    val hostName: String,
    /** 首页整体的状态：有一条连接在线就是在线；都不在线时是领头那条的状态。 */
    val status: LinkStatus,
    /** 已排序（[sortSessions]），按首页选的 agent 过滤过。不在线时是最后一次连接时的内容，可能已经过时。 */
    val sessions: List<HomeSession>,
    /** 电脑的时钟比手机快多少毫秒，见 [HostLiveState.clockOffsetMillis]。 */
    val clockOffsetMillis: Long = 0,
    /** 不属于列表中任何会话的待处理事项（例如子代理发起的），在列表上方单独显示。 */
    val otherAttention: List<HostAttention> = emptyList(),
    /** 首页的两段（设计规格 7.1）。默认按 [sessions] 和 [otherAttention] 算，不带项目名和事项。 */
    val sections: HomeSections = homeSessionSections(sessions, otherAttention) { null },
    /** 最近列表的分组方式。 */
    val grouping: HomeGrouping = HomeGrouping.PROJECT,
    /** 已登记的项目（只有一条连接时），用来显示项目名。 */
    val workspaces: List<Workspace> = emptyList(),
    /** 几条连接上登记的项目，按路径合在一起。 */
    val projects: ProjectIndex = ProjectIndex(mapOf("" to workspaces)),
    /** 卡片里处理事项的状态（提交中、失败）。 */
    val attentionUi: Map<String, AttentionUi> = emptyMap(),
    /** 领头那次配对的 id（App 本地的），菜单里标出当前电脑用。 */
    val hostId: String = "",
    /** 顶栏下面的 agent 按钮（设计规格 7.15）；这台电脑一共只有一个 agent 时为空，不显示这一行。 */
    val agentTabs: List<AgentTab> = emptyList(),
    /** 选中的 agent 按钮；null 是「全部」。 */
    val filter: AgentKey? = null,
    /** 「全部」时新任务可以交给的 agent（输入框下面那一行）；只有一个 agent 或选了某个 agent 时为空。 */
    val agentChoices: List<AgentChoice> = emptyList(),
    /** 「全部」而且有几个 agent 时，进行中卡片和会话行上写的 agent 名，按 [HomeSession.key]。 */
    val agentLabels: Map<String, String> = emptyMap(),
    /** 每条连接的状态。 */
    val links: Map<String, LinkStatus> = emptyMap(),
    /** 不在线的连接（状态提示，设计规格 7.15「连不上」）。 */
    val problems: List<LinkProblem> = emptyList(),
    /** 断线一段时间后重新连上，离线期间有新结果时的提示（设计规格 7.1）。 */
    val reconnect: ReconnectLine? = null,
    /** 各会话没发出去的草稿（落地方案 B3），按 [HomeSession.key]，最近列表第二行显示「草稿：…」。 */
    val drafts: Map<String, String> = emptyMap(),
) {
    /** [hostId] 这条连接现在连着。不知道这条连接时按整体的状态。 */
    fun online(hostId: String): Boolean = (links[hostId] ?: status) is LinkStatus.Online
}

/** 「刚重新连上。离线的 [offlineMillis] 里有 [results] 条新结果。」 */
data class ReconnectLine(
    val offlineMillis: Long,
    val results: Int,
)

/** 新建会话和开始新任务用到的接口（ViewModel 测试中替换成假的实现）。都是 protocol.md 里已有的接口，不在线时抛出 [OfflineException]。 */
interface SessionCreator {
    suspend fun workspaces(): List<Workspace>

    /** 登记一个已有目录为项目（`POST /v1/workspaces`，重复登记返回已有的，不建目录）。 */
    suspend fun registerWorkspace(path: String): Workspace

    /** 返回新会话的 id。[workspaceId] 为 null 时由电脑决定工作目录；[agent] 为 null 时用电脑的默认 agent。 */
    suspend fun create(
        workspaceId: String?,
        agent: String? = null,
    ): String

    suspend fun models(agent: String? = null): ModelList

    suspend fun presets(agent: String? = null): PermissionPresetList

    suspend fun setModel(
        sessionId: String,
        model: ModelRef,
    )

    suspend fun setPreset(
        sessionId: String,
        preset: String,
    )

    /** 发消息。重试时传同一个 [OutgoingMessage]（requestId 不变，插件据此去重）。 */
    suspend fun prompt(
        sessionId: String,
        message: OutgoingMessage,
    )
}

/** 通过这台主机当前在线的连接调用插件（[io.github.qianyeeew.kite.data.live.ConnectionManager.api]）。 */
class PluginSessionCreator(
    private val api: () -> PluginApi?,
) : SessionCreator {
    override suspend fun workspaces(): List<Workspace> = connected().workspaces()

    override suspend fun registerWorkspace(path: String): Workspace = connected().registerWorkspace(path).workspace

    override suspend fun create(
        workspaceId: String?,
        agent: String?,
    ): String = connected().createSession(workspaceId, agent)

    override suspend fun models(agent: String?): ModelList = connected().models(agent)

    override suspend fun presets(agent: String?): PermissionPresetList = connected().permissionPresets(agent)

    override suspend fun setModel(
        sessionId: String,
        model: ModelRef,
    ) {
        connected().setModel(sessionId, model)
    }

    override suspend fun setPreset(
        sessionId: String,
        preset: String,
    ) {
        connected().setPermissionPreset(sessionId, preset)
    }

    override suspend fun prompt(
        sessionId: String,
        message: OutgoingMessage,
    ) = connected().prompt(sessionId, message)

    private fun connected() = api() ?: throw OfflineException()
}

/**
 * 首页（m2-android.md T8、设计规格 7.1、7.15）：[hostId] 所在的那台电脑（合并显示时是几次配对，ADR 0018）的会话。
 * 会话来自各条连接的实时状态（`hello` 和之后的 `session.*` 事件），不单独请求 `/v1/sessions`。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionListViewModel(
    /** 首页显示的电脑里的一次配对（通常是领头的那次）。合并、拆开之后跟着变。 */
    private val hostId: String,
    hosts: Flow<List<Host>>,
    states: Flow<Map<String, HostLiveState>>,
    /** 每条连接的新建会话等接口。 */
    private val creators: (hostId: String) -> SessionCreator,
    projectBackends: (hostId: String) -> ProjectBackend,
    /** 回答待处理事项；合并显示时由它按事项找到所在的连接（[io.github.qianyeeew.kite.ui.attention.RoutingAttentionResponder]）。 */
    responder: AttentionResponder = AttentionResponder { _, _ -> throw OfflineException() },
    /** 事项被处理掉的事件（所有连接的，这里只看这台电脑的）。 */
    resolvedEvents: Flow<LiveEvent.AttentionResolved> = emptyFlow(),
    /** 最近列表的分组方式（存在本地设置里，见 [io.github.qianyeeew.kite.data.settings.SettingsRepository.homeGrouping]）。 */
    grouping: Flow<String?> = flowOf(null),
    private val saveGrouping: suspend (HomeGrouping) -> Unit = {},
    /** 每条连接上新任务上一次用的项目（[NO_PROJECT] 是不指定）。 */
    lastProject: (hostId: String) -> Flow<String?> = { flowOf(null) },
    private val saveLastProject: suspend (hostId: String, value: String) -> Unit = { _, _ -> },
    /** 上一次用的 agent，记在领头那次配对下面，值是 `hostId/agentId`（旧值只有 agentId，算领头那条连接的）。 */
    lastAgent: (hostId: String) -> Flow<String?> = { flowOf(null) },
    private val saveLastAgent: suspend (hostId: String, value: String) -> Unit = { _, _ -> },
    /** 各条连接上哪些结果看过（[io.github.qianyeeew.kite.data.seen.ReadTracker.records]）。 */
    seen: Flow<Map<String, SeenRecord>> = flowOf(emptyMap()),
    /** 各条连接的重连提示（[io.github.qianyeeew.kite.data.seen.ReadTracker.reconnects]）。 */
    reconnect: Flow<Map<String, Reconnect>> = flowOf(emptyMap()),
    private val onDismissReconnect: (hostId: String) -> Unit = {},
    /** 每条连接上各会话的草稿。 */
    drafts: (hostId: String) -> Flow<Map<String, String>> = { flowOf(emptyMap()) },
) : ViewModel() {
    /** 这台电脑的几次配对，领头的在前。[hostId] 已经不存在时为空。 */
    private val members: StateFlow<List<Host>> =
        hosts
            .map { list -> machinesOf(list).machineOf(hostId)?.members.orEmpty() }
            .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val live: StateFlow<Map<String, HostLiveState>> = states.stateIn(viewModelScope, SharingStarted.Eagerly, emptyMap())

    private val leadId: String get() = members.value.firstOrNull()?.hostId ?: hostId

    /** 首页选的 agent 按钮；null 是「全部」。每次打开 App 都是「全部」（用户决定），所以不存。 */
    private val filter = MutableStateFlow<AgentKey?>(null)

    /** 卡片里直接处理审批和提问，和会话页同一套提交逻辑（设计规格 7.1）。 */
    val attention =
        AttentionHandler(viewModelScope, responder, resolvedEvents.filter { event -> members.value.any { it.hostId == event.hostId } })

    /** 每条连接上登记的项目（显示项目名、按路径合组）。页面可见时刷新。 */
    private val catalogs = MachineCatalog(viewModelScope) { id -> creators(id)::workspaces }

    /** 刷新各条连接上登记的项目。 */
    fun refreshCatalog() = catalogs.refresh(members.value.map { it.hostId })

    /** 「⋯」菜单里换了分组方式。 */
    fun chooseGrouping(grouping: HomeGrouping) {
        viewModelScope.launch { saveGrouping(grouping) }
    }

    /** 选了顶栏下面的 agent 按钮（null 是「全部」，设计规格 7.15）。新任务也跟着交给它。 */
    fun chooseFilter(key: AgentKey?) {
        filter.value = key
        newTask.refreshTarget()
    }

    /** 「N 条未读」：只看未读，再点一次看全部。只在这次打开期间有效，不记住。 */
    private val unreadOnly = MutableStateFlow(false)

    fun toggleUnreadOnly() {
        unreadOnly.update { !it }
    }

    /** 用户滑动了列表：重连提示消失。 */
    fun dismissReconnect() = members.value.forEach { onDismissReconnect(it.hostId) }

    private val lastAgentValue: StateFlow<String?> =
        members
            .map { it.firstOrNull()?.hostId }
            .distinctUntilChanged()
            .flatMapLatest { lead -> lead?.let(lastAgent) ?: flowOf(null) }
            .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    private val targets =
        object : NewTaskTargets {
            override fun choices(): List<AgentChoice> = agentChoices(members.value, live.value)

            override val defaultHostId: String get() = leadId

            override fun backend(hostId: String): SessionCreator = creators(hostId)

            override fun fixed(): AgentKey? = filter.value

            override fun lastAgent(): AgentKey? = lastAgentValue.value?.let { parseAgentKey(it, leadId) }

            override suspend fun saveLastAgent(key: AgentKey) = saveLastAgent(leadId, "${key.hostId}/${key.agentId}")

            override suspend fun saveLastProject(
                hostId: String,
                value: String,
            ) = saveLastProject.invoke(hostId, value)

            override fun workspaces(hostId: String): List<Workspace>? =
                catalogs.state.value[hostId]
                    ?.workspaces
                    ?.takeIf { it.isNotEmpty() }
        }

    /** 首页底部原地展开的新任务（设计规格 7.6、7.15）。 */
    val newTask = NewTaskFlow(viewModelScope, targets)

    /** 新任务现在交给的那条连接。 */
    private fun targetHost(): String =
        newTask.state.value.target
            ?.hostId ?: leadId

    /** 新建、导入项目：用新任务现在交给的那条连接（设计规格 7.15）。 */
    val projects =
        ProjectFlow(
            viewModelScope,
            object : ProjectBackend {
                private fun backend() = projectBackends(targetHost())

                override suspend fun directories(path: String?) = backend().directories(path)

                override suspend fun createDirectory(
                    path: String,
                    name: String,
                ) = backend().createDirectory(path, name)

                override suspend fun registerWorkspace(path: String) = backend().registerWorkspace(path)
            },
        )

    private val lastProjects: Flow<Map<String, String?>> =
        members.flatMapLatest { list ->
            if (list.isEmpty()) {
                flowOf(emptyMap())
            } else {
                combine(list.map { host -> lastProject(host.hostId).map { host.hostId to it } }) { it.toMap() }
            }
        }

    /** 新任务默认的项目：新任务交给的那条连接上一次用的，见 [defaultProject]。 */
    val defaultProject: StateFlow<ProjectPick> =
        combine(
            newTask.state.map { it.target?.hostId }.distinctUntilChanged(),
            members,
            catalogs.state,
            lastProjects,
        ) { target, list, known, last ->
            val host = target ?: list.firstOrNull()?.hostId ?: hostId
            when (val pick = defaultProject(known[host]?.workspaces.orEmpty(), last[host])) {
                is ProjectPick.Existing -> pick.copy(hostId = host)
                ProjectPick.None -> pick
            }
        }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_TIMEOUT_MILLIS), ProjectPick.None)

    private val allDrafts: Flow<Map<String, String>> =
        members.flatMapLatest { list ->
            if (list.isEmpty()) {
                flowOf(emptyMap())
            } else {
                combine(
                    list.map { host -> drafts(host.hostId).map { map -> map.mapKeys { (id, _) -> sessionKey(host.hostId, id) } } },
                ) { maps -> maps.fold(emptyMap()) { acc, map -> acc + map } }
            }
        }

    /** null 表示还在读取，或者主机已经不存在。 */
    val state: StateFlow<SessionListState?> =
        combine(
            combine(members, live, filter, ::Triple),
            combine(catalogs.state, grouping, attention.ui, ::Triple),
            combine(seen, reconnect, unreadOnly, ::Triple),
            allDrafts,
        ) { (list, liveStates, chosen), (known, groupingName, attentionUi), (records, offline, onlyUnread), sessionDrafts ->
            machineHomeState(
                members = list,
                live = liveStates,
                filter = chosen,
                workspaces = known.mapValues { it.value.workspaces },
                grouping = HomeGrouping.of(groupingName),
                attentionUi = attentionUi,
                seen = records,
                reconnect = offline,
                unreadOnly = onlyUnread,
                drafts = sessionDrafts,
            )
        }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_TIMEOUT_MILLIS), null)

    /**
     * 项目创建或导入好了：在新任务里选上它（新建会话等用户写好任务再开始，不再立即创建）。
     * 刷新项目目录，让新项目出现在列表里。
     */
    fun useProject(workspace: Workspace) {
        if (projects.state.value?.workspace != workspace) return
        projects.dismiss()
        newTask.chooseProject(ProjectPick.Existing(workspace, targetHost()))
        refreshCatalog()
    }

    private companion object {
        const val STOP_TIMEOUT_MILLIS = 5_000L
    }
}

/** 记下的上一次用的 agent：`hostId/agentId`；旧值只有 agentId，算 [leadId] 那条连接的。 */
internal fun parseAgentKey(
    value: String,
    leadId: String,
): AgentKey? {
    if (value.isBlank()) return null
    val slash = value.indexOf('/')
    return if (slash > 0) AgentKey(value.substring(0, slash), value.substring(slash + 1)) else AgentKey(leadId, value)
}

/** 这台电脑上所有的 agent（按配对的先后、每个电脑端给的顺序）。 */
internal fun agentChoices(
    members: List<Host>,
    live: Map<String, HostLiveState>,
): List<AgentChoice> =
    members.flatMap { host ->
        val state = live[host.hostId]
        val agents = state?.agents.orEmpty()
        agents.map {
            AgentChoice(
                AgentKey(host.hostId, it.id),
                it,
                online = statusOf(host, state) is LinkStatus.Online,
                siblings = agents.size,
            )
        }
    }

/** 会话属于哪个 agent（旧电脑端的会话算默认 agent）。 */
private fun agentKeyOf(
    session: HomeSession,
    live: Map<String, HostLiveState>,
): AgentKey? = live[session.hostId]?.agentOf(session.session)?.let { AgentKey(session.hostId, it.id) }

/** 等你处理的会话（和进行中卡片的规则一样，见 [homeSessionSections]）。 */
private fun waiting(session: SessionSummary): Boolean = session.status == SessionStatus.WAITING || session.attention.isNotEmpty()

/**
 * 首页的内容（ADR 0018）：[members] 是这台电脑的几次配对，领头的在前；为空时（电脑已经被删掉）返回 null。
 * [filter] 是选中的 agent 按钮，它已经不在了（例如那条连接被删掉）时按「全部」。
 */
internal fun machineHomeState(
    members: List<Host>,
    live: Map<String, HostLiveState>,
    filter: AgentKey? = null,
    workspaces: Map<String, List<Workspace>> = emptyMap(),
    grouping: HomeGrouping = HomeGrouping.PROJECT,
    attentionUi: Map<String, AttentionUi> = emptyMap(),
    seen: Map<String, SeenRecord> = emptyMap(),
    reconnect: Map<String, Reconnect> = emptyMap(),
    unreadOnly: Boolean = false,
    drafts: Map<String, String> = emptyMap(),
): SessionListState? {
    val lead = members.firstOrNull() ?: return null
    val statuses = members.associate { it.hostId to statusOf(it, live[it.hostId]) }
    val overall = statuses.values.firstOrNull { it is LinkStatus.Online } ?: statuses.getValue(lead.hostId)
    val choices = agentChoices(members, live)
    val several = choices.size > 1
    val chosen = filter?.takeIf { key -> choices.any { it.key == key } }
    // 在这台手机上已经处理完的事项马上从卡片里去掉，不等插件推送
    val done = { a: Attention -> attentionUi[a.attentionId]?.resolution != null }
    val all =
        members.flatMap { host ->
            live[host.hostId]
                ?.sessions
                ?.values
                .orEmpty()
                .map { HomeSession(host.hostId, it) }
        }
    val shown = if (chosen == null) all else all.filter { agentKeyOf(it, live) == chosen }
    val orphans = members.flatMap { host -> otherAttention(live[host.hostId]).filterNot(done).map { HostAttention(host.hostId, it) } }
    val shownOrphans = if (chosen == null) orphans else orphans.filter { it.hostId == chosen.hostId }
    // 按钮上的圆点：这个 agent 有等你处理的会话；不属于会话的事项算在只有一个 agent 的那条连接上
    val waitingAgents =
        all.filter { waiting(it.session) }.mapNotNullTo(HashSet()) { agentKeyOf(it, live) } +
            orphans.mapNotNull { orphan -> choices.singleOrNull { it.key.hostId == orphan.hostId }?.key }
    val names = choices.associate { it.key to shortAgentName(it.agent) }
    val unread = shown.filter { seen[it.hostId].isUnread(it.session) }.mapTo(HashSet()) { it.key }
    val onlineOffset = members.firstOrNull { statuses[it.hostId] is LinkStatus.Online }?.let { live[it.hostId]?.clockOffsetMillis }
    val clockOffset = onlineOffset ?: live[lead.hostId]?.clockOffsetMillis ?: 0
    val lines =
        members.mapNotNull { host ->
            val r = reconnect[host.hostId] ?: return@mapNotNull null
            val sessions = live[host.hostId]?.sessions?.values.orEmpty()
            offlineResults(sessions, seen[host.hostId], r, live[host.hostId]?.clockOffsetMillis ?: 0)
                .takeIf { it > 0 }
                ?.let { ReconnectLine(r.offlineMillis, it) }
        }
    return SessionListState(
        hostName = lead.name,
        status = overall,
        sessions = shown.sortedWith(compareBy<HomeSession, SessionSummary>(sessionOrder) { it.session }.thenBy { it.key }),
        clockOffsetMillis = clockOffset,
        otherAttention = shownOrphans,
        sections =
            homeSessionSections(
                shown,
                shownOrphans,
                online = { statuses[it] is LinkStatus.Online },
                unread = unread,
                unreadOnly = unreadOnly,
            ) { item -> pendingAttention(live[item.hostId], item.session, item.sessionId).firstOrNull { !done(it) } },
        grouping = grouping,
        workspaces = members.flatMap { workspaces[it.hostId].orEmpty() },
        projects = ProjectIndex(members.associate { it.hostId to workspaces[it.hostId].orEmpty() }),
        attentionUi = attentionUi,
        hostId = lead.hostId,
        agentTabs =
            if (several) {
                choices.map {
                    AgentTab(
                        it.key,
                        names.getValue(it.key),
                        waiting =
                            it.key in waitingAgents && it.key != chosen,
                    )
                }
            } else {
                emptyList()
            },
        filter = chosen,
        agentChoices = if (several && chosen == null) choices else emptyList(),
        agentLabels =
            if (several && chosen == null) {
                shown.mapNotNull { item -> agentKeyOf(item, live)?.let(names::get)?.let { item.key to it } }.toMap()
            } else {
                emptyMap()
            },
        links = statuses,
        problems =
            members.mapNotNull { host ->
                statuses.getValue(host.hostId).takeIf { it !is LinkStatus.Online }?.let { status ->
                    LinkProblem(host.hostId, status, if (members.size > 1) agentsLabel(live[host.hostId]) ?: host.name else null)
                }
            },
        reconnect =
            lines.takeIf { it.isNotEmpty() }?.let {
                ReconnectLine(
                    it.maxOf { line ->
                        line.offlineMillis
                    },
                    it.sumOf { line -> line.results },
                )
            },
        drafts = drafts,
    )
}

/** 不属于任何会话的待处理事项：`sessionId` 不在会话列表中，也没有出现在任何会话摘要的 `attention` 里。 */
internal fun otherAttention(state: HostLiveState?): List<Attention> {
    if (state == null) return emptyList()
    val listed = state.sessions.values.flatMapTo(HashSet()) { s -> s.attention.map { it.attentionId } }
    return state.attention.values
        .filter { it.sessionId !in state.sessions && it.attentionId !in listed }
        .sortedBy { it.createdAt }
}

/** protocol.md 5.1：按「waiting → running → idle」排序，同一状态内按 `updatedAt` 倒序。不认识的状态排在最后。 */
fun sortSessions(sessions: Collection<SessionSummary>): List<SessionSummary> = sessions.sortedWith(sessionOrder)

private val sessionOrder: Comparator<SessionSummary> =
    compareBy<SessionSummary> { rank(it.status) }.thenByDescending { it.updatedAt }.thenBy { it.sessionId }

private fun rank(status: SessionStatus): Int =
    when (status) {
        SessionStatus.WAITING -> 0
        SessionStatus.RUNNING -> 1
        SessionStatus.IDLE -> 2
        SessionStatus.UNKNOWN -> 3
    }

/** 卡片里这一行对应的事项（运行中的会话没有）。 */
internal fun attentionIdOf(item: ActiveItem): String? =
    when (item) {
        is ActiveItem.Waiting -> item.attention?.attentionId
        is ActiveItem.Orphan -> item.attention.attentionId
        is ActiveItem.Running -> null
    }
