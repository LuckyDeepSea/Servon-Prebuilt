# Servon 预编译流水线

把「官方只发源码」的服务（nginx / php / redis / apache / memcached / ruby / Linux 上的 postgresql）
编译成各平台的**免编译安装包**，并产出 Servon 可直接消费的版本索引。

## 仓库形态

本仓库是**同一个项目的第二个仓库**（另一个是应用仓库 `Servon`，与本仓库同级的
`../Servon`）：只有构建脚本、清单快照与 workflow，
**不含应用源码**。两者同属一个审计 / 整改范围。

清单目录解析顺序：`--manifests` / `SERVON_MANIFESTS` → `packaging/manifests`。

清单有变动时，从应用仓库同步快照：

```bash
# 在预构建仓库根目录执行；--from 缺省指向同级应用仓库 ../Servon/src-tauri/src/manifest/builtin
node packaging/sync-manifests.mjs --from <应用仓库>/src-tauri/src/manifest/builtin
git commit -am "chore: 同步清单快照"
```

> 清单是**唯一源**：新增 / 修改清单字段（含 `?if:` 条件参数、`build.requires_libs`）都应先改应用仓库，
> 再同步到这里。同步后可用 `diff -r packaging/manifests <应用仓库>/src-tauri/src/manifest/builtin` 校验一致。
> 同步脚本先完整复制到临时目录，再用「旧目录备份 → 新目录替换 → 失败回滚」原子切换，中途失败不会留下半份清单快照。

## 产物

```
# 单个构建 job 写入自己的 <out>/（默认 packaging/dist/）
packaging/dist/
  redis-8.12.2-macos-x86_64.tar.gz      # 解压即用，bin/ 布局与清单 bin 角色一致
  php-8.6.1-nts-macos-x86_64.tar.gz     # 清单平台模板声明 variant 时文件名含 `-<variant>`
  index.json                             # 该 job 的版本索引（artifact 上传）
# 发布阶段（仓库根目录，publish action 与手动补发共用）
index.json                               # merge-index.mjs 输出（默认 ./index.json）
index.json.sig                           # sign-index.mjs 输出（默认 ./index.json.sig，可用参数改路径）
```

`sign-index.mjs [index.json] [index.json.sig]` 的输入 / 输出版本路径按当前工作目录解析，缺省即仓库根的
`index.json` 与 `index.json.sig`（不是 `dist/` 下）；`build.mjs` 只写各 job 的 `dist/index.json`，不生成签名。

索引里的每个产物都带 `sha256` 与 `skip_build: true`，Servon 会按免编译安装并校验；
`validateIndexData` 还会校验 URL 控制字符/authority（仅允许 https，回环地址允许 http，拒绝 authority 中的 `@` / `\\`）、版本 `exclude` 平台键（仅 `<os>-<arch>` 白名单）、版本 vars 键值（与主仓库 `is_safe_template_var` 同规则）、`sources` 标记、布尔字段类型、`min_glibc` / `min_macos` 数字点分段格式与 `notes`/`release_date` 类型，
确保发布前 `verify.mjs` 通过的索引能被应用侧 `validate_remote` 接受。

## 用法

```bash
cd packaging
npm install

# 自动检测各服务最新版本并生成构建矩阵（CI 的 plan 阶段就是跑这个）
node plan.mjs --per-line 1
node plan.mjs --services redis,php --min-versions "php=7.0" --per-line 1
node plan.mjs --index ../dist/index.json --plan-out ./plan.json   # 指定已有产物索引与规划输出路径

# 纯函数自测（不联网，内置测试向量）
node selftest.mjs
node plan.mjs --self-test

# 只看计划，不执行
node build.mjs --service redis --version 8.12.2 --os darwin --arch arm64 --dry-run

# 真跑（下载 → 校验 → 构建 → 打包依赖库 → 签名 → 打包 → 写索引）
node build.mjs --service redis --version 8.12.2 --os darwin --arch x64 \
  --base-url https://github.com/<org>/servon-prebuilt/releases/download/prebuilt
```

参数：

| 参数 | 说明 |
| --- | --- |
| `--service` / `--version` | 必填：服务 id 与版本号 |
| `--os` / `--arch` | `darwin` / `linux`（也接受平台键 `macos`；Windows 不构建，`win32` / `windows` 直接拒绝），`arm64` / `x64`（也接受 `aarch64` / `x86_64`）；`--arch` 与宿主架构不一致时默认报错，交叉构建需显式传 `--allow-cross-arch` |
| `--allow-cross-arch` | 显式允许 `--arch` 与 `process.arch` 不一致的交叉构建（默认拒绝，避免产物混入异架构） |
| `--plan <文件>` | plan 产出的 JSON（提供模板变量与源码校验和），CI 必传 |
| `--manifests <目录>` | 清单快照目录（默认 `packaging/manifests`） |
| `--out <目录>` | 产物目录（默认 `packaging/dist`） |
| `--base-url <前缀>` | **非 dry-run 必填**：写进索引的下载地址前缀 |
| `--var k=v` | 追加/覆盖模板变量 |
| `--dry-run` | 跳过下载、解压、构建、可重定位、打包与写索引（不建目录），只打印计划与构建命令；**仍会校验参数 / 模板变量，并执行构建工具预检、overrides 解析和依赖库头文件探测**（缺工具、缺头文件或 brew 公式未安装时同样报错） |

