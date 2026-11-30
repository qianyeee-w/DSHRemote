# kite-host

让手机上的 Kite App 操控电脑上的 **Claude Code** 和 **Antigravity**（通过 ACP）。和 DSH 插件一样走局域网 TLS + 证书指纹 + 配对，也可以用你自己的中继。支持 Windows 和 Linux。

## 安装

需要 Node.js 20 或更新版本，以及已经登录过的 `claude`（`claude` 里执行过 `/login`）和／或 `agy`。

```sh
npm install -g <kite-host-版本.tgz 的完整路径>
```

安装时会联网下载 Claude Code 的 ACP 适配器（带一份 Claude Code，几百 MB）。

## 运行

```sh
kite-host                  # 在前台运行；第一次启动会生成配置并打开配对页
kite-host service install  # 开机自启（Linux：systemd 用户服务；Windows：「启动」文件夹），并马上在后台启动
kite-host service status
kite-host service uninstall
kite-host config           # 显示数据目录和配置文件的位置
```

- 配对页：`http://127.0.0.1:3193/`（只能在本机打开）。手机 App 里「添加电脑」扫码配对；离开局域网要用中继时，在配对页填中继。
- 局域网端口默认 3192，和 DSH 插件（3190）错开，两者可以装在同一台电脑上；手机上它们是两台「电脑」。
- 后台运行时日志在数据目录的 `kite-host.log`。

## 配置

数据目录里的 `config.json`（`kite-host config` 显示位置），改完重启 host：

- `lanPort`、`lanBind`、`adminPort`：端口和监听地址。
- `maxActiveSessions`：同时运行的任务上限（默认 4）；`idleMinutes`：会话空闲多久后释放内存（默认 15）。
- `agents`：要接的 agent。默认是 Claude Code（`builtin:claude-agent-acp`，用自带的适配器）和 Antigravity（`agy acp`）。没装的那个会在配对页上显示「不可用」，不影响另一个。
  - 想让 Claude Code 用你自己装的 `claude`，在它的 `env` 里加 `"CLAUDE_CODE_EXECUTABLE": "<claude 的完整路径>"`。
  - Windows 上 `agy` 找不到时，把 `command` 改成 `agy.exe` 的完整路径。

## 安全

- 手机发来的每个新会话都会被设成「每次询问」的权限模式，不继承你本机的设置；「全部放行」类的模式不能从手机打开。
- host 不读、不存你的 Claude、Google 账号凭据，agent 用你本机已有的登录。
- 详见仓库的 `docs/security.md`「host」一节。
