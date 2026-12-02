package io.github.qianyeeew.kite.ui.sessions

import androidx.lifecycle.viewModelScope
import io.github.qianyeeew.kite.data.api.AgentCapabilities
import io.github.qianyeeew.kite.data.api.AgentInfo
import io.github.qianyeeew.kite.data.api.ApiException
import io.github.qianyeeew.kite.data.api.Approval
import io.github.qianyeeew.kite.data.api.Attention
import io.github.qianyeeew.kite.data.api.AttentionKind
import io.github.qianyeeew.kite.data.api.AttentionRef
import io.github.qianyeeew.kite.data.api.ErrorCode
import io.github.qianyeeew.kite.data.api.ModelList
import io.github.qianyeeew.kite.data.api.ModelRef
import io.github.qianyeeew.kite.data.api.OutgoingMessage
import io.github.qianyeeew.kite.data.api.PermissionPresetList
import io.github.qianyeeew.kite.data.api.SessionStatus
import io.github.qianyeeew.kite.data.api.SessionSummary
import io.github.qianyeeew.kite.data.api.Workspace
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.live.HostLiveState
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.data.live.OfflineReason
import io.github.qianyeeew.kite.ui.FakePairer.Companion.host
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * 合并显示（ADR 0018）：同一台电脑上的 DSH 插件（h1，只有 dsh）和 host（h2，Claude Code 和 Antigravity）合在首页上，
 * 顶栏下面按 agent 过滤（设计规格 7.15）。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class MachineHomeTest {
    private val lan = HostAddress("192.168.1.5", 3190)
    private val dshHost = host("h1", "工作电脑")
    private val kiteHost = host("h2", "MY-PC", listOf(HostAddress("192.168.1.5", 3191))).copy(group = "h1")
    private val dsh = agent("dsh", "DeepSeek Harness")
    private val claude = agent("claude", "Claude Code")
    private val agy = agent("agy", "Antigravity")

    @Before
    fun setMain() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After
    fun resetMain() = Dispatchers.resetMain()

    private fun live(
        h2Online: Boolean = true,
        orphan: Boolean = false,
    ): Map<String, HostLiveState> =
        mapOf(
            "h1" to
                HostLiveState(
                    LinkStatus.Online(lan),
                    sessions =
                        listOf(
                            session("d-wait", SessionStatus.WAITING, 5, workspaceId = "dw"),
                            session("d-idle", SessionStatus.IDLE, 1, workspaceId = "dw"),
                        ).associateBy { it.sessionId },
                    attention =
                        listOfNotNull(
                            Attention("a-d", "d-wait", AttentionKind.APPROVAL, approval = Approval("bash"), createdAt = 0),
                            Attention("a-sub", "sub", AttentionKind.APPROVAL, approval = Approval("bash"), createdAt = 0).takeIf { orphan },
                        ).associateBy { it.attentionId },
                    agents = listOf(dsh),
                ),
            "h2" to
                HostLiveState(
                    if (h2Online) LinkStatus.Online(lan) else LinkStatus.Offline(OfflineReason.UNREACHABLE, 1_000),
                    sessions =
                        listOf(
                            session("c-run", SessionStatus.RUNNING, 4, agent = "claude", workspaceId = "kw"),
                            session("c-idle", SessionStatus.IDLE, 3, agent = "claude", workspaceId = "kw"),
                            session("g-idle", SessionStatus.IDLE, 2, agent = "agy"),
                        ).associateBy { it.sessionId },
                    agents = listOf(claude, agy),
                ),
        )

    private val workspaces =
        mapOf(
            "h1" to listOf(Workspace("dw", "Kite", "C:\\code\\Kite")),
            "h2" to listOf(Workspace("kw", "kite", "c:/code/kite/")),
        )

    @Test
    fun allShowsEveryAgentWithTheirNames() {
        val state = machineHomeState(listOf(dshHost, kiteHost), live(), workspaces = workspaces)!!
        assertEquals("工作电脑", state.hostName)
        assertEquals("h1", state.hostId)
        assertEquals(
            listOf("h1/d-wait", "h2/c-run", "h2/c-idle", "h2/g-idle", "h1/d-idle"),
            state.sessions.map { it.key },
        )
        assertEquals(listOf("DSH", "Claude Code", "Antigravity"), state.agentTabs.map { it.label })
        assertNull(state.filter)
        assertEquals(3, state.agentChoices.size)
        assertEquals("DSH", state.agentLabels["h1/d-wait"])
        assertEquals("Claude Code", state.agentLabels["h2/c-run"])
        // DSH 有事等你：按钮上有圆点
        assertEquals(listOf(true, false, false), state.agentTabs.map { it.waiting })
        // 进行中卡片：DSH 的审批在前，然后是 Claude Code 在运行的
        assertEquals(listOf("waiting:d-wait", "running:c-run"), state.sections.active.map { it.key })
        assertEquals(listOf("h1", "h2"), state.sections.active.map { it.hostId })
        assertTrue(state.problems.isEmpty())
    }

    @Test
    fun choosingAnAgentShowsOnlyItsSessionsAndDropsTheLabels() {
        val state = machineHomeState(listOf(dshHost, kiteHost), live(orphan = true), filter = AgentKey("h2", "claude"))!!
        assertEquals(listOf("h2/c-run", "h2/c-idle"), state.sessions.map { it.key })
        assertEquals(AgentKey("h2", "claude"), state.filter)
        assertTrue(state.agentLabels.isEmpty())
        assertTrue("选了某个 agent 时输入框下面不再选 agent", state.agentChoices.isEmpty())
        // 不属于会话的事项在 h1 上：选了 Claude Code 时不显示，DSH 的按钮上有圆点
        assertTrue(state.otherAttention.isEmpty())
        assertTrue(state.agentTabs.first { it.key.agentId == "dsh" }.waiting)

        val dshOnly = machineHomeState(listOf(dshHost, kiteHost), live(orphan = true), filter = AgentKey("h1", "dsh"))!!
        assertEquals(listOf("a-sub"), dshOnly.otherAttention.map { it.attention.attentionId })
        assertFalse("选中的按钮不画圆点", dshOnly.agentTabs.first { it.key.agentId == "dsh" }.waiting)

        // 按钮已经不在了（那条连接被删掉）：回到全部
        val gone = machineHomeState(listOf(dshHost), live(), filter = AgentKey("h2", "claude"))!!
        assertNull(gone.filter)
        assertTrue("只有一个 agent 时不显示按钮", gone.agentTabs.isEmpty())
    }

    @Test
    fun anOfflineConnectionIsNamedAndOnlyItsRowsAreStale() {
        val state = machineHomeState(listOf(dshHost, kiteHost), live(h2Online = false))!!
        // 整体仍然在线（DSH 那条连着），输入框能用
        assertTrue(state.status is LinkStatus.Online)
        assertEquals(listOf("h2"), state.problems.map { it.hostId })
        assertEquals("Claude Code、Antigravity", state.problems.single().label)
        assertTrue(state.online("h1"))
        assertFalse(state.online("h2"))
        // 那条连接断了：运行中的会话放回最近列表（结果待确认）
        assertEquals(listOf("waiting:d-wait"), state.sections.active.map { it.key })
        assertFalse(state.agentChoices.first { it.key.hostId == "h2" }.online)

        // 只有一条连接时状态提示不写名字
        val single = machineHomeState(listOf(dshHost.copy(group = null)), mapOf("h1" to HostLiveState(LinkStatus.Connecting)))!!
        assertNull(single.problems.single().label)
    }

    @Test
    fun projectsWithTheSamePathAreOneGroup() {
        val state = machineHomeState(listOf(dshHost, kiteHost), live(), workspaces = workspaces)!!
        val groups = recentGroups(state.sections.recent, HomeGrouping.PROJECT, state.projects, emptySet(), now = 10)
        val kite = groups.first { it.name == "Kite" }
        assertEquals(listOf("h2/c-idle", "h1/d-idle"), kite.sessions.map { it.key })
        // 组名和加号用领头那条连接上的项目
        assertEquals("dw", kite.workspace?.workspaceId)
        assertEquals("h1", kite.workspaceHostId)
        assertEquals("c:/code/kite", projectPathKey("C:\\code\\Kite\\"))
        assertEquals(projectPathKey("C:\\code\\Kite"), projectPathKey("c:/code/kite/"))
        assertEquals("/home/me/Kite", projectPathKey("/home/me/Kite/"))
        assertFalse("Linux 路径区分大小写", projectPathKey("/home/me/Kite") == projectPathKey("/home/me/kite"))
    }

    @Test
    fun lastAgentValuesAreReadInBothFormats() {
        assertEquals(AgentKey("h2", "claude"), parseAgentKey("h2/claude", "h1"))
        // 改动前只记了 agent id：算领头那条连接的
        assertEquals(AgentKey("h1", "agy"), parseAgentKey("agy", "h1"))
        assertNull(parseAgentKey("", "h1"))
    }

    // ---- 新任务走选中 agent 所在的连接 ----

    private val backends = mapOf("h1" to FakeCreator(), "h2" to FakeCreator())

    private inner class Targets(
        var fixed: AgentKey? = null,
        var known: Map<String, List<Workspace>> = emptyMap(),
    ) : NewTaskTargets {
        val savedAgents = mutableListOf<AgentKey>()
        val savedProjects = mutableListOf<Pair<String, String>>()

        override fun choices(): List<AgentChoice> =
            listOf(
                AgentChoice(AgentKey("h1", "dsh"), dsh, siblings = 1),
                AgentChoice(AgentKey("h2", "claude"), claude, siblings = 2),
                AgentChoice(AgentKey("h2", "agy"), agy, siblings = 2),
            )

        override val defaultHostId: String = "h1"

        override fun backend(hostId: String): SessionCreator = backends.getValue(hostId)

        override fun fixed(): AgentKey? = fixed

        override fun lastAgent(): AgentKey? = null

        override suspend fun saveLastAgent(key: AgentKey) {
            savedAgents += key
        }

        override suspend fun saveLastProject(
            hostId: String,
            value: String,
        ) {
            savedProjects += hostId to value
        }

        override fun workspaces(hostId: String): List<Workspace>? = known[hostId]
    }

    private val dshKite = ProjectPick.Existing(Workspace("dw", "Kite", "C:\\code\\Kite"), "h1")

    @Test
    fun aChosenAgentOnTheOtherConnectionUsesTheSameProjectThere() {
        val targets = Targets(fixed = AgentKey("h2", "claude"), known = mapOf("h2" to listOf(Workspace("kw", "kite", "c:/code/kite/"))))
        val flow = NewTaskFlow(CoroutineScope(UnconfinedTestDispatcher()), targets)
        flow.loadOptions()
        assertEquals(AgentKey("h2", "claude"), flow.state.value.target)
        assertTrue(flow.start("任务", dshKite))
        val h2 = backends.getValue("h2")
        assertEquals(listOf<String?>("kw"), h2.created)
        assertEquals(listOf<String?>("claude"), h2.createdAgents)
        assertTrue("同一路径已经登记过，不再登记", h2.registered.isEmpty())
        assertTrue(backends.getValue("h1").created.isEmpty())
        assertEquals(
            "h2",
            flow.state.value.started
                ?.hostId,
        )
        assertEquals(listOf("h2" to "kw"), targets.savedProjects)
        assertEquals(listOf(AgentKey("h2", "claude")), targets.savedAgents)
    }

    @Test
    fun aProjectUnknownOnTheOtherConnectionIsRegisteredFirst() {
        val flow = NewTaskFlow(CoroutineScope(UnconfinedTestDispatcher()), Targets())
        flow.loadOptions()
        flow.chooseAgent(AgentKey("h2", "agy"))
        flow.start("任务", dshKite)
        val h2 = backends.getValue("h2")
        assertEquals(listOf("C:\\code\\Kite"), h2.registered)
        assertEquals(listOf<String?>("reg-1"), h2.created)
        assertEquals(listOf<String?>("agy"), h2.createdAgents)
    }

    @Test
    fun registeringFailsWithoutCreatingASession() {
        val h2 = backends.getValue("h2")
        h2.registerError = ApiException.Http(400, ErrorCode.of("BAD_REQUEST"), null)
        val flow = NewTaskFlow(CoroutineScope(UnconfinedTestDispatcher()), Targets(fixed = AgentKey("h2", "claude")))
        flow.loadOptions()
        flow.start("任务", dshKite)
        assertEquals(CreateError.PROJECT, flow.state.value.error)
        assertTrue(h2.created.isEmpty())
        assertNull(flow.state.value.started)
    }

    @Test
    fun theProjectOnTheSameConnectionIsUsedDirectlyAndDshGetsNoAgentField() {
        val flow = NewTaskFlow(CoroutineScope(UnconfinedTestDispatcher()), Targets(fixed = AgentKey("h1", "dsh")))
        flow.loadOptions()
        flow.start("任务", dshKite)
        val h1 = backends.getValue("h1")
        assertEquals(listOf<String?>("dw"), h1.created)
        // 这条连接上只有 DSH 一个 agent：不带 agent 字段
        assertEquals(listOf<String?>(null), h1.createdAgents)
        assertEquals(listOf<String?>(null), h1.modelAgents)
    }

    @Test
    fun viewModelFollowsTheChosenAgentButton() =
        runBlocking<Unit> {
            val hosts = MutableStateFlow(listOf(dshHost, kiteHost))
            val states = MutableStateFlow(live())
            val vm = SessionListViewModel("h1", hosts, states, { backends.getValue(it) }, { PluginProjectBackend { null } })
            val all = withTimeout(5_000) { vm.state.first { it?.agentTabs?.size == 3 } }!!
            assertEquals(5, all.sessions.size)
            vm.chooseFilter(AgentKey("h2", "agy"))
            val agyOnly = withTimeout(5_000) { vm.state.first { it?.filter != null } }!!
            assertEquals(listOf("h2/g-idle"), agyOnly.sessions.map { it.key })
            assertEquals(AgentKey("h2", "agy"), vm.newTask.state.value.target)
            // 拆开显示后，这台电脑只剩 DSH：按钮不见了
            hosts.value = listOf(dshHost, kiteHost.copy(group = null))
            val split = withTimeout(5_000) { vm.state.first { it?.agentTabs?.isEmpty() == true } }!!
            assertEquals(listOf("h1/d-wait", "h1/d-idle"), split.sessions.map { it.key })
            vm.viewModelScope.coroutineContext[Job]?.cancel()
        }

    private fun agent(
        id: String,
        name: String,
    ) = AgentInfo(id, name, capabilities = AgentCapabilities(models = true, permissionPresets = true, workspaces = true))

    private fun session(
        id: String,
        status: SessionStatus,
        updatedAt: Long,
        agent: String? = null,
        workspaceId: String? = null,
    ) = SessionSummary(
        sessionId = id,
        status = status,
        updatedAt = updatedAt,
        agent = agent,
        workspaceId = workspaceId,
        attention = if (status == SessionStatus.WAITING) listOf(AttentionRef("a-d", AttentionKind.APPROVAL)) else emptyList(),
    )

    private class FakeCreator : SessionCreator {
        val created = mutableListOf<String?>()
        val createdAgents = mutableListOf<String?>()
        val modelAgents = mutableListOf<String?>()
        val registered = mutableListOf<String>()
        var registerError: Exception? = null

        override suspend fun workspaces(): List<Workspace> = emptyList()

        override suspend fun registerWorkspace(path: String): Workspace {
            registerError?.let { throw it }
            registered += path
            return Workspace("reg-${registered.size}", "Kite", path)
        }

        override suspend fun create(
            workspaceId: String?,
            agent: String?,
        ): String {
            created += workspaceId
            createdAgents += agent
            return "s_new"
        }

        override suspend fun models(agent: String?) = also { modelAgents += agent }.let { ModelList(default = null, models = emptyList()) }

        override suspend fun presets(agent: String?) = PermissionPresetList(default = null, presets = emptyList())

        override suspend fun setModel(
            sessionId: String,
            model: ModelRef,
        ) = Unit

        override suspend fun setPreset(
            sessionId: String,
            preset: String,
        ) = Unit

        override suspend fun prompt(
            sessionId: String,
            message: OutgoingMessage,
        ) = Unit
    }
}
