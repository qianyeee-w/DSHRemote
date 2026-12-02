package io.github.qianyeeew.kite.data.host

import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import io.github.qianyeeew.kite.data.net.Fingerprint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * HostRepository 在 JVM 上的测试：DataStore 写真实的临时文件，SecretBox 用软件密钥。
 * 真机上用 Keystore 的测试见 androidTest 的 HostRepositoryDeviceTest。
 */
class HostRepositoryTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val tokenText = "tok3n_SECRET-abcdefghijklmnopqrstuvwxyz0120"
    private val fpText = "Oaj69GfnJH_P-CmHX0B6Vxe-YBlVHoveBj7rSEae14M"
    private val credentials = Credentials(Fingerprint.parse(fpText)!!, DeviceToken.parse(tokenText)!!)
    private val otherCredentials =
        Credentials(
            Fingerprint.parse("E9JMy_oGlrnfgc22ShLnbW3szeR8nFwHFvPZ7TCjzPw")!!,
            DeviceToken.parse("another_token-0123456789abcdefghijklmnopqrs")!!,
        )
    private val address = HostAddress("192.168.3.26", 3190)
    private val key = newKey()
    private val scopes = mutableListOf<CoroutineScope>()
    private lateinit var file: File

    @After
    fun closeScopes() = scopes.forEach { it.cancel() }

    @Test
    fun addsAndReadsBackHost() =
        runBlocking {
            val repo = open()
            val added = repo.add("  MY-PC\n", address, "d_abc", credentials)
            assertEquals("MY-PC", added.name)
            assertEquals(listOf(address), added.addresses)
            assertEquals(address, added.lastGoodAddress)
            assertEquals(credentials, added.credentials)
            assertEquals(listOf(added), repo.hosts.first())
            assertEquals(added, repo.get(added.hostId))
            assertNull(repo.get("missing"))
        }

    @Test
    fun survivesReopen() =
        runBlocking {
            val added = open().add("PC", address, "d_abc", credentials)
            closeAll()
            assertEquals(listOf(added), open(reuseFile = true).hosts.first())
        }

    @Test
    fun fileContainsNoTokenOrFingerprintInPlaintext() =
        runBlocking {
            open().add("PC", address, "d_abc", credentials)
            val raw = file.readText()
            assertFalse("token 以明文保存了", raw.contains(tokenText))
            assertFalse("指纹以明文保存了", raw.contains(fpText))
            // 其他字段明文保存
            assertTrue(raw.contains("192.168.3.26"))
            assertTrue(raw.contains("d_abc"))
        }

    @Test
    fun credentialsBecomeNullWhenKeyIsGone() =
        runBlocking {
            open().add("PC", address, "d_abc", credentials)
            closeAll()
            // 卸载重装后 Keystore 中是一把新密钥：主机仍在列表中，但需要重新配对
            val host = open(reuseFile = true, secretKey = newKey()).hosts.first().single()
            assertNull(host.credentials)
            assertEquals("PC", host.name)
        }

    @Test
    fun secretCannotBeMovedToAnotherHost() =
        runBlocking {
            val repo = open()
            val a = repo.add("A", address, "d_a", credentials)
            repo.add("B", HostAddress("192.168.3.27", 3190), "d_b", otherCredentials)
            closeAll()
            // 把 A 的密文复制到 B 的记录上（模拟文件被改动）：hostId 作为附加认证数据，B 无法解密
            val stored = HostsFileSerializer.readFrom(file.inputStream())
            val swapped = stored.copy(hosts = stored.hosts.map { it.copy(secret = stored.hosts[0].secret) })
            file.outputStream().use { HostsFileSerializer.writeTo(swapped, it) }
            val hosts = open(reuseFile = true).hosts.first()
            assertEquals(credentials, hosts.single { it.hostId == a.hostId }.credentials)
            assertNull(hosts.single { it.hostId != a.hostId }.credentials)
        }

    @Test
    fun corruptFileIsReplacedWithEmptyList() =
        runBlocking {
            open().add("PC", address, "d_abc", credentials)
            closeAll()
            file.writeText("{not json")
            assertEquals(emptyList<Host>(), open(reuseFile = true).hosts.first())
        }

    @Test
    fun unsupportedVersionIsTreatedAsCorrupt() =
        runBlocking {
            file = temp.newFile("hosts.json")
            file.writeText("""{"version":2,"hosts":[]}""")
            assertEquals(emptyList<Host>(), open(reuseFile = true).hosts.first())
        }

    @Test
    fun renamesWithCleaning() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            repo.rename(host.hostId, "  新名字\u0007 ")
            assertEquals("新名字", repo.get(host.hostId)!!.name)
            assertThrows { repo.rename(host.hostId, " \n ") }
            assertThrows { repo.rename("missing", "x") }
        }

    @Test
    fun editsAddressesWithoutTouchingCredentials() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            val tailscale = HostAddress("100.64.0.5", 3190)
            repo.setAddresses(host.hostId, listOf(address, tailscale, address))
            var updated = repo.get(host.hostId)!!
            assertEquals(listOf(address, tailscale), updated.addresses)
            assertEquals(address, updated.lastGoodAddress)
            assertEquals(credentials, updated.credentials)

            repo.markGoodAddress(host.hostId, tailscale)
            assertEquals(tailscale, repo.get(host.hostId)!!.lastGoodAddress)
            // 不在列表中的地址不会被记为 lastGoodAddress
            repo.markGoodAddress(host.hostId, HostAddress("10.0.0.1", 3190))
            assertEquals(tailscale, repo.get(host.hostId)!!.lastGoodAddress)

            // 删掉 lastGoodAddress 对应的地址后，它被清空
            repo.setAddresses(host.hostId, listOf(address))
            updated = repo.get(host.hostId)!!
            assertEquals(listOf(address), updated.addresses)
            assertNull(updated.lastGoodAddress)

            assertThrows { repo.setAddresses(host.hostId, emptyList()) }
            assertThrows { repo.setAddresses(host.hostId, (1..9).map { HostAddress("10.0.0.$it", 3190) }) }
        }

    @Test
    fun relayAddressesAreReplacedWithoutTouchingLanAddresses() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            val relay = HostAddress("k7m2q3xpa3b4c5d6e7f2g3h4i5.relay.example.com", 443, AddressKind.RELAY)
            repo.setRelayAddresses(host.hostId, listOf(relay, relay))
            var updated = repo.get(host.hostId)!!
            assertEquals(listOf(address, relay), updated.addresses)
            assertEquals(listOf(address), updated.lanAddresses)
            assertEquals(listOf(relay), updated.relayAddresses)

            // 用户编辑局域网地址时，中继地址保留
            val tailscale = HostAddress("100.64.0.5", 3190)
            repo.setAddresses(host.hostId, listOf(address, tailscale))
            assertEquals(listOf(address, tailscale, relay), repo.get(host.hostId)!!.addresses)
            // 用户不能把中继地址当作局域网地址编辑
            assertThrows { repo.setAddresses(host.hostId, listOf(relay)) }

            // 电脑换了中继：整体替换；lastGoodAddress 是旧中继时清空
            repo.markGoodAddress(host.hostId, relay)
            assertEquals(relay, repo.get(host.hostId)!!.lastGoodAddress)
            val newRelay = relay.copy(host = "abcdefghijklmnopqrstuvwxyz.other.example.com")
            repo.setRelayAddresses(host.hostId, listOf(newRelay))
            updated = repo.get(host.hostId)!!
            assertEquals(listOf(address, tailscale, newRelay), updated.addresses)
            assertNull(updated.lastGoodAddress)

            // 电脑停用了中继：清空
            repo.setRelayAddresses(host.hostId, emptyList())
            assertEquals(listOf(address, tailscale), repo.get(host.hostId)!!.addresses)
            assertThrows { repo.setRelayAddresses(host.hostId, listOf(address)) }
            // 删掉的主机：忽略，不报错（连接可能刚好在删除前读到了地址）
            repo.setRelayAddresses("missing", listOf(relay))
        }

    @Test
    fun relayAddressKindSurvivesReopen() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            val relay = HostAddress("k7m2q3xpa3b4c5d6e7f2g3h4i5.relay.example.com", 443, AddressKind.RELAY)
            repo.setRelayAddresses(host.hostId, listOf(relay))
            repo.markGoodAddress(host.hostId, relay)
            closeAll()
            val reopened = open(reuseFile = true).get(host.hostId)!!
            assertEquals(listOf(address, relay), reopened.addresses)
            assertEquals(relay, reopened.lastGoodAddress)
        }

    @Test
    fun oldFilesWithoutKindAreLanAndUnknownKindsAreSkipped() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            closeAll()
            // A3 之前的文件没有 kind；以后的版本可能写入这一版不认识的类型
            val text = file.readText()
            assertFalse("局域网地址不写 kind，旧版本也能读", text.contains("\"kind\""))
            file.writeText(
                text.replace(
                    "\"addresses\":[",
                    "\"addresses\":[{\"host\":\"fd7a::1\",\"port\":3190,\"kind\":\"ipv6-direct\"},",
                ),
            )
            val reopened = open(reuseFile = true).get(host.hostId)!!
            assertEquals(listOf(address), reopened.addresses)
            assertEquals(AddressKind.LAN, reopened.addresses.single().kind)
        }

    @Test
    fun mergesAndSplitsWithoutTouchingCredentials() =
        runBlocking {
            val repo = open()
            val dsh = repo.add("工作电脑", address, "d_a", credentials)
            val host = repo.add("MY-PC", HostAddress("192.168.3.26", 3191), "d_b", otherCredentials)
            val other = repo.add("家里", HostAddress("10.0.0.2", 3190), "d_c", credentials)
            assertNull("没合并时不写分组", repo.get(dsh.hostId)!!.group)
            assertFalse("没合并时文件里没有 group", file.readText().contains("\"group\""))

            repo.merge(host.hostId, dsh.hostId)
            val merged = repo.hosts.first()
            assertEquals(dsh.hostId, merged.first { it.hostId == host.hostId }.machineId)
            assertEquals(dsh.hostId, merged.first { it.hostId == dsh.hostId }.machineId)
            assertEquals(other.hostId, merged.first { it.hostId == other.hostId }.machineId)
            // 只改显示：名字、凭据、地址都不变
            assertEquals("MY-PC", merged.first { it.hostId == host.hostId }.name)
            assertEquals(otherCredentials, merged.first { it.hostId == host.hostId }.credentials)
            repo.merge(host.hostId, dsh.hostId)
            assertEquals(merged, repo.hosts.first())

            // 合并的电脑整台并到另一台
            repo.merge(other.hostId, host.hostId)
            assertEquals(
                setOf(dsh.hostId),
                repo.hosts
                    .first()
                    .map { it.machineId }
                    .toSet(),
            )

            repo.split(dsh.hostId)
            assertEquals(listOf(dsh.hostId, host.hostId, other.hostId), repo.hosts.first().map { it.machineId })
            assertTrue(repo.hosts.first().all { it.group == null })
            assertThrows { repo.merge("missing", dsh.hostId) }
        }

    @Test
    fun groupSurvivesReopenAndRemovingTheLead() =
        runBlocking {
            val repo = open()
            val a = repo.add("A", address, "d_a", credentials)
            val b = repo.add("B", address, "d_b", otherCredentials)
            val c = repo.add("C", address, "d_c", credentials)
            repo.merge(b.hostId, a.hostId)
            repo.merge(c.hostId, a.hostId)
            closeAll()
            val reopened = open(reuseFile = true)
            assertEquals(listOf(a.hostId, a.hostId, a.hostId), reopened.hosts.first().map { it.machineId })
            // 删掉领头的那台，其余两台仍然合在一起
            reopened.remove(a.hostId)
            val left = reopened.hosts.first()
            assertEquals(listOf(b.hostId, c.hostId), left.map { it.hostId })
            assertEquals(1, machinesOf(left).size)
            assertEquals("B", machinesOf(left).single().name)
        }

    @Test
    fun replacesCredentialsOnRepair() =
        runBlocking {
            val repo = open()
            val host = repo.add("PC", address, "d_abc", credentials)
            repo.replaceCredentials(host.hostId, "d_new", otherCredentials)
            val updated = repo.get(host.hostId)!!
            assertEquals("d_new", updated.deviceId)
            assertEquals(otherCredentials, updated.credentials)
            assertEquals("PC", updated.name)
            assertThrows { repo.replaceCredentials(host.hostId, "bad id!", credentials) }
        }

    @Test
    fun removesHost() =
        runBlocking {
            val repo = open()
            val a = repo.add("A", address, "d_a", credentials)
            val b = repo.add("B", address, "d_b", otherCredentials)
            repo.remove(a.hostId)
            assertEquals(listOf(b.hostId), repo.hosts.first().map { it.hostId })
            repo.remove("missing")
            assertEquals(1, repo.hosts.first().size)
        }

    @Test
    fun rejectsInvalidDeviceIdOrName() =
        runBlocking {
            val repo = open()
            assertThrows { repo.add("PC", address, "", credentials) }
            assertThrows { repo.add("PC", address, "d/../x", credentials) }
            assertThrows { repo.add("\n", address, "d_abc", credentials) }
            assertTrue(repo.hosts.first().isEmpty())
        }

    // ---- 工具 ----

    private fun open(
        reuseFile: Boolean = false,
        secretKey: SecretKey = key,
    ): HostRepository {
        if (!reuseFile) file = File(temp.root, "hosts-${scopes.size}.json")
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob()).also { scopes += it }
        val store =
            DataStoreFactory.create(
                serializer = HostsFileSerializer,
                corruptionHandler = ReplaceFileCorruptionHandler { HostsFile() },
                scope = scope,
                produceFile = { file },
            )
        var counter = 0
        return HostRepository(store, AesGcmSecretBox { secretKey }) { "host-${++counter}" }
    }

    /** DataStore 要求同一个文件同时只有一个实例：重新打开前先关掉之前的。 */
    private suspend fun closeAll() {
        scopes.forEach { it.cancel() }
        scopes.forEach { it.coroutineContext[kotlinx.coroutines.Job]!!.join() }
    }

    private suspend fun assertThrows(block: suspend () -> Unit) {
        val error = runCatching { block() }.exceptionOrNull()
        assertNotNull("应当抛出 IllegalArgumentException", error)
        assertTrue("实际是 $error", error is IllegalArgumentException)
    }

    private companion object {
        fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    }
}
