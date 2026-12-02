# 切换 agent：同一台电脑合并显示，首页按 agent 过滤

> 状态：方案已确认（2026-12-02），S1–S5 已完成（第 6 节），等真机验证。依据：[ADR 0018](../decisions/0018-one-computer-several-pairings.md)。

## 1. 起因和用户的决定

B3 之后，DSH、Claude Code、Antigravity 分在两层里切换：DSH 是一台「电脑」，host 是另一台「电脑」，Claude Code 和 Antigravity 在新任务输入框上方用一排黑白胶囊切。用户觉得不好看，也不顺手。问题和几个方案的对比稿放在一张私有的网页上，结论记在这里：

1. 现在的问题：黑底胶囊在 App 里只用于「允许」「开始」这类主操作，这里却表示「选中」；胶囊浮在遮罩上，不属于任何面板；agent 和模型、审批方式是同一类选项，却换了一种做法；DSH 插件和 host 都用 `os.hostname()` 当名字，列表里两个一样的名字；首页一次只显示一条连接，DSH 那边有事等你时看不到。
2. 用户选了**方案 D2**：顶栏下面一行 agent 按钮，「全部」加每个 agent；DSH 插件和 host 在同一台电脑上，合并显示（方案 B 的合并）。
3. 项目只在一边登记过时：**自动登记**（`POST /v1/workspaces { path }`）。
4. 每次打开 App 默认选「**全部**」，不记住上次选的按钮。

## 2. 界面

设计规格见 [`design/ui-redesign/README.md`](../design/ui-redesign/README.md) 7.15（以及 7.7–7.9 里合并显示的部分），样稿是 `mockups/18-agent-row.html`。要点：

- **顶栏**：电脑名和小箭头（切电脑），右边「⋯」不变。
- **agent 按钮**：顶栏下面一行，`全部 · DSH · Claude Code · Antigravity`，放不下时横向滑动。选中的按钮浅填充底、主文字色、字重 500；没选中的是次要文字色、没有底。不用黑底。别的 agent 有事等你时，它的按钮右上角一个琥珀色小圆点。这台电脑一共只有一个 agent 时不显示这一行。
- **全部**：首页显示所有 agent 的会话和事项；进行中卡片的时间前面、会话行第二行右边写 agent 名（窄的地方 DSH 写简称）。输入框下面那一行变成「agent · 模型 · 审批方式」，点 agent 在键盘的位置选（和选模型一样）。
- **选了某个 agent**：首页只显示它的会话（不写 agent 名），新任务交给它，输入框下面不再有 agent 一项。
- **输入框上方那排黑白胶囊删掉。**
- **电脑列表**（左上角和「电脑与设置」）：合并的电脑只占一行。「电脑与设置」里这一行下面缩进列出它的几个程序（「DeepSeek Harness」「Claude Code、Antigravity」），点了进那个程序的单台电脑页。
- **单台电脑页**：合并时标题是电脑名，下面一行写这个程序接的 agent；信息里多一行「合并显示」：已合并时右边写「和 DeepSeek Harness 一起」，点了展开「拆开显示」；没合并、还有别的电脑时右边写「不合并」，点了在下面展开其他电脑选一台。改名改的是合并后的电脑名。
- **配对成功**：如果新电脑的局域网 IP 和已有的一台相同，成功页多一段「和「工作电脑」合并显示吗？」，两个按钮「合并」「分开显示」。
- **会话页顶栏第二行**：agent 打头，`Claude Code · Kite · 经中继`；只有一台电脑时不写电脑名，有几台时写合并后的电脑名。

## 3. 数据

**合并记在哪里**：`hosts.json` 的每台电脑加一个可选字段 `group`（App 内部的分组 id，不是秘密）。没有这个字段的旧文件照常读，按「没合并」处理，所以不提高文件版本（和 A3 加 `kind` 一样）。`Host.machineId = group ?: hostId`；`machineId` 相同的几台合成一台。

- `data/host/Machine.kt`：`Machine(machineId, lead, members)`，`machinesOf(hosts)`。领头的是 `hostId == machineId` 的那台，没有时是列表里最早的一台；电脑名用领头的名字；电脑的顺序按领头在列表里的位置。
- `HostRepository.merge(hostId, intoHostId)`：`hostId` 所在的整台电脑并到 `intoHostId` 所在的电脑（`group` 设成后者的 `machineId`）。`split(machineId)`：这台电脑的所有程序 `group` 清空。删除领头的那台时，其余几台仍然合在一起（`group` 指向已删的 id 没关系）。
- `mergeCandidate(hosts, newHost)`：局域网地址里有相同 IP（端口不同）、还没合在一起的另一台电脑。
- `Settings.lastHostId` 仍记一个 hostId，首页显示它所在的那台电脑；切换电脑时记领头的 hostId。

**首页**：`SessionListViewModel` 从一个 `hostId` 改成一个 `machineId`，成员跟着 `hosts` 变化。

