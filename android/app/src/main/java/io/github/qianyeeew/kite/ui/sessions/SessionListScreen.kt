package io.github.qianyeeew.kite.ui.sessions

import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.github.qianyeeew.kite.R
import io.github.qianyeeew.kite.data.api.ApprovalDecision
import io.github.qianyeeew.kite.data.api.Attention
import io.github.qianyeeew.kite.data.api.SessionSummary
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.ui.CodeTextStyles
import io.github.qianyeeew.kite.ui.DesignTheme
import io.github.qianyeeew.kite.ui.attention.ApprovalAction
import io.github.qianyeeew.kite.ui.attention.AttentionCardActions
import io.github.qianyeeew.kite.ui.attention.AttentionError
import io.github.qianyeeew.kite.ui.attention.AttentionUi
import io.github.qianyeeew.kite.ui.attention.Resolution
import io.github.qianyeeew.kite.ui.attention.approvalAction
import io.github.qianyeeew.kite.ui.attention.approvalTarget
import io.github.qianyeeew.kite.ui.chat.LocalImagePreparer
import io.github.qianyeeew.kite.ui.common.ChoiceChevron
import io.github.qianyeeew.kite.ui.common.ChoiceRow
import io.github.qianyeeew.kite.ui.common.Covered
import io.github.qianyeeew.kite.ui.common.DesignDivider
import io.github.qianyeeew.kite.ui.common.InlinePanel
import io.github.qianyeeew.kite.ui.common.LocalPanelDismiss
import io.github.qianyeeew.kite.ui.common.PillButton
import io.github.qianyeeew.kite.ui.common.PillPair
import io.github.qianyeeew.kite.ui.common.PillSize
import io.github.qianyeeew.kite.ui.common.StatusMark
import io.github.qianyeeew.kite.ui.common.StatusMarker
import io.github.qianyeeew.kite.ui.common.designPanel
import io.github.qianyeeew.kite.ui.common.dismissPanelOnOutsideTap
import io.github.qianyeeew.kite.ui.common.relativeTime
import io.github.qianyeeew.kite.ui.common.rememberPanelDismiss
import io.github.qianyeeew.kite.ui.common.serverNow
import io.github.qianyeeew.kite.ui.common.sessionTitleText
import io.github.qianyeeew.kite.ui.hosts.MachineRow
import io.github.qianyeeew.kite.ui.hosts.PairMethodDialog
import io.github.qianyeeew.kite.ui.hosts.color
import io.github.qianyeeew.kite.ui.hosts.needsAttention
import io.github.qianyeeew.kite.ui.hosts.offersRepair
import io.github.qianyeeew.kite.ui.hosts.offersRetry
import io.github.qianyeeew.kite.ui.hosts.statusDetail
import kotlinx.coroutines.flow.first

/** 页面上的导航操作。 */
class SessionListNavigation(
    /** 不为 null 时显示返回按钮（从别的页面进入一台电脑的会话列表）。首页没有返回。 */
    val onBack: (() -> Unit)?,
    /** 打开会话；[hostId] 是会话所在的那条连接（合并显示，ADR 0018）。 */
    val onOpenSession: (hostId: String, sessionId: String) -> Unit,
    val onOpenAttention: (hostId: String, attentionId: String) -> Unit,
    val onManageHost: () -> Unit,
    /** 不为 null 时菜单中有「添加电脑」（首页）。 */
    val onAddHost: ((manual: Boolean) -> Unit)?,
    val onRepair: (hostId: String, manual: Boolean) -> Unit,
    val onRetry: (hostId: String) -> Unit,
    val onOpenSettings: () -> Unit = {},
    /** 列表最上方的提示（例如后台运行的引导）。 */
    val hint: (@Composable () -> Unit)? = null,
    /** 已配对的电脑（合并显示的算一台，ADR 0018），左上角菜单里切换用。 */
    val machines: List<MachineRow> = emptyList(),
    val onSwitchHost: (hostId: String) -> Unit = {},
    /** 电脑菜单里点了有问题的电脑：进它的详情页（设计规格 7.7）。 */
    val onOpenHostDetail: (hostId: String) -> Unit = {},
    /** 新任务已经开始（会话已创建）：把没完成的步骤交给会话页，然后进入会话。 */
    val onTaskStarted: (StartedTask) -> Unit = { onOpenSession(it.hostId, it.sessionId) },
)