- **元数据**：`merge-index.mjs` 对同版本条目合并 `vars` / `bin` 并保留/更新 `sha256` / `release_date` / `notes` / `sources`（本轮提供的 `sha256` / `release_date` / `notes` 覆盖历史值，未提供则沿用历史值）；`exclude` 以本轮条目整体替换历史值（不再并集历史排除键，平台恢复后不会继续被隐藏）；合并后再次执行 `validateIndexData` 后才写盘。
- **索引元数据写入**：`build.mjs` 产出的版本条目同时写入规划得到的 `vars`、源码 `sha256` 与平台 `exclude`（`planEntry` 优先，内置清单版本字段兜底；与本地旧 `index.json` 合并时同样直接采用本轮 `exclude`，不保留旧排除键），让应用侧对「仅存在于预编译索引」的新版本仍可展开平台模板 / 源码编译回退，并跳过 verify_platforms / 清单排除的平台；`plan.mjs` 对源码构建服务的 `[latest]` 采用已实现字段白名单（未支持的 `strip_prefix` / `github_strip_prefix` / `include` / `limit` / `max_lines` / `max_age_years` 等字段直接失败而不是静默忽略）；`build.mjs` 写索引前调用 `validateIndexData` 提前拦截非法条目。
- **索引校验口径**：`common.mjs::validateIndexData` 与主仓 `util.rs` 对齐——`min_glibc` / `min_macos` 为数字点分段、忽略首尾空白、长度上限 32；`sha256`（版本级与产物级）校验前 trim；URL trim 后校验，明文 `http://` 仅允许回环地址（`localhost` 不区分大小写、`127.0.0.0/8`、完整 IPv6 回环 `::1` 及展开形式）；内置向量见 `packaging/selftest.mjs`。
- **构建变体（variant）**：清单平台模板可声明 `variant`（如 PHP `nts` / 未来 `ts`，小写字母开头，仅小写字母、数字、`-`、`_`，≤32 字符），是构建 / 规划 / 索引的唯一来源；产物名在版本与平台之间插入 `-<variant>`（`php-8.6.1-nts-macos-x86_64.tar.gz`，无 variant 时保持原命名），索引 artifact 写入 `variant` 字段。`plan.mjs` 已构建键、`merge-index.mjs` 覆盖键、`verify.mjs` 校验键与 `build.mjs` 本地索引去重均按 `(os, arch, variant)` 区分：同平台不同 variant 可共存；索引结构或产物命名变更时需删除并重建整个索引。工作流矩阵携带 `variant` 供展示与 artifact 名，构建脚本仍从同步后的清单平台模板读取 variant。
- **自动发现的探活**：`plan.mjs` 支持 `[latest].verify_url`（对排序后的最新 30 个条目做 Range 探活，且在按发行线选择之前执行——某条线最新补丁 404 时可回退到上一补丁；仅 404 / 410 丢弃，其它 4xx（WAF / 限流 / 方法限制）、网络 / 5xx 保留）与 `verify_platforms`（逐平台探活，不存在平台写入 `exclude`，矩阵与已构建跳过判断均排除该平台）；两处探活均使用有限并发 8 路，逐平台探活按服务设置 `MAX_PLATFORM_PROBES = 120` 总预算（与主仓发现口径一致，预算耗尽后的平台不排除）；`vars_url` + `vars_pattern` 按版本补充平台变量（如 PHP 从 Windows 官方发行目录匹配 NTS 预编译包 `php-{version}-nts-Win32-vs{vs}-x64.zip` 的 `vs`，排除 TS 包，不覆盖已有 vars）；内置清单中版本级 `vars` / `sha256` / `exclude` 优先于发现模板。
- **macOS 部署目标**：构建统一注入 `MACOSX_DEPLOYMENT_TARGET`（默认 `11.0`，可由环境覆盖），产物索引记录 `min_macos`（从 Mach-O `LC_BUILD_VERSION` / `LC_VERSION_MIN_MACOSX` 取最高值，回退部署目标）；`verify.mjs` 校验每个 Mach-O 的 `minos` 不高于索引声明的 `min_macos`。该环境变量是 clang / ld 的标准部署目标入口（不设置会默认指向 runner 的较新 SDK，`min_macos` 也失去 11.0 基线意义）。PHP < 7.4 的旧 libtool 只识别 `10.*` 部署目标，清单在 configure 前自动把 Darwin 分支扩展到 `10.* | 1[1-9].* | [2-9][0-9].*`，避免共享扩展链接缺少 `-undefined dynamic_lookup`；其余源码构建服务无此旧 libtool 限制（nginx / redis 非 autotools，memcached 无 libtool，ruby 固定使用 `-undefined dynamic_lookup`，apache 使用现代 APR libtool，postgresql macOS 使用官方预编译包）。macOS 源码构建步骤的 `LDFLAGS` 统一追加 `-Wl,-headerpad_max_install_names`，为后续 `install_name_tool` 改写依赖 / `LC_RPATH` 预留 load command 空间（Ruby debug gem 等扩展 bundle 链接时默认无 padding，会报 `larger updated load commands do not fit`）。
- **构建依赖**：`build.requires_libs` 支持 `?if:<cond>:<header>` 版本条件（如 nginx `< 1.25.1` 的 HTTP/2 模块需要 `nghttp2/nghttp2.h`）；条件按与主仓库 `services/generic.rs` 相同的版本比较语义求值，`build.mjs` / `deps.mjs` 均使用该约定。`common.mjs::BREW_FORMULA` 与主仓 `services/generic.rs::BREW_FORMULAS` 是同一份手工同步映射（两仓无自动比对，当前已核对一致），改一处必须同步另一处。
- **归档安全**：源码归档与发布后校验归档在解压前先列出条目并校验路径（拒绝绝对路径、`.`/`..` 路径段、反斜杠、盘符与控制字符；文件名内部连续点如 `n_number_-1.0..json` 允许），并校验 tar 符号链接 / 硬链接目标不越出归档根；源码解压后额外校验符号链接不指向源码根之外；归并源码顶层目录时原样保留相对符号链接（`verbatimSymlinks`），不解析成指向原内层目录的绝对路径。

## 自动检测最新版本（`plan.mjs`）

读取各清单的 `[latest]` 自动发现配置，直接向官方来源要版本号：
GitHub 源先查 Releases（按清单 `[latest].github_per_page` 分页，默认 100、范围 1–100，最多 2 页），显式 `github_pattern` / `pattern` 时同时匹配 release assets 名称（`tag_name` 与各 `assets[].name` 按行拼接，与 `discover.rs` 一致；版本按首次出现去重），无结果时兜底 Tags（最多 8 页 / 800 个标签，与应用侧 `discover.rs` 一致）；
`[latest].json_items`（PHP 为 `source`）会遍历条目下的文件记录并按文件名正则选中的记录（如 `.tar.gz`）配对 sha256；`json_skip_flag`（PHP 为 `museum`）会跳过对应布尔字段为 true 的 JSON 归档条目，未声明的 JSON 源不受影响。
`[latest].checksum_url`（仅 `json`，模板支持 `{version}` 与版本 vars）用于补齐 GitHub `merge` 等来源缺少 `sha256` 的版本：PHP 按 `https://www.php.net/releases/index.php?json&version={version}` 逐版本查询，兼容单版本根对象（`source` 直接在根下）与版本号索引响应，先按单条目解析再回落主索引遍历，并复用 `json_items` / `json_field` / `json_sha256` 抽取（占位符展开与 `build.mjs` 共用 `common.mjs::expandVars`）；查询失败或响应缺少匹配 sha 直接失败；平台模板引用 `{version_sha}` 时，任何候选缺校验和都会让规划直接失败（预构建规划比应用侧 `discover.rs` 更严格：应用侧发现期查询失败只告警并按平台变量缺失排除该平台，规划阶段直接失败以避免产出缺校验和产物）。

| 策略 | 覆盖服务 |
| --- | --- |
| `listing`（目录页 + 正则） | apache / mariadb / nginx / node / postgresql / redis / ruby |
| `json`（JSON 接口 + 正则） | go / java / php（php.net releases） |
| `github`（Releases，兜底 tags） | caddy / etcd / meilisearch / memcached / mysql / python |

> 清单目录为空、`--services` 为空 / 只含空白逗号项、或选中范围内没有任何可构建源码服务时，`plan.mjs` 直接以退出码 1 失败（不再静默输出 `empty=true` 让 workflow 绿色跳过）。部分服务发现失败时记录失败服务及原因：显式 `--services` / `--force-build` 涉及失败服务，或全部服务均未发现任何版本时以退出码 1 失败，避免上游故障被静默当成「没有新版本」。

