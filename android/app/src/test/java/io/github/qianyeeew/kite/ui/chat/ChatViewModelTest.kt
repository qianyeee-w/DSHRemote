package io.github.qianyeeew.kite.ui.chat

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import io.github.qianyeeew.kite.data.api.AgentCapabilities
import io.github.qianyeeew.kite.data.api.AgentInfo
import io.github.qianyeeew.kite.data.api.ApiException
import io.github.qianyeeew.kite.data.api.ApprovalDecision
import io.github.qianyeeew.kite.data.api.ContextUsage
import io.github.qianyeeew.kite.data.api.ErrorCode
import io.github.qianyeeew.kite.data.api.ForkResult
import io.github.qianyeeew.kite.data.api.GoalStatus
import io.github.qianyeeew.kite.data.api.Message
import io.github.qianyeeew.kite.data.api.MessagePage
import io.github.qianyeeew.kite.data.api.MessageRole
import io.github.qianyeeew.kite.data.api.ModelList
import io.github.qianyeeew.kite.data.api.ModelOption
import io.github.qianyeeew.kite.data.api.ModelRef
import io.github.qianyeeew.kite.data.api.OutgoingImage
import io.github.qianyeeew.kite.data.api.OutgoingMessage
import io.github.qianyeeew.kite.data.api.PermissionPresetList
import io.github.qianyeeew.kite.data.api.PlanGoal
import io.github.qianyeeew.kite.data.api.PlanStep
import io.github.qianyeeew.kite.data.api.PromptMode
import io.github.qianyeeew.kite.data.api.SessionPlan
import io.github.qianyeeew.kite.data.api.SessionStatus
import io.github.qianyeeew.kite.data.api.SessionSummary
import io.github.qianyeeew.kite.data.api.SessionUsage
import io.github.qianyeeew.kite.data.api.StepStatus
import io.github.qianyeeew.kite.data.api.TextPart
import io.github.qianyeeew.kite.data.api.TotalUsage
import io.github.qianyeeew.kite.data.api.Turn
import io.github.qianyeeew.kite.data.api.TurnResult
import io.github.qianyeeew.kite.data.api.Workspace
import io.github.qianyeeew.kite.data.chat.OutgoingStatus
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.image.ImageSupport
import io.github.qianyeeew.kite.data.live.HostLiveState
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.data.live.OfflineException
import io.github.qianyeeew.kite.data.live.SessionEvent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

