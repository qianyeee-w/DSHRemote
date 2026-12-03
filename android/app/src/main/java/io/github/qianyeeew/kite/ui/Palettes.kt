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
        page = Color(0xFFF5F7FA),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFDFE4EB),
        focusBorder = Color(0xFF35557F),
        fill = Color(0xFFEBEFF4),
        codeBackground = Color(0xFFEEF1F5),
        divider = Color(0xFFE3E8EE),
        text = Color(0xFF141A23),
        textSecondary = Color(0xFF56606E),
        accent = Color(0xFF35557F),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFFE2EAF4),
        onUserBubble = Color(0xFF141A23),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFD3DAE4),
        ringTrack = Color(0xFFDFE4EB),
        ringProgress = Color(0xFF35557F),
        diffAdded = Color(0xFFE0EDE2),
        diffRemoved = Color(0xFFF5E3E0),
        codeString = Color(0xFF35557F),
        imagePlaceholder = Color(0xFFE6EBF1),
    )

/** 雾蓝，深色。 */
internal val MistDark =
    DesignColors(
        page = Color(0xFF0F1319),
        panel = Color(0xFF171C24),
        panelBorder = Color(0xFF2A323E),
        focusBorder = Color(0xFF8FB0DA),
        fill = Color(0xFF212935),
        codeBackground = Color(0xFF141920),
        divider = Color(0xFF232A35),
        text = Color(0xFFE4E9F0),
        textSecondary = Color(0xFF9AA4B2),
        accent = Color(0xFF8FB0DA),
        onAccent = Color(0xFF0F1A2A),
        userBubble = Color(0xFF1F2D42),
        onUserBubble = Color(0xFFE4E9F0),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF343C48),
        ringTrack = Color(0xFF2A323E),
        ringProgress = Color(0xFF8FB0DA),
        diffAdded = Color(0xFF18291E),
        diffRemoved = Color(0xFF33211F),
        codeString = Color(0xFF9DB8DC),
        imagePlaceholder = Color(0xFF212935),
    )

/** 青瓷，浅色。 */
internal val CeladonLight =
    DesignColors(
        page = Color(0xFFF8F8F5),
        panel = Color(0xFFFFFFFF),
        panelBorder = Color(0xFFE1E2DB),
        focusBorder = Color(0xFF2C6A63),
        fill = Color(0xFFEEEFE9),
        codeBackground = Color(0xFFF2F3EE),
        divider = Color(0xFFE6E7E0),
        text = Color(0xFF161A18),
        textSecondary = Color(0xFF5A625E),
        accent = Color(0xFF2C6A63),
        onAccent = Color(0xFFFFFFFF),
        userBubble = Color(0xFFE1EDE8),
        onUserBubble = Color(0xFF161A18),
        waitingDot = Color(0xFFC77700),
        waitingText = Color(0xFF8A5200),
        danger = Color(0xFFB3261E),
        spinnerTrack = Color(0xFFD4D7CF),
        ringTrack = Color(0xFFE1E2DB),
        ringProgress = Color(0xFF2C6A63),
        diffAdded = Color(0xFFDFEDE2),
        diffRemoved = Color(0xFFF4E2DE),
        codeString = Color(0xFF2C6A63),
        imagePlaceholder = Color(0xFFEAEBE4),
    )

/** 青瓷，深色。 */
internal val CeladonDark =
    DesignColors(
        page = Color(0xFF111413),
        panel = Color(0xFF191D1C),
        panelBorder = Color(0xFF2F3633),
        focusBorder = Color(0xFF7CC2B5),
        fill = Color(0xFF232927),
        codeBackground = Color(0xFF161A19),
        divider = Color(0xFF262C2A),
        text = Color(0xFFE7ECEA),
        textSecondary = Color(0xFF9BA6A1),
        accent = Color(0xFF7CC2B5),
        onAccent = Color(0xFF0B1A17),
        userBubble = Color(0xFF1C302C),
        onUserBubble = Color(0xFFE7ECEA),
        waitingDot = Color(0xFFE0A040),
        waitingText = Color(0xFFE9C58F),
        danger = Color(0xFFFFB4AB),
        spinnerTrack = Color(0xFF343B38),
        ringTrack = Color(0xFF2F3633),
        ringProgress = Color(0xFF7CC2B5),
        diffAdded = Color(0xFF1A2C20),
        diffRemoved = Color(0xFF34211F),
        codeString = Color(0xFF8FCFC2),
        imagePlaceholder = Color(0xFF232927),
    )