`plan.mjs` 默认按各服务内置的**单一最低发行线**（可用 `--min-versions` 按 `service=版本` 仅覆盖指定服务，版本按该服务实际 `releaseLine` 归一）过滤，再自动按清单 `[latest].eol_api`（endoflife.date）拆成维护中 / EOL 两条分支
（全局最新始终视为维护中；`include_eol=false` / `--exclude-eol` 可只保留维护中版本；维护中版本到期转 EOL 时无需调整下限表）：
- **维护中版本**：使用当前 runner 与矩阵；
- **EOL 版本**：使用独立矩阵与旧 runner（macOS x64/arm64 + Linux x64/arm64，四平台），
  并通过 `.github/actions/eol-deps` 缓存旧依赖（OpenSSL 1.0.2u / 1.1.1w、PCRE1），
  同时注入系统 `config.guess` / `config.sub` 兼容新工具链；macOS arm64 的 OpenSSL 1.0.2u 通过脚本补充
  `darwin64-arm64-cc`（`no-asm` 通用 C）target 构建；旧版 nginx（< 1.25）使用 1.1.1
  避免与系统 OpenSSL 3 的旧 API 不兼容（Linux 22.04/24.04 的 nginx EOL 1.25–1.29 因系统 OpenSSL 3.0 缺少
  QUIC API，不会启用 HTTP/3 模块）；
  旧源码还可能触发 GCC 新告警/旧归档（用 `-std=gnu17` 与针对性 `-Wno-error` 降级），清单与缓存会按实际日志继续补齐兼容。
  Ruby 在 macOS 上通过 configure 缓存变量 `rb_cv_function_name_string=__func__`、`rb_cv_tls_specifier=_Thread_local` 显式指定函数名标识符与线程局部存储限定符，避开 Homebrew `gmp` 部署目标高于统一 macOS 11.0 触发的 `ld` 版本告警污染 `RUBY_WERROR_FLAG` 链接探测（`conftest.err` 非空即判失败），否则会分别缺失 `RUBY_FUNCTION_NAME_STRING` 与 `RB_THREAD_LOCAL_SPECIFIER`（Ruby 4.1 的 M:N 调度器无条件调用 `rb_current_ec_set`，缺宏时链接 `miniruby` 报未定义符号）；清单同时启用 `--enable-load-relative`，让安装后的 `rbconfig.rb` 通过 `TOPDIR` 按运行时位置推导 prefix（rbconfig 内 `CONFIG["prefix"] = (TOPDIR || DESTDIR + "<构建 prefix>")` 仍保留字面构建路径是生成格式，不是残留故障）；`build.mjs` 在安装后把 `bin/` 脚本指向构建 prefix 的 ruby shebang 重写为 `#!/usr/bin/env ruby`（旧 Ruby 下 RubyGems 生成的 `gem` / `irb` 等脚本首行为 `#!<构建 prefix>/bin/ruby`；新版 RubyGems 如 Ruby 4.0 生成 `#!/bin/sh` 壳跳板，首行不是 ruby shebang，内部再 `exec "$bindir/ruby"` 并第二行 `#!/usr/bin/env ruby`，build/verify 跳过且不误报）；带参数或其它形式的 ruby shebang 在 build 阶段直接失败；`verify.mjs` 对 `service=ruby` 校验每个 `rbconfig.rb` 含 `CONFIG["LIBRUBY_RELATIVE"] = "yes"` 且以 TOPDIR 推导 prefix、`bin/` 脚本 shebang 不含 `/.work/.../prefix`、Ruby 脚本统一为 `#!/usr/bin/env ruby`。首次启用该修复的 Ruby 预构建需要通过 CI `force=true` + `services=ruby`（或 CLI `plan.mjs --force-build ruby`）对 macOS/Linux × x64/arm64 四个平台重编；默认最低发行线 2.4 且 `--per-line` 默认 1，会选中从 2.4 起每条发行线的最新补丁并全部重编（约十余个版本 × 4 平台，耗时较长），只需更新当前版本线时可传 `--min-versions ruby=4.0`（按实际维护线调整）；同发行线更旧补丁需调大 `--per-line` 或单独补发，已发布但未重编的历史版本不会自动更新。
  清单 `[[build.variable_rules]]` 声明平台/版本构建参数，两个构建器按同一套条件求值并展开 `{platform_cflags}`（macOS 旧 Ruby（<3.3）的 Clang 兼容参数、macOS Memcached 的 `-DHAVE_HTONLL`、Apache 2.0 的 `-DSTACK=_STACK`、PHP <7.4 的 `-DU_USING_ICU_NAMESPACE=1`）与
  `platform_ldflags`（Linux 上的所有 Apache 2.x 都加 `-lcrypt` 供 htpasswd/support 等工具链接；预构建侧另把本次 EOL 旧 OpenSSL 的 `-L<prefix>/lib` 放到 LDFLAGS 最前，避免 apr-util 自带的 OpenSSL 路径抢先匹配）；
  EOL Apache 构建时包装 `apu-1-config` 过滤其输出中带 `openssl` 的库路径；两个构建器都注入平台变量 `macos`（macOS 为 `1`，其余为空），Apache 清单在 macOS 传 `--with-z=/usr`、Linux 传 `--with-z={zlib_prefix}`——Apache 的 `--with-z=<prefix>` 会把 `<prefix>/lib` 写进 LDFLAGS，Xcode SDK 自带的旧 `libapr-1.0.tbd` / `libaprutil-1.0.tbd` 会抢在 Homebrew APR/APU 前被链接（缺新版导出符号）；传 `/usr` 时 Apache 跳过添加 `-I/-L`，由 clang sysroot 找 zlib。Apache 2.3.x 在 configure 后修正 PCRE 兼容（PCRE 8.34+ 已移除 `pcre_info`，改用 `pcre_fullinfo(PCRE_INFO_CAPTURECOUNT)`，同 2.2/2.4）并确保 `PROGRAM_LDADD` 含 `$(PCRE_LIBS)`（旧 2.3 源码只在 `HTTPD_LDFLAGS` 即 `libmain.la` 之前带它，静态 libpcre.a 会先于 `util_pcre.o` 被扫描而无法解析符号；2.3.16 等已带则跳过）；EOL 使用旧 OpenSSL 时把其 `lib/pkgconfig` 前置到
  `PKG_CONFIG_PATH`，避免 Ruby `ext/openssl` 等通过 `pkg-config` 误选系统/Homebrew 的 OpenSSL 3；旧 Memcached（>=1.3）configure 加 `--disable-coverage` 避开 macOS 缺失 `-lgcov`，
  CFLAGS 增加 `-D_GNU_SOURCE -fcommon -fno-strict-aliasing`；EOL 分支还会生成由 `pkg-config`
  驱动的 `icu-config` 兼容脚本（`$RUNNER_TEMP/eol-bin` 加入 PATH），供 PHP 5.6–7.3 的 intl configure 使用。
  PHP 清单统一在 `CPPFLAGS` 加 `-DU_DEFINE_FALSE_AND_TRUE=1`（ICU 68+ 默认不再导出 TRUE/FALSE），
  PHP <7.4 另加 `{platform_cflags}` 中的 `-DU_USING_ICU_NAMESPACE=1`（恢复旧 ICU 全局 C++ 名称）；
  PHP <8.1 在 configure 后按 ICU 版本处理旧 intl：ICU >=70 同步 PHP <7.4 的 `BreakIterator::operator==` 返回类型（`UBool` → `bool`），
  ICU >=74 向 Makefile `CXXFLAGS_CLEAN` 追加 `-std=gnu++17`（PHP 7.4 的 intl 配置强制 `-std=c++11`，5.6 默认标准过旧）；
  PHP <8.0 统一改用 external libgd（`--with-gd={gd_prefix}` / `--with-external-gd`，避开旧 `PHP_TEST_BUILD` 的
  `AC_RUN_IFELSE` 在 macOS arm64 上失败），PHP 5.x / 7.x / 8.0 在 configure 后共用 libxml2 2.12+ 的 const 回调/错误结构、
  头文件并去掉 `ATTRIBUTE_UNUSED`（PHP 5 没有 `ZEND_ATTRIBUTE_UNUSED`）；PHP 5 为 zlib 模块入口改用 Zend `ZEND_GINIT` 转换宏（Clang 16+ 默认报错），
  aarch64 GCC 下把 `Zend/zend_multiply.h` 的 `"X"` 内联汇编约束改为 `"=&r"`/`"r"`（避免把向量寄存器传给 `mul`/`smulh`，同 PHP 7.x），
  且 PHP <7.4（5.x / 7.0–7.3）external libgd 的 XPM 只保留 bundled GD 的 `X11/xpm.h` 与 `XpmLibraryVersion()` 查询（同 PHP 7.4，external libgd 不保证链接 libXpm），
  gd_compat.c 在无 bundled `jpeglib.h` 时不强依赖该头文件（用 `JPEG_LIB_VERSION=0` 兜底版本展示）；PHP 7.0–7.3 的 gd.c/gd_compat.c 同 PHP 5 一起套用这些补丁；
  PHP 5.6 / 7.0 的 Zend/main 头文件清理 C++17 已移除的 `register` 存储类（含 `Zend/zend_string.h`；ICU 74+ 强制 intl 用 `-std=gnu++17`；PHP 7.1+ 上游已清理）；
  PHP 8.0 在 `Makefile`（由 configure 复制 Makefile.objects 规则）的 intl 源级 `-std=c++11` 排在 `CXXFLAGS_CLEAN` 之后，ICU 74+ 时同步把根 `Makefile` 与 `Makefile.objects` 中的 `-std=(c|gnu)++(11|0x)` 升级为 `-std=gnu++17`；
  PHP 5.6 / 7.0 / 7.1 的旧 configure sprintf 测试因 Clang 16+ 隐式 int 误判 broken，步骤把生成的 `main/php_config.h` 中 `ZEND_BROKEN_SPRINTF` 改回 0（避免 C++ 跨 `extern "C"` 重复声明 `zend_sprintf`）；
  PHP 7.0–7.3 各 PDO 驱动（pdo_pgsql / pdo_sqlite / pdo_odbc / pdo_dblib / pdo_firebird）的 get_col 回调 `zend_ulong *len` 同步为 PDO typedef 的 `size_t *len`；
  PHP 5.6 `ext/mbstring/libmbfl/filters/mbfilter_utf8_mobile.c` 补 `mbfl_filt_put_invalid_char` 原型（定义在 `mbfilter_utf8.c`，Clang 16+ 拒绝隐式声明）；
  PHP 5.6–7.1 bundled libzip `ext/zip/lib/mkstemp.c` 补 `#include <unistd.h>`（调用 `getpid` 缺声明，7.2+ 上游已补）；
  macOS 上 PHP 5.6–7.3 的旧 configure `readdir_r` 检测程序误判 old-style（7.3 误写 `close(dir)` 被 Clang 16+ 报 int 转换错误，更早缺隐式 `int main`/`exit` 原型），强制生成的 `main/php_config.h` 定义 `HAVE_POSIX_READDIR_R 1`（使用系统 POSIX `readdir_r`）；
  PHP 5.6 / 7.0 的 `ext/dom/dom_iterators.c` 按 `LIBXML_VERSION >= 20908` 给 `itemHashScanner` 的 `xmlChar *name` 补 `const` 分支（libxml2 2.9.8+ 的 `xmlHashScanner` 要求 `const xmlChar *`，同 PHP 7.4）；
  PHP 5.6 bundled libmagic 的 `ext/fileinfo/libmagic/funcs.c` 中 PHP 专用 `file_replace()` 缺返回类型（Clang 16+ 禁止隐式 int），与 PHP 7.4 一致补 `protected int`；
  PHP 7.3–7.4 / 8.0 的 `Zend/zend_string.c` x86_64/i386 内联汇编改用 GNU 数字本地标签并把 `delta` 改为 `uintptr_t`（Xcode 16 Clang 在 Mach-O 下合并非本地 `.LL` 符号会导致 PHP CLI 启动/生成 `phar.php` 段错误，MacPorts #70987 / php-src #16168）；
  macOS 上 PHP <8.2 的旧 bundled PCRE/PCRE2 sljit 补 `<libkern/OSCacheControl.h>` 声明 `sys_icache_invalidate`（Clang 16+ 拒绝隐式声明）；
  PHP 全版本在 macOS configure 额外传 `LIBS=-lresolv`（SDK `<resolv.h>` 把 `dn_expand`/`dn_skipname`/`res_init` 宏映射到 libresolv 的 `res_9_*`，configure 符号探测在 libSystem 找到旧名而不会自动加 `-lresolv`）；PHP <7.4 探测到 brew `libiconv` 时改为 `LIBS={iconv_prefix}/lib/libiconv.dylib -lresolv`（直接引用 Homebrew 动态库绝对路径；链接命令首部 LDFLAGS 已带 SDK `usr/lib`，`-L<prefix>/lib -liconv` 仍会优先命中无 `_libiconv*` 符号的系统 `libiconv.tbd`）；
  占位符展开（`common.mjs::expandVars`）只替换已知变量并原样保留未知 `{...}`/shell `${...}`/C 花括号，与 Servon 端
  `expand_with` 一致；`config.log` 摘要仅对本次 configure 更新且处于最后一个失败检查块内提取
  `Undefined symbols` / `AC_TRY_RUN` 失败（`program exited with status`）附近的运行时错误原文；
  EOL 旧依赖恢复后还会修复未版本化动态库链接名（`libcrypto.dylib` / `libssl.dylib`），避免缓存恢复缺链接导致 configure 误判。