/** 会话详情：订阅和重新读取、分页、发消息（插话 / 排队、失败重试）、停止、切换模型和权限模式。 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelTest {
    private val address = HostAddress("192.168.1.5", 3190)
    private val states = MutableStateFlow(live(SessionStatus.IDLE))
    private val backend = FakeBackend()

    @Before
    fun setMain() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After
    fun resetMain() = Dispatchers.resetMain()

    @Test
    fun subscribesOnlyWhileVisibleAndLoadsLatestPageOnResync() {
        val vm = viewModel()
        assertEquals(0, backend.subscriptions)
        vm.onVisible()
        vm.onVisible()
        assertEquals(1, backend.subscriptions)

        backend.pages[null] = MessagePage(listOf(msg("m1"), msg("m2")), hasMore = true, cursor = "c1")
        backend.push(SessionEvent.Resync(SESSION))
        assertEquals(listOf("m1", "m2"), vm.keys())
        assertTrue(vm.state.value.loaded)
        assertTrue(vm.state.value.hasMore)

        backend.push(upsert(msg("m3"), 1))
        assertEquals(listOf("m1", "m2", "m3"), vm.keys())

        // 显示了两次（会话页和计划页），两次都隐藏了才取消订阅
        vm.onHidden()
        assertEquals(1, backend.active)
        vm.onHidden()
        assertEquals(0, backend.active)
    }

    @Test
    fun failedLoadCanBeRetried() {
        val vm = viewModel().also { it.onVisible() }
        backend.failNext = true
        backend.push(SessionEvent.Resync(SESSION))
        assertTrue(vm.state.value.loadFailed)
        assertFalse(vm.state.value.loaded)

        backend.pages[null] = MessagePage(listOf(msg("m1")), hasMore = false, cursor = null)
        vm.retryLoad()
        assertFalse(vm.state.value.loadFailed)
        assertEquals(listOf("m1"), vm.keys())
    }

    @Test
    fun olderPagesArePrepended() {
        val vm = visible(MessagePage(listOf(msg("m3")), hasMore = true, cursor = "c1"))
        backend.pages["c1"] = MessagePage(listOf(msg("m1"), msg("m2")), hasMore = false, cursor = null)
        vm.loadOlder()
        assertEquals(listOf("m1", "m2", "m3"), vm.keys())
        assertFalse(vm.state.value.hasMore)
        // 没有更多时不再请求
        val requests = backend.pageRequests.size
        vm.loadOlder()
        assertEquals(requests, backend.pageRequests.size)
    }

    @Test
    fun sendWhileRunningAlwaysSteersAndStartsImmediatelyWhenIdle() {
        val vm = visible()
        assertTrue(vm.send("空闲时"))
        assertEquals(PromptMode.QUEUE, backend.prompts.last().mode)

        states.value = live(SessionStatus.RUNNING)
        assertTrue(vm.state.value.running)
        assertTrue(vm.send("插话"))
        assertEquals(PromptMode.STEER, backend.prompts.last().mode)

        assertFalse(vm.send("   "))
        assertFalse(vm.send("x".repeat(OutgoingMessage.MAX_TEXT + 1)))
    }

    @Test
    fun projectNameComesFromTheRegisteredWorkspaceOrTheDirectory() {
        val session = SessionSummary("s", "标题", workspaceId = "w1", cwd = "/home/u/code/kite", updatedAt = 0)
        assertEquals("Kite", projectName(session, listOf(Workspace("w1", "Kite", "/home/u/code/kite"))))
        assertEquals("kite", projectName(session, emptyList()))
        assertEquals(null, projectName(session.copy(cwd = null), emptyList()))
        assertEquals(null, projectName(null, emptyList()))
    }

    @Test
    fun cannotSendBeforeHistoryIsLoadedOrWhileOffline() {
        val vm = viewModel()
        vm.onVisible()
        assertFalse("还没读到历史", vm.send("hi"))
        // 重新读取时要有一页历史；没有时假后端会抛出测试框架之外的异常，算到后面的测试头上
        backend.pages[null] = MessagePage(emptyList(), hasMore = false, cursor = null)
        backend.push(SessionEvent.Resync(SESSION))
        states.value = mapOf("h1" to HostLiveState(LinkStatus.Connecting))
        assertFalse("不在线", vm.send("hi"))
        assertTrue(backend.prompts.isEmpty())
    }

    @Test
    fun localMessageShowsStatusAndDisappearsWhenItAppearsInTheLog() {
        val vm = visible(MessagePage(listOf(msg("u0", "你好", MessageRole.USER)), hasMore = false, cursor = null))
        backend.promptGate = CompletableDeferred()
        vm.send("你好")
        assertEquals(OutgoingStatus.SENDING, vm.locals().single().status)
        backend.promptGate!!.complete(Unit)
        assertEquals(OutgoingStatus.SENT, vm.locals().single().status)

        // 历史里原来就有一条「你好」，不算；新出现的「你好」才对应这条本地消息
        backend.push(upsert(msg("u1", "你好", MessageRole.USER), 1))
        assertTrue(vm.locals().isEmpty())
        assertEquals(listOf("u0", "u1"), vm.keys())
    }

    @Test
    fun failedSendIsRetriedWithTheSameRequestId() {
        val vm = visible()
        backend.promptError = ApiException.Network(IOException("x"), maybeDelivered = false)
        vm.send("重要的消息")
        val failed = vm.locals().single()
        assertEquals(OutgoingStatus.FAILED, failed.status)

        backend.promptError = null
        vm.retrySend(failed.outgoing.requestId)
        assertEquals(OutgoingStatus.SENT, vm.locals().single().status)
        assertEquals(2, backend.prompts.size)
        assertEquals(backend.prompts[0].requestId, backend.prompts[1].requestId)
    }

    @Test
    fun sameTextSentTwiceMatchesInOrder() {
        val vm = visible()
        vm.send("继续")
        vm.send("继续")
        val first = vm.locals()[0].outgoing.requestId
        backend.push(upsert(msg("u1", "继续", MessageRole.USER), 1))
        assertEquals(1, vm.locals().size)
        assertTrue(
            vm
                .locals()
                .single()
                .outgoing.requestId != first,
        )
    }

    @Test
    fun cancelAndPickerErrorsBecomeNotices() {
        val vm = visible()
        vm.cancelRun()
        assertEquals(1, backend.cancels)
        assertNull(vm.notice.value)

        backend.offline = true
        vm.cancelRun()
        assertEquals(ChatNotice.OFFLINE, vm.notice.value)
        vm.dismissNotice()
        vm.openModels()
        assertEquals(Picker.Closed, vm.picker.value)
        assertEquals(ChatNotice.OFFLINE, vm.notice.value)
    }

    @Test
    fun modelAndPresetPickers() {
        val vm = visible()
        vm.openModels()
        assertEquals(Picker.Models(backend.models), vm.picker.value)
        vm.chooseModel(ModelRef("p", "m2"))
        assertEquals(Picker.Closed, vm.picker.value)
        assertEquals(listOf(ModelRef("p", "m2")), backend.modelChanges)

        vm.openPresets()
        assertEquals(Picker.Presets(backend.presets), vm.picker.value)
        vm.choosePreset("read-only")
        assertEquals(listOf("read-only"), backend.presetChanges)
    }

    /** 设计规格 6.10：一次只展开一个；点另一个触发项换成它的选项，再点一次同一个收起。 */
    @Test
    fun pickerSwitchesBetweenKindsAndClosesOnSecondTap() {
        val vm = visible()
        vm.openModels()
        assertEquals(PickerKind.MODELS, vm.picker.value.kind)
        vm.openPresets()
        assertEquals(Picker.Presets(backend.presets), vm.picker.value)
        vm.openPresets()
        assertEquals(Picker.Closed, vm.picker.value)
        vm.openModels()
        vm.closePicker()
        assertEquals(Picker.Closed, vm.picker.value)
    }

    @Test
    fun itemKeysAreUniqueEvenIfADraftIdIsReused() {
        val vm = visible()
        backend.push(upsert(msg("draft:1", "a", draft = true), 1))
        backend.push(SessionEvent.Upsert(SESSION, 1, msg("m1", "a"), replaces = "draft:1"))
        backend.push(upsert(msg("draft:1", "b", draft = true), 1))
        val keys = vm.keys()
        assertEquals(keys.toSet().size, keys.size)
        assertEquals("draft:1", keys.first())
    }

    @Test
    fun pendingAttentionBelongsToThisSessionOrIsListedInItsSummary() {
        val own = attention("a1", SESSION, createdAt = 2)
        val subagent = attention("a2", "subagent-1", createdAt = 1)
        val other = attention("a3", "s9", createdAt = 0)
        val summary =
            SessionSummary(
                sessionId = SESSION,
                status = SessionStatus.WAITING,
                updatedAt = 0,
                attention =
                    listOf(
                        io.github.qianyeeew.kite.data.api
                            .AttentionRef("a2", io.github.qianyeeew.kite.data.api.AttentionKind.APPROVAL),
                    ),
            )
        val host =
            HostLiveState(
                LinkStatus.Online(address),
                mapOf(SESSION to summary),
                listOf(own, subagent, other).associateBy { it.attentionId },
            )
        assertEquals(listOf("a2", "a1"), pendingAttention(host, summary, SESSION).map { it.attentionId })

        states.value = mapOf("h1" to host)
        val vm = visible()
        assertEquals(
            listOf("a2", "a1"),
            vm.state.value.attention
                .map { it.attentionId },
        )
        // 本地已经确认结束的事项（例如回答成功、409）立即收起，不等实时流
        vm.attention.decide(own, ApprovalDecision.ALLOW)
        assertEquals(
            listOf("a2"),
            vm.state.value.attention
                .map { it.attentionId },
        )
    }

    @Test
    fun attentionHandledElsewhereIsNoticedOnlyIfItWasOnThisPage() {
        val own = attention("a1", SESSION, createdAt = 0)
        states.value =
            mapOf(
                "h1" to HostLiveState(LinkStatus.Online(address), live(SessionStatus.WAITING).getValue("h1").sessions, mapOf("a1" to own)),
            )
        val vm = visible()
        assertEquals(
            listOf("a1"),
            vm.state.value.attention
                .map { it.attentionId },
        )

        // 别的会话的事项被处理：不提示
        resolved.tryEmit(
            io.github.qianyeeew.kite.data.live.LiveEvent.AttentionResolved(
                "h1",
                "a9",
                "s9",
                io.github.qianyeeew.kite.data.live.ResolvedBy.OTHER,
            ),
        )
        assertNull(vm.attention.notice.value)

        // 这个页面上的事项在 Desktop 上被处理（实时连接先从状态里删掉，再发事件）
        states.value = mapOf("h1" to states.value.getValue("h1").copy(attention = emptyMap()))
        resolved.tryEmit(
            io.github.qianyeeew.kite.data.live.LiveEvent.AttentionResolved(
                "h1",
                "a1",
                SESSION,
                io.github.qianyeeew.kite.data.live.ResolvedBy.OTHER,
            ),
        )
        assertTrue(
            vm.state.value.attention
                .isEmpty(),
        )
        assertEquals(io.github.qianyeeew.kite.ui.attention.Resolution.ELSEWHERE, vm.attention.notice.value)
    }

    // ---- 工具 ----

    private fun attention(
        id: String,
        sessionId: String,
        createdAt: Long,
    ) = io.github.qianyeeew.kite.data.api.Attention(
        id,
        sessionId,
        io.github.qianyeeew.kite.data.api.AttentionKind.APPROVAL,
        approval =
            io.github.qianyeeew.kite.data.api
                .Approval("bash"),
        createdAt = createdAt,
    )

    /**
     * 落地方案 B3 的反向用例：请求发出后回应丢了，状态是「不确定是否送达」，**不会自动再发**；
     * 只有用户点「重发」才发第二次，并且沿用同一个 requestId。
     */
    @Test
    fun lostResponseIsUncertainAndNeverResentAutomatically() =
        runTest {
            Dispatchers.setMain(StandardTestDispatcher(testScheduler))
            val vm = visible()
            runCurrent()
            backend.promptError = ApiException.Network(IOException("x"), maybeDelivered = true)
            vm.send("重要的消息")
            runCurrent()
            assertEquals(OutgoingStatus.UNCERTAIN, vm.locals().single().status)
            // 过了很久、断线又重连，都不会自己再发
            backend.promptError = null
            advanceTimeBy(30 * 60_000L)
            backend.push(SessionEvent.Resync(SESSION))
            runCurrent()
            assertEquals(1, backend.prompts.size)
            assertEquals(OutgoingStatus.UNCERTAIN, vm.locals().single().status)

            vm.retrySend(
                vm
                    .locals()
                    .single()
                    .outgoing.requestId,
            )
            runCurrent()
            assertEquals(2, backend.prompts.size)
            assertEquals(backend.prompts[0].requestId, backend.prompts[1].requestId)
            assertEquals(OutgoingStatus.SENT, vm.locals().single().status)
            clear(vm)
        }

    /** 「查看」：重新读最新一页。消息其实到了就消失；还没看到就提示，由用户决定要不要重发。 */
    @Test
    fun checkingAnUncertainMessage() {
        val vm = visible()
        backend.promptError = ApiException.BadResponse("Accepted")
        vm.send("其实到了")
        vm.send("真的丢了")
        assertEquals(listOf(OutgoingStatus.UNCERTAIN, OutgoingStatus.UNCERTAIN), vm.locals().map { it.status })
        val (arrived, lost) = vm.locals()

        backend.pages[null] = MessagePage(listOf(msg("u9", "其实到了", MessageRole.USER)), hasMore = false, cursor = null)
        vm.checkSend(arrived.outgoing.requestId)
        assertEquals(listOf(lost.outgoing.requestId), vm.locals().map { it.outgoing.requestId })
        assertNull(vm.notice.value)

        vm.checkSend(lost.outgoing.requestId)
        assertEquals(ChatNotice.NOT_IN_SESSION, vm.notice.value)
        assertEquals(OutgoingStatus.UNCERTAIN, vm.locals().single().status)
        assertEquals(2, backend.prompts.size)
    }

    /** 新任务的第一条消息不确定是否送到：会话里也是「不确定是否送达」。 */
    @Test
    fun uncertainFirstMessageFromNewTask() {
        val first = OutgoingMessage("给通知加按钮", PromptMode.QUEUE)
        val vm =
            ChatViewModel(
                "h1",
                SESSION,
                states,
                backend,
                { _, _ -> },
                resolved,
                handoff = ChatHandoff.FailedFirstMessage(first, OutgoingStatus.UNCERTAIN),
            )
        assertEquals(OutgoingStatus.UNCERTAIN, vm.locals().single().status)
        assertTrue(backend.prompts.isEmpty())
    }

    /** 草稿（落地方案 B3）：打开时恢复；停顿后保存；离开时把还没存的立即存掉；放回输入框的文字也存成草稿。 */
    @Test
    fun draftsAreRestoredAndSaved() =
        runTest {
            Dispatchers.setMain(StandardTestDispatcher(testScheduler))
            val saved = mutableListOf<String>()
            val vm =
                ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved, storedDraft = flowOf("写了一半"), saveDraft = {
                    saved +=
                        it
                })
            runCurrent()
            assertEquals("写了一半", vm.restoredDraft.value)
            vm.draftChanged("写了一半，")
            vm.draftChanged("写了一半，继续")
            advanceTimeBy(100)
            assertEquals(emptyList<String>(), saved)
            advanceTimeBy(1_000)
            assertEquals(listOf("写了一半，继续"), saved)
            // 清空（发出去了）马上删掉
            vm.draftChanged("")
            runCurrent()
            assertEquals(listOf("写了一半，继续", ""), saved)
            // 还没到存的时候就离开了
            vm.draftChanged("最后几个字")
            clear(vm)
            assertEquals("最后几个字", saved.last())

            val notSent = mutableListOf<String>()
            ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved, handoff = ChatHandoff.NotSent("任务"), saveDraft = {
                notSent +=
                    it
            })
            assertEquals(listOf("任务"), notSent)
        }

    /**
     * 落地方案 C1：另开对话成功后给出新会话和那条消息的文字；失败后可以重试，重试沿用同一个 requestId
     * （插件据此去重，不会分出两个）；进行中再点不会再发。
     */
    @Test
    fun forkRetriesWithTheSameRequestIdAndNeverTwiceAtOnce() {
        val vm = visible()
        backend.forkError = ApiException.Network(IOException("x"))
        vm.startFork(3, "用第一种")
        assertEquals(ForkState.Failed(3), vm.fork.value)
        backend.forkError = null
        backend.forkGate = CompletableDeferred()
        vm.startFork(3, "用第一种")
        assertEquals(ForkState.Running(3), vm.fork.value)
        vm.startFork(3, "用第一种")
        vm.consumeFork()
        assertEquals(ForkState.Running(3), vm.fork.value)
        backend.forkGate!!.complete(Unit)
        assertEquals(ForkState.Done("session-child2", "用第一种", true), vm.fork.value)
        assertEquals(2, backend.forks.size)
        assertEquals(backend.forks[0], backend.forks[1])
        vm.consumeFork()
        assertEquals(ForkState.Idle, vm.fork.value)
        // 成功之后再从同一轮另开是新的一次
        vm.startFork(3, "用第一种")
        assertNotEquals(backend.forks[0].second, backend.forks[2].second)
    }

    /** 新会话：那条消息的文字放进输入框（存成草稿）；没归到原来的项目时提示一句。 */
    @Test
    fun forkedSessionStartsWithTheTextAndWarnsWhenNotInTheProject() {
        val saved = mutableListOf<String>()
        val vm =
            ChatViewModel(
                "h1",
                SESSION,
                states,
                backend,
                { _, _ -> },
                resolved,
                handoff =
                    ChatHandoff.Forked(
                        "用第一种",
                        workspaceAttached = false,
                    ),
                saveDraft = {
                    saved +=
                        it
                },
            )
        assertEquals("用第一种", vm.initialDraft)
        assertEquals(listOf("用第一种"), saved)
        assertEquals(ChatNotice.FORK_NOT_IN_PROJECT, vm.notice.value)
        assertTrue(backend.prompts.isEmpty())
        val attached =
            ChatViewModel(
                "h1",
                SESSION,
                states,
                backend,
                { _, _ -> },
                resolved,
                handoff = ChatHandoff.Forked("x", workspaceAttached = true),
            )
        assertNull(attached.notice.value)
    }

    /** 落地方案 B5：订阅生效（Resync）时读计划，之后按推送整条替换；读不到时保留上一次的。 */
    @Test
    fun planIsReadOnResyncAndReplacedByPushes() {
        backend.plan = SessionPlan(steps = listOf(PlanStep("跑测试", StepStatus.IN_PROGRESS)))
        val vm = visible()
        assertEquals(1, backend.planReads)
        assertEquals(backend.plan, vm.state.value.plan)
        val pushed = SessionPlan(goal = PlanGoal("目标", GoalStatus.ACTIVE))
        backend.push(SessionEvent.PlanUpdated(SESSION, pushed))
        assertEquals(pushed, vm.state.value.plan)
        assertEquals(1, backend.planReads)
        // 重连：再读一次；读不到时保留
        backend.plan = null
        backend.push(SessionEvent.Resync(SESSION))
        assertEquals(2, backend.planReads)
        assertEquals(pushed, vm.state.value.plan)
    }

    /** 会话页和计划页共用视图模型：都不可见了才取消订阅。 */
    @Test
    fun subscriptionLastsUntilEveryPageIsHidden() {
        val vm = visible()
        vm.onVisible()
        assertEquals(1, backend.active)
        vm.onHidden()
        assertEquals(1, backend.active)
        vm.onHidden()
        assertEquals(0, backend.active)
        // 多调一次不会变成负数：之后再显示照常订阅
        vm.onHidden()
        vm.onVisible()
        assertEquals(1, backend.active)
        vm.onHidden()
        assertEquals(0, backend.active)
    }

    /** 落地方案 B4：打开会话、一轮结束时读用量（不轮询）；读不到时保留上一次的，不清空。 */
    @Test
    fun usageIsReadWhenOpeningAndWhenATurnEnds() {
        backend.usage = SessionUsage(ContextUsage(21, 1_000), TotalUsage(10, 5, 0, 0))
        val vm = visible()
        assertEquals(1, backend.usageReads)
        assertEquals(backend.usage, vm.state.value.usage)
        // 一轮开始：不读；结束：读
        backend.push(SessionEvent.TurnUpdated(SESSION, Turn(2, startedAt = 1)))
        assertEquals(1, backend.usageReads)
        backend.usage = SessionUsage(ContextUsage(40, 1_000), TotalUsage(20, 10, 0, 0))
        backend.push(SessionEvent.TurnUpdated(SESSION, Turn(2, startedAt = 1, endedAt = 5, result = TurnResult.COMPLETED)))
        assertEquals(2, backend.usageReads)
        assertEquals(
            40L,
            vm.state.value.usage
                ?.context
                ?.tokens,
        )
        // 读不到（例如旧插件、断线）：保留上一次的
        backend.usage = null
        vm.refreshUsage()
        assertEquals(3, backend.usageReads)
        assertEquals(
            40L,
            vm.state.value.usage
                ?.context
                ?.tokens,
        )
    }

    private val resolved =
        kotlinx.coroutines.flow.MutableSharedFlow<io.github.qianyeeew.kite.data.live.LiveEvent.AttentionResolved>(
            extraBufferCapacity = 8,
        )

    /** 新任务的第一条消息没发出去：会话里是发送失败的气泡，重试沿用同一个 requestId。 */
    @Test
    fun failedFirstMessageFromNewTaskIsRetriedWithTheSameRequestId() {
        val first = OutgoingMessage("给通知加按钮", PromptMode.QUEUE)
        states.value = live(SessionStatus.IDLE)
        val vm = ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved, handoff = ChatHandoff.FailedFirstMessage(first))
        val local =
            vm.state.value.items
                .filterIsInstance<ChatItem.Local>()
                .single()
                .local
        assertEquals(OutgoingStatus.FAILED, local.status)
        assertEquals(first.requestId, local.outgoing.requestId)
        assertNull(vm.initialDraft)
        vm.retrySend(first.requestId)
        assertEquals(first.requestId, backend.prompts.single().requestId)
    }

    /** 其实已经送到了：第一次读到历史时按文字对应上，失败气泡消失，不会重复显示。 */
    @Test
    fun failedFirstMessageThatActuallyArrivedDisappearsOnFirstLoad() {
        val first = OutgoingMessage("给通知加按钮", PromptMode.QUEUE)
        backend.pages[null] = MessagePage(listOf(msg("u1", "给通知加按钮", MessageRole.USER)), hasMore = false, cursor = null)
        val vm = ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved, handoff = ChatHandoff.FailedFirstMessage(first))
        vm.onVisible()
        backend.push(SessionEvent.Resync(SESSION))
        assertTrue(
            vm.state.value.items
                .none { it is ChatItem.Local },
        )
    }

    /** 模型或审批方式没设置成功：消息还没发，文字放回输入框并提示。 */
    @Test
    fun notSentTextComesBackAsADraftWithANotice() {
        val vm = ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved, handoff = ChatHandoff.NotSent("任务"))
        assertEquals("任务", vm.initialDraft)
        assertEquals(ChatNotice.SETUP_FAILED, vm.notice.value)
        assertTrue(
            vm.state.value.items
                .isEmpty(),
        )
        assertTrue(backend.prompts.isEmpty())
    }

    /** 和离开页面时一样清掉视图模型（触发 onCleared）。 */
    private fun clear(vm: ChatViewModel) {
        val store = ViewModelStore()
        ViewModelProvider(
            store,
            object : ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : ViewModel> create(modelClass: Class<T>): T = vm as T
            },
        )[ChatViewModel::class.java]
        store.clear()
    }

    // ---------------------------------------------------------------- 图片（落地方案 C2）

    private fun pic(key: String) = OutgoingImage(key, OutgoingImage.JPEG, byteArrayOf(1, 2, 3), 10, 10)

    private fun source(key: String?): suspend () -> OutgoingImage? = { key?.let(::pic) }

    private fun withModels(
        images: Boolean?,
        imageInput: Boolean = true,
    ) {
        backend.models =
            ModelList(
                default = ModelRef("p", "m"),
                models = listOf(ModelOption("p", "P", "m", "M", images = images), ModelOption("p", "P", "t", "T", images = false)),
                imageInput = imageInput,
            )
    }

    private fun ChatViewModel.imageKeys() = state.value.images.map { it.key }

    @Test
    fun imagesAreSentWithTheMessageAndLeaveTheComposer() {
        withModels(images = true)
        val vm = visible()
        assertEquals(ImageSupport.YES, vm.state.value.imageSupport)
        vm.addImages(listOf(source("a"), source("b")))
        assertEquals(listOf("a", "b"), vm.imageKeys())
        assertEquals(0, vm.state.value.preparingImages)

        assertTrue(vm.send("看图"))
        assertEquals(
            listOf("a", "b"),
            backend.prompts
                .single()
                .images
                .map { it.key },
        )
        assertEquals(emptyList<String>(), vm.imageKeys())
        // 还没出现在会话里时，本地气泡带着图片
        assertEquals(
            listOf("a", "b"),
            vm
                .locals()
                .single()
                .outgoing.images
                .map { it.key },
        )

        // 只有图片、没有文字也能发
        vm.addImages(listOf(source("c")))
        assertTrue(vm.send(""))
        assertEquals("", backend.prompts.last().text)
        assertFalse("没字也没图不能发", vm.send("  "))
    }

    @Test
    fun atMostFourImagesAndUnreadableOnesAreReported() {
        withModels(images = null)
        val vm = visible()
        assertEquals(ImageSupport.UNKNOWN, vm.state.value.imageSupport)
        vm.addImages(listOf(source("a"), source(null), source("c")))
        assertEquals(listOf("a", "c"), vm.imageKeys())
        assertEquals(ChatNotice.IMAGE_UNREADABLE, vm.notice.value)
        vm.addImages((1..5).map { source("x$it") })
        assertEquals(listOf("a", "c", "x1", "x2"), vm.imageKeys())
        assertEquals(0, vm.state.value.imageSlots)
        vm.removeImage("c")
        assertEquals(listOf("a", "x1", "x2"), vm.imageKeys())
    }

    @Test
    fun oldPluginOrUnknownCapabilityKeepsThePlusUnavailable() {
        withModels(images = true, imageInput = false)
        val vm = visible()
        assertEquals(ImageSupport.OLD_PLUGIN, vm.state.value.imageSupport)
        vm.addImages(listOf(source("a")))
        assertEquals(emptyList<String>(), vm.imageKeys())
        vm.explainImages()
        assertEquals(ChatNotice.IMAGES_OLD_PLUGIN, vm.notice.value)

        // 读不到模型列表时还不确定，也不让加
        backend.offline = true
        val unknown = ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved).also { it.onVisible() }
        assertEquals(ImageSupport.CHECKING, unknown.state.value.imageSupport)
        unknown.explainImages()
        assertEquals(ChatNotice.IMAGES_CHECKING, unknown.notice.value)
    }

    @Test
    fun switchingToATextOnlyModelStopsSendingImages() {
        withModels(images = true)
        val vm = visible()
        vm.addImages(listOf(source("a")))
        states.value = live(SessionStatus.IDLE, model = ModelRef("p", "t"))
        assertEquals(ImageSupport.TEXT_ONLY_MODEL, vm.state.value.imageSupport)
        assertFalse(vm.send("看图"))
        assertEquals(ChatNotice.IMAGES_NOT_SUPPORTED, vm.notice.value)
        assertTrue(backend.prompts.isEmpty())
        assertEquals("图片留在输入框里", listOf("a"), vm.imageKeys())
    }

    @Test
    fun rejectedImagesGoBackToTheComposer() {
        withModels(images = null)
        val vm = visible()
        vm.addImages(listOf(source("a"), source("b")))
        backend.promptError = ApiException.Http(400, ErrorCode.IMAGES_NOT_SUPPORTED, "当前模型看不了图片")
        assertTrue(vm.send("看图"))
        // 消息肯定没发出：气泡去掉，文字和图片放回输入框，说明原因
        assertTrue(vm.locals().isEmpty())
        assertEquals("看图", vm.returnedText.value)
        assertEquals(listOf("a", "b"), vm.imageKeys())
        assertEquals(ChatNotice.IMAGES_NOT_SUPPORTED, vm.notice.value)
        // DSH 说这个模型看不了图：加号随之不可用
        assertEquals(ImageSupport.TEXT_ONLY_MODEL, vm.state.value.imageSupport)
        vm.consumeReturnedText()
        assertNull(vm.returnedText.value)
        // 假的后台只有一条推送通道：先让这个页面停止订阅
        vm.onHidden()

        withModels(images = true)
        val other = visible()
        other.addImages(listOf(source("c")))
        backend.promptError = ApiException.Http(400, ErrorCode.IMAGE_INVALID, "图片已损坏")
        assertTrue(other.send(""))
        assertTrue(other.locals().isEmpty())
        assertNull("没有文字时不放回空字符串", other.returnedText.value)
        assertEquals(listOf("c"), other.imageKeys())
        assertEquals(ChatNotice.IMAGE_INVALID, other.notice.value)
        assertEquals(ImageSupport.YES, other.state.value.imageSupport)
    }

    @Test
    fun otherFailuresWithImagesStayAsFailedBubbles() {
        withModels(images = true)
        val vm = visible()
        vm.addImages(listOf(source("a")))
        backend.promptError = ApiException.Http(502, ErrorCode.DSH_ERROR, null)
        assertTrue(vm.send("看图"))
        // 不是因为图片：照旧显示成失败的气泡，重试时带着同样的图片
        assertEquals(OutgoingStatus.FAILED, vm.locals().single().status)
        assertEquals(emptyList<String>(), vm.imageKeys())
        backend.promptError = null
        vm.retrySend(
            vm
                .locals()
                .single()
                .outgoing.requestId,
        )
        assertEquals(
            listOf("a"),
            backend.prompts
                .last()
                .images
                .map { it.key },
        )
        assertEquals(backend.prompts[0].requestId, backend.prompts[1].requestId)
    }

    @Test
    fun notSentHandoffBringsBackImagesAndReason() {
        withModels(images = true)
        val vm =
            ChatViewModel(
                "h1",
                SESSION,
                states,
                backend,
                { _, _ -> },
                resolved,
                handoff = ChatHandoff.NotSent("看图", listOf(pic("a")), ChatNotice.IMAGE_INVALID),
            )
        assertEquals("看图", vm.initialDraft)
        assertEquals(listOf("a"), vm.imageKeys())
        assertEquals(ChatNotice.IMAGE_INVALID, vm.notice.value)
    }

    @Test
    fun agentWithoutSteerQueuesMessagesSentWhileRunningAndListsAreReadForTheSessionsAgent() {
        val vm = visible()
        val host =
            AgentInfo("claude-code", "Claude Code", capabilities = AgentCapabilities(models = true, steer = false, thinkingLevels = true))
        val other = AgentInfo("antigravity", "Antigravity", capabilities = AgentCapabilities(models = true, steer = true))
        states.value =
            mapOf(
                "h1" to
                    HostLiveState(
                        LinkStatus.Online(address),
                        sessions =
                            mapOf(
                                SESSION to
                                    SessionSummary(
                                        sessionId = SESSION,
                                        status = SessionStatus.RUNNING,
                                        updatedAt = 0,
                                        agent = "claude-code",
                                    ),
                            ),
                        agents = listOf(other, host),
                    ),
            )
        assertTrue(vm.state.value.capabilities.thinkingLevels)
        assertFalse(vm.state.value.capabilities.fork)
        // 电脑有多个 agent：顶栏写这个会话属于哪个
        assertEquals("Claude Code", vm.state.value.agentName)
        assertTrue(vm.send("运行中再发"))
        assertEquals(PromptMode.QUEUE, backend.prompts.last().mode)
        vm.openModels()
        assertEquals("claude-code", backend.modelAgents.last())
    }

    private fun viewModel() = ChatViewModel("h1", SESSION, states, backend, { _, _ -> }, resolved)

    private fun visible(page: MessagePage = MessagePage(emptyList(), hasMore = false, cursor = null)): ChatViewModel {
        backend.pages[null] = page
        return viewModel().also {
            it.onVisible()
            backend.push(SessionEvent.Resync(SESSION))
        }
    }

    private fun live(
        status: SessionStatus,
        model: ModelRef? = null,
    ) = mapOf(
        "h1" to
            HostLiveState(
                LinkStatus.Online(address),
                sessions = mapOf(SESSION to SessionSummary(sessionId = SESSION, status = status, updatedAt = 0, model = model)),
            ),
    )

    private fun ChatViewModel.keys() =
        state.value.items
            .filterIsInstance<ChatItem.Entry>()
            .map { it.key }

    private fun ChatViewModel.locals() =
        state.value.items
            .filterIsInstance<ChatItem.Local>()
            .map { it.local }

    private fun msg(
        id: String,
        text: String = id,
        role: MessageRole = MessageRole.ASSISTANT,
        draft: Boolean = false,
    ) = Message(id = id, role = role, parts = listOf(TextPart(text)), createdAt = 0, draft = draft)

    private fun upsert(
        message: Message,
        rev: Long,
    ) = SessionEvent.Upsert(SESSION, rev, message, replaces = null)

    private class FakeBackend : ChatBackend {
        private val events = Channel<SessionEvent>(Channel.UNLIMITED)
        var subscriptions = 0
        var active = 0
        val modelAgents = mutableListOf<String?>()
        val pages = mutableMapOf<String?, MessagePage>()
        val pageRequests = mutableListOf<String?>()
        var failNext = false
        var offline = false
        val prompts = mutableListOf<OutgoingMessage>()
        var promptError: Exception? = null
        var promptGate: CompletableDeferred<Unit>? = null
        var cancels = 0
        var models = ModelList(default = null, models = emptyList())
        val presets = PermissionPresetList(default = null, presets = emptyList())
        val modelChanges = mutableListOf<ModelRef>()
        val presetChanges = mutableListOf<String>()

        fun push(event: SessionEvent) {
            events.trySend(event)
        }

        override fun events(): Flow<SessionEvent> {
            subscriptions++
            active++
            return events.receiveAsFlow().onCompletion { active-- }
        }

        override suspend fun messages(before: String?): MessagePage {
            check()
            pageRequests += before
            if (failNext) {
                failNext = false
                throw ApiException.Network(IOException("x"))
            }
            return pages.getValue(before)
        }

        val forks = mutableListOf<Pair<Int, String>>()
        var forkError: Exception? = null
        var forkGate: CompletableDeferred<Unit>? = null

        override suspend fun fork(
            beforeTurn: Int,
            requestId: String,
        ): ForkResult {
            check()
            forks += beforeTurn to requestId
            forkGate?.await()
            forkError?.let { throw it }
            return ForkResult("session-child${forks.size}", workspaceAttached = true)
        }

        var plan: SessionPlan? = null
        var planReads = 0

        override suspend fun plan(): SessionPlan {
            check()
            planReads++
            return plan ?: throw ApiException.Network(IOException("x"))
        }

        var usage: SessionUsage? = null
        var usageReads = 0

        override suspend fun usage(): SessionUsage {
            check()
            usageReads++
            return usage ?: throw ApiException.Network(IOException("x"))
        }

        override suspend fun prompt(message: OutgoingMessage) {
            check()
            prompts += message
            promptGate?.await()
            promptError?.let { throw it }
        }

        override suspend fun cancel() {
            check()
            cancels++
        }

        override suspend fun models(agent: String?): ModelList {
            modelAgents += agent
            check()
            return models
        }

        override suspend fun setModel(model: ModelRef) {
            check()
            modelChanges += model
        }

        override suspend fun permissionPresets(agent: String?): PermissionPresetList {
            check()
            return presets
        }

        override suspend fun setPermissionPreset(preset: String) {
            check()
            presetChanges += preset
        }

        override suspend fun workspaces(): List<Workspace> {
            check()
            return emptyList()
        }

        private fun check() {
            if (offline) throw OfflineException()
        }
    }

    private companion object {
        const val SESSION = "s1"
    }
}
