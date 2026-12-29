# Servon 预编译包

Servon 的免编译安装包流水线：自动检测各服务最新版本 → 在 4 个平台上构建 → 发布到 Releases，
并产出 Servon「自定义版本源（JSON 索引）」可直接消费的 `index.json`。

- 构建平台：macOS x64 / arm64、Linux x64 / arm64（Windows 不构建：`build.mjs` 拒绝 `win32` / `windows`，`plan.mjs` 不排 Windows job）
- **与应用仓库的关系**：应用侧 `src-tauri/src/manifest/builtin/*.toml` 是唯一清单源，本仓库用
  `packaging/sync-manifests.mjs` 同步快照到 `packaging/manifests/`；构建脚本读的是快照，
  所以「清单语义」两边完全一致，不需要各写一套
- 构建说明、产物格式、重定位细节与注意事项见 [`packaging/README.md`](packaging/README.md)
- PHP 产物打包前会重定位 `bin/php-config` / `bin/phpize` / `bin/phar*` 的构建前缀为按脚本位置推导的运行时路径，并创建本机 ABI 扩展目录（`lib/php/extensions/<abi>`），使安装到 `~/.servon` 后可直接用实例自带工具编译 PECL 扩展；PHP 二进制内置的 ini / `extension_dir` 路径由 Servon 通过 `-c` 与 `php.ini` 受管块覆盖。PHP 清单平台模板声明 `variant = "nts"`，构建产物按 `<service>-<version>[-<variant>]-<os>-<arch>.tar.gz` 命名（如 `php-8.6.1-nts-macos-x86_64.tar.gz`），索引 artifact 同步写入 `variant` 字段；其它服务未声明 variant 时文件名与索引保持原格式。
- Ruby 使用 `--enable-load-relative` 构建（rbconfig 通过 TOPDIR 按运行时位置推导 prefix，bootstrap 脚本 shebang 重定位为 `#!/usr/bin/env ruby`；`verify.mjs` 检查每个 `rbconfig.rb` 含 `CONFIG["LIBRUBY_RELATIVE"] = "yes"` 与 TOPDIR prefix 推导，并检查 `bin/` shebang 不残留构建前缀）；发布的 `index.json` 版本条目同时写入源码 `vars` / `sha256` / 平台 `exclude`，供应用侧新版本展开平台模板、源码编译回退与跳过不可用平台。旧 Ruby 产物需在下一轮 CI 勾选 `force` 且 `services=ruby`（CLI 等价 `plan.mjs --force-build ruby`）对 4 个平台（macOS/Linux × x64/arm64）重编后才具备上述修复；默认最低发行线为 2.4，`plan.mjs` 按 `--per-line`（默认 1）会选中从 2.4 起每条发行线的最新补丁并全部重编（约十余个版本 × 4 平台），只需更新当前版本线时可加 `--min-versions ruby=4.0`（按实际维护线调整）限定范围；同发行线的更旧补丁需调大 `--per-line` 或单独补发，已发布但未重编的历史版本不会自动更新

## 与应用仓库的关系

本仓库与 [`Servon`](https://github.com/LuckyDeepSea/Servon)（应用本体）是**同一个项目的两个仓库**，
同属一个审计与整改范围：

| 项 | 路径 |
| --- | --- |
| 本仓库 | `Servon-Prebuilt`（独立 git 仓库） |
| 应用仓库 | `../Servon`（本仓库的同级目录） |
| 清单唯一源 | 应用仓库 `src-tauri/src/manifest/builtin/*.toml` → 本仓库 `packaging/manifests/`（同步快照） |

- 构建 / 重定位 / 依赖闭包 / 发布逻辑的问题在**本仓库**修；
- 清单语义（`?if:` 条件参数、`requires_libs`、`openssl_quic` 探测、Web `default_page` / `https_guard` / `server_tokens` 字段）两侧必须一致，改一侧要同步另一侧；
- 清单修改后必须用 `node packaging/sync-manifests.mjs --from ../Servon/src-tauri/src/manifest/builtin` 同步 `packaging/manifests` 并推送，发布前用 `diff -r` 校验逐字节一致；
- 改了产物格式或依赖处理，需要说明「哪些平台要 `force` 重建」。

## 在 Servon 里使用

Servon 默认已预置官方预编译源（`https://github.com/LuckyDeepSea/Servon-Prebuilt/releases/download/prebuilt/index.json`，
并内置 Ed25519 公钥校验 `index.json.sig`），启动后在 设置 → 下载与发现 → 自定义版本源（JSON 索引）→ 刷新版本源 可直接刷新，无需手动添加自定义版本源。
如需自行镜像，可在同一处新增自定义索引地址（https 源未配置固定 SHA-256 / 公钥时只依赖 TLS 校验，建议使用官方预置源）。

刷新后这些服务的版本行会多出「免编译」能力，安装对话框里可选免编译（直接用本仓库产物）
或源码编译（本地下载源码构建）。

## Release 形态

只有**一个** Release，tag 固定为 `prebuilt`：

- 资产按 `<service>-<version>-<os>-<arch>.tar.gz` 命名，重建同一平台版本时**覆盖同名资产**
  （`gh release upload --clobber`）；
- `index.json` 同样被覆盖：合并后的索引才是 Servon 看到的内容；
- 旧版本资产不会自动清理，体积会随版本累积。

## 本地运行

```bash
cd packaging && npm ci
node plan.mjs --min-versions "php=7.0,nginx=1.24" --per-line 1  # 计划（可选按服务覆盖最低发行线；每线最新 1 版；读索引跳过已构建平台）
node build.mjs --service redis --version 8.12.2 --os darwin --arch arm64 --dry-run
```

完整参数、产物布局与 CI 矩阵见 [`packaging/README.md`](packaging/README.md)。