已实测（`node plan.mjs --per-line 1`）：7 个需要源码构建的服务
（apache / nginx / php / postgresql / redis / ruby / memcached）均能自动发现版本；
具体版本号随上游持续更新，不在文档中写死。

**旧版本兼容条件与设置门控**：源码构建清单用 `?if:ver>=...` / `?if:ver<...` 裁剪旧版 configure 参数
（Apache 2.4 专属模块与 MPM、PHP 7.4 前后的 zip/gd 选项、Nginx HTTP/2/HTTP/3 与 threads、PostgreSQL 15 的 `--without-icu` 等），
应用侧与预构建侧共享同一份清单与版本变量。实例配置表单的字段/选项可按 `min_version` / `max_version` 过滤，
模板用 `version_ge(version, 'x.y')` 裁剪旧版指令；站点 HTTP/2 / HTTP/3 / PHP 能力按绑定的 Web 服务器版本与
已安装二进制编译选项（Nginx `-V`）判定，旧版不支持的设置会隐藏并由后端拒绝保存。

规划时会跳过**已产出全平台包**的版本：读取已有产物索引（默认 `packaging/dist/index.json`，可用 `plan.mjs --index <文件>` 指定，相对当前目录解析；文件不存在时告警并按「无已构建版本」处理），避免重复构建。

## 清单能力（与 Servon 端一致）

流水线完整实现了内置清单的构建语义，不是"另一套"：