@Composable
fun SessionListScreen(
    viewModel: SessionListViewModel,
    navigation: SessionListNavigation,
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val newTask by viewModel.newTask.state.collectAsStateWithLifecycle()
    val defaultProject by viewModel.defaultProject.collectAsStateWithLifecycle()
    val project by viewModel.projects.state.collectAsStateWithLifecycle()
    val attentionNotice by viewModel.attention.notice.collectAsStateWithLifecycle()
    val preparer = LocalImagePreparer.current
    // 项目名来自电脑上登记的项目：页面可见并且在线时刷新一次
    val online = state?.status is LinkStatus.Online
    LifecycleStartEffect(online) {
        if (online) {
            viewModel.refreshCatalog()
            // 输入框下面常驻模型和审批方式，页面一打开就读
            viewModel.newTask.loadOptions()
        }
        onStopOrDispose {}
    }
    val current = state ?: return
    // 卡片上显示过的事项在别处被处理时，提示「已在其他地方处理」。放在界面里做：视图模型的状态没人看时就停
    LaunchedEffect(current.sections.active) {
        viewModel.attention.shown(current.sections.active.mapNotNull(::attentionIdOf))
    }
    SessionListContent(
        state = current,
        navigation = navigation,
        newTask = newTask,
        defaultProject = defaultProject,
        newTaskActions =
            NewTaskActions(
                onExpand = {
                    viewModel.newTask.loadOptions()
                    viewModel.refreshCatalog()
                },
                onChooseProject = viewModel.newTask::chooseProject,
                onClearProject = viewModel.newTask::clearProject,
                onChooseModel = viewModel.newTask::chooseModel,
                onChoosePreset = viewModel.newTask::choosePreset,
                onChooseAgent = viewModel.newTask::chooseAgent,
                onStart = viewModel.newTask::start,
                onStarted = {
                    navigation.onTaskStarted(it)
                    viewModel.newTask.consumeStarted()
                },
                onAddImages = { uris -> viewModel.newTask.addImages(uris.map { uri -> suspend { preparer?.prepare(uri) } }) },
                onRemoveImage = viewModel.newTask::removeImage,
                onImagesUnavailable = viewModel.newTask::explainImages,
            ),
        onProject = viewModel.projects::open,
        attentionActions = AttentionCardActions.of(viewModel.attention),
        onGrouping = viewModel::chooseGrouping,
        onToggleUnread = viewModel::toggleUnreadOnly,
        onDismissReconnect = viewModel::dismissReconnect,
        attentionNotice = attentionNotice,
        onDismissAttentionNotice = viewModel.attention::dismissNotice,
        onFilter = viewModel::chooseFilter,
    )
    project?.let { selection ->
        ProjectPickerDialog(
            state = selection,
            hostName = current.hostName,
            onBrowse = viewModel.projects::browse,
            onName = viewModel.projects::name,
            onSubmit = viewModel.projects::submit,
            onDismiss = viewModel.projects::dismiss,
            onStartSession = { selection.workspace?.let(viewModel::useProject) },
        )
    }
}

/**
 * 首页（设计规格 7.1）：顶栏是电脑名和「⋯」菜单；进行中卡片（等你处理的在前，然后是运行中的）；「最近」一行；
 * 最近的会话，默认按项目分组（「⋯」里可以改成按日期或状态），项目组名右边的加号在这个项目里新建任务；
 * 底部是收起的输入框「新任务」和下面的「模型 · 审批方式」。页面不加大标题，没有搜索图标（搜索还没做）。
 */
