package io.github.qianyeeew.kite.ui

import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 设计规格（docs/design/ui-redesign/README.md）第 3 节的颜色，以及五套可选配色（ADR 0018）。 */
class DesignColorsTest {
    /** 五套配色 × 浅色、深色，一共十组。 */
    private val all: List<Triple<String, Boolean, DesignColors>> =
        Palette.entries.flatMap { p ->
            listOf(false, true).map { dark -> Triple("${p.key}/${if (dark) "dark" else "light"}", dark, p.colors(dark)) }
        }

    @Test
    fun lightColorsMatchTheSpec() {
        val c = LightDesignColors
        val expected =
            mapOf(
                "page" to (c.page to 0xFAFAF8),
                "panel" to (c.panel to 0xFFFFFF),
                "panelBorder" to (c.panelBorder to 0xE3E2DD),
                "focusBorder" to (c.focusBorder to 0x16181C),
                "fill" to (c.fill to 0xF1F0EC),
                "codeBackground" to (c.codeBackground to 0xF4F3EF),
                "divider" to (c.divider to 0xE9E8E3),
                "text" to (c.text to 0x16181C),
                "textSecondary" to (c.textSecondary to 0x5F646C),
                "accent" to (c.accent to 0x16181C),
                "onAccent" to (c.onAccent to 0xFFFFFF),
                "userBubble" to (c.userBubble to 0xF1F0EC),
                "onUserBubble" to (c.onUserBubble to 0x16181C),
                "waitingDot" to (c.waitingDot to 0xC77700),
                "waitingText" to (c.waitingText to 0x8A5200),
                "danger" to (c.danger to 0xB3261E),
                "spinnerTrack" to (c.spinnerTrack to 0xD5D4CE),
                "ringTrack" to (c.ringTrack to 0xE3E2DD),
                "ringProgress" to (c.ringProgress to 0x5F646C),
                "diffAdded" to (c.diffAdded to 0xE2ECE1),
                "diffRemoved" to (c.diffRemoved to 0xF3E3DF),
                "codeString" to (c.codeString to 0x46607A),
                "imagePlaceholder" to (c.imagePlaceholder to 0xECEBE6),
            )
        expected.forEach { (name, pair) -> assertEquals(name, Color(0xFF000000 or pair.second.toLong()), pair.first) }
    }

    @Test
    fun darkColorsMatchTheSuggestedValues() {
        val c = DarkDesignColors
        val expected =
            mapOf(
                "page" to (c.page to 0x131416),
                "panel" to (c.panel to 0x1B1D20),
                "panelBorder" to (c.panelBorder to 0x34373C),
                "fill" to (c.fill to 0x24272B),
                "codeBackground" to (c.codeBackground to 0x1E2023),
                "divider" to (c.divider to 0x2A2D31),
                "text" to (c.text to 0xECEDEF),
                "textSecondary" to (c.textSecondary to 0xA0A5AD),
                "waitingDot" to (c.waitingDot to 0xE0A040),
                "waitingText" to (c.waitingText to 0xE9C58F),
                "danger" to (c.danger to 0xFFB4AB),
                "diffAdded" to (c.diffAdded to 0x1F2E22),
                "diffRemoved" to (c.diffRemoved to 0x3A2523),
                "codeString" to (c.codeString to 0x9DB4CC),
            )
        expected.forEach { (name, pair) -> assertEquals(name, Color(0xFF000000 or pair.second.toLong()), pair.first) }
    }

    /** 每套配色、每种明暗下，文字在它会出现的每一种底色上都要达到 4.5:1。新加的灰色文字不能比次要文字更浅。 */
    @Test
    fun textIsReadableOnEveryBackgroundInEveryPalette() {
        for ((theme, _, c) in all) {
            val backgrounds =
                mapOf(
                    "page" to c.page,
                    "panel" to c.panel,
                    "fill" to c.fill,
                    "codeBackground" to c.codeBackground,
                    "diffAdded" to c.diffAdded,
                    "diffRemoved" to c.diffRemoved,
                )
            val texts =
                mapOf(
                    "text" to c.text,
                    "textSecondary" to c.textSecondary,
                    "waitingText" to c.waitingText,
                    "danger" to c.danger,
                    "codeString" to c.codeString,
                )
            for ((fgName, fg) in texts) {
                for ((bgName, bg) in backgrounds) {
                    val ratio = contrast(fg, bg)
                    assertTrue("$theme: $fgName on $bgName is $ratio", ratio >= 4.5)
                }
            }
            // 主按钮、发送键：主色底上的字；用户气泡里的字
            assertTrue("$theme: onAccent on accent", contrast(c.onAccent, c.accent) >= 4.5)
            assertTrue("$theme: onUserBubble on userBubble", contrast(c.onUserBubble, c.userBubble) >= 4.5)
        }
    }

    /** 不带文字的信号（琥珀点、上下文外圈、开关关闭时的描边）至少 3:1。 */
    @Test
    fun signalsAreVisibleOnPageAndPanel() {
        for ((theme, _, c) in all) {
            for ((bgName, bg) in mapOf("page" to c.page, "panel" to c.panel)) {
                assertTrue("$theme: waitingDot on $bgName", contrast(c.waitingDot, bg) >= 3.0)
                assertTrue("$theme: ringProgress on $bgName", contrast(c.ringProgress, bg) >= 3.0)
                assertTrue("$theme: spinner arc on $bgName", contrast(c.accent, bg) >= 3.0)
                assertTrue("$theme: primary button on $bgName", contrast(c.accent, bg) >= 3.0)
            }
        }
    }