| 清单字段 | 作用 | 流水线实现 |
| --- | --- | --- |
| `build.requires` | 构建工具预检（缺失即失败） | `which` 检查；可用 `overrides.json` 的 `skip_requires` 放宽 |
| `build.requires_libs` | 头文件探测，注入 `<库名>_prefix`；支持 `?if:<cond>:<header>` 版本条件（如 PHP <8.0 的 `gd.h`）；兼容 Debian `apr-1.0/` 与 Homebrew `apr-1/` 目录别名；PHP <8.0 使用 external libgd 避开旧 `AC_RUN_IFELSE` 探测 | 含多架构 / 版本化 include 目录与 brew 公式映射 |
| `build.probe_prefixes` | 只认 Homebrew 公式的前缀（如 macOS 的 libiconv） | 校验头文件存在后才注入 |
| `build.brew_formula_rules` | 按版本区间选 brew 公式（`库名 -> 规则列表`，自上而下第一条命中；`min_version` / `max_version` 为按 `.` 数字段前缀比较的闭区间，与 Servon 端 `version_matches_range` 一致） | 用于「新版才支持新依赖」，如 OpenSSL 4 只兼容 PHP 8.4+；不写则按库名问 brew |
| `build.variable_rules` | 按 `os` 与 `[min_version, below_version)` 条件向构建变量追加原始参数（如 `platform_cflags` / `platform_ldflags`），多条命中按空格拼接；变量名须匹配 `[a-z_][a-z0-9_]{0,31}` 且不得使用保留构建变量 `src` / `prefix` / `version` / `version_sha` / `jobs` / `macos` / `source`；版本条件与 Servon 端 `compare_versions` 一致，`build.mjs` / `plan.mjs` 在加载清单时做同一字段校验 | 与 Servon 端共用同一套求值语义，平台/旧版本编译参数不再硬编码在构建器里 |
| `?if:<cond>:<arg>` | 条件参数：`var` / `!var` / `ver>=1.25.0` 等版本比较，支持 `&&` 组合 | 展开前校验，下载地址变量缺失即失败 |
| `?if:jobs:-j{jobs}` | 并行度 | `min(核数, 内存GiB/2)`，上限 8 |
| `sha256 = "{version_sha}"` | 版本级校验和 | 由 plan 传入的 `sha256` 注入 |
| `[latest].checksum_url` | JSON 源缺校验和时按版本补齐 | `plan.mjs` 复用 JSON 记录规则，缺 `{version_sha}` 硬失败 |
| `[latest].vars_url` / `vars_pattern` | 按版本从附加页面补充平台变量（如 PHP Windows 从官方发行目录只匹配 NTS 包 `php-{version}-nts-Win32-vs{vs}-x64.zip` 取 `vs`，排除 TS 包） | `plan.mjs` 在生命周期候选补入后合并，不覆盖已有 vars |
| 平台模板 `variant` | 可选构建变体（如 PHP `nts`；同平台不同变体可共存） | 决定产物文件名 `-<variant>`、索引 `artifact.variant`、plan 已构建键与 merge/verify 身份键 |

> 清单的 `build.steps[].env` 可引用 `{platform_cflags}` / `{platform_ldflags}`；
> 它们由清单 `[[build.variable_rules]]` 声明，`packaging/build.mjs` 与应用侧 `services/generic.rs` 使用同一套版本/平台条件求值：`compare_versions` 版本比较、按声明顺序把 `value` 以空格追加到对应变量（保留变量名拒绝注入）。

## 补发产物（构建成功但发布失败时）

构建产物会以 Actions artifact 形式保留 30 天，发布失败时**不必重新构建**：

**推荐：用「补发产物」workflow**（Actions → 左侧选 `补发产物` → Run workflow，填那次运行的 ID）

它会下载该次运行的全部 `prebuilt-*` 产物，再走与发布 job **同一套**发布逻辑
（`.github/actions/publish`：拉取已发布索引 → 合并 → 先产物后索引上传 → 端到端校验）。

> 注意：GitHub 的 **Re-run failed jobs 会沿用当时那次运行的 commit**（旧的 workflow 定义），
> 所以修好 workflow 之后必须用**新一轮**或**补发 workflow**，直接重跑失败 job 仍会失败在老地方。

本地手动补发（等价）：

```bash
gh run download <RUN_ID> -p 'prebuilt-*' -D assets   # 每个 artifact 一个目录
# 已有 Release 时先拉取历史索引；首次发布（尚无 Release）跳过此步
gh release download prebuilt -p index.json -D existing
# 与 workflow 同一份合并逻辑（缺历史索引默认失败；首次发布须显式加 --allow-missing-existing）
node packaging/merge-index.mjs
# 首次发布改为：node packaging/merge-index.mjs --allow-missing-existing
gh release upload prebuilt assets/*/*.tar.gz --clobber
PREBUILT_INDEX_SIGNING_KEY='<32 字节 seed base64>' node packaging/sign-index.mjs index.json index.json.sig
gh release upload prebuilt index.json index.json.sig --clobber
```

`merge-index.mjs` 默认读取 `./existing/index.json` 与 `./assets/*/index.json` 并写出 `./index.json`；
首次发布（`existing/index.json` 不存在）**必须**给 `merge-index.mjs` 传 `--allow-missing-existing`（`publish` action 仅在检测到首次发布 `.first-release` 时自动追加该参数，其它情况拉取失败直接报错）。
`sign-index.mjs` 在写签名前断言派生的 Ed25519 公钥必须等于 `common.mjs::INDEX_PUBLIC_KEY`（与 Actions secret 配置不一致时立即失败，避免上传客户端无法验证的索引）。

## 发布后校验（`verify.mjs`）

publish 之后逐个把本轮产物**下载回来**核对，确保 Servon 真能装上：

1. **索引可匿名下载且结构与签名合法**——仓库是私有的话 Servon 拉不到，这里会直接暴露；
   本地与发布后的 `index.json` 都按 `common.mjs::validateIndexData` 全量校验（版本号、bin 路径、平台/URL/sha256），
   并用内置 Ed25519 公钥校验 `index.json.sig`；
2. **sha256 与索引一致**——防上传损坏 / 覆盖错位；索引缺少合法的 64 位 sha256 直接失败；
3. **归档内包含清单声明的每个 bin 角色**——防角色路径错导致「装完找不到可执行文件」；
4. **依赖自足**（解开归档静态检查，**在 ubuntu publish 上对两个平台都有效**）——
   - Linux：`readelf -d` 的 `NEEDED` 必须都能在包内 `lib/` 找到，或属于核心系统库
     （glibc / 动态加载器 / libgcc / libstdc++）；**RPATH / RUNPATH 只允许 `$ORIGIN` 前缀**，
     且按对象实际目录解析后必须仍在包内且目录存在
     （残留 `/opt/homebrew/...` 之类的绝对 rpath 会让用户机上的同名旧库抢先加载）。
     用 `readelf` 而不是 `ldd`：`ldd` 对异架构 ELF（如 arm64）会失败，且会借用 runner
     宿主机系统库掩盖漏打包；
   - macOS：用**纯 JS 的 Mach-O 解析**（`common.mjs::parseMachO`，不依赖 `otool`）读取依赖列表与
     `LC_RPATH`：依赖必须是 `@rpath/` / `@loader_path/` / `@executable_path/` 等相对形式且能在包内
     `lib/` 或自身 rpath 解析范围内找到，或属于系统路径
     （`/usr/lib/`、`/System/`、`/Library/Apple/`）；绝对依赖一律失败；`LC_RPATH` 只允许 `@loader_path`，
     且解析后必须在包根内并指向存在的目录；已知 Mach-O magic 但头部损坏 / 截断导致解析失败时直接判失败
     （不会当成非二进制静默跳过）。
   - 架构核对：macOS 每个 Mach-O（含 fat 各 slice）的 `cputype` 必须与索引声明的 `artifact.arch`
     一致（`x86_64` / `aarch64`），Linux 每个 ELF 的 `e_machine` 必须匹配对应架构
     （`x86_64` = 62、`aarch64` = 183），不一致直接失败。
   - 归档中的符号链接不得指向绝对路径；其相对目标解析后必须仍在解压根目录内且目标存在（悬空 / 越界链接判失败）。