- 会话包一层 `HomeSession(hostId, session)`，`key = "$hostId/$sessionId"`；未读、草稿、折叠、卡片的 key 都用它。
- `AgentKey(hostId, agentId)`；`AgentFilter`：`null` 是全部。会话属于哪个 agent 用现有的 `HostLiveState.agentOf`。不属于会话的事项（子代理发起的）算在它那条连接上：选了这条连接上的任何一个 agent 都显示。
- 圆点：某个 agent 有 `WAITING` 的会话，或会话带待处理事项。
- 项目按路径合组：路径去掉末尾的 `/`、`\` 后比较；像 Windows 盘符路径（`C:\`）的不区分大小写。组的「+」记下这个路径的项目。
- 待处理事项的回答按 `attentionId` 找到它所在的连接再发（`RoutingAttentionResponder`）；`resolvedEvents` 合并几条连接的。
- 状态提示：每条不在线的连接一段，写明是哪个程序（agent 名）。
- 「⋯」里的新建／导入项目：用新任务当前的 agent 所在的那条连接。

**新任务**（`NewTaskFlow`）：

- 可选的 agent 是 `AgentChoice(hostId, agent, online)` 的列表；选了某个 agent 按钮时固定是它。全部时按「这次选的 → 上次用的（记在领头的 hostId 下，值为 `hostId/agentId`）→ 第一个在线的」定。
- 开始时：项目按路径在这个 agent 的连接上找对应的工作区，找不到就 `POST /v1/workspaces { path }` 登记，失败时不建会话，提示原因（输入的文字保留）。之后和现在一样：建会话、设模型和审批方式、发第一条消息。
- 发不发 `agent` 字段：这条连接只有一个 agent 时不发（和现在一样）。
- 上次用的项目仍按连接记（`lastProject(hostId)`），默认项目用当前 agent 那条连接上次用的。

## 4. 步骤

每一步单独提交，`test`、`lint ktlintCheck`、`assembleDebug` 通过才进入下一步。

| 步骤 | 内容 | 测试 |
|---|---|---|
| S1 | 本方案、ADR 0018、设计规格 7.15 和样稿 | — |
| S2 | `Host.group`、`Machines.kt`、`HostRepository.merge/split` | 旧文件没有 `group`；合并、拆开、删除领头；`machinesOf` 的顺序和名字；`mergeCandidate` |
| S3 | 电脑列表按电脑显示、「电脑与设置」列出程序、单台电脑页的「合并显示」、配对成功页的合并提示 | 视图模型测试：合并、拆开、改名改领头；配对后有候选／没有候选 |
| S4 | 首页数据：`HomeSession`、按 agent 过滤、圆点、项目按路径合组、事项按连接回答、新任务按 agent 走连接和自动登记项目 | 两条连接合并后的首页；过滤；圆点；项目合组；回答发到对的连接；新任务在另一条连接上、项目要先登记、登记失败 |
| S5 | 首页界面：agent 按钮行、输入框下面的 agent 一项、删掉胶囊、会话页顶栏 | 界面测试（`androidTest`，要连手机）编译通过；JVM 测试覆盖按钮的显示规则 |
| S6 | `status.md`、`android/AGENTS.md`、真机验证清单 | — |

## 5. 不做的

- 不改协议，不改插件和 host。
- 合并只记在这台手机上，不同步。
- 不做跨电脑（真正不同的两台电脑）的「全部」。

## 6. 结果（2026-12-02）

S1–S5 完成，S4 和 S5 的代码分不开，合在一个提交里。

- **数据**：`Host.group`、`data/host/Machine.kt`（`Machine`、`machinesOf`、`mergeCandidate`）、`HostRepository.merge/split`。
- **电脑页面**：`HostListViewModel.machines`（`MachineRow`）；「电脑与设置」里合并的电脑下面缩进列出电脑端；单台电脑页的「合并显示」（合并到另一台、拆开、改名改领头那次配对）；配对成功页的合并提示（`PairingStep.Done.mergeWith`，重新配对不问）。
- **首页**：`ui/sessions/HomeMachine.kt`（`HomeSession`、`AgentKey`、`AgentChoice`、`AgentTab`、`projectPathKey`）；`SessionListViewModel` 按 `hostId` 所在的电脑取几条连接，内容由纯函数 `machineHomeState` 算出；`ProjectIndex` 按路径合组；`MachineCatalog` 每条连接一个项目目录；`RoutingAttentionResponder` 按事项 id 找连接。`AgentRow.kt` 是顶栏下面的按钮行。
- **新任务**：`NewTaskFlow` 改为接 `NewTaskTargets`（几条连接上的 agent、各自的后端），旧的单连接构造函数保留；`resolveProject` 按路径找项目，找不到就 `POST /v1/workspaces`，失败时是 `CreateError.PROJECT`。上次用的 agent 记在领头那次配对下面，值是 `hostId/agentId`，旧值（只有 agentId）照常读。
- **会话页顶栏**：`agent · 项目 · 经中继 · 电脑名`；只配对了一台电脑时不写电脑名，合并显示时总是写 agent。
- **测试**：JVM 430 个（新增 `MachinesTest`、`MachineHomeTest`，`HostRepositoryTest`、`HostViewModelsTest`、`PairingViewModelTest` 补了合并的用例）、`lint ktlintCheck`、`assembleDebug` 通过；`androidTest` 编译通过，**没有连手机，没有跑**。`devServerTest` 没有跑（改动没有碰协议客户端，只给 `ConnectionManager` 加了一个读事件的方法）。
- **真机验证**：清单在 [agent-switch-device-verification.md](agent-switch-device-verification.md)，等你做。
