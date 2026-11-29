# 发版手册（维护者）

App 和电脑端插件共用一个版本号，一起发布（[ADR 0012](decisions/0012-v1-release.md)）。发布由 GitHub Actions 完成：推送标签后，`.github/workflows/release.yml` 检查、构建、签名，并创建 GitHub Release。

## 1. 发布密钥

**发布密钥一旦丢失，已经安装的 App 就无法覆盖升级**，只能卸载重装、重新配对。

- 密钥只生成一次，由你**在自己打开的终端里**运行，不交给 agent：

  ```
  android/scripts/create-release-key.sh [密钥保存目录]    # 默认 ~/dshremote-release-key
  ```

  需要 `keytool`、已登录且有本仓库写权限的 `gh`、`sha256sum`、`base64`。脚本会生成 PKCS12 密钥（RSA 4096，30 年，别名 `dshremote`；改名为 Kite 后别名和默认目录都保留不变，ADR 0015），上传三个 Secrets：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`，并把证书的 SHA-256 指纹写进 `android/release-cert.sha256`（公开信息，要提交）。
- 仓库里已经有发布密钥、本机又没有密钥文件时，脚本拒绝运行，防止换掉密钥。
- **离线备份**：把密钥文件和密码保存在仓库和 GitHub 之外的地方（例如加密 U 盘加密码管理器）。GitHub Secrets 写入后读不回来，不能当备份。
- 发布时 CI 检查 APK 的签名证书和 `android/release-cert.sha256` 一致，不一致就失败。

## 2. 发版步骤

1. 确认要发布的代码已经在 `main` 上，CI 全部通过。标签指向的提交不在 `main` 上时，发布直接失败。
2. 在 `CHANGELOG.md` 写好这个版本的一节（`## X.Y.Z`）。rc 版没有单独一节时，用对应正式版的一节。
3. 改版本号（一次改好 `android/gradle.properties`、`plugin/package.json`、仓库根目录 `package-lock.json` 中插件的版本）：

   ```
   node plugin/scripts/release.mjs bump X.Y.Z[-rc.N]
   node plugin/scripts/release.mjs check-version
   ```

4. 提交（`chore(docs): 版本号改为 X.Y.Z`）并推送到 `main`。
5. 打标签并推送：

   ```
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

6. 在 Actions 页面看 `release` 工作流跑完。Release 上应有：`kite-X.Y.Z.apk`、`kite-plugin-X.Y.Z.tgz`（`v0.1.0` 及更早用旧名 `dshremote-*`） 和两个 `.sha256` 文件。rc 版自动标为预发布。

**试运行**：在 Actions 页面手动触发 `release`（可以选任意分支），只构建和检查，不创建 Release；产物在这次运行的 artifacts 里保留 3 天。

## 3. 升级安装

- App：直接覆盖安装新的 APK，配对保留。
- 插件：在 DSH 的「插件」里用新的安装包重新安装。安装包装好后不能删除或移动（`docs/research/dsh-plugin-install.md`）。

## 4. DSH 兼容性检测的 issue

`.github/workflows/dsh-compat.yml` 每天北京时间 9 点检查 npm 上比基线新的 DSH 版本，失败时开 issue「DSH <版本> 兼容性检测失败」，同一个版本只开一次。处理方法写在 issue 的「怎么处理」一节：只改插件的 DSH 适配层（`plugin/src/dsh/`），跑通契约测试和全部测试；升级基线要单独提交并新写 ADR。要重新检测某个版本，在 Actions 页面手动触发并填写版本号。