    /** Material 组件也只用设计里的颜色：主按钮是主色，待处理不用错误色。 */
    @Test
    fun materialSchemeIsDerivedFromDesignColors() {
        for ((_, dark, c) in all) {
            val scheme = colorSchemeOf(c, dark)
            assertEquals(c.page, scheme.background)
            assertEquals(c.page, scheme.surface)
            assertEquals(c.text, scheme.onSurface)
            assertEquals(c.textSecondary, scheme.onSurfaceVariant)
            assertEquals(c.accent, scheme.primary)
            assertEquals(c.onAccent, scheme.onPrimary)
            assertEquals(c.panel, scheme.surfaceContainerLowest)
            assertEquals(c.danger, scheme.error)
            assertEquals(c.divider, scheme.outlineVariant)
            val designed =
                listOf(
                    c.page,
                    c.panel,
                    c.panelBorder,
                    c.focusBorder,
                    c.fill,
                    c.codeBackground,
                    c.divider,
                    c.text,
                    c.textSecondary,
                    c.accent,
                    c.danger,
                    c.diffRemoved,
                    c.imagePlaceholder,
                    Color.Transparent,
                )
            val used =
                listOf(
                    scheme.primary,
                    scheme.primaryContainer,
                    scheme.onPrimaryContainer,
                    scheme.secondary,
                    scheme.secondaryContainer,
                    scheme.tertiary,
                    scheme.tertiaryContainer,
                    scheme.background,
                    scheme.surface,
                    scheme.surfaceVariant,
                    scheme.surfaceTint,
                    scheme.outline,
                    scheme.outlineVariant,
                    scheme.surfaceContainerLowest,
                    scheme.surfaceContainerLow,
                    scheme.surfaceContainer,
                    scheme.surfaceContainerHigh,
                    scheme.surfaceContainerHighest,
                    scheme.errorContainer,
                )
            used.forEach { assertTrue("dark=$dark: $it is not a design color", it in designed) }
        }
    }

    /** 信号色在每套配色里都一样（ADR 0018）：换配色不能改掉「等你处理」和「危险」的颜色。 */
    @Test
    fun signalColorsAreTheSameInEveryPalette() {
        for ((theme, dark, c) in all) {
            val warm = if (dark) DarkDesignColors else LightDesignColors
            assertEquals("$theme: waitingDot", warm.waitingDot, c.waitingDot)
            assertEquals("$theme: waitingText", warm.waitingText, c.waitingText)
            assertEquals("$theme: danger", warm.danger, c.danger)
        }
    }

    /** 主色是操作色，不能和信号色撞在一起：和琥珀、危险色都要分得开。 */
    @Test
    fun accentIsNotMistakenForASignal() {
        for ((theme, _, c) in all) {
            assertTrue("$theme: accent vs waitingDot", c.accent != c.waitingDot && c.accent != c.danger)
        }
    }

    /** 默认配色是暖灰，样子和加可选配色之前一样：主色就是主文字色，气泡就是浅填充。 */
    @Test
    fun defaultPaletteKeepsTheOriginalLook() {
        assertEquals(Palette.WARM, Palette.DEFAULT)
        for (dark in listOf(false, true)) {
            val c = Palette.WARM.colors(dark)
            assertEquals(c.text, c.accent)
            assertEquals(c.panel, c.onAccent)
            assertEquals(c.fill, c.userBubble)
            assertEquals(c.text, c.onUserBubble)
        }
        assertEquals(LightDesignColors, Palette.WARM.colors(dark = false))
        assertEquals(DarkDesignColors, Palette.WARM.colors(dark = true))
    }

    /** 设置里存的是 key：已有的 key 不能改名；没选过、不认识的值都退回默认配色。 */
    @Test
    fun paletteKeysAreStableAndUnknownFallsBackToDefault() {
        assertEquals(listOf("warm", "ink", "graphite", "mist", "celadon"), Palette.entries.map { it.key })
        Palette.entries.forEach { assertEquals(it, Palette.fromKey(it.key)) }
        assertEquals(Palette.DEFAULT, Palette.fromKey(null))
        assertEquals(Palette.DEFAULT, Palette.fromKey(""))
        assertEquals(Palette.DEFAULT, Palette.fromKey("neon"))
        assertEquals(Palette.DEFAULT, Palette.fromKey("MIST"))
    }

    /** 选中的气泡要看得出描边：墨白的气泡接近主文字色，描边换成次要文字色。 */
    @Test
    fun highlightedBubbleBorderIsVisible() {
        for ((theme, _, c) in all) {
            val visible = contrast(c.bubbleHighlight, c.userBubble) >= 1.5 || contrast(c.bubbleHighlight, c.page) >= 3.0
            assertTrue("$theme: bubble highlight", visible)
        }
        assertEquals(LightDesignColors.text, LightDesignColors.bubbleHighlight)
        assertEquals(InkLight.textSecondary, InkLight.bubbleHighlight)
    }
}
