package io.github.qianyeeew.kite.ui.hosts

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.github.qianyeeew.kite.data.host.Host
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.host.machinesOf
import io.github.qianyeeew.kite.data.live.HostLiveState
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.data.live.PairingReason
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn

/** 主机列表中的一行（一次配对）。 */
data class HostRow(
    val hostId: String,
    val name: String,
    /** 在线时是正在使用的地址，否则是最近一次连接成功的地址或第一个地址。 */
    val address: HostAddress?,
    val status: LinkStatus,
    /** 合并显示时属于哪台电脑（ADR 0018）。 */
    val machineId: String = hostId,
    /** 这个电脑端接的 agent 的名字（「Claude Code、Antigravity」）；还没连上过时为 null。 */
    val agents: String? = null,
)

/**
 * 电脑列表里的一台电脑（ADR 0018）：一次或几次配对。[members] 的第一个是领头的那次配对，电脑名用它的名字。
 */
data class MachineRow(
    val machineId: String,
    val name: String,
    val members: List<HostRow>,
) {
    val leadHostId: String get() = members.first().hostId

    val merged: Boolean get() = members.size > 1

    operator fun contains(hostId: String?): Boolean = members.any { it.hostId == hostId }

    /** 列表里右边的短状态：第一个有问题的电脑端的状态（设计规格 7.7）。 */
    val problem: StatusText? get() = members.firstNotNullOfOrNull { menuStatus(it.status) }

    /** 所有电脑端都有问题：点了不切换，进第一个的详情页。 */
    val allBroken: Boolean get() = members.all { menuStatus(it.status) != null }
}

/** 一次配对的行（名字是这次配对自己的名字）。 */
internal fun hostRow(
    host: Host,
    live: HostLiveState?,
): HostRow {
    val status = statusOf(host, live)
    return HostRow(
        hostId = host.hostId,
        name = host.name,
        address = (status as? LinkStatus.Online)?.address ?: host.lastGoodAddress ?: host.addresses.firstOrNull(),
        status = status,
        machineId = host.machineId,
        agents = agentsLabel(live),
    )
}

/** 按电脑合并后的列表（[machinesOf]）。 */
fun machineRows(
    hosts: List<Host>,
    live: Map<String, HostLiveState>,
): List<MachineRow> =
    machinesOf(hosts).map { machine ->
        MachineRow(machine.machineId, machine.name, machine.members.map { hostRow(it, live[it.hostId]) })
    }

/** 首页：已配对的主机和各自的在线状态（m2-android.md 3.3「在线状态」），以及合并后的电脑。 */
class HostListViewModel(
    hosts: Flow<List<Host>>,
    states: Flow<Map<String, HostLiveState>>,
) : ViewModel() {
    /** null 表示还在读取主机列表。 */
    val rows: StateFlow<List<HostRow>?> =
        combine(hosts, states) { list, live -> list.map { hostRow(it, live[it.hostId]) } }
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_TIMEOUT_MILLIS), null)

    /** 按电脑合并后的列表（ADR 0018）。null 表示还在读取。 */
    val machines: StateFlow<List<MachineRow>?> =
        combine(hosts, states, ::machineRows)
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_TIMEOUT_MILLIS), null)

    private companion object {
        const val STOP_TIMEOUT_MILLIS = 5_000L
    }
}

/**
 * 界面上显示的状态。凭据无法解密时，不论连接是否在运行，都显示「需要重新配对」。
 */
fun statusOf(
    host: Host,
    live: HostLiveState?,
): LinkStatus =
    if (host.credentials == null) {
        LinkStatus.NeedsPairing(PairingReason.CREDENTIALS_LOST)
    } else {
        live?.status ?: LinkStatus.Stopped
    }