@Composable
fun SessionListContent(
    state: SessionListState,
    navigation: SessionListNavigation,
    newTask: NewTaskState = NewTaskState(),
    defaultProject: ProjectPick = ProjectPick.None,
    newTaskActions: NewTaskActions = NewTaskActions(),
    onProject: (ProjectMode) -> Unit = {},
    attentionActions: AttentionCardActions = AttentionCardActions(),
    onGrouping: (HomeGrouping) -> Unit = {},
    onToggleUnread: () -> Unit = {},
    onDismissReconnect: () -> Unit = {},
    attentionNotice: Resolution? = null,
    onDismissAttentionNotice: () -> Unit = {},
    /** 选了顶栏下面的 agent 按钮（null 是「全部」，设计规格 7.15）。 */
    onFilter: (AgentKey?) -> Unit = {},
) {
    // 要重新配对的那条连接（合并显示时可能有几条）
    var choosingRepair by remember { mutableStateOf<String?>(null) }
    // 电脑列表（设计规格 6.10）
    var panel by remember { mutableStateOf<HomePanel?>(null) }
    // 收起的组（按组的 key 记）
    var folded by rememberSaveable { mutableStateOf(listOf<String>()) }
    // 从收起的输入框下面直接点了模型或审批方式：展开时先打开面板，不弹键盘
    var startMenu by remember { mutableStateOf<NewTaskMenu?>(null) }
    // 新任务：写过的字在收起后保留（设计规格 7.6）
    var taskText by rememberSaveable { mutableStateOf("") }
    var expanded by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(newTask.started) {
        newTask.started?.let {
            taskText = ""
            expanded = false
            newTaskActions.onStarted(it)
        }
    }
    BackHandler(enabled = expanded) { expanded = false }
    // 点过某个项目的加号、还没开始写：返回键先取消这次的项目
    val target = newTask.project
    BackHandler(enabled = !expanded && target != null) { newTaskActions.onClearProject() }
    val hint = newTaskHint(target)
    BackHandler(enabled = panel != null) { panel = null }
    val listState = rememberLazyListState()
    // 电脑列表在列表最上面：列表滑下去了也要让它看得见
    LaunchedEffect(panel) { if (panel == HomePanel.HOSTS) listState.animateScrollToItem(0) }
    // 重连提示：用户滑动列表后消失（进入会话后由 ReadTracker 去掉）
    val reconnecting = state.reconnect != null
    LaunchedEffect(reconnecting, listState) {
        if (reconnecting) {
            snapshotFlow { listState.isScrollInProgress }.first { it }
            onDismissReconnect()
        }
    }
    val uncover = { panel = null }
    val online = state.status is LinkStatus.Online
    val colors = DesignTheme.colors
    val snackbar = remember { SnackbarHostState() }
    val elsewhere = stringResource(R.string.attention_elsewhere)
    LaunchedEffect(attentionNotice) {
        if (attentionNotice == Resolution.ELSEWHERE) {
            snackbar.showSnackbar(elsewhere)
            onDismissAttentionNotice()
        }
    }
    Scaffold(
        topBar = {
            Column {
                HomeTopBar(
                    state,
                    navigation,
                    open = panel == HomePanel.HOSTS,
                    onToggle = { panel = if (panel == HomePanel.HOSTS) null else HomePanel.HOSTS },
                ) {
                    HomeMoreMenu(state.grouping, onGrouping, onProject, navigation.onOpenSettings)
                }
                // 顶栏下面一行 agent 按钮（设计规格 7.15）；电脑列表展开时和其余内容一起变淡
                if (state.agentTabs.isNotEmpty()) {
                    Covered(panel != null, uncover) { AgentRow(state.agentTabs, state.filter, onFilter) }
                }
            }
        },
        bottomBar = {
            if (!expanded) {
                Covered(panel != null, uncover) {
                    Column(Modifier.fillMaxWidth().background(colors.page).navigationBarsPadding()) {
                        NewTaskBar(taskText, hint, targeted = target is ProjectPick.Existing, enabled = online) {
                            startMenu = null
                            expanded = true
                            newTaskActions.onExpand()
                        }
                        NewTaskOptions(newTask, open = null, enabled = online, choices = state.agentChoices, onOpen = { menu ->
                            startMenu = menu
                            expanded = true
                            newTaskActions.onExpand()
                        })
                    }
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
        containerColor = colors.page,
    ) { padding ->
        val sections = state.sections
        val now = serverNow(System.currentTimeMillis(), state.clockOffsetMillis)
        // 面板展开时，除了面板和触发它的那一行，其余内容都盖一层页面底色，点了收起
        val covered = panel != null
        LazyColumn(
            Modifier.padding(padding).fillMaxSize().testTag("home-list"),
            state = listState,
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 16.dp),
        ) {
            item(key = "host-panel") {
                HostPanel(state, navigation, visible = panel == HomePanel.HOSTS, onDone = uncover)
            }
            navigation.hint?.let { hint ->
                item(key = "hint") { Covered(covered, uncover, Modifier.padding(bottom = 12.dp)) { hint() } }
            }
            // 每条不在线的连接一段；合并显示时写明是哪个电脑端（设计规格 7.15）
            state.problems.forEach { problem ->
                item(key = "status:${problem.hostId}") {
                    Covered(covered, uncover) {
                        StatusBanner(
                            problem,
                            hasSessions = state.sessions.any { it.hostId == problem.hostId },
                            onRetry = { navigation.onRetry(problem.hostId) },
                            onRepair = { choosingRepair = problem.hostId },
                        )
                    }
                }
            }
            if (sections.active.isNotEmpty()) {
                item(key = "active") {
                    Covered(covered, uncover) {
                        ActiveCard(
                            sections.active,
                            state.attentionUi,
                            now,
                            online = state::online,
                            labels = state.agentLabels,
                            attentionActions,
                            navigation,
                        )
                    }
                }
            }
            state.reconnect?.let { line ->
                item(key = "reconnect") { Covered(covered, uncover) { ReconnectNotice(line) } }
            }
            if (sections.recent.isNotEmpty()) {
                val groups = recentGroups(sections.recent, state.grouping, state.projects, sections.unread, now)
                val allFolded = groups.all { it.key in folded }
                item(key = "recent-heading") {
                    Covered(covered, uncover) {
                        RecentHeading(
                            sections,
                            onToggleUnread = onToggleUnread,
                            allFolded = allFolded,
                            onToggleAll = { folded = if (allFolded) emptyList() else groups.map { it.key } },
                        )
                    }
                }
                // 每组一张卡片（和「进行中」卡片同一种样式），整组是列表里的一项
                items(groups, key = { "group:${it.key}" }) { group ->
                    val isFolded = group.key in folded
                    Covered(covered, uncover, Modifier.padding(bottom = 12.dp)) {
                        GroupCard(
                            group,
                            folded = isFolded,
                            targeted = (target as? ProjectPick.Existing)?.workspace?.workspaceId == group.workspace?.workspaceId,
                            onToggle = { folded = if (isFolded) folded - group.key else folded + group.key },
                            onNewTask =
                                group.workspace?.takeIf { online }?.let { workspace ->
                                    {
                                        // 点加号：输入框提示「在 <项目> 工作区新建任务」，不弹键盘；点输入框再开始写
                                        newTaskActions.onChooseProject(ProjectPick.Existing(workspace, group.workspaceHostId))
                                        newTaskActions.onExpand()
                                    }
                                },
                        ) {
                            group.sessions.forEach { item ->
                                val rowOnline = state.online(item.hostId)
                                RecentRow(
                                    item.session,
                                    // 「全部」而且有几个 agent 时，项目名后面写会话属于哪个 agent（设计规格 7.15）
                                    project =
                                        listOfNotNull(
                                            if (state.grouping == HomeGrouping.PROJECT) null else state.projects.nameOf(item),
                                            state.agentLabels[item.key],
                                        ).joinToString(" · ").ifEmpty { null },
                                    unread = item.key in sections.unread,
                                    draft = state.drafts[item.key],
                                    online = rowOnline,
                                    now = now,
                                    modifier = Modifier.alpha(if (rowOnline) 1f else STALE_ALPHA),
                                    horizontalPadding = 16.dp,
                                ) { navigation.onOpenSession(item.hostId, item.sessionId) }
                            }
                        }
                    }
                }
            }
            if (state.sessions.isEmpty() && state.otherAttention.isEmpty() && online) {
                item(key = "empty") { Covered(covered, uncover) { EmptySessions() } }
            }
        }
    }
    if (expanded) {
        // 展开时后面的首页盖一层页面底色，点外面收起，已输入的内容保留。选项面板开着时，点外面先只收起面板
        val panelDismiss = rememberPanelDismiss()
        CompositionLocalProvider(LocalPanelDismiss provides panelDismiss) {
            Box(Modifier.fillMaxSize().dismissPanelOnOutsideTap(panelDismiss)) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(colors.page.copy(alpha = SCRIM_ALPHA))
                        .clickable(interactionSource = null, indication = null, onClickLabel = stringResource(R.string.new_task_collapse)) {
                            expanded =
                                false
                        }.testTag("new-task-scrim"),
                )
                NewTaskComposer(
                    text = taskText,
                    onText = { taskText = it },
                    state = newTask,
                    project = target ?: defaultProject,
                    hint = hint,
                    online = online,
                    actions = newTaskActions,
                    startMenu = startMenu,
                    agentChoices = state.agentChoices,
                    modifier =
                        Modifier
                            .align(Alignment.BottomCenter)
                            .navigationBarsPadding()
                            .imePadding(),
                )
            }
        }
    }
    choosingRepair?.let { hostId ->
        PairMethodDialog(
            title = stringResource(R.string.repair_method_title),
            onChoose = { manual ->
                choosingRepair = null
                navigation.onRepair(hostId, manual)
            },
            onDismiss = { choosingRepair = null },
        )
    }
}

