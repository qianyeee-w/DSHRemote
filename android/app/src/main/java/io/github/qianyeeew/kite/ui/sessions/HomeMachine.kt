package io.github.qianyeeew.kite.ui.sessions

import io.github.qianyeeew.kite.data.api.AgentInfo
import io.github.qianyeeew.kite.data.api.SessionSummary
import io.github.qianyeeew.kite.data.api.Workspace

/*
 * 首页显示的是一台电脑（ADR 0018）：一次或几次配对，每次配对是一条连接。这里是几条连接合在一起时用到的类型。
 */

/** 首页上的一个会话，带着它属于哪条连接。会话 id 只在一条连接里唯一，所以界面上的 key 用 [key]。 */
data class HomeSession(
    val hostId: String,
    val session: SessionSummary,
) {
    val key: String get() = sessionKey(hostId, session.sessionId)
    val sessionId: String get() = session.sessionId
}

/** 只有一条连接时（[hostId] 是空串）就是会话 id，和改动前一样。 */
fun sessionKey(
    hostId: String,
    sessionId: String,
): String = if (hostId.isEmpty()) sessionId else "$hostId/$sessionId"

/** 一个 agent：在哪条连接上、叫什么（agent id 只在一条连接里唯一）。 */
data class AgentKey(
    val hostId: String,
    val agentId: String,
)

/** 新任务可以交给的一个 agent。 */
data class AgentChoice(
    val key: AgentKey,
    val agent: AgentInfo,
    /** 它所在的连接现在连着。 */
    val online: Boolean = true,
    /** 它所在的连接上一共有几个 agent：只有一个时新建会话不带 `agent` 字段（protocol.md 第 4 节）。 */
    val siblings: Int = 1,
)

/** 首页顶栏下面的一个 agent 按钮（设计规格 7.15）。 */
data class AgentTab(
    val key: AgentKey,
    /** 按钮上的名字：DeepSeek Harness 写简称 DSH。 */
    val label: String,
    /** 有等你处理的会话或事项。 */
    val waiting: Boolean = false,
)

/** 窄的地方（按钮、会话行右边）用的 agent 名：DeepSeek Harness 写 DSH，其他用电脑端给的名字。 */
fun shortAgentName(agent: AgentInfo): String = if (agent.id == AgentInfo.DSH) "DSH" else agent.name

/**
 * 比较两个电脑端给的项目路径时用的形式：统一分隔符、去掉末尾的分隔符；像 Windows 盘符路径（`C:\`）的不区分大小写。
 * 只用来合组和找同一个项目，不拿去调用接口。
 */
fun projectPathKey(path: String): String {
    val unified = path.trim().replace('\\', '/').trimEnd('/')
    val windows = unified.length >= 2 && unified[1] == ':' && unified[0].isLetter()
    return if (windows) unified.lowercase() else unified
}

/** 在 [workspaces] 里找和 [workspace] 路径相同的项目。 */
fun samePath(
    workspaces: List<Workspace>,
    workspace: Workspace,
): Workspace? {
    val key = projectPathKey(workspace.path)
    return workspaces.firstOrNull { projectPathKey(it.path) == key }
}
