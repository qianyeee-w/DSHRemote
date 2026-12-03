package io.github.qianyeeew.kite.ui

import androidx.compose.ui.graphics.Color

/**
 * 可选配色（ADR 0018，设计规格第 3 节）。只换颜色，字体、形状和布局不变；明暗跟随系统。
 *
 * [key] 存在本机设置里，改名会让已选的配色退回默认，所以只能新增，不要改已有的 key。
 * 信号色（等你处理的琥珀、危险的红）在每套里都一样，`DesignColorsTest` 检查。
 */
enum class Palette(
    val key: String,
) {
    /** 原来的配色：暖灰白，主色就是主文字色。 */
    WARM("warm"),

    /** 纯中性黑白灰，用户气泡反色，深色是纯黑。 */
    INK("ink"),

    /** 冷灰分层：页面底压暗一档，面板保持白色。 */
    GRAPHITE("graphite"),

    /** 冷灰加一个低饱和的灰蓝主色。 */
    MIST("mist"),

    /** 暖白加一个深青主色。 */
    CELADON("celadon"),
    ;

    fun colors(dark: Boolean): DesignColors =
        when (this) {
            WARM -> if (dark) DarkDesignColors else LightDesignColors
            INK -> if (dark) InkDark else InkLight
            GRAPHITE -> if (dark) GraphiteDark else GraphiteLight
            MIST -> if (dark) MistDark else MistLight
            CELADON -> if (dark) CeladonDark else CeladonLight
        }

    companion object {
        val DEFAULT = WARM

        /** 设置里存的值；没选过或不认识（比如以后删掉的配色）时用默认配色。 */
        fun fromKey(key: String?): Palette = entries.firstOrNull { it.key == key } ?: DEFAULT
    }
}

/** 墨白，浅色。 */
internal val InkLight =
    DesignColors(
        page = Color(0xFFFFFFFF),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFE4E4E7),
        focusBorder = Color(0xFF09090B),
        fill = Color(0xFFF4F4F5),
        codeBackground = Color(0xFFF6F6F7),
        divider = Color(0xFFEDEDEF),
        text = Color(0xFF09090B),
        textSecondary = Color(0xFF5B5B63),
        accent = Color(0xFF09090B),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFF18181B),
        onUserBubble = Color(0xFFFAFAFA),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFDCDCE0),
        ringTrack = Color(0xFFE4E4E7),
        ringProgress = Color(0xFF5B5B63),
        diffAdded = Color(0xFFE3F0E4),
        diffRemoved = Color(0xFFF7E4E2),
        codeString = Color(0xFF46607A),
        imagePlaceholder = Color(0xFFEDEDEF),
    )

/** 墨白，深色。 */
internal val InkDark =
    DesignColors(
        page = Color(0xFF000000),
        panel = Color(0xFF111113),
        panelBorder = Color(0xFF27272A),
        focusBorder = Color(0xFFFAFAFA),
        fill = Color(0xFF1C1C1F),
        codeBackground = Color(0xFF0F0F11),
        divider = Color(0xFF1E1E21),
        text = Color(0xFFF4F4F5),
        textSecondary = Color(0xFFA1A1AA),
        accent = Color(0xFFF4F4F5),
        onAccent = Color(0xFF09090B),
        userBubble = Color(0xFFE4E4E7),
        onUserBubble = Color(0xFF09090B),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF333338),
        ringTrack = Color(0xFF27272A),
        ringProgress = Color(0xFFA1A1AA),
        diffAdded = Color(0xFF142417),
        diffRemoved = Color(0xFF2C1614),
        codeString = Color(0xFF9DB4CC),
        imagePlaceholder = Color(0xFF1C1C1F),
    )

/** 石墨，浅色。 */
internal val GraphiteLight =
    DesignColors(
        page = Color(0xFFEFF0F2),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFDEE1E5),
        focusBorder = Color(0xFF17191D),
        fill = Color(0xFFE3E5E9),
        codeBackground = Color(0xFFE6E8EC),
        divider = Color(0xFFD9DCE1),
        text = Color(0xFF17191D),
        textSecondary = Color(0xFF555B64),
        accent = Color(0xFF17191D),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFFE0E3E8),
        onUserBubble = Color(0xFF17191D),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFD0D3D9),
        ringTrack = Color(0xFFDEE1E5),
        ringProgress = Color(0xFF555B64),
        diffAdded = Color(0xFFD9E9DA),
        diffRemoved = Color(0xFFF1DEDA),
        codeString = Color(0xFF3F5C7A),
        imagePlaceholder = Color(0xFFDEE1E5),
    )

