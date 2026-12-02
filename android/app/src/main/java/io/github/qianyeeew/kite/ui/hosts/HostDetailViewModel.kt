package io.github.qianyeeew.kite.ui.hosts

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.github.qianyeeew.kite.data.host.Host
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.host.HostNames
import io.github.qianyeeew.kite.data.host.HostRepository
import io.github.qianyeeew.kite.data.host.machineOf
import io.github.qianyeeew.kite.data.host.machinesOf
import io.github.qianyeeew.kite.data.live.HostLiveState
import io.github.qianyeeew.kite.data.live.LinkStatus
import io.github.qianyeeew.kite.data.pairing.Pairer
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.io.IOException

data class HostDetail(
    val host: Host,
    val status: LinkStatus,
    /** 合并显示（ADR 0018）：这台所在的电脑的名字（合并时是领头那次配对的名字）。 */
    val machineName: String = host.name,
    /** 领头的那次配对：改名改它。 */
    val leadHostId: String = host.hostId,
    /** 合并了：同一台电脑上的其他电脑端，名字用它们接的 agent（还没连上过时用它们自己的名字）。 */
    val partners: List<String> = emptyList(),
    /** 这个电脑端接的 agent（「Claude Code、Antigravity」）；还没连上过时为 null。 */
    val agents: String? = null,
    /** 没合并时可以合并过去的其他电脑。 */
    val mergeTargets: List<MergeTarget> = emptyList(),
) {
    val merged: Boolean get() = partners.isNotEmpty()
}

/** 可以合并过去的一台电脑：[hostId] 是它领头的那次配对。 */
data class MergeTarget(
    val hostId: String,
    val name: String,
)

/** 一个电脑端接的 agent 的名字；还没连上过时为 null。 */
internal fun agentsLabel(live: HostLiveState?): String? = live?.agents?.takeIf { it.isNotEmpty() }?.joinToString("、") { it.name }

internal fun hostDetail(
    hostId: String,
    list: List<Host>,
    live: Map<String, HostLiveState>,
): HostDetail? {
    val host = list.firstOrNull { it.hostId == hostId } ?: return null
    val machines = machinesOf(list)
    val machine = machines.machineOf(hostId)
    val partners = machine?.members.orEmpty().filter { it.hostId != hostId }
    return HostDetail(
        host = host,
        status = statusOf(host, live[hostId]),
        machineName = machine?.name ?: host.name,
        leadHostId = machine?.lead?.hostId ?: hostId,
        partners = partners.map { agentsLabel(live[it.hostId]) ?: it.name },
        agents = agentsLabel(live[hostId]),
        mergeTargets =
            if (partners.isEmpty()) machines.filter { hostId !in it }.map { MergeTarget(it.lead.hostId, it.name) } else emptyList(),
    )
}

/** 删除主机的进度。 */
sealed interface Removal {
    data object None : Removal

    data object InProgress : Removal

    /** 已删除。[revokedOnComputer] 为 false 时提示用户到配对页上撤销这台手机。 */
    data class Done(
        val revokedOnComputer: Boolean,
    ) : Removal
}

/** 地址输入的检查结果。 */
enum class AddressError {
    INVALID,
    DUPLICATE,
    TOO_MANY,
}

/** 主机管理：重命名、编辑地址、删除、重试（重新配对由配对页面完成，m2-android.md T7）。 */
class HostDetailViewModel(
    private val hostId: String,
    hosts: Flow<List<Host>>,
    states: Flow<Map<String, HostLiveState>>,
    private val repository: HostRepository,
    private val pairer: Pairer,
    private val retry: (hostId: String) -> Unit,
) : ViewModel() {
    private var removing = false

    /** null 表示还在读取，或者主机已经不存在。 */
    val detail: StateFlow<HostDetail?> =
        combine(hosts, states) { list, live ->
            hostDetail(hostId, list, live)
        }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    private val _removal = MutableStateFlow<Removal>(Removal.None)
    val removal: StateFlow<Removal> = _removal.asStateFlow()

    /** 名称清理后为空时返回 false，不保存。合并显示时改的是电脑名（领头那次配对的名字，ADR 0018）。 */
    fun rename(name: String): Boolean {
        if (HostNames.clean(name).isEmpty()) return false
        val target = detail.value?.leadHostId ?: hostId
        update { repository.rename(target, name) }
        return true
    }

    /** 合并显示到 [intoHostId] 所在的电脑（ADR 0018）。 */
    fun mergeInto(intoHostId: String) = update { repository.merge(hostId, intoHostId) }

    /** 拆开显示：这台电脑上的每个电脑端各自显示成一台。 */
    fun split() {
        val machineId = detail.value?.host?.machineId ?: return
        update { repository.split(machineId) }
    }

    /**
     * 添加（[index] 为 null）或修改第 [index] 个地址。输入格式为 `地址:端口`，IPv6 要加方括号。
     * 地址不是信任的依据，修改后不需要重新配对（m2-android.md 3.2）。
     */
    fun saveAddress(
        index: Int?,
        text: String,
    ): AddressError? {
        val host = detail.value?.host ?: return null
        val address = HostAddress.parse(text) ?: return AddressError.INVALID
        val others = host.lanAddresses.filterIndexed { i, _ -> i != index }
        if (address in others) return AddressError.DUPLICATE
        if (index == null && host.lanAddresses.size >= HostRepository.MAX_ADDRESSES) return AddressError.TOO_MANY
        val updated =
            if (index ==
                null
            ) {
                host.lanAddresses + address
            } else {
                host.lanAddresses.mapIndexed { i, a -> if (i == index) address else a }
            }
        update { repository.setAddresses(hostId, updated) }
        return null
    }

    /** 删除一个地址。至少保留一个，只剩一个时什么也不做。 */
    fun removeAddress(index: Int) {
        val host = detail.value?.host ?: return
        if (host.lanAddresses.size <= 1 || index !in host.lanAddresses.indices) return
        update { repository.setAddresses(hostId, host.lanAddresses.filterIndexed { i, _ -> i != index }) }
    }

    fun retryNow() = retry(hostId)

    /** 删除这台主机：先尽量在电脑上撤销这台手机，再删除本地记录。 */
    fun remove() {
        val host = detail.value?.host ?: return
        if (removing) return
        removing = true
        _removal.value = Removal.InProgress
        viewModelScope.launch {
            _removal.value =
                try {
                    Removal.Done(pairer.unpair(host))
                } catch (_: IOException) {
                    // 本地记录删除失败（存储出错），可以再试一次
                    removing = false
                    Removal.None
                }
        }
    }

    /** 主机在操作过程中被删除（例如在另一个页面）时，修改会抛出 IllegalArgumentException，忽略即可。 */
    private fun update(change: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                change()
            } catch (_: IllegalArgumentException) {
            } catch (_: IOException) {
            }
        }
    }
}
