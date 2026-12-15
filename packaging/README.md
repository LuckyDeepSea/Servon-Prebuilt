# Servon 预编译流水线

把「官方只发源码」的服务（nginx / php / redis / apache / memcached / ruby / Linux 上的 postgresql）
编译成各平台的**免编译安装包**，并产出 Servon 可直接消费的版本索引。

## 仓库形态

本仓库就是**独立的预编译仓库**：只有构建脚本、清单快照与 workflow，**不含 Servon 应用源码**。

清单目录解析顺序：`--manifests` / `SERVON_MANIFESTS` → `packaging/manifests` → `src-tauri/src/manifest/builtin`。

清单有变动时，从应用仓库同步快照：

```bash
node packaging/sync-manifests.mjs --from /Users/deepsea/Dev/Rust/Servon/src-tauri/src/manifest/builtin
git commit -am "chore: 同步清单快照"
```

## 产物

```
dist/
  redis-8.12.2-macos-x86_64.tar.gz      # 解压即用，bin/ 布局与清单 bin 角色一致
  index.json                             # Servon「自定义版本源（JSON 索引）」格式
```

索引里的每个产物都带 `sha256` 与 `skip_build: true`，Servon 会按免编译安装并校验。

## 用法

```bash
cd packaging
npm install

# 自动检测各服务最新版本并生成构建矩阵（CI 的 plan 阶段就是跑这个）
node plan.mjs --limit 2
node plan.mjs --services redis,php --limit 1

# 只看计划，不执行
node build.mjs --service redis --version 8.12.2 --os darwin --arch arm64 --dry-run

# 真跑（下载 → 校验 → 构建 → 打包依赖库 → 签名 → 打包 → 写索引）
node build.mjs --service redis --version 8.12.2 --os darwin --arch x64 \
  --base-url https://github.com/<org>/servon-prebuilt/releases/download/v1
```

参数：`--service` `--version` `--os darwin|linux|win32` `--arch arm64|x64` `--out` `--base-url` `--dry-run`。

## 自动检测最新版本（`plan.mjs`）

读取各清单的 `[latest]` 自动发现配置，直接向官方来源要版本号：

| 策略 | 覆盖服务 |
| --- | --- |
| `listing`（目录页 + 正则） | nginx / redis / apache / ruby |
| `json`（JSON 接口 + 正则） | php（php.net releases） |
| `github`（Releases，兜底 tags） | memcached |

已实测（`node plan.mjs --limit 1`）：apache 2.4.72、nginx 1.31.11、php 8.6.0、postgresql 19.0、
redis 8.12.2、ruby 4.0.10、memcached 1.6.47 —— 7 个需要源码构建的服务全部能自动发现。

规划时会跳过**已产出全平台包**的版本（读 `dist/index.json`），避免重复构建。

## 清单能力（与 Servon 端一致）

流水线完整实现了内置清单的构建语义，不是"另一套"：

| 清单字段 | 作用 | 流水线实现 |
| --- | --- | --- |
| `build.requires` | 构建工具预检（缺失即失败） | `which` 检查；可用 `overrides.json` 的 `skip_requires` 放宽 |
| `build.requires_libs` | 头文件探测，注入 `<库名>_prefix` | 含多架构 / 版本化 include 目录与 brew 公式映射 |
| `build.probe_prefixes` | 只认 Homebrew 公式的前缀（如 macOS 的 libiconv） | 校验头文件存在后才注入 |
| `?if:<var>:<arg>` | 条件参数 | 展开前校验，下载地址变量缺失即失败 |
| `?if:jobs:-j{jobs}` | 并行度 | `min(核数, 内存GiB/2)`，上限 8 |
| `sha256 = "{version_sha}"` | 版本级校验和 | 由 plan 传入的 `sha256` 注入 |

## 发布后校验（`verify.mjs`）

publish 之后逐个把本轮产物**下载回来**核对，确保 Servon 真能装上：

1. **索引可匿名下载**——仓库是私有的话 Servon 拉不到，这里会直接暴露；
2. **sha256 与索引一致**——防上传损坏 / 覆盖错位；
3. **归档内包含清单声明的每个 bin 角色**——防角色路径错导致「装完找不到可执行文件」。

任何一项不过，publish job 失败（产物已上传，但会收到失败通知）。

## 产物自检