任何一项不过，publish job 失败（产物已上传，但会收到失败通知）。`verify.mjs` 只校验本轮新上传 / 覆盖的已规划产物（fresh）与已发布索引的结构 / 签名 / 一致性；已发布索引中其它历史资产的 URL 可达性不在每次发布校验范围内。

**校验工具必须在 publish 环境里安装**：`binutils`（提供 `readelf`）。`publish` action 显式
`apt-get install`，工具缺失时 `verify.mjs` **直接报错**而不是静默跳过。

## 产物自检

构建完成后依次做三件事，任何异常都会在日志里喊出来：

1. **冒烟检查**：缺少清单声明的任何 bin 角色直接抛错（不打包 / 不写索引）；bin 存在时对每个 bin 角色依次尝试 `--version` / `-V` / `-h` / `-v`（`-h` 仅当输出包含当前版本号才算成功，兼容只能 `-h` 输出版本的旧版 memcached），任一次启动失败、非零退出或无输出都只告警（不中断构建）；
2. **重定位自检**：macOS 校验 `@rpath/` 指向的库都在 `lib/`；Linux **不设** `LD_LIBRARY_PATH` 直接跑 `ldd`，
   只认各对象自己的 rpath——这样 rpath 算错也会暴露；
   Linux 依赖收集阶段（尚未改写 rpath 时）会临时把 EOL 旧 OpenSSL/PCRE 的 `lib/` 放进 `LD_LIBRARY_PATH`，
   这样 `libssl.so.1.0.0` / `1.1.1` 等旧库才能被 `ldd` 解析并复制进 `lib/`；随后仍用清空环境自检确保只靠 rpath；
3. **缺库即失败**：重定位后自检仍有缺失就抛错，**不让构建通过**（否则会发布一个装上跑不起来的包）；
   自检同时检查每个对象**没有残留非 `@loader_path` 的 LC_RPATH**。

## 平台覆盖（`overrides.json`）

仅在官方依赖不满足时使用的流水线侧覆盖，**不改动应用仓库清单**：

```json
{
  "示例": { "macos-aarch64": { "add": ["--with-xxx=brew:公式名"] } }
}
```

> 当前**没有启用的覆盖项**；`add` / `remove` 是备用能力（清单没覆盖、只有流水线需要时）。

- `remove`：从构建参数里移除；`add`：给第一条步骤追加（`brew:<公式>` 自动解析成 `brew --prefix`）；

> nginx 的 `--with-http_v3_module` 不再靠这里覆盖：清单已改成 `?if:openssl_quic&&ver>=1.25.0:--with-http_v3_module`，
> 由探测注入 `openssl_quic`（系统 OpenSSL ≥ 3.2 才有 QUIC API），并按 nginx 版本跳过 1.25 之前没有的 HTTP/3。
> 老 runner（22.04 / 24.04 的 3.0.x）自动跳过该参数，`ubuntu-latest`(26.04, 3.5.x) 保留 HTTP/3——应用侧源码编译同理。

> **流水线不使用 `region = "cn"` 的源**——GitHub runner 在境外，国内镜像既慢又可能连不上；
> 应用侧仍然保留这些源，供国内用户使用。
- `skip_requires` / `strict_requires: false`：放宽工具预检。

## 强制重建已发布的产物

产物已发布但有问题（例如重定位漏了库）时，plan 会按已发布索引**跳过**它。
Run workflow 时把 **`force`** 勾上（布尔开关）就会忽略索引、把本轮选中的服务全部重编：

```text
services = nginx,php   + force = true   → 只重编 nginx / php
services = （留空）     + force = true   → 全部服务都重编
services = nginx,php   + force = false  → 只构建 nginx / php 里还没发布的新版本

force 只对 services 选中的范围生效；CLI 侧对应 `plan.mjs --force-build all`
（也支持 `--force-build nginx,php` 只强制某些服务）。
```

## GitHub Actions 输入

| 输入 | 类型 | 说明 |
| --- | --- | --- |
| `services` | string | 构建范围（逗号分隔；留空 = 全部）。已发布的版本默认跳过 |
| `min_versions` | string | 各服务最低构建发行线（逗号/空格分隔 `service=版本`，仅填要覆盖的项，如 `php=7.0,nginx=1.24`；留空 = 内置默认；维护/EOL 自动按 `eol_api` 拆分） |
| `per_line` | string | 每条发行线构建最新几个版本（默认 1） |
| `include_eol` | boolean | 是否规划 EOL 历史发行线（默认 `true`）：规划结果拆成「维护中」与「EOL」两条独立矩阵/构建分支；`false` 时只构建维护中版本（CLI `--exclude-eol`） |
| `force` | boolean | 忽略已发布索引、把本轮选中的服务全部重编（见「强制重建」） |
| `macos_x64_runner` / `macos_arm64_runner` | choice | 维护中分支 runner 标签 |
| `linux_x64_runner` / `linux_arm_runner` | choice | 维护中分支 runner 标签 |
| `eol_macos_x64_runner` / `eol_macos_arm64_runner` | choice | EOL 分支旧系统 runner（默认 `macos-15-intel` / `macos-15`） |
| `eol_linux_x64_runner` / `eol_linux_arm_runner` | choice | EOL 分支旧系统 runner（默认 `ubuntu-22.04` / `ubuntu-22.04-arm`） |

**内置最低发行线默认值**（来自 run `50359442031` / `50509042533` 在 `lines=10` 时发现并构建的最低版本；PHP 从 5.6 起并补齐 7.0–7.3 / 8.0）：

| 服务 | 最低构建发行线 |
| --- | --- |
| apache | 2.0 |
| memcached | 1.2 |
| nginx | 1.22 |
| php | 5.6 |
| postgresql | 10 |
| redis | 7.0 |
| ruby | 2.4 |

`plan.mjs` 按 `--min-versions` 中的 `service=版本` 逐服务覆盖默认值（版本可写发行线或完整版本，按该服务实际 `releaseLine` 归一，如 PostgreSQL `9.6.24` → `9.6`、`10.23` → `10`）；未声明服务沿用默认值。单一最低发行线之上的所有发行线由 `eol_api` 自动分成维护中 / EOL，维护中版本到期变成 EOL 不需要改配置。EOL 生命周期数据中每个 cycle 的 `latest` 也会作为候选补入（与 Servon 端 `discover.rs` 一致），因此 PHP 7.0–7.3 / 8.0 等旧分支可从 php.net 按版本补齐校验和。

**runner 标签会先过白名单**：`plan` job 在调用 `plan.mjs` 前把所有 runner 输入逐一对白名单校验，
非法值直接 `::error::` 并让 job 失败（空值回落默认）。原因是 `choice` 只在 UI 里限死选项，
**经 API 触发 `workflow_dispatch` 时 inputs 不做枚举校验**，而 `runs-on` 会直接吃这个值——
不校验就可能把 job 派到任意标签（含 `self-hosted`）。校验通过的值写入 `steps.runners` outputs，其中 6 个同时映射为 `plan` job outputs；维护中 Linux 的两个 runner 值在 `plan` job 内直接传给 `plan.mjs` 并进入矩阵。
`plan.mjs` 的 `matrix.os` 与各 job 的 `runs-on` 都使用校验后的值。

允许的标签：