/** 首页上原地展开的面板（设计规格 6.10）。 */
private enum class HomePanel { HOSTS, }

/**
 * 顶栏：电脑名（17 号 600）和一个小箭头，点了在顶栏下面展开电脑列表（设计规格 7.7）。
 * 只配对了一台电脑时不展开只有一行的列表：点电脑名直接进「电脑与设置」，小箭头朝右。
 */
@Composable
private fun HomeTopBar(
    state: SessionListState,
    navigation: SessionListNavigation,
    open: Boolean,
    onToggle: () -> Unit,
    more: @Composable () -> Unit,
) {
    val colors = DesignTheme.colors
    val single = navigation.machines.size <= 1
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.page)
            .windowInsetsPadding(WindowInsets.statusBars)
            .padding(start = if (navigation.onBack != null) 4.dp else 12.dp, end = 16.dp, top = 8.dp)
            .heightIn(min = 52.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        navigation.onBack?.let { back ->
            IconButton(onClick = back) {
                Icon(
                    painterResource(R.drawable.ic_dsh_chevron_left),
                    stringResource(R.string.action_back),
                    Modifier.size(20.dp),
                    tint = colors.text,
                )
            }
        }
        // 电脑名占满左边剩下的宽度（太长时截断），「⋯」贴在最右边
        Box(Modifier.weight(1f)) {
            Row(
                Modifier
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(
                        onClickLabel = stringResource(if (single) R.string.computers_and_settings else R.string.home_switch_host),
                        role = Role.Button,
                        onClick = if (single) navigation.onOpenSettings else onToggle,
                    ).padding(horizontal = 8.dp)
                    .testTag("home-host"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    state.hostName,
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (single) {
                    Icon(
                        painterResource(R.drawable.ic_dsh_chevron_right),
                        null,
                        Modifier.size(14.dp).testTag("home-host-settings"),
                        tint = colors.textSecondary,
                    )
                } else {
                    ChoiceChevron(open, Modifier.size(14.dp))
                }
            }
        }
        more()
    }
}

/**
 * 顶栏右边的「⋯」：分组方式（项目、日期、状态），新建项目、导入已有项目，电脑与设置。
 */
