# resources

`mc.exe` 会在编译时整个打包进 MinIO-MC-GUI.exe，程序第一次启动时写到同目录的 `app-data\mc.exe`。

它体积大（约 30 MB），不进仓库。编译前把它放到这个文件夹，`build.rs` 会核对 SHA-256，
和 `mc.exe.sha256` 不一致就停止编译。

- 版本：`mc version RELEASE.2025-08-13T08-35-41Z (commit-id=7394ce0dd2a80935aded936b09fa12cbb3cb8096)`，
  commit 与 GitHub 上 minio/mc 的同名标签一致。
- 来源：MinIO 已不再提供 mc 下载（2026-12 起 dl.min.io 返回 410，说明开源版 MinIO 与 mc 已归档、不再维护），
  所以用的是 v0.1.0 ~ v0.2.1 发布版里内置的那个 mc.exe（这些版本第一次运行时会写出 `app-data\mc.exe`）。
- 换版本：替换 `mc.exe`，再把新文件的 SHA-256 写进 `mc.exe.sha256`。
