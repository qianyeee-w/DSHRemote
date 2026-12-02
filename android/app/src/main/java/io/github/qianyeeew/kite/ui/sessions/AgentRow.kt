package io.github.qianyeeew.kite.ui.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import io.github.qianyeeew.kite.R
import io.github.qianyeeew.kite.ui.DesignTheme

/**
 * 顶栏下面的 agent 按钮（设计规格 7.15）：「全部」加这台电脑上的每个 agent，放不下时横向滑动。
 * 选中的是浅填充底、主文字色、字重 500；没选中的是次要文字色、没有底。不用实心黑底（那是主操作的样子）。
 * 别的 agent 有事等你时，它的按钮右上角一个琥珀色小圆点。
 */
@Composable
internal fun AgentRow(
    tabs: List<AgentTab>,
    selected: AgentKey?,
    onSelect: (AgentKey?) -> Unit,
) {
    val colors = DesignTheme.colors
    val description = stringResource(R.string.home_agent_filter)
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.page)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 14.dp)
            .semantics { contentDescription = description }
            .selectableGroup()
            .testTag("home-agents"),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AgentChip(stringResource(R.string.home_agent_all), selected == null, waiting = false, tag = "home-agent:all") { onSelect(null) }
        tabs.forEach { tab ->
            AgentChip(
                tab.label,
                tab.key == selected,
                waiting = tab.waiting,
                tag = "home-agent:${tab.key.hostId}/${tab.key.agentId}",
            ) { onSelect(tab.key) }
        }
    }
}

@Composable
private fun AgentChip(
    label: String,
    selected: Boolean,
    waiting: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val colors = DesignTheme.colors
    val waitingLabel = stringResource(R.string.home_agent_waiting)
    // 可点区域不小于 48dp，看上去的按钮高 32（设计规格第 1 节）
    Box(
        Modifier
            .heightIn(min = 48.dp)
            .selectable(selected = selected, role = Role.Tab, onClick = onClick)
            .semantics { if (waiting) stateDescription = waitingLabel }
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .height(32.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(if (selected) colors.fill else Color.Transparent)
                .padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal),
                color = if (selected) colors.text else colors.textSecondary,
                maxLines = 1,
            )
        }
        if (waiting) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .offset(x = (-3).dp, y = 13.dp)
                    .size(6.dp)
                    .background(colors.waitingDot, CircleShape)
                    .testTag("$tag:waiting"),
            )
        }
    }
}
