package io.github.qianyeeew.kite.data.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MachinesTest {
    private fun host(
        id: String,
        name: String = id,
        ip: String = "192.168.1.5",
        port: Int = 3190,
        group: String? = null,
        relay: String? = null,
    ) = Host(
        hostId = id,
        name = name,
        addresses = listOfNotNull(HostAddress(ip, port), relay?.let { HostAddress(it, 443, AddressKind.RELAY) }),
        lastGoodAddress = null,
        deviceId = "d_$id",
        credentials = null,
        group = group,
    )

    @Test
    fun groupsByMachineIdKeepingTheLeadFirst() {
        val dsh = host("a", "工作电脑")
        val home = host("b", "家里", ip = "10.0.0.2")
        val kiteHost = host("c", "MY-PC", port = 3191, group = "a")
        val machines = machinesOf(listOf(dsh, home, kiteHost))
        assertEquals(listOf("a", "b"), machines.map { it.machineId })
        assertEquals("工作电脑", machines[0].name)
        assertEquals(listOf("a", "c"), machines[0].hostIds)
        assertTrue(machines[0].merged)
        assertFalse(machines[1].merged)
        assertEquals(machines[0], machines.machineOf("c"))
        assertNull(machines.machineOf("missing"))
    }

    @Test
    fun leadIsTheOwnerOfTheGroupEvenWhenListedLater() {
        val member = host("b", "MY-PC", group = "a")
        val lead = host("a", "工作电脑")
        val machine = machinesOf(listOf(member, lead)).single()
        assertEquals("工作电脑", machine.name)
        assertEquals(listOf("a", "b"), machine.hostIds)
    }

    @Test
    fun leadFallsBackToTheFirstMemberWhenTheOwnerIsGone() {
        val machine = machinesOf(listOf(host("b", "B", group = "gone"), host("c", "C", group = "gone"))).single()
        assertEquals("gone", machine.machineId)
        assertEquals("B", machine.name)
    }

    @Test
    fun mergeCandidateIsAnotherComputerWithTheSameLanIp() {
        val dsh = host("a", "工作电脑", ip = "192.168.1.5", port = 3190)
        val home = host("b", "家里", ip = "10.0.0.2")
        val fresh = host("c", "MY-PC", ip = "192.168.1.5", port = 3191)
        assertEquals("a", mergeCandidate(listOf(dsh, home, fresh), fresh)?.machineId)
        // 不同 IP、已经合在一起、或者只有中继地址相同，都不算
        assertNull(mergeCandidate(listOf(home, fresh), fresh))
        assertNull(mergeCandidate(listOf(dsh, fresh.copy(group = "a")), fresh.copy(group = "a")))
        val relayOnly = host("d", ip = "10.9.9.9", relay = "relay.example.com")
        val other = host("e", ip = "10.8.8.8", relay = "relay.example.com")
        assertNull(mergeCandidate(listOf(relayOnly, other), other))
    }
}