/** 石墨，深色。 */
internal val GraphiteDark =
    DesignColors(
        page = Color(0xFF0D0E10),
        panel = Color(0xFF1A1C1F),
        panelBorder = Color(0xFF2C2F34),
        focusBorder = Color(0xFFE9EBEE),
        fill = Color(0xFF25282D),
        codeBackground = Color(0xFF15171A),
        divider = Color(0xFF222429),
        text = Color(0xFFE9EBEE),
        textSecondary = Color(0xFF9CA2AB),
        accent = Color(0xFFE9EBEE),
        onAccent = Color(0xFF15171A),
        userBubble = Color(0xFF25282D),
        onUserBubble = Color(0xFFE9EBEE),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF383B41),
        ringTrack = Color(0xFF2C2F34),
        ringProgress = Color(0xFF9CA2AB),
        diffAdded = Color(0xFF1A2B1E),
        diffRemoved = Color(0xFF33201E),
        codeString = Color(0xFF9DB4CC),
        imagePlaceholder = Color(0xFF25282D),
    )

/** 雾蓝，浅色。 */
internal val MistLight =
    DesignColors(
        page = Color(0xFFEFF3F9),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFD3DDEA),
        focusBorder = Color(0xFF2D5E9E),
        fill = Color(0xFFE1E9F4),
        codeBackground = Color(0xFFE6EDF6),
        divider = Color(0xFFDAE2ED),
        text = Color(0xFF121A27),
        textSecondary = Color(0xFF4E5D72),
        accent = Color(0xFF2D5E9E),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFFD6E4F6),
        onUserBubble = Color(0xFF121A27),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFC9D5E5),
        ringTrack = Color(0xFFD3DDEA),
        ringProgress = Color(0xFF2D5E9E),
        diffAdded = Color(0xFFDDEDE1),
        diffRemoved = Color(0xFFF6E1DE),
        codeString = Color(0xFF2D5E9E),
        imagePlaceholder = Color(0xFFDCE5F1),
    )

/** 雾蓝，深色。 */
internal val MistDark =
    DesignColors(
        page = Color(0xFF0C1422),
        panel = Color(0xFF15213A),
        panelBorder = Color(0xFF2B3D5C),
        focusBorder = Color(0xFF8CB6F2),
        fill = Color(0xFF1F2F4D),
        codeBackground = Color(0xFF111C30),
        divider = Color(0xFF22324F),
        text = Color(0xFFE7EDF7),
        textSecondary = Color(0xFFA3B3CB),
        accent = Color(0xFF8CB6F2),
        onAccent = Color(0xFF0A1628),
        userBubble = Color(0xFF24406B),
        onUserBubble = Color(0xFFEEF3FB),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF2B3D5C),
        ringTrack = Color(0xFF2B3D5C),
        ringProgress = Color(0xFF8CB6F2),
        diffAdded = Color(0xFF17301F),
        diffRemoved = Color(0xFF3A2224),
        codeString = Color(0xFF9CC2F5),
        imagePlaceholder = Color(0xFF1F2F4D),
    )

/** 青瓷，浅色。 */
internal val CeladonLight =
    DesignColors(
        page = Color(0xFFF3F7F4),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFD3E0D9),
        focusBorder = Color(0xFF1C6E62),
        fill = Color(0xFFE2EEE8),
        codeBackground = Color(0xFFE8F1EC),
        divider = Color(0xFFDAE6DF),
        text = Color(0xFF121C19),
        textSecondary = Color(0xFF4D5E57),
        accent = Color(0xFF1C6E62),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFFD3EAE1),
        onUserBubble = Color(0xFF121C19),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFC9D9D0),
        ringTrack = Color(0xFFD3E0D9),
        ringProgress = Color(0xFF1C6E62),
        diffAdded = Color(0xFFD9ECDD),
        diffRemoved = Color(0xFFF5E1DD),
        codeString = Color(0xFF1C6E62),
        imagePlaceholder = Color(0xFFDDE9E2),
    )

/** 青瓷，深色。 */
internal val CeladonDark =
    DesignColors(
        page = Color(0xFF0B1614),
        panel = Color(0xFF132522),
        panelBorder = Color(0xFF29433E),
        focusBorder = Color(0xFF72D0BD),
        fill = Color(0xFF1C3530),
        codeBackground = Color(0xFF0F1E1B),
        divider = Color(0xFF203834),
        text = Color(0xFFE6F0ED),
        textSecondary = Color(0xFFA0B8B1),
        accent = Color(0xFF72D0BD),
        onAccent = Color(0xFF06201B),
        userBubble = Color(0xFF1F4A42),
        onUserBubble = Color(0xFFECF6F3),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF29433E),
        ringTrack = Color(0xFF29433E),
        ringProgress = Color(0xFF72D0BD),
        diffAdded = Color(0xFF173323),
        diffRemoved = Color(0xFF3A2224),
        codeString = Color(0xFF86D8C7),
        imagePlaceholder = Color(0xFF1C3530),
    )