| 输入 | 允许值 | 默认 |
| --- | --- | --- |
| `macos_arm64_runner` | `macos-26` / `macos-15` / `macos-latest` | `macos-26` |
| `macos_x64_runner` | `macos-26-intel` / `macos-15-intel` | `macos-26-intel` |
| `linux_x64_runner` | `ubuntu-latest` / `ubuntu-26.04` / `ubuntu-24.04` / `ubuntu-22.04` | `ubuntu-latest` |
| `linux_arm_runner` | `ubuntu-26.04-arm` / `ubuntu-24.04-arm` / `ubuntu-22.04-arm` | `ubuntu-26.04-arm` |
| `eol_macos_arm64_runner` | `macos-15` / `macos-26` | `macos-15` |
| `eol_macos_x64_runner` | `macos-15-intel` / `macos-26-intel` | `macos-15-intel` |
| `eol_linux_x64_runner` | `ubuntu-22.04` / `ubuntu-24.04` / `ubuntu-26.04` | `ubuntu-22.04` |
| `eol_linux_arm_runner` | `ubuntu-22.04-arm` / `ubuntu-24.04-arm` / `ubuntu-26.04-arm` | `ubuntu-22.04-arm` |

## 流水线做了什么

1. **读清单快照**：`packaging/manifests/<id>.toml`（应用仓库 `src-tauri/src/manifest/builtin/` 的同步副本，
   见「仓库形态」）的 `platforms`（源码 URL）与 `build.steps`；
2. **下载 + 校验**：依次尝试清单声明的**所有源**（跳过 `region = "cn"` 的国内镜像——
   GitHub runner 在境外，国内镜像既慢又可能连不上），单个源失败自动换下一个；
   `curl` 加 30s 连接超时，避免连不上时白等数分钟；启用 `--retry-all-errors`
   （覆盖 archive.apache.org 等偶发 TLS 连接重置，curl exit 35）。校验和也在换源循环里：
   镜像返回 200 但内容不对（错误页 / 不同文件）时同样换源。期望哈希优先取平台 `sha256` /
   版本级 `sha256`，否则按 `checksum_url` 抓取校验和文件（单行裸哈希或 `hash  filename`
   风格，按文件名匹配）；两者都没有时只告警；若清单显式声明了 `sha256` / `checksum_url`
   却引用了未提供的模板变量，直接失败（不会静默降级为无校验）；
3. **构建**：按 `build.steps` 执行（`{src}` / `{prefix}` / 版本变量自动展开），装到哨兵前缀；
   步骤失败时除末尾 60 行外还会附上从完整 stdout/stderr 或本次更新过的 `config.log` 最后失败检查块提取的 `错误摘要`（error / undefined reference / configure error 等，以及 `AC_TRY_RUN` 失败附近的运行时原文），并限制单行宽度，避免根因被后续编译命令挤出末尾或被日志长度截断；
4. **可重定位**（关键，也是最容易出错的一步）：
   - 用一个**队列**处理依赖闭包：从前缀里的可执行文件 / 库起步，复制进 `lib/` 的库**同样入队**，
     继续处理它自己的依赖（否则 `libssl → libcrypto` 这类传递依赖既不会打包也不会改写）；
   - 解析 `@rpath/…` / `@loader_path/…` / `@executable_path/…`：三者都同时看当前目录与原始来源目录——库被搬进 `lib/` 后 `@loader_path` 已指向 `lib/`，而它的兄弟库仍在 Homebrew 原目录里（如 `libicui18n → @loader_path/libicuuc.79.dylib`）；`@executable_path` 同时检查包内 `bin/` 与由被检对象原始来源目录（`origin`）推导出的原始 `bin/` 目录（如 `<Cellar>/<formula>/<ver>/bin`）；`@rpath` 按该二进制的 `LC_RPATH` 逐个尝试并同时看当前目录与原始来源目录；`verify.mjs` 在最终包布局内按包内 `bin/` 解析 `@executable_path`；
   - 复制前先 `realpathSync` 解链：`ldd` / `otool` 报的路径常是符号链接，直接 `cpSync` 会把链接原样带走
     （指向构建机绝对路径，用户机器上不存在）。不要用 `cpSync` 的 `dereference: true`——Node 26 上它对
     符号链接会抛 `ERR_FS_EISDIR`；
   - 复制会保留权限位，系统目录下的库可能是 `0444`，`install_name_tool` / `patchelf` 写它会
     `Permission denied` → 写之前先补属主可写；
   - rpath 按到 `lib/` 的**相对路径**计算：`bin/php` 是 `../lib`，`lib/php/extensions/xxx/*.so` 是 `../../..`。
     写成固定 `@loader_path/../lib` 会让扩展找不到已打包的依赖库；
   - **删掉所有不等于当前目标 `@loader_path/<rel>` 的旧 LC_RPATH**（绝对路径与错误相对深度的
     `@loader_path/...` 都删掉），再补统一 `wantRpath`：`dyld` 按 rpath 顺序搜索，残留的 Homebrew 路径
     会排在随包 `lib/` 之前，错误深度也会让嵌套扩展找不到包内 `lib/`；
   - 同名库（同 basename）来自不同路径且内容不同时**直接报错**，不静默取其中一份（会 ABI 不匹配）；
     已打包到 `lib/` 的同一文件、字节完全相同的副本，以及构建源码树 `work/src` 内且 `prefix/lib` 已有
     安装副本的引用（如 ruby 的 `src/libruby.so`）以已安装的 `prefix/lib` 副本为准，不重复打包；
   - macOS 每条处理完立即 **`codesign -f -s -`**（arm64 必须有签名才能执行）；Linux 用 `patchelf --set-rpath`；
   - **PHP 工具脚本**（`common.mjs::rewritePhpConfigScript` / `rewritePhpizeScript`）：`php-config` / `phpize` 的前缀改为按脚本位置推导；PHP <=8.3 的 `php-config` 使用单引号 `extension_dir='@EXTENSION_DIR@'`，替换前缀后必须把含 `${prefix}` 的单引号赋值转为双引号再展开（否则 `--extension-dir` 输出字面量 `${prefix}/...`，改名自检失败）；`phpize_replace_prefix()` 改写为构建前缀 sed 转义 + shell 单引号安全拼接 + 运行时 `# & \` 转义，并在临时改名目录后自检 `php-config --prefix/--extension-dir`、`phpize --version` 的 `PHP Api Version` / `Zend Module Api No`（旧版无 `PHP Version` 行）与 `phar` shebang；
   - Windows 不构建（各服务均为官方预编译或清单未声明），无需重定位；
5. **打包**：统一 `tar.gz` + sha256（所有平台一致；bsdtar 在 macOS / Linux 上都自带）；
6. **写索引**：每个构建 job 写自己的 `dist/index.json`，随产物一起上传为 artifact；
7. **发布**（`.github/actions/publish`，发布 job 与「补发产物」workflow 共用）：
   拉取已发布索引 → `merge-index.mjs` 合并（同服务同版本的同平台产物会被替换，其余平台保留；
   `exclude` 以本轮条目整体替换历史值，不残留本轮未声明的旧排除键；
   `status` 只在非 `stable` 时覆盖，避免把历史 `latest` 降级）
   → `sign-index.mjs` 用 Actions secret `PREBUILT_INDEX_SIGNING_KEY`（32 字节 Ed25519 seed 的
   base64）给 `index.json` 原始字节签名生成 `index.json.sig`（base64 裸 64 字节签名）
   → **先传产物、最后传索引与签名**（中途失败不会发布指向缺失产物的索引）→ `verify.mjs` 端到端校验。
   一个产物都没有时不上传，避免用「只剩本轮」的索引覆盖已发布索引。

   **历史索引结构不合法时 `merge-index.mjs` 直接抛错**（`services` 缺失、为数组、某服务的版本列表
   不是数组）：早期实现会把它当成空索引继续合并，等于一次性抹掉已发布产物（不可逆）。
   本轮产物目录中含有 `.tar.gz` / `.tar.xz` / `.zip` 却缺少 `index.json`、本轮索引结构异常，或产物缺少合法的
   `os` / `arch` / `url` / `sha256` 字段时同样直接抛错。
   `publish` action 在拉取阶段也区分「首次发布」与「Release 存在但 index.json 拉取失败」——
   后者直接失败，不会退化成首次发布。

## 在 Servon 里使用

Servon 默认预置版本源「**Servon 官方预编译源**」：`index.json` 的 URL 与 Ed25519 公钥
`DQUYN/YTAIQbBsndmoVg5OsykpgGfv6DeomumEl0cGU=`；安装后点「刷新版本源」即可。
若在 设置 → **下载与发现 → 自定义版本源（JSON 索引）** 中被删除，也可点「添加版本源」重新填写同一 URL 与公钥，并点「刷新版本源」；
之后该服务的版本会带上免编译产物，安装时按官方包校验 sha256 与索引签名。

> 远程索引里的显式产物在 Servon 端一律按**免编译**处理（不会拿预编译包去跑 `build.steps`）。

## 构建矩阵（CI）

```text
plan               自动发现 → 维护中 / EOL 两套矩阵（macos_arm64 / macos_x64 / other）+ targets
 ├─ 非空矩阵门控 job ─→ build-matrix.yml reusable workflow（按矩阵展开服务 版本 · 平台-架构）
 │   维护中 macOS 先经 warm-macos-*（arm64 有 bottle 很快；Intel 无 bottle 要源码编译）
 │   EOL macOS 先经 warm-eol-macos-*；EOL Linux 先经 warm-eol-linux-*
 └─ 空矩阵门控 job   直接 skipped（静态名称，不再显示 ${{ matrix.* }} 原始占位名）
