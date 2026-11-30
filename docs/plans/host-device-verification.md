# host 真机验证（B2 + B3）

B2 做完后先做第一部分（电脑上装好、能自启），B3 做完后再做第二部分（手机上操作）。自动化测试（假 agent 的整体测试、安装包检查、冒烟脚本）已经覆盖接口和协议；这里验证的是只有你的电脑和手机才能看出来的东西。

## 第一部分：在 Windows 上安装（B2，你来做）

| # | 步骤 | 预期 |
|---|---|---|
| 1.1 | 装 Node.js 20+；确认 `claude` 已登录（`claude` 里 `/login`）、`agy` 已登录 | — |
| 1.2 | `npm install -g <kite-host-0.1.0.tgz 的完整路径>` | 装完能执行 `kite-host --version` |
| 1.3 | `kite-host` | 自动打开配对页 `http://127.0.0.1:3193/`；「这台电脑」里 Claude Code、Antigravity 两行，显示「未启动（第一次用到时启动）」 |
| 1.4 | （可选，Windows 上有仓库时）在仓库根目录 `npm install`，`cd host`，`npm run smoke -- antigravity`、`npm run smoke -- claude-code`。不用先关上一步的 host，冒烟脚本用自己的端口；会花一点额度 | 都显示「全部通过」。不通过时把输出发给我。没有仓库就跳过，B3 之后在手机上验证 |
| 1.5 | Ctrl+C 停掉，`kite-host service install` | 不弹黑框；配对页能打开；`kite-host service status` 显示已设置 |
| 1.6 | 重启电脑（或注销再登录） | 不弹黑框，配对页能打开；数据目录的 `kite-host.log` 里有「已启动」 |
| 1.7 | `kite-host service uninstall` | 配对页打不开了；重新登录后也不再启动 |

如果 1.3 里 Antigravity 显示「找不到程序」：在 `config.json` 里把它的 `command` 改成 `agy.exe` 的完整路径（`where agy` 能查到）。

## 第二部分：手机（B3 之后）

（B3 做完后补充：配对 host、两个 agent 各新建一个任务、审批和「以后都允许」、提问、思考强度、停止、离开局域网经中继、锁屏通知。）

## 结果

（验证后填写。）
