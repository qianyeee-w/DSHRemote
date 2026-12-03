package io.github.qianyeeew.kite.ui.settings

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import io.github.qianyeeew.kite.R
import io.github.qianyeeew.kite.ui.DesignTheme
import io.github.qianyeeew.kite.ui.Palette
import io.github.qianyeeew.kite.ui.common.ChoiceChevron
import io.github.qianyeeew.kite.ui.common.ChoiceRow
import io.github.qianyeeew.kite.ui.common.InlinePanel
import io.github.qianyeeew.kite.ui.common.RowSecondaryText
import io.github.qianyeeew.kite.ui.common.TwoLineRow

/**
 * 「外观」一节的配色（ADR 0018）：一行写当前配色，点了在下面原地展开五套（设计原则 8），点哪套立即生效并收起。
 * [selected] 为 null 时设置还没读出来，这一行不能点。
 */
@Composable
fun PaletteSetting(
    selected: Palette?,
    onSelect: (Palette) -> Unit,
    modifier: Modifier = Modifier,
) {
    var open by rememberSaveable { mutableStateOf(false) }
    Column(modifier) {
        TwoLineRow(
            stringResource(R.string.palette_title),
            Modifier.testTag("palette-setting"),
            titleWeight = FontWeight.Normal,
            secondary = {
                RowSecondaryText(
                    if (selected == null) "" else "${stringResource(selected.label)} · ${stringResource(R.string.palette_follows_system)}",
                )
            },
            trailing = { ChoiceChevron(open) },
            onClick = if (selected == null) null else ({ open = !open }),
        )
        InlinePanel(open) {
            Palette.entries.forEach { palette ->
                ChoiceRow(
                    stringResource(palette.label),
                    onClick = {
                        open = false
                        if (palette != selected) onSelect(palette)
                    },
                    modifier = Modifier.testTag("palette:${palette.key}"),
                    subtitle = stringResource(palette.detail),
                    selected = palette == selected,
                    leading = { PaletteSwatch(palette) },
                )
            }
        }
    }
}

/** 色样：这套配色在当前明暗下的页面底、用户气泡、主色三条。 */
@Composable
private fun PaletteSwatch(palette: Palette) {
    val c = palette.colors(isSystemInDarkTheme())
    val shape = RoundedCornerShape(6.dp)
    Row(
        Modifier
            .size(width = 33.dp, height = 22.dp)
            .clip(shape)
            .border(1.dp, DesignTheme.colors.panelBorder, shape),
    ) {
        for (color in listOf(c.page, c.userBubble, c.accent)) {
            Box(Modifier.weight(1f).fillMaxHeight().background(color))
        }
    }
}

@get:StringRes
internal val Palette.label: Int
    get() =
        when (this) {
            Palette.WARM -> R.string.palette_warm
            Palette.INK -> R.string.palette_ink
            Palette.GRAPHITE -> R.string.palette_graphite
            Palette.MIST -> R.string.palette_mist
            Palette.CELADON -> R.string.palette_celadon
        }

@get:StringRes
internal val Palette.detail: Int
    get() =
        when (this) {
            Palette.WARM -> R.string.palette_warm_detail
            Palette.INK -> R.string.palette_ink_detail
            Palette.GRAPHITE -> R.string.palette_graphite_detail
            Palette.MIST -> R.string.palette_mist_detail
            Palette.CELADON -> R.string.palette_celadon_detail
        }