publish            合并索引 → 上传 Release → 端到端校验（.github/actions/publish）
补发产物           复用某次运行已构建的产物，走同一套发布逻辑（workflow_dispatch）
```

**预热按架构拆开**：arm64 预热完就能开始构建，不用等 Intel 那几十分钟。
预热 job 会装本轮所有「服务@版本」需要的公式并集，只在公式状态变化时保存新缓存快照。

- **runner**：macOS `macos-26-intel`（x64）/ `macos-26`（arm64）；Linux `ubuntu-latest` / `ubuntu-26.04-arm`。
  Windows 平台都是官方预编译（`skip_build`）或清单未声明，**不会排构建 job**。
- **串行保护**：`concurrency: { group: prebuilt, cancel-in-progress: false }`——并发 run 会重复构建并互相覆盖索引。
- **空矩阵展示**：6 个矩阵构建 job（`build-macos-arm64` / `build-macos-x64` / `build` 及对应 EOL）改为静态名称的门控 job：
  对应矩阵非空时调用 `.github/workflows/build-matrix.yml` reusable workflow 展开 `matrix_*` 并显示
  「服务 版本 · 平台-架构」名称；矩阵为空时只显示正常的「🏗️ 构建（macOS arm64）」等 skipped job，
  不再出现未展开的 `${{ matrix.service }} ...` 占位名称。
- **artifact 传输重试**：`.github/actions/artifact-upload` / `artifact-download` 包装
  `actions/upload-artifact@v7` / `actions/download-artifact@v8`：DNS / 连接瞬时失败（如 `ENOTFOUND`）
  时等待重试（5s / 15s，最多 3 次）；上传 `overwrite: true` 会先删除同名旧/残留 artifact 再上传全新完整压缩包
  （官方 v4+ artifact 不可变、finalize 带大小与 SHA-256，不是断点续传、不拼接半包）；下载重试前清理目标相对路径的半成品；
  plan 上传、构建 job 的 plan 下载/产物上传、publish job 的产物下载均走包装；补发 workflow 的 `gh run download` 同样 3 次重试。
- **依赖推导**：`deps.mjs` 按清单的 `requires_libs` / `requires` / `probe_prefixes` 推出每个服务需要的 brew 公式
  （redis 1 个；PHP 8.x 10 个、PHP 5.6/7.4 额外需要 `gd` 共 11 个），不再全量装 21 个。
- **Homebrew 缓存**：key 形如 `brew-<runner.os>-<runner.arch>-<variant>-<macOS 主版本>-<公式状态哈希>`；
  `variant`（`maintained` / `eol`）隔离公式集合，macOS 主版本隔离不同 runner 镜像的 brew 前缀 / bottle ABI。
  恢复用 `actions/cache/restore`（主 key 仅占位，`restore-keys` 前缀匹配取最新一份），预热与构建 job 共用；
  预热 job 安装校验公式后对 `brew list --versions` 排序结果取 sha256 作为当前公式状态：
  与 restore 命中的 key 相同（公式未变化）则跳过保存；不同（新增/升级公式、首次无缓存或旧 key）才用
  `actions/cache/save` 保存新 key（保存失败不阻断构建，旧快照仍可复用）。
  同一公式状态只写一次，不再每次 run 产生完整新快照；旧 key 不再被前缀选中，7 天未访问自动清理，仓库上限 10GB（LRU 淘汰）。
  Intel 上 `brew --prefix` 是 `/usr/local`，但那里**混着 runner 自带工具**，所以只缓存 brew 独占的
  `Cellar` / `opt` / `etc`：`etc` 必须留（`ca-certificates` 的证书包、`openssl` 的配置由
  post_install 写在这里，缺了 TLS 校验失败）；`bin` / `lib` / `include` 等几乎都是指向 Cellar 的
  符号链接，由安装后的 `brew link --overwrite` 重建，不进缓存。
  预热与构建共用 `.github/actions/brew-formulas` 执行公式安装、link 重建与安装后校验，避免两处脚本漂移；
  公式最终未安装成功时 action 直接失败（`exit 1`）。
  Apple Silicon 缓存整个 `/opt/homebrew`（brew 独占）。
  ⚠️ 新增公式时要重新核对它的 post_install 是否往**前缀目录**写真实文件，方法见 `brew-cache` 里的注释。

## 已验证

- ✅ macOS x86_64 本机实跑：redis 8.12.2 → 产物 1.9 MB，脱离构建目录可独立运行（`redis-server --version` 正常），已 ad-hoc 签名；
- ✅ `verify.mjs` 用真实产物验证过：sha256 一致、bin 角色齐全、失败时正确报错；
- ✅ Homebrew 缓存已收敛为稳定前缀 + 公式状态指纹 key、条件保存（`actions/cache/restore` + `actions/cache/save`）：本地验证 `brew list --versions` 排序哈希稳定、命中同 key 跳过保存、旧 key/无缓存/状态变化才保存；`yaml` 解析与 action 内嵌 shell `bash -n` 通过。

## 注意

- 源码包没有校验和的服务（当前多数内置清单）会在构建时告警——建议逐步给清单补 `checksum_url`；
- 产物是**按平台 ABI** 打包的：Linux 包会记录构建机的 glibc（`min_glibc`），Servon 端安装前比对，
  本机更低时直接拒绝并提示改用源码编译；
- 目录前缀被编译进二进制的服务（nginx 的 `--prefix`、PHP 的 `--prefix`）需要在清单的 `start` 里用 `-p` / `-c` 覆盖，
  否则会去找构建时的哨兵路径——这是最常见的「装上跑不起来」原因。