@Composable
private fun HomeMoreMenu(
    grouping: HomeGrouping,
    onGrouping: (HomeGrouping) -> Unit,
    onProject: (ProjectMode) -> Unit,
    onSettings: () -> Unit,
) {
    val colors = DesignTheme.colors
    var open by remember { mutableStateOf(false) }
    val close = { action: () -> Unit ->
        open = false
        action()
    }
    Box {
        Box(
            Modifier
                .size(40.dp)
                .clip(CircleShape)
                .background(colors.fill)
                .clickable(role = Role.Button, onClickLabel = stringResource(R.string.home_more)) { open = true }
                .testTag("home-more"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(painterResource(R.drawable.ic_dsh_more), stringResource(R.string.home_more), Modifier.size(20.dp), tint = colors.text)
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            shape = RoundedCornerShape(20.dp),
            containerColor = colors.panel,
            tonalElevation = 0.dp,
            shadowElevation = 6.dp,
            border = BorderStroke(1.dp, colors.panelBorder),
            modifier = Modifier.widthIn(min = 220.dp).testTag("home-more-menu"),
        ) {
            Text(
                stringResource(R.string.home_grouping),
                style = MaterialTheme.typography.labelMedium,
                color = colors.textSecondary,
                modifier = Modifier.padding(start = 16.dp, top = 6.dp, bottom = 2.dp),
            )
            HomeGrouping.entries.forEach { option ->
                val selected = option == grouping
                MenuRow(
                    stringResource(
                        when (option) {
                            HomeGrouping.PROJECT -> R.string.home_group_by_project
                            HomeGrouping.DATE -> R.string.home_group_by_date
                            HomeGrouping.STATUS -> R.string.home_group_by_status
                        },
                    ),
                    icon = if (selected) R.drawable.ic_dsh_check else null,
                    selected = selected,
                    tag = "home-group:${option.name}",
                ) { close { onGrouping(option) } }
            }
            DesignDivider(Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
            MenuRow(stringResource(R.string.project_create), R.drawable.ic_dsh_folder, tag = "home-project-create") {
                close { onProject(ProjectMode.CREATE) }
            }
            MenuRow(stringResource(R.string.project_import), R.drawable.ic_dsh_folder, tag = "home-project-import") {
                close { onProject(ProjectMode.IMPORT) }
            }
            MenuRow(
                stringResource(R.string.computers_and_settings),
                R.drawable.ic_dsh_chevron_right,
                tag = "home-computers-settings-menu",
            ) {
                close(onSettings)
            }
        }
    }
}

/** 「⋯」菜单里的一行：左边一个图标的位置（没有图标时空着，文字对齐），圆角按下底块。 */
@Composable
private fun MenuRow(
    label: String,
    icon: Int?,
    selected: Boolean = false,
    tag: String,
    onClick: () -> Unit,
) {
    val colors = DesignTheme.colors
    Row(
        Modifier
            .padding(horizontal = 6.dp)
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) colors.fill else Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(horizontal = 12.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) {
            if (icon != null) Icon(painterResource(icon), null, Modifier.size(16.dp), tint = colors.text)
        }
        Text(
            label,
            style = MaterialTheme.typography.titleMedium.copy(fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal),
            color = colors.text,
        )
    }
}

/**
 * 最近列表的一组：一张卡片（面板底、描边、圆角 20）。第一行是组名（15 号 500）、会话数（浅灰小块），
 * 按项目分组时左边有文件夹图标、右边有加号（在这个项目里新建任务，[onNewTask] 为 null 时没有）；最右边的小箭头收起时朝右。
 * 点这一行收起或展开。收起时组名下面一行灰字是这组最新一条会话的标题；展开时下面是这组的会话（[rows]）。
 * [targeted]：刚点过这个项目的加号，加号垫一层浅填充。
 */
@Composable
private fun GroupCard(
    group: RecentGroup,
    folded: Boolean,
    targeted: Boolean,
    onToggle: () -> Unit,
    onNewTask: (() -> Unit)?,
    rows: @Composable () -> Unit,
) {
    val colors = DesignTheme.colors
    val name = group.name ?: stringResource(group.titleRes ?: R.string.home_group_no_project)
    val turn by animateFloatAsState(if (folded) -90f else 0f, tween(180), label = "group-chevron")
    val shape = RoundedCornerShape(20.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .designPanel(shape)
            .clip(shape)
            .animateContentSize(tween(180)),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(
                    role = Role.Button,
                    onClickLabel = stringResource(if (folded) R.string.home_group_expand else R.string.home_group_collapse, name),
                    onClick = onToggle,
                ).padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 10.dp)
                .testTag("group:${group.key}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (group.name != null) {
                Icon(painterResource(R.drawable.ic_dsh_folder), null, Modifier.size(18.dp), tint = colors.textSecondary)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        name,
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Text(
                        group.sessions.size.toString(),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.textSecondary,
                        modifier =
                            Modifier
                                .background(colors.fill, RoundedCornerShape(10.dp))
                                .padding(horizontal = 8.dp, vertical = 1.dp),
                    )
                }
                if (folded) {
                    group.sessions.firstOrNull()?.let { latest ->
                        Text(
                            sessionTitleText(latest.session.title),
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("group-latest:${group.key}"),
                        )
                    }
                }
            }
            if (onNewTask != null) {
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(if (targeted) colors.fill else Color.Transparent)
                        .clickable(role = Role.Button, onClick = onNewTask)
                        .testTag("group-new-task:${group.key}"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        painterResource(R.drawable.ic_dsh_plus),
                        stringResource(R.string.new_task_in_project_action, name),
                        Modifier.size(18.dp),
                        tint = if (targeted) colors.text else colors.textSecondary,
                    )
                }
            }
            Icon(painterResource(R.drawable.ic_dsh_chevron_down), null, Modifier.size(12.dp).rotate(turn), tint = colors.textSecondary)
        }
        if (!folded) rows()
    }
}

/**
 * 电脑列表（设计规格 7.7），每行高 48：当前电脑加粗带勾；其他正常的电脑点了切换过去；有问题的电脑右边一个短状态，
 * 点了不切换，进它的详情页；分隔线下面是「电脑与设置」。
 */