构建完成后依次做三件事，任何异常都会在日志里喊出来：

1. **冒烟检查**：对每个 bin 角色跑 `--version` / `-v` / `-V`；
2. **重定位自检**：macOS 校验 `@rpath/` 指向的库都在 `lib/`；Linux 把 `lib/` 加进 `LD_LIBRARY_PATH` 再跑 `ldd`；
3. **缺失依赖告警**：构建机上就不存在的库不再静默跳过。

## 平台覆盖（`overrides.json`）

仅在官方依赖不满足时使用的流水线侧覆盖，**不改动应用仓库清单**：

```json
{
  "nginx": { "linux-x86_64": { "remove": ["--with-http_v3_module"] } },
  "示例":  { "macos-aarch64": { "add": ["--with-xxx=brew:公式名"] } }
}
```

> 当前实际内容只有 nginx 那一项；`add` 是备用能力（例如清单没覆盖、只有流水线需要时）。

- `remove`：从构建参数里移除；`add`：给第一条步骤追加（`brew:<公式>` 自动解析成 `brew --prefix`）；
- `skip_requires` / `strict_requires: false`：放宽工具预检。

## GitHub Actions 输入

`services`、`limit`、`macos_x64_runner`、`macos_arm64_runner`、`linux_x64_runner`、`linux_arm_runner`。
**注意**：无效的 runner 标签不会报错，job 会一直排队不分配。

## 流水线做了什么

1. **读内置清单**：`src-tauri/src/manifest/builtin/<id>.toml` 的 `platforms`（源码 URL）与 `build.steps`；
2. **下载 + 校验**：清单有 `sha256` / `checksum_url` 时强制校验，没有会告警；
3. **构建**：按 `build.steps` 执行（`{src}` / `{prefix}` / 版本变量自动展开），装到哨兵前缀；
4. **可重定位**（关键）：
   - macOS：`otool -L` 找出非系统动态库 → 复制到 `lib/` → `install_name_tool -change` 改成 `@rpath/<name>` → 补 `@loader_path/../lib` → **`codesign -f -s -`**（arm64 必须有签名才能执行）；
   - Linux：`ldd` 找非系统 `.so` → 复制到 `lib/` → `patchelf --set-rpath '$ORIGIN/../lib'`；
   - Windows：无需改写， DLL 随包即可；
5. **打包**：`tar.gz`（Windows 为 `zip`）+ sha256；
6. **写索引**：合并进 `dist/index.json`（同服务同版本的同平台产物会被替换）。

## 在 Servon 里使用

设置 → **自定义版本源（JSON 索引）** → 添加 `index.json` 的 URL → 「刷新版本源」。
之后该服务的版本会带上免编译产物，安装时按官方包校验 sha256。

> 远程索引里的显式产物在 Servon 端一律按**免编译**处理（不会拿预编译包去跑 `build.steps`）。

## 构建矩阵（CI）

`.github/workflows/prebuilt.yml`：macOS 13（x86_64）/ macOS 14（arm64）/ ubuntu-22.04 / ubuntu-24.04-arm /
windows-2022，按服务 × 版本矩阵构建并上传到 GitHub Releases。

## 已验证 / 待验证

- ✅ 已在 macOS x86_64 实跑通过：redis 8.12.2 → 产物 1.9 MB，脱离构建目录可独立运行（`redis-server --version` 正常），已 ad-hoc 签名；
- ⬜ 待验证：arm64、Linux（patchelf）、Windows；以及需要打包 OpenSSL / PCRE2 / libevent 的服务（nginx / php / memcached / apache）——
  这些服务的可重定位边界（模块路径、配置文件里的绝对前缀）需要逐个实跑确认；
- ⬜ 发布：GitHub Releases 可直接用；如需 CDN 或对象存储，改 `--base-url` 即可。

## 注意

- 源码包没有校验和的服务（当前多数内置清单）会在构建时告警——建议逐步给清单补 `checksum_url`；
- 产物是**按平台 ABI** 打包的：Linux 包依赖宿主 glibc 基线（建议 ubuntu-22.04 起构建）；
- 目录前缀被编译进二进制的服务（nginx 的 `--prefix`、PHP 的 `--prefix`）需要在清单的 `start` 里用 `-p` / `-c` 覆盖，
  否则会去找构建时的哨兵路径——这是最常见的「装上跑不起来」原因。
