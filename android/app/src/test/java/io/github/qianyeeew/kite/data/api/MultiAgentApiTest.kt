package io.github.qianyeeew.kite.data.api

import io.github.qianyeeew.kite.data.host.DeviceToken
import io.github.qianyeeew.kite.data.host.HostAddress
import io.github.qianyeeew.kite.data.net.ClientFactory
import io.github.qianyeeew.kite.data.net.Fingerprint
import io.github.qianyeeew.kite.data.net.TlsTestSupport
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 多个 agent（protocol.md 第 4 节「多个 agent」「思考强度」，ADR 0017）：三种电脑端的 `/v1/info`、
 * 会话摘要和审批的新字段、带 `?agent=` 的列表、思考强度、新建会话时的 agent。
 */
class MultiAgentApiTest {
    private val cert = TlsTestSupport.serverCertificate()
    private val server = TlsTestSupport.httpsServer(cert, responses = 0)
    private val token = DeviceToken.parse("tok3n_SECRET-abcdefghijklmnopqrstuvwxyz0120")!!
    private val api = PluginApi(ClientFactory().forPin(Fingerprint.of(cert.certificate)), HostAddress("127.0.0.1", server.port), token)

    @After
    fun stop() = server.close()

    private fun respond(json: String) =
        server.enqueue(
            MockResponse
                .Builder()
                .addHeader("Content-Type", "application/json; charset=utf-8")
                .body(json)
                .build(),
        )

    @Test
    fun oldPluginIsTreatedAsOnlyDshWithAllCapabilitiesButThinkingLevels() =
        runBlocking<Unit> {
            respond("""{"protocol":1,"pluginVersion":"0.1.0","dsh":{"baseline":"0.2.2-rc.1","version":"0.2.2","compatible":true}}""")
            val agents = api.info().effectiveAgents
            assertEquals(1, agents.size)
            val dsh = agents.single()
            assertEquals(AgentInfo.DSH, dsh.id)
            assertEquals("0.2.2", dsh.version)
            assertEquals(true, dsh.compatible)
            assertTrue(dsh.capabilities.steer && dsh.capabilities.fork && dsh.capabilities.plan && dsh.capabilities.models)
            assertFalse(dsh.capabilities.thinkingLevels)
            // 图片按 /v1/models 的 imageInput 判断
            assertNull(dsh.capabilities.images)
        }

    @Test
    fun hostInfoHasNoDshFieldAndListsAgentsWithCapabilities() =
        runBlocking<Unit> {
            respond(
                """{"protocol":1,"pluginVersion":"0.1.0","agents":[
                   {"id":"claude-code","name":"Claude Code","version":"0.113.0","compatible":true,
                    "capabilities":{"workspaces":true,"fork":false,"steer":false,"models":true,"thinkingLevels":true,"images":true,"future":true}},
                   {"id":"antigravity","name":"Antigravity","version":null,"compatible":null,"capabilities":{"plan":true}}]}""",
            )
            val info = api.info()
            assertNull(info.dsh)
            val agents = info.effectiveAgents
            assertEquals(listOf("claude-code", "antigravity"), agents.map { it.id })
            val claude = agents[0].capabilities
            assertTrue(claude.thinkingLevels && claude.models && claude.workspaces)
            assertFalse(claude.fork || claude.steer)
            assertEquals(true, claude.images)
            // 缺少的能力按没有处理
            val agy = agents[1].capabilities
            assertTrue(agy.plan)
            assertFalse(agy.models || agy.steer)
            assertEquals(null, agy.images)
        }