@Composable
private fun HostPanel(
    state: SessionListState,
    navigation: SessionListNavigation,
    visible: Boolean,
    onDone: () -> Unit,
) {
    InlinePanel(visible, Modifier.testTag("home-host-panel")) {
        navigation.machines.forEach { machine ->
            val current = state.hostId in machine
            val problem = if (current) null else machine.problem
            ChoiceRow(
                machine.name,
                {
                    onDone()
                    when {
                        current -> Unit
                        // 合并显示的电脑只要有一个电脑端正常就切过去（设计规格 7.7）
                        machine.allBroken -> navigation.onOpenHostDetail(machine.leadHostId)
                        else -> navigation.onSwitchHost(machine.leadHostId)
                    }
                },
                Modifier.testTag("home-host:${machine.leadHostId}"),
                selected = current,
                trailing = problem?.let { stringResource(it.text) },
                trailingColor = problem?.tone?.color() ?: Color.Unspecified,
            )
        }
        if (navigation.machines.isNotEmpty()) DesignDivider(Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        ChoiceRow(
            stringResource(R.string.computers_and_settings),
            {
                onDone()
                navigation.onOpenSettings()
            },
            Modifier.testTag("home-computers-settings"),
            trailingIcon = R.drawable.ic_dsh_chevron_right,
        )
    }
}

/**
 * 一条连接不在线时显示它的状态和对应的操作。状态正常时不显示（设计原则 2）。合并显示时前面写是哪个电脑端（设计规格 7.15）。
 */
@Composable
private fun StatusBanner(
    problem: LinkProblem,
    hasSessions: Boolean,
    onRetry: () -> Unit,
    onRepair: () -> Unit,
) {
    val colors = DesignTheme.colors
    val status = problem.status
    Column(
        Modifier.fillMaxWidth().padding(bottom = 12.dp).testTag("home-status"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val detail = statusDetail(status)
        Text(
            problem.label?.let { stringResource(R.string.home_status_of, it, detail) } ?: detail,
            style = MaterialTheme.typography.bodySmall,
            color = if (status.needsAttention) colors.danger else colors.textSecondary,
        )
        if (hasSessions) {
            Text(stringResource(R.string.sessions_stale), style = MaterialTheme.typography.labelMedium, color = colors.textSecondary)
        }
        if (status.offersRepair) {
            PillButton(stringResource(R.string.host_repair), onRepair, primary = true)
        } else if (status.offersRetry) {
            PillButton(stringResource(R.string.host_retry), onRetry)
        }
    }
}

/** 进行中卡片：面板底、描边、圆角 20，行与行之间一条分隔线。 */
@Composable
private fun ActiveCard(
    items: List<ActiveItem>,
    attentionUi: Map<String, AttentionUi>,
    now: Long,
    /** 这条连接现在连着：没连着的行变淡，按钮不能点。 */
    online: (hostId: String) -> Boolean,
    /** 「全部」时每个会话写的 agent 名（设计规格 7.15），按 [HomeSession.key]。 */
    labels: Map<String, String>,
    actions: AttentionCardActions,
    navigation: SessionListNavigation,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(bottom = 14.dp)
            .designPanel(RoundedCornerShape(20.dp))
            .padding(horizontal = 16.dp)
            .testTag("home-active"),
    ) {
        items.forEachIndexed { index, item ->
            if (index > 0) DesignDivider()
            val enabled = online(item.hostId)
            val faded = Modifier.alpha(if (enabled) 1f else STALE_ALPHA)
            when (item) {
                is ActiveItem.Waiting -> {
                    val time = relativeTime(item.session.session.updatedAt, now)
                    AttentionRow(
                        title = sessionTitleText(item.session.session.title),
                        time = labels[item.session.key]?.let { stringResource(R.string.home_agent_time, it, time) } ?: time,
                        attention = item.attention,
                        ui = item.attention?.let { attentionUi[it.attentionId] } ?: AttentionUi(),
                        enabled = enabled,
                        actions = actions,
                        tag = item.key,
                        modifier = faded,
                        onOpen = { navigation.onOpenSession(item.hostId, item.session.sessionId) },
                    )
                }
                is ActiveItem.Orphan ->
                    AttentionRow(
                        title = orphanTitle(item.attention),
                        time = relativeTime(item.attention.createdAt, now),
                        attention = item.attention,
                        ui = attentionUi[item.attention.attentionId] ?: AttentionUi(),
                        enabled = enabled,
                        actions = actions,
                        tag = item.key,
                        modifier = faded,
                        onOpen = { navigation.onOpenAttention(item.hostId, item.attention.attentionId) },
                    )
                is ActiveItem.Running ->
                    RunningRow(item.session.session, labels[item.session.key], item.key, faded) {
                        navigation.onOpenSession(item.hostId, item.session.sessionId)
                    }
            }
        }
    }
}

/** 子代理发起的事项没有会话名，标题用事项本身的说明。 */
@Composable
private fun orphanTitle(attention: Attention): String =
    attention.approval?.let { it.summary ?: it.reason.ifBlank { it.toolName } }
        ?: attention.question
            ?.questions
            ?.firstOrNull()
            ?.question
        ?: stringResource(R.string.home_waiting)

/**
 * 等你处理的一行。审批：「想运行」加命令，右边「拒绝」「允许」。提问：第二行是问题；只有一个问题而且是单选时，
 * 第三行是前两个选项和「其他」，点选项直接回答，点「其他」进会话；多选和多个问题只显示问题，点了进会话。
 */
@Composable
private fun AttentionRow(
    title: String,
    time: String,
    attention: Attention?,
    ui: AttentionUi,
    enabled: Boolean,
    actions: AttentionCardActions,
    tag: String,
    modifier: Modifier = Modifier,
    onOpen: () -> Unit,
) {
    val colors = DesignTheme.colors
    val busy = ui.submitting || !enabled
    Column(modifier.fillMaxWidth().padding(top = 14.dp, bottom = 12.dp).testTag(tag)) {
        TitleLine(title, time, StatusMark.WAITING, onOpen)
        val approval = attention?.approval
        val question = attention?.question
        when {
            approval != null -> {
                Row(
                    Modifier.fillMaxWidth().padding(start = 16.dp).heightIn(min = 36.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val target = approvalTarget(approval)
                    Row(
                        Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            when (approvalAction(approval.toolName)) {
                                ApprovalAction.RUN -> stringResource(R.string.home_wants_run)
                                ApprovalAction.EDIT -> stringResource(R.string.home_wants_edit)
                                ApprovalAction.OTHER -> stringResource(R.string.attention_use, approval.toolName)
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textSecondary,
                            maxLines = 1,
                        )
                        if (target != null) {
                            Text(
                                target.lineSequence().first(),
                                style = CodeTextStyles.command,
                                color = colors.text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    PillPair(
                        stringResource(R.string.attention_reject),
                        { actions.onDecide(attention, ApprovalDecision.REJECT) },
                        stringResource(R.string.attention_allow),
                        { actions.onDecide(attention, ApprovalDecision.ALLOW) },
                        enabled = !busy,
                        size = PillSize.COMPACT,
                    )
                }
            }
            question != null -> {
                val single = question.questions.singleOrNull()
                Text(
                    single?.question ?: question.questions
                        .firstOrNull()
                        ?.question
                        .orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 16.dp, top = 2.dp),
                )
                if (single != null && !single.multiSelect && single.options.isNotEmpty()) {
                    Row(
                        Modifier.padding(start = 16.dp, top = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        single.options.take(2).forEach { option ->
                            PillButton(
                                option.label,
                                { actions.onAnswerOption(attention, single.id, option.label) },
                                Modifier.weight(1f, fill = false),
                                enabled = !busy,
                            )
                        }
                        Text(
                            stringResource(R.string.home_other_answer),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textSecondary,
                            modifier =
                                Modifier
                                    .heightIn(min = 48.dp)
                                    .clickable(role = Role.Button, onClick = onOpen)
                                    .padding(horizontal = 8.dp, vertical = 14.dp),
                        )
                    }
                }
            }
            else ->
                Text(
                    stringResource(R.string.home_waiting),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.waitingText,
                    modifier = Modifier.padding(start = 16.dp, top = 2.dp),
                )
        }
        when {
            ui.submitting ->
                Text(
                    stringResource(R.string.attention_submitting),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.textSecondary,
                    modifier = Modifier.padding(start = 16.dp, top = 4.dp),
                )
            ui.error != null ->
                Text(
                    stringResource(
                        when (ui.error) {
                            AttentionError.OFFLINE -> R.string.attention_error_offline
                            AttentionError.REJECTED -> R.string.attention_error_rejected
                            else -> R.string.attention_error_failed
                        },
                    ),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.danger,
                    modifier = Modifier.padding(start = 16.dp, top = 4.dp),
                )
        }
    }
}

/**
 * 运行中的一行：转圈标记、会话名，右边是 agent 名（[agent]，「全部」时才有，设计规格 7.15）；
 * 第二行是在做什么（会话摘要里还没有当前步骤，先写「运行中」）。
 */
@Composable
private fun RunningRow(
    session: SessionSummary,
    agent: String?,
    tag: String,
    modifier: Modifier,
    onOpen: () -> Unit,
) {
    Column(
        modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(vertical = 14.dp)
            .testTag(tag),
    ) {
        TitleLine(sessionTitleText(session.title), agent, StatusMark.RUNNING, onOpen = null)
        Text(
            stringResource(R.string.home_running),
            style = MaterialTheme.typography.bodySmall,
            color = DesignTheme.colors.textSecondary,
            modifier = Modifier.padding(start = 16.dp, top = 2.dp),
        )
    }
}

/** 卡片里每一行的第一行：标记、会话名（15 号 500）、右边的时间。 */
@Composable
private fun TitleLine(
    title: String,
    time: String?,
    mark: StatusMark,
    onOpen: (() -> Unit)?,
) {
    val colors = DesignTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .let { if (onOpen != null) it.clickable(role = Role.Button, onClick = onOpen) else it },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.width(8.dp), contentAlignment = Alignment.Center) { StatusMarker(mark) }
        Text(
            title,
            style = MaterialTheme.typography.titleMedium,
            color = colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (time != null) Text(time, style = MaterialTheme.typography.labelSmall, color = colors.textSecondary)
    }
}

/** 「最近」一行：左边「最近」，有未读时跟着「N 条未读」；右边「全部收起」（全部收起后是「全部展开」）。 */
@Composable
private fun RecentHeading(
    sections: HomeSections,
    onToggleUnread: () -> Unit,
    allFolded: Boolean,
    onToggleAll: () -> Unit,
) {
    val colors = DesignTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(stringResource(R.string.design_recent), style = MaterialTheme.typography.bodySmall, color = colors.textSecondary)
        if (sections.unreadCount > 0) UnreadToggle(sections.unreadCount, sections.unreadOnly, onToggleUnread)
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
            Text(
                stringResource(if (allFolded) R.string.home_group_expand_all else R.string.home_group_collapse_all),
                style = MaterialTheme.typography.bodySmall,
                color = colors.text,
                modifier =
                    Modifier
                        .offset(x = 8.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button, onClick = onToggleAll)
                        .padding(horizontal = 8.dp, vertical = 6.dp)
                        .testTag("home-fold-all"),
            )
        }
    }
}

/**
 * 最近的一行：会话名（拿到未读数据之前都按已读，400）、右边时间；第二行左边是最后的结果（[recentLine]），
 * 右边是项目名，按项目分组时不显示（组名就是项目）。
 */
@Composable
private fun RecentRow(
    session: SessionSummary,
    project: String?,
    unread: Boolean,
    draft: String?,
    online: Boolean,
    now: Long,
    modifier: Modifier,
    /** 在卡片里时左右的内边距：分隔线和文字都缩进，按下的底块占满整行。 */
    horizontalPadding: Dp = 0.dp,
    onOpen: () -> Unit,
) {
    val colors = DesignTheme.colors
    val unreadLabel = stringResource(R.string.recent_unread)
    Column(modifier.fillMaxWidth().testTag("recent:${session.sessionId}")) {
        DesignDivider(Modifier.padding(horizontal = horizontalPadding))
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clickable(role = Role.Button, onClick = onOpen)
                .semantics { if (unread) stateDescription = unreadLabel }
                .padding(horizontal = horizontalPadding, vertical = 11.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                // 没看过的结果标题 600，看过的 400（设计规格第 4 节）
                Text(
                    sessionTitleText(session.title),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Normal),
                    color = colors.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(relativeTime(session.updatedAt, now), style = MaterialTheme.typography.labelSmall, color = colors.textSecondary)
            }
            val line = recentLine(session, online, draft)
            if (line != RecentLine.None || project != null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    val (text, color) =
                        when (line) {
                            is RecentLine.Draft -> stringResource(R.string.recent_draft, line.text) to colors.text
                            is RecentLine.Reply -> line.text to if (unread) colors.text else colors.textSecondary
                            is RecentLine.Status -> stringResource(line.text) to if (unread) colors.text else colors.textSecondary
                            is RecentLine.Failed ->
                                (
                                    line.reason?.let { stringResource(R.string.turn_failed_reason, it) }
                                        ?: stringResource(R.string.turn_failed)
                                ) to
                                    colors.danger
                            RecentLine.None -> "" to colors.textSecondary
                        }
                    Text(
                        text,
                        style = MaterialTheme.typography.labelMedium,
                        color = color,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).testTag("recent-line:${session.sessionId}"),
                    )
                    if (project != null) {
                        Text(
                            project,
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 140.dp),
                        )
                    }
                }
            }
        }
    }
}

