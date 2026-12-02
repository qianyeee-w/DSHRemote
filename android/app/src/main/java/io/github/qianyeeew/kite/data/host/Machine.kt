package io.github.qianyeeew.kite.data.host

/**
 * App 里显示的一台电脑（ADR 0018）：一次或几次配对。几次配对合并显示时，它们的 [Host.machineId] 相同。
 *
 * [lead] 是领头的那次配对：`hostId == machineId` 的那台，已经被删掉时是列表里最早的一台。电脑名用它的名字，
 * 改名也改它。[members] 按配对的先后排，[lead] 在最前面。
 */
data class Machine(
    val machineId: String,
    val lead: Host,
    val members: List<Host>,
) {
    val name: String get() = lead.name

    val hostIds: List<String> get() = members.map { it.hostId }

    /** 几次配对合在一起显示。 */
    val merged: Boolean get() = members.size > 1

    operator fun contains(hostId: String): Boolean = members.any { it.hostId == hostId }
}

/** 把已配对的电脑按 [Host.machineId] 合成几台。顺序按每台电脑第一次出现的位置。 */
fun machinesOf(hosts: List<Host>): List<Machine> =
    hosts
        .groupBy { it.machineId }
        .map { (machineId, list) ->
            val lead = list.firstOrNull { it.hostId == machineId } ?: list.first()
            Machine(machineId, lead, listOf(lead) + list.filter { it !== lead })
        }

/** [hostId] 所在的那台电脑。 */
fun List<Machine>.machineOf(hostId: String?): Machine? = hostId?.let { id -> firstOrNull { id in it } }

/**
 * 刚配对的 [newHost] 可能和哪台电脑是同一台（ADR 0018）：局域网地址里有相同的 IP（端口不同），而且还没合在一起。
 * 只用来提示用户，不是信任的依据；有几台都对得上时取最早配对的那台。
 */
fun mergeCandidate(
    hosts: List<Host>,
    newHost: Host,
): Machine? {
    val ips = newHost.lanAddresses.mapTo(HashSet()) { it.host.lowercase() }
    if (ips.isEmpty()) return null
    return machinesOf(hosts)
        .filter { newHost.hostId !in it && it.machineId != newHost.machineId }
        .firstOrNull { machine -> machine.members.any { m -> m.lanAddresses.any { it.host.lowercase() in ips } } }
}
