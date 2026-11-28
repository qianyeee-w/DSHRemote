# 0015 项目改名为 Kite，仓库原地改名

- 状态：已接受
- 日期：2026-11-28
- 相关：[0016](0016-relay-transport.md)、[0017](0017-standalone-host-multi-agent.md)

## 背景

项目要从「只操控 DSH」扩展到 Claude Code、Antigravity 等多种 agent（0017）。「DSHRemote」这个名字出现在仓库名、npm 包名、App 名、applicationId 和文档里，扩展后名不副实。

项目只有用户自己使用，仓库私有，不打算开源或给别人用（2026-11-28 用户确认）。目前只发过 `v0.1.0-rc.*`。

## 决策

- 新名字 **Kite**（风筝：agent 在电脑上飞，线在手里）。App 显示名「Kite」，debug 包「Kite 调试」。
- **在原仓库改名**（GitHub Rename 为 `Kite`），不新建仓库、不迁移。提交历史、ADR、CI、GitHub Secrets 中的发布密钥全部保留。
- 时机：`v0.1.0` 用旧名发布，作为 M3 的收尾；改名是下一阶段的第一个提交。
- applicationId 改为 `io.github.qianyeeew.kite`（debug 仍加 `.debug`），**签名密钥不换**。
- npm 包名、插件名、文档中的项目名一并改。不用 `Claude`、`Antigravity` 等别人的商标做名字或功能名，可以写「支持 Claude Code」。

## 理由

- 现在只有一个用户，改名的代价是一生中最低的时候。
- 原地改名后 GitHub 会把旧地址自动跳转，历史和决策记录不断档。
- 改 applicationId 在 Android 上等于换一个 App，现在只需要用户自己重装、重新配对一次；以后改代价更大。

## 代价 / 后果

- 手机上要卸载旧 App、安装新 App，所有电脑重新配对一次。
- DSH 里要卸载旧插件、安装改名后的插件；插件的数据目录名随之改变，旧的配对数据不迁移（反正要重新配对）。
- 改名提交只做改名，不夹带其他改动；所有测试通过后再合并。取代 0011 中 applicationId 一项。