/** 「N 条未读」：点了只看未读，再点一次看全部。只看未读时底下垫一层浅填充。 */
@Composable
private fun UnreadToggle(
    count: Int,
    active: Boolean,
    onClick: () -> Unit,
) {
    val colors = DesignTheme.colors
    Text(
        stringResource(R.string.home_unread_count, count),
        style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
        color = colors.text,
        modifier =
            Modifier
                .clip(RoundedCornerShape(12.dp))
                .background(if (active) colors.fill else Color.Transparent)
                .toggleable(value = active, role = Role.Switch, onValueChange = { onClick() })
                .padding(horizontal = 8.dp, vertical = 4.dp)
                .testTag("home-unread"),
    )
}

/** 重连提示（设计规格 7.1）：卡片下面一行灰字。 */
@Composable
private fun ReconnectNotice(line: ReconnectLine) {
    Text(
        stringResource(R.string.home_reconnected, offlineDuration(line.offlineMillis), line.results),
        style = MaterialTheme.typography.bodySmall,
        color = DesignTheme.colors.textSecondary,
        modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp).testTag("home-reconnect"),
    )
}

/** 离线了多久：不到一小时按分钟，不到两天按小时，再长按天。 */
@Composable
private fun offlineDuration(millis: Long): String {
    val minutes = (millis / 60_000).coerceAtLeast(1)
    return when {
        minutes < 60 -> stringResource(R.string.offline_minutes, minutes.toInt())
        minutes < 48 * 60 -> stringResource(R.string.offline_hours, (minutes / 60).toInt())
        else -> stringResource(R.string.offline_days, (minutes / (24 * 60)).toInt())
    }
}

@Composable
private fun EmptySessions() {
    Column(Modifier.fillMaxWidth().padding(vertical = 48.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(stringResource(R.string.sessions_empty_title), style = MaterialTheme.typography.titleMedium, color = DesignTheme.colors.text)
        Text(
            stringResource(R.string.sessions_empty_body),
            style = MaterialTheme.typography.bodySmall,
            color = DesignTheme.colors.textSecondary,
        )
    }
}

private const val STALE_ALPHA = 0.6f

/** 输入框展开时盖在首页上的那层页面底色（设计规格第 3 节：60%–78%）。 */
private const val SCRIM_ALPHA = 0.78f
