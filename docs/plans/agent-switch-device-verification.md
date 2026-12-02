# 按 agent 切换的真机验证

对应 [agent-switch.md](agent-switch.md)、[ADR 0018](../decisions/0018-one-computer-several-pairings.md)、设计规格 7.15。JVM 测试覆盖了数据和规则（合并、过滤、圆点、项目按路径合组、新任务走哪条连接、自动登记项目）；界面测试（`androidTest`）这次没有连手机，**只编译过，没有跑**。这里验证的是只有真机才看得出来的东西：样子、点击、几条连接同时在线和断开。

准备：装这一版的 debug 包；同一台电脑上 DSH（带 Kite 插件）和 `kite-host` 都在运行。

## 第一部分：合并显示（你来做）

| # | 步骤 | 预期 |
|---|---|---|
| 1.1 | 已经配对过 DSH 的话跳过；否则先配对 DSH 插件 | 首页是这台电脑，没有 agent 按钮（只有一个 agent） |
| 1.2 | 用 host 的配对页配对 host | 配对成功页多一段「这台电脑上已经配对过「…」，合并显示吗？」和「合并显示」「分开显示」两个按钮 |
| 1.3 | 点「合并显示」 | 回到首页；左上角只有一台电脑；顶栏下面一行「全部 · DSH · Claude Code · Antigravity」，「全部」浅灰底 |
| 1.4 | 「电脑与设置」 | 这台电脑一行（写「正在使用」），下面缩进两行「DeepSeek Harness」「Claude Code、Antigravity」，各自一句状态 |
| 1.5 | 点「Claude Code、Antigravity」那一行 | 单台电脑页标题是合并后的电脑名，下面一行写「Claude Code、Antigravity」；信息里有「合并显示 · 和 DeepSeek Harness 一起」 |
| 1.6 | 点「合并显示」那一行 → 「拆开显示」 | 回到首页后左上角有两台电脑，按钮行不见了；再在单台电脑页里「合并显示 → 选另一台」能合回去 |
| 1.7 | 合并状态下在单台电脑页改名 | 首页左上角的名字跟着变 |

## 第二部分：首页按 agent 切换

| # | 步骤 | 预期 |
|---|---|---|
| 2.1 | 让 DSH 里一个会话等审批（例如让它运行命令），首页选「全部」 | 进行中卡片里有这条审批，时间前面写「DSH · 」；可以直接点「允许」，命令执行 |
| 2.2 | 同时让 Claude Code 跑一个任务 | 进行中卡片里有它，右边写「Claude Code」；最近列表的行右边写 agent 名 |
| 2.3 | 点「Claude Code」按钮 | 首页只剩 Claude Code 的会话，行上不写 agent 名；DSH 还有事等你时，「DSH」按钮右上角有琥珀色小圆点 |
| 2.4 | 在「Claude Code」下点底部「新任务」 | 输入框下面是「模型 · 审批方式」，没有 agent 一项；写一句开始，新会话是 Claude Code 的 |
| 2.5 | 回到「全部」，点「新任务」 | 输入框下面第一项是 agent（上次用的那个），点了在键盘的位置列出三个 agent；输入框上方**没有**一排黑白胶囊 |
| 2.6 | 在「全部」里选 Antigravity，在一个只在 DSH 里登记过的项目的「+」上开新任务 | 任务正常开始；电脑上 host 的项目列表里多了这个项目（自动登记的） |
| 2.7 | 关掉 App 再打开 | 回到「全部」 |
| 2.8 | 按项目分组时看同一个项目 | DSH 和 host 里路径相同的项目只有一组 |
| 2.9 | 打开一个 Claude Code 的会话 | 顶栏第二行是「Claude Code · 项目名」（配对了几台电脑时最后还有电脑名） |

## 第三部分：一边断开

| # | 步骤 | 预期 |
|---|---|---|
| 3.1 | 停掉 `kite-host`（`kite-host service uninstall` 或结束进程） | 首页顶部出现一段「Claude Code、Antigravity：连不上…」，下面有「重试」；DSH 的会话照常能点、能处理审批；Claude Code、Antigravity 的行变淡 |
| 3.2 | 「全部」里点新任务，打开 agent 列表 | Claude Code、Antigravity 右边写「连不上」，点不了 |
| 3.3 | 重新启动 `kite-host` | 提示消失，行恢复，按钮照常 |

## 第四部分：界面测试（连着手机时，agent 来跑）

```bash
cd android && ./gradlew connectedDebugAndroidTest -Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true
```

新增和改过的：`HomeLayoutUiTest` 的 `agentButtonsFilterTheHomeAndTheComposerPicksAnAgent`、`oneAgentShowsNoAgentButtons`，`ComputersSettingsUiTest` 的 `mergedComputerListsEachProgramUnderItsName`，`ChatContentUiTest` 的 `topBarShowsAgentProjectComputerAndApprovalMode`。

## 结果

（待填）