    @Test
    fun sessionSummaryAndApprovalCarryTheNewFields() {
        val session =
            ApiJson.decodeFromString(
                SessionSummary.serializer(),
                """{"sessionId":"s1","agent":"claude-code","thinkingLevel":"high","readOnly":{"reason":"终端里正在用"},"updatedAt":1}""",
            )
        assertEquals("claude-code", session.agent)
        assertEquals("high", session.thinkingLevel)
        assertEquals("终端里正在用", session.readOnly?.reason)

        val withAlways =
            ApiJson.decodeFromString(Approval.serializer(), """{"toolName":"bash","choices":["allow","allow-always","reject","later"]}""")
        assertEquals(listOf(ApprovalDecision.ALLOW, ApprovalDecision.ALLOW_ALWAYS, ApprovalDecision.REJECT), withAlways.decisions)
        // 没有 choices：只有允许和拒绝；choices 里漏了也一定有这两项
        assertEquals(
            listOf(ApprovalDecision.ALLOW, ApprovalDecision.REJECT),
            ApiJson.decodeFromString(Approval.serializer(), """{"toolName":"bash"}""").decisions,
        )
        assertEquals(
            listOf(ApprovalDecision.ALLOW, ApprovalDecision.REJECT),
            ApiJson.decodeFromString(Approval.serializer(), """{"toolName":"bash","choices":["reject"]}""").decisions,
        )
    }

    @Test
    fun listsAreReadForAnAgentAndSessionsAreCreatedForOne() =
        runBlocking<Unit> {
            respond("""{"default":null,"models":[]}""")
            respond("""{"default":"default","presets":[{"id":"default","name":"Manual"}]}""")
            respond("""{"default":"high","levels":[{"id":"low","name":"Low"},{"id":"high","name":"High"}]}""")
            respond("""{"thinkingLevel":"low"}""")
            respond("""{"sessionId":"s9"}""")
            respond("""{"sessionId":"s10"}""")
            respond("""{"default":null,"models":[]}""")
            api.models("claude-code")
            api.permissionPresets("claude-code")
            assertEquals(listOf("low", "high"), api.thinkingLevels("claude-code").levels.map { it.id })
            assertEquals("low", api.setThinkingLevel("s1", "low"))
            assertEquals("s9", api.createSession("w1", "antigravity"))
            assertEquals("s10", api.createSession())
            api.models()

            assertEquals("agent=claude-code", server.takeRequest().url.encodedQuery)
            assertEquals("/v1/permission-presets", server.takeRequest().url.encodedPath)
            val levels = server.takeRequest()
            assertEquals("/v1/thinking-levels", levels.url.encodedPath)
            assertEquals("agent=claude-code", levels.url.encodedQuery)
            val set = server.takeRequest()
            assertEquals("/v1/sessions/s1/thinking-level", set.url.encodedPath)
            assertEquals("""{"level":"low"}""", set.body!!.utf8())
            val created = Json.parseToJsonElement(server.takeRequest().body!!.utf8()).jsonObject
            assertEquals("antigravity", created.getValue("agent").jsonPrimitive.content)
            // 不指定 agent 时不发这个字段（旧电脑端只认识一个 agent）
            assertFalse("agent" in Json.parseToJsonElement(server.takeRequest().body!!.utf8()).jsonObject)
            assertNull(server.takeRequest().url.encodedQuery)
        }

    @Test
    fun answersAllowAlwaysAndRejectsMalformedAgentIds() =
        runBlocking<Unit> {
            respond("""{"attentionId":"a1"}""")
            api.answer("a1", AttentionAnswer.Decision(ApprovalDecision.ALLOW_ALWAYS))
            assertEquals("""{"decision":"allow-always"}""", server.takeRequest().body!!.utf8())
            for (bad in listOf("Claude", "../x", "a b", "")) {
                assertTrue(bad, runCatching { api.models(bad) }.exceptionOrNull() is IllegalArgumentException)
            }
        }

    @Test
    fun agentErrorCodesAreRecognizedAndTreatedLikeDshUnavailable() {
        assertEquals(ErrorCode.AGENT_UNAVAILABLE, ErrorCode.of("AGENT_UNAVAILABLE"))
        assertEquals(ErrorCode.NOT_SUPPORTED, ErrorCode.of("NOT_SUPPORTED"))
        assertEquals(ErrorCode.SESSION_READ_ONLY, ErrorCode.of("SESSION_READ_ONLY"))
        assertTrue(ErrorCode.AGENT_UNAVAILABLE.isUnavailable)
        assertTrue(ErrorCode.DSH_UNAVAILABLE.isUnavailable)
        assertFalse(ErrorCode.AGENT_ERROR.isUnavailable)
    }
}
