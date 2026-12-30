#!/usr/bin/env node
/**
 * Servon 预编译流水线：把「只能源码构建」的服务编译成各平台免编译包。
 *
 * 流程：读内置清单 → 下载源码并校验 → 按清单 build.steps 构建到哨兵前缀 →
 *       收集并改写动态库依赖（macOS install_name_tool / Linux patchelf）→
 *       ad-hoc 签名（arm64 必需）→ 打包 + sha256 → 产出 Servon 版本索引。
 *
 * 用法：
 *   node build.mjs --service nginx --version 1.31.11 --os macos --arch aarch64
 *   node build.mjs --service redis --version 8.12.2 --os linux --arch x86_64 --out dist
 *   node build.mjs --service nginx --version 1.31.11 --os macos --arch aarch64 --dry-run
 *
 * 产物：
 *   <out>/<service>-<version>[-<variant>]-<os>-<arch>.tar.gz   （所有平台统一 tar.gz；有 variant 时插入版本后）
 *   <out>/index.json                               （Servon「自定义版本源」可直接消费）
 */
import { createHash } from 'node:crypto';
import nodeOs from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  lstatSync,
  chmodSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  BREW_FORMULA,
  PHP_PHAR_SCRIPTS,
  PHP_RUNTIME_PREFIX,
  ROOT,
  VARIANT_RULE_HINT,
  artifactFileName,
  artifactIdentity,
  compareVersions,
  conditionalValue,
  expandVars,
  hasUnresolvedPlaceholders,
  isCoreSystemLib,
  isMacosSystemLib,
  isSafeVariant,
  parseArgs,
  parseMachO,
  placeholderNames,
  resolveBinRoles,
  resolveBrewFormula,
  resolveManifestDir,
  rewritePhpConfigScript,
  rewritePhpizeScript,
  validateArchiveEntries,
  validateTarLinks,
  validateBuildVariableRules,
  validateIndexData,
} from './common.mjs';

const args = parseArgs();
const MANIFEST_DIR = resolveManifestDir(args);

// ---------------------------------------------------------------- 参数

const service = args.service;
const version = args.version;
const os = args.os ?? process.platform; // darwin | linux | win32
const arch = args.arch ?? process.arch; // arm64 | x64
const outDir = resolve(args.out ?? join(ROOT, 'packaging/dist'));
const dryRun = Boolean(args['dry-run']);
const legacyOpenSsl = process.env.SERVON_LEGACY_OPENSSL;
const legacyPcre = process.env.SERVON_LEGACY_PCRE;
const eolMode = process.env.SERVON_EOL === '1';
// base-url 必填：缺省值会让索引里全是死链。dry-run 不写索引，允许省略。
const baseUrl =
  args['base-url'] ??
  (dryRun ? 'https://example.invalid/servon-prebuilt' : '');
if (!dryRun && !baseUrl) {
  throw new Error('必须提供 --base-url（产物下载地址前缀，会写进 index.json）');
}

if (!service || !version) {
  console.error('用法：node build.mjs --service <id> --version <v> [--os darwin|linux] [--arch arm64|x64] [--allow-cross-arch] [--out dist] [--base-url https://...] [--dry-run]');
  process.exit(1);
}
// CLI 参数会拼进工作目录 / 产物文件名 / URL：拒绝越界与奇怪字符
if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(service)) {
  console.error(`非法 --service：${service}`);
  process.exit(1);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) || version.length > 64 || version.includes('..')) {
  console.error(`非法 --version：${version}`);
  process.exit(1);
}
if (!['darwin', 'linux', 'win32', 'macos', 'windows'].includes(os)) {
  console.error(`非法 --os：${os}`);
  process.exit(1);
}
if (!['arm64', 'x64', 'aarch64', 'x86_64'].includes(arch)) {
  console.error(`非法 --arch：${arch}`);
  process.exit(1);
}
const normalizeArch = (value) =>
  ({ arm64: 'aarch64', aarch64: 'aarch64', x64: 'x86_64', x86_64: 'x86_64' })[value] ?? null;
const ARCH = normalizeArch(arch);
const hostArch = normalizeArch(process.arch);
// 预编译包默认在目标架构 runner 上原生构建；交叉构建必须显式标记，避免产物混入异架构
if (ARCH !== hostArch && !args['allow-cross-arch']) {
  console.error(
    `--arch ${arch}（${ARCH}）与宿主架构 ${process.arch}（${hostArch}）不一致；` +
      '如确有交叉构建工具链请显式传 --allow-cross-arch',
  );
  process.exit(1);
}

// `--os` 同时接受平台键写法（macos/windows）与 Node 平台名（darwin/win32）：
// 之前传 `--os macos` 时 PLATFORM.os 正确但重定位分支只认原始 os === 'darwin'，
// 整段依赖收集 / rpath 改写 / 自检会被静默跳过。
const osFamily = os === 'macos' ? 'darwin' : os === 'windows' ? 'win32' : os;
if (osFamily === 'win32') {
  console.error('Windows 不构建预编译包（各服务官方预编译或清单未声明），不支持 --os windows / win32');
  process.exit(1);
}
// macOS 产物统一部署目标（与 Tauri 应用最低 macOS 11.0 对齐），避免不同 runner / 上游编译参数产出不同 minos
const DEFAULT_MACOS_DEPLOYMENT_TARGET = '11.0';
const MACOS_DEPLOYMENT_TARGET =
  osFamily === 'darwin'
    ? (process.env.MACOSX_DEPLOYMENT_TARGET ?? '').trim() || DEFAULT_MACOS_DEPLOYMENT_TARGET
    : null;
if (MACOS_DEPLOYMENT_TARGET) {
  process.env.MACOSX_DEPLOYMENT_TARGET = MACOS_DEPLOYMENT_TARGET;
}
// 统一用 tar.gz：Servon 的解压器在 Windows 上同样支持，省掉 zip 依赖
const PLATFORM = {
  darwin: { os: 'macos', archive: 'tar.gz' },
  linux: { os: 'linux', archive: 'tar.gz' },
}[osFamily];
const platformKey = `${PLATFORM.os}-${ARCH}`;

// ---------------------------------------------------------------- 工具

// 单行可能极长（PHP libtool 编译命令 2KB+），统一截宽避免错误信息被日志 64KB 截断
const clipLine = (line, max = 360) => (line.length > max ? `${line.slice(0, max)}…` : line);

/** 从完整输出中提取可定位根因的错误行（去重、保留顺序）。 */
const diagnosticLines = (text) =>
  String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        /(?:^|\b)(?:fatal error|error:|undefined reference|No such file or directory|cannot find|collect2: error|ld: |configure: error)/i.test(
          line,
        ) &&
        !/-Wno-error|error_reporting|\.(?:c|h):\d+:.*warning:/i.test(line),
    );

const run = (cmd, cmdArgs, opts = {}) => {
  if (dryRun) {
    console.log(`  [dry-run] ${cmd} ${cmdArgs.join(' ')}`);
    return '';
  }
  // maxBuffer：默认只有 1MB，PHP 这类大工程的 make 输出轻松超过，会被子进程终止（status=null）
  const result = spawnSync(cmd, cmdArgs, {
    stdio: 'pipe',
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    ...opts,
  });
  const tail = (text, lines = 60) =>
    String(text ?? '')
      .split('\n')
      .slice(-lines)
      .map((line) => clipLine(line))
      .join('\n');
  const output = [tail(result.stdout), tail(result.stderr)].filter((part) => part.trim()).join('\n');
  const diagnostics = [
    ...new Set([...diagnosticLines(result.stderr), ...diagnosticLines(result.stdout)]),
  ].slice(-25);
  const diagnosticSummary = diagnostics.length
    ? `错误摘要：\n${diagnostics.map((line) => clipLine(line, 500)).join('\n')}\n`
    : '';

  if (result.error) {
    // ENOBUFS（输出超限）/ 超时（ETIMEDOUT）/ 被信号终止（常见于 OOM）
    if (result.error.code === 'ETIMEDOUT') {
      throw new Error(
        `${cmd} ${cmdArgs.join(' ')} 超时（${Math.round((opts.timeout ?? 0) / 1000)}s）——检查清单的 timeout_secs 是否偏小\n${output}`,
      );
    }
    throw new Error(`${cmd} 未能正常结束：${result.error.code ?? result.error.message}\n${output}`);
  }
  if (result.signal) {
    throw new Error(`${cmd} 被信号 ${result.signal} 终止（多半是内存不足 OOM）\n${output}`);
  }
  if (result.status !== 0) {
    // 带上参数（常含被操作的文件路径），否则 "patchelf: open: Permission denied" 看不出是哪个文件
    const error = new Error(
      `${cmd} ${cmdArgs.join(' ')} 失败（退出码 ${result.status}）：\n${diagnosticSummary}以下为输出末尾 60 行：\n${output}`,
    );
    error.exitCode = result.status;
    throw error;
  }
  return result.stdout ?? '';
};

/**
 * 解析校验和文件，返回与 fileName 对应的 sha256：
 * - 单行纯哈希（`<hash>` 或 `<hash>  <file>`）：直接采用
 * - 多行 `hash  filename` / `SHA256 (filename) = hash`：按文件名匹配
 */
function parseChecksumFile(text, fileName) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 1) {
    const single = lines[0];
    const bsd = single.match(/^SHA256\s*\((.+?)\)\s*=\s*([a-fA-F0-9]{64})$/i);
    if (bsd) return basename(bsd[1].trim()) === fileName ? bsd[2] : null;
    const parts = single.split(/\s+/).filter(Boolean);
    const token = parts[0].replace(/^\*/, '');
    if (!/^[a-fA-F0-9]{64}$/.test(token)) return null;
    // 单行带文件名时也必须匹配当前产物名；只有单 token 才接受裸哈希
    if (parts.length === 1) return token;
    return basename(parts.slice(1).join(' ').replace(/^\*/, '')) === fileName ? token : null;
  }
  for (const line of lines) {
    const bsd = line.match(/^SHA256\s*\((.+?)\)\s*=\s*([a-fA-F0-9]{64})$/i);
    if (bsd && basename(bsd[1].trim()) === fileName) return bsd[2];
    const plain = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (plain && basename(plain[2].trim()) === fileName) return plain[1];
  }
  return null;
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/**
 * 确保文件属主可写：`cpSync` 会保留源文件的权限位，而系统目录下的库常是只读的
 * （0444 / 0555），`patchelf` / `install_name_tool` 写它就会报 "Permission denied"。
 */
const ensureWritable = (file) => {
  const mode = statSync(file).mode & 0o777;
  if ((mode & 0o200) === 0) chmodSync(file, mode | 0o200);
};

/** 判断两个路径是否指向同一个文件（软链也算），避免把前缀内已有的库再复制一份。 */
const sameFile = (a, b) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
};

/** 路径是否位于构建源码树 `work/src` 内（构建期残留引用，应以已安装的 prefix 为准） */
const inSourceTree = (file) => {
  const rel = relative(src, file);
  return rel !== '' && !rel.startsWith('..');
};

/** 内容完全相同（不同路径的构建副本，如 ruby 的 src/libruby.so 与 prefix/lib/libruby.so） */
const sameContent = (a, b) => {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    if (sa.dev === sb.dev && sa.ino === sb.ino) return true;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};

/**
 * 同名库是否可视为同一份、不构成“来源冲突”：
 * - 尚未登记（known 为空，后续直接复制）；
 * - 与已登记来源一致；
 * - 解析到的就是 prefix/lib/<name> 目标本身（rpath 命中自复制副本）；
 * - 内容字节完全相同（不同路径的同一构建产物副本）；
 * - 来自构建源码树 `work/src`（安装后的二进制 rpath 会改写，运行期使用 prefix/lib 副本）。
 */
const sameOrBuildCopy = (known, candidate, target) =>
  known === undefined ||
  known === candidate ||
  sameFile(candidate, target) ||
  sameContent(known, candidate) ||
  inSourceTree(candidate);

// 占位符展开统一复用 common.mjs::expandVars
const expand = expandVars;

/**
 * 展开构建步骤参数：`?if:<cond>:<arg>` 仅在条件成立时保留（与 Rust 端一致）。
 */
const expandArgs = (args, vars) =>
  args.flatMap((arg) => {
    const value = conditionalValue(arg, vars);
    return value === null ? [] : [expand(value, vars)];
  });

/**
 * 解析 overrides.json 的 `add` 参数：先按 `?if:<cond>:<arg>` 裁剪，再把
 * `brew:<公式>` 解析成 `brew --prefix`，最后与清单参数一致展开模板占位符。
 */
const resolveOverrideAddArgs = (templates, vars) =>
  (templates ?? []).flatMap((template) => {
    const value = conditionalValue(template, vars);
    if (value === null) return [];
    const withBrew = value.replace(/brew:([\w@.-]+)/g, (_, formula) => {
      const probe = spawnSync('brew', ['--prefix', formula], { encoding: 'utf8' });
      if (probe.status !== 0 || !probe.stdout.trim()) {
        throw new Error(`overrides.json 要求 Homebrew 包 ${formula}，但本机未安装（brew install ${formula}）`);
      }
      return probe.stdout.trim();
    });
    return [expand(withBrew, vars)];
  });

/**
 * 探测开发库头文件（与 Rust 端 probe_libs 一致）：
 * 命中时注入 `<库名>_prefix` 变量，供清单用 `?if:<库名>_prefix:--with-xxx={...}`。
 */
const LIB_ROOTS = [
  '/usr/include',
  // Debian / Ubuntu：多架构与版本化子目录（libxml2 / curl / libpq 的头文件在这里）
  '/usr/include/x86_64-linux-gnu',
  '/usr/include/aarch64-linux-gnu',
  '/usr/include/libxml2',
  '/usr/include/postgresql',
  '/usr/local/include',
  '/opt/homebrew/include',
  // OpenSSL 由清单公式规则 / BREW_FORMULA 探测后通过 brewRoots 注入；不再硬编码 @3/@4 根，
  // 避免显式公式未命中时跨 major 误命中（与主仓库 probe_libs ROOTS 一致）。
];

/**
 * 从 opensslv.h 的 `OPENSSL_VERSION_MAJOR/MINOR` 宏判断版本是否达到 `needMajor.minor`。
 * LibreSSL 等没有这两个宏的实现返回 false（保守：不给 QUIC 参数）。
 */
const opensslAtLeast = (header, needMajor, needMinor) => {
  try {
    const text = readFileSync(header, 'utf8');
    const part = (key) => {
      const matched = text.match(new RegExp(`#\\s*define\\s+${key}\\s+(\\d+)`));
      return matched ? Number(matched[1]) : null;
    };
    const major = part('OPENSSL_VERSION_MAJOR');
    const minor = part('OPENSSL_VERSION_MINOR');
    if (major === null || minor === null) return false;
    return major > needMajor || (major === needMajor && minor >= needMinor);
  } catch {
    return false;
  }
};

/** 头文件路径的目录别名：Debian 把 APR 头文件放在 apr-1.0/，上游 / Homebrew 放在 apr-1/。 */
const headerVariants = (lib) => {
  const slash = lib.indexOf('/');
  if (slash <= 0) return [lib];
  const dir = lib.slice(0, slash);
  const rest = lib.slice(slash + 1);
  if (dir.endsWith('.0')) return [lib, `${dir.slice(0, -2)}/${rest}`];
  if (/\d$/.test(dir)) return [lib, `${dir}.0/${rest}`];
  return [lib];
};

const probeLibs = (requiresLibs, build, version) => {
  const vars = {};
  const missing = [];
  // macOS 的系统头文件在 Xcode SDK 里，不在 /usr/include
  const sdk = spawnSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' });
  const extraRoots = sdk.status === 0 && sdk.stdout.trim() ? [`${sdk.stdout.trim()}/usr/include`] : [];
  for (const requirement of requiresLibs) {
    const lib = conditionalValue(requirement, { version });
    if (lib === null) continue;
    // 去掉 `.h` 才能命中 BREW_FORMULA（映射键是库名，如 pcre2 / zip）；
    // 之前对 `pcre2.h` 这类无目录头的名字会查表失败、退化成 brew --prefix pcre2.h
    const name = lib.split('/')[0].replace(/\.h$/, '');
    // EOL 分支可指定旧 OpenSSL（1.0.2 / 1.1.1），覆盖系统 OpenSSL 3 探测
    if (name === 'openssl' && legacyOpenSsl) {
      const header = join(legacyOpenSsl, 'include', lib);
      if (existsSync(header)) {
        vars.openssl_prefix = legacyOpenSsl;
      } else {
        missing.push(lib);
      }
      continue;
    }
    // brew 前缀优先：系统 SDK 里常有同名但更旧的头文件（如 unicode/uversion.h），
    // 用 brew 的才符合「始终用最新依赖」
    // 注意：brew --prefix 对「未安装」的公式也会返回路径并成功，
    // 所以不能遇到第一个成功就 break——要把候选公式的根都收集起来，再靠头文件存在性判定
    const brewRoots = [];
    // 清单指定的公式优先（`build.brew_formula_rules` 按版本区间）
    const explicit = resolveBrewFormula(name, version, build);
    const candidates = explicit ? [explicit] : (BREW_FORMULA[name] ?? [name]);
    for (const formula of candidates) {
      const brew = spawnSync('brew', ['--prefix', formula], { encoding: 'utf8' });
      if (brew.status === 0 && brew.stdout.trim()) {
        brewRoots.push(`${brew.stdout.trim()}/include`);
      }
    }
    const roots = [...brewRoots, ...LIB_ROOTS, ...extraRoots];
    const variants = headerVariants(lib);
    const hit = roots.find((root) => variants.some((relative) => existsSync(join(root, relative))));
    if (hit) {
      vars[`${name}_prefix`] = hit.replace(/\/include(?:\/.*)?$/, '');
      // OpenSSL >= 3.2 才有 QUIC API（nginx 的 --with-http_v3_module 依赖它）；
      // 低版本（如 Ubuntu 22.04 / 24.04 的 3.0.x）不给这个变量，清单据此跳过该参数
      if (name === 'openssl' && opensslAtLeast(join(hit, lib), 3, 2)) {
        vars.openssl_quic = '1';
      }
    } else {
      missing.push(lib);
    }
  }
  return { vars, missing };
};

/** 构建前置工具检查（cc / make / pcre2-config …），缺失时立刻失败而不是等 configure 报怪错。 */
const missingTools = (requires) =>
  requires.filter((tool) => spawnSync('which', [tool], { encoding: 'utf8' }).status !== 0);

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

// ---------------------------------------------------------------- 1. 读清单

const manifestPath = join(MANIFEST_DIR, `${service}.toml`);
if (!existsSync(manifestPath)) {
  console.error(`找不到清单：${manifestPath}`);
  process.exit(1);
}
const manifest = parseToml(readFileSync(manifestPath, 'utf8'));
validateBuildVariableRules(manifest.build, `清单 ${service}`);
const platform = manifest.platforms?.[platformKey];
if (!platform) {
  console.error(`清单 ${service} 没有平台 ${platformKey} 的产物模板`);
  process.exit(1);
}
if (!manifest.build?.steps?.length) {
  console.error(`清单 ${service} 没有 build.steps，无需预编译（官方已提供产物）`);
  process.exit(1);
}
// 构建变体单一来源：清单平台模板 variant（如 PHP 的 nts）；未声明表示默认变体
if (platform.variant !== undefined && !isSafeVariant(platform.variant)) {
  console.error(
    `清单 ${service} 的 platform ${platformKey} variant 非法：${platform.variant}（${VARIANT_RULE_HINT}）`,
  );
  process.exit(1);
}
const variant = platform.variant;
const entry = (manifest.versions ?? []).find((item) => item.version === version);

// plan.mjs 传来的完整条目：发现时抓到的模板变量（如 {series}）与源码校验和。
// 找不到文件必须报错——静默跳过会让模板变量缺失，报成「变量未提供」这种误导性错误。
let planEntry = null;
if (typeof args.plan === 'string') {
  const candidates = [args.plan, join(args.plan, 'plan.json')];
  // 注意必须判断是文件：目录也会让 existsSync 返回 true
  const planFile = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!planFile) {
    throw new Error(`--plan 指定的规划文件不存在：${args.plan}（已尝试 ${candidates.join('、')}）`);
  }
  const entries = JSON.parse(readFileSync(planFile, 'utf8'));
  planEntry = entries.find((item) => item.service === service && item.version === version) ?? null;
  if (!planEntry) {
    throw new Error(`${planFile} 中没有 ${service} ${version} 的条目（规划与构建任务不一致）`);
  }
}

// 流水线侧覆盖：只按平台删参数（官方依赖不满足时用），不改应用仓库清单
const overridesPath = join(ROOT, 'packaging/overrides.json');
const overrides = existsSync(overridesPath) ? JSON.parse(readFileSync(overridesPath, 'utf8')) : {};
const platformOverride = overrides[service]?.[platformKey] ?? {};
const removeArgs = new Set(platformOverride.remove ?? []);
if (removeArgs.size > 0) {
  console.log(`  覆盖：移除 ${[...removeArgs].join(' ')}（${platformOverride._原因 ?? '平台限制'}）`);
}
const vars = { ...(entry?.vars ?? {}), ...(planEntry?.vars ?? {}), version };
// 版本级校验和注入 `version_sha`（平台模板用 `sha256 = "{version_sha}"` 显式引用，
// 与 Servon 端的 vars_with_version 一致）
const versionSha = planEntry?.sha256 ?? entry?.sha256;
if (versionSha) vars.version_sha = versionSha;
// 手动注入模板变量（调试 / 手动构建用）：--var key=value[,key2=value2]
if (typeof args.var === 'string') {
  for (const pair of args.var.split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) vars[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
}

if (platform.skip_build) {
  console.log(`▸ ${service} ${version} · ${platformKey}：该平台已有官方预编译产物，跳过构建`);
  process.exit(0);
}

// 模板变量没给全就直接失败——必须在展开前检查（未提供变量会原样保留、不会自动变空串）；
// 同时避免拼出 `pub/ruby//ruby-x.tar.gz` 这种 404 地址或把拼写错误带进下载 URL
const available = new Set([...Object.keys(vars), 'source']);
const missing = (templates) =>
  [...new Set(templates.flatMap(placeholderNames).filter((name) => !available.has(name)))];

// 下载地址的变量必须齐全，否则拼出来的 URL 是错的
const missingUrlVars = missing([platform.url]);
if (missingUrlVars.length > 0) {
  throw new Error(
    `平台模板 ${platformKey} 的下载地址引用了未提供的变量：${missingUrlVars.join('、')}（在清单 ${service}.toml 的 vars 或 plan.json 里补上）`,
  );
}
// 清单显式声明了 sha256 / checksum_url 时，模板变量缺失必须失败：
// 静默跳过校验会让流水线发布未校验的源码产物
const missingChecksumVars = missing([platform.sha256, platform.checksum_url].filter(Boolean));
if (missingChecksumVars.length > 0) {
  throw new Error(
    `平台模板 ${platformKey} 的校验和引用了未提供的变量：${missingChecksumVars.join('、')}（在清单 ${service}.toml 的 vars 或 plan.json 里补上）`,
  );
}

// 候选下载地址：清单声明的所有源依次尝试（与 Servon 端 resolve_urls 一致），
// 单个镜像抽风时自动换下一个——archive.apache.org 就经常连不上
// GitHub runner 在境外，国内镜像既慢又可能连不上——流水线不使用 cn 源
// （应用侧仍然保留，供国内用户使用）
const allSources = manifest.sources ?? [];
const usableSources = allSources.filter((item) => item.region !== 'cn');
if (usableSources.length === 0 && allSources.length > 0) {
  console.warn('  ⚠ 清单只声明了 cn 源，流水线仍会尝试（GitHub runner 访问国内镜像通常很慢）');
}
const normalizeUrl = (url) =>
  // 路径里的重复斜杠（base 结尾 + 模板开头）统一折叠，避免个别站点对 `//` 返回 404
  url.replace(/^(https?:\/\/[^/]+)(\/.*)$/, (_, origin, path) => `${origin}${path.replace(/\/{2,}/g, '/')}`);
const candidates = (platform.url.includes('{source}')
  ? (usableSources.length > 0 ? usableSources : allSources).map((item) => ({
      base: item.base ?? '',
      url: expand(platform.url, { ...vars, source: item.base ?? '' }),
    }))
  : [{ base: null, url: expand(platform.url, vars) }]
).map((item) => ({ ...item, url: normalizeUrl(item.url) }));
const sourceUrls = candidates.map((item) => item.url);
if (sourceUrls.length === 0) {
  throw new Error(`清单 ${service}.toml 没有可用下载源（platforms.${platformKey}.url 引用了 {source} 但未声明 [[sources]]）`);
}

console.log(`▸ ${service} ${version} · ${platformKey}${variant ? `（${variant}）` : ''}`);
console.log(`  源（依次尝试）：${sourceUrls.join('  →  ')}`);

// ---------------------------------------------------------------- 2. 下载 + 校验

const work = join(
  outDir,
  '.work',
  `${service}-${version}-${platformKey}${variant ? `-${variant}` : ''}`,
);
const src = join(work, 'src');
const prefix = join(work, 'prefix');
if (!dryRun) mkdirSync(work, { recursive: true });

const tarball = join(work, basename(new URL(sourceUrls[0]).pathname));

if (!dryRun) {
  console.log('  下载源码…');
  // 校验和放在换源循环里：镜像返回 200 但内容不对（错误页 / 不同文件）时同样换下一个源
  const expected = platform.sha256 ? expand(platform.sha256, vars) : versionSha;
  const hasExpected = Boolean(expected) && !hasUnresolvedPlaceholders(expected);

  let sourceUrl = null;
  let verified = false;
  const failures = [];
  for (const candidate of candidates) {
    const url = candidate.url;
    try {
      // --connect-timeout：连不上就快速失败换源，不要每次白等两分钟
      // --retry-all-errors：archive.apache.org 等偶发 TLS/连接重置（curl exit 35）只有开启后才会重试
      run('curl', [
        '-fSL',
        '--connect-timeout',
        '30',
        '--max-time',
        '1800',
        '--retry',
        '3',
        '--retry-delay',
        '3',
        '--retry-all-errors',
        '-o',
        tarball,
        url,
      ]);
    } catch (error) {
      failures.push(`${url} → ${error.message.split('\n').filter(Boolean).slice(-1)[0] ?? error.message}`);
      console.warn(`  ⚠ 下载失败，换下一个源：${url}`);
      continue;
    }
    // 期望哈希：清单平台 sha256 / 版本级 sha256 优先；否则按 checksum_url 抓校验和文件
    let expectedHash = hasExpected ? expected : null;
    if (!expectedHash && platform.checksum_url && missingChecksumVars.length === 0) {
      try {
        const checksumUrl = normalizeUrl(
          expand(platform.checksum_url, candidate.base === null ? vars : { ...vars, source: candidate.base }),
        );
        const checksumFile = join(work, 'checksum.txt');
        run('curl', [
          '-fSL',
          '--connect-timeout',
          '20',
          '--max-time',
          '120',
          '-o',
          checksumFile,
          checksumUrl,
        ]);
        const parsed = parseChecksumFile(
          readFileSync(checksumFile, 'utf8'),
          basename(new URL(url).pathname),
        );
        if (!parsed) throw new Error('校验和文件里找不到当前文件名的哈希');
        expectedHash = parsed;
      } catch (error) {
        failures.push(
          `${url} → 取校验和失败：${error.message.split('\n').filter(Boolean).slice(-1)[0] ?? error.message}`,
        );
        console.warn(`  ⚠ 校验和获取失败，换下一个源：${url}`);
        continue;
      }
    }
    if (expectedHash) {
      const actual = sha256File(tarball);
      if (actual.toLowerCase() !== expectedHash.toLowerCase()) {
        failures.push(
          `${url} → sha256 不匹配（期望 ${expectedHash.slice(0, 12)}… 实际 ${actual.slice(0, 12)}…）`,
        );
        console.warn(`  ⚠ 内容校验失败，换下一个源：${url}`);
        continue;
      }
      verified = true;
    }
    sourceUrl = url;
    break;
  }
  if (!sourceUrl) {
    throw new Error(`所有下载源均失败：\n  ${failures.join('\n  ')}`);
  }
  console.log(`  已从 ${sourceUrl} 下载`);
  if (verified) {
    console.log('  源码 sha256 校验通过');
  } else {
    console.warn('  ⚠ 清单未提供可用的源码校验和（建议补 sha256 或 checksum_url）');
  }

  console.log('  解压…');
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  // 解压前拒绝绝对路径 / `..` / 反斜杠条目，避免源码归档写到工作目录之外
  let archiveEntries;
  if (tarball.endsWith('.zip')) {
    const hasUnzip = spawnSync('which', ['unzip'], { encoding: 'utf8' }).status === 0;
    const listing = spawnSync(
      hasUnzip ? 'unzip' : 'tar',
      hasUnzip ? ['-Z1', tarball] : ['-tf', tarball],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (listing.status !== 0) throw new Error(`无法读取源码归档列表：${listing.stderr?.trim() || tarball}`);
    archiveEntries = listing.stdout.split('\n').filter((line) => line.trim());
  } else {
    const listing = spawnSync('tar', ['-tf', tarball], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (listing.status !== 0) throw new Error(`无法读取源码归档列表：${listing.stderr?.trim() || tarball}`);
    archiveEntries = listing.stdout.split('\n').filter((line) => line.trim());
    const verbose = spawnSync('tar', ['-tvf', tarball], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (verbose.status !== 0) throw new Error(`无法读取源码归档详细列表：${verbose.stderr?.trim() || tarball}`);
    validateTarLinks(
      archiveEntries,
      verbose.stdout.split('\n').filter((line) => line.trim()),
      `源码归档 ${basename(tarball)}`,
    );
  }
  validateArchiveEntries(archiveEntries, `源码归档 ${basename(tarball)}`);
  // zip：优先 unzip（GNU tar 不认 zip），没有再用 bsdtar
  if (tarball.endsWith('.zip')) {
    const hasUnzip = spawnSync('which', ['unzip'], { encoding: 'utf8' }).status === 0;
    if (hasUnzip) run('unzip', ['-q', tarball, '-d', src]);
    else run('tar', ['-xf', tarball, '-C', src]);
  } else {
    run('tar', ['-xf', tarball, '-C', src, '--no-same-owner']);
  }
  // 解压后校验符号链接不得指向源码根之外（防链式越界）
  const validateExtractedLinks = (root) => {
    for (const file of walk(root)) {
      const meta = lstatSync(file);
      if (!meta.isSymbolicLink()) continue;
      const target = readlinkSync(file);
      if (target.startsWith('/')) {
        throw new Error(`源码归档符号链接指向绝对路径：${relative(root, file)} -> ${target}`);
      }
      const resolved = resolve(dirname(file), target);
      if (resolved !== root && !resolved.startsWith(`${root}/`)) {
        throw new Error(`源码归档符号链接越界：${relative(root, file)} -> ${target}`);
      }
    }
  };
  validateExtractedLinks(src);
  // 多数源码包会多一层目录
  const inner = readdirSync(src);
  if (inner.length === 1 && statSync(join(src, inner[0])).isDirectory()) {
    // verbatimSymlinks：原样保留相对链接目标；默认行为会把相对链接解析成指向原内层目录的绝对路径，
    // 归并后会被 validateExtractedLinks 误判为越界（如 Redis 源码的 .claude/skills -> ../.skills）
    cpSync(join(src, inner[0]), src, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
    });
    // 归并后再校验一次链接不得越出源码根
    validateExtractedLinks(src);
  }

  // 统一 mtime（必须在归并之后）：cpSync 不保留 mtime，复制顺序会让 configure.ac
  // 比 aclocal.m4 新几纳秒，make 就会用打包机的精确版本（如 aclocal-1.18）重新生成
  // autotools 文件，runner 上必然找不到命令。全部设成同一时刻即可。
  run('find', [src, '-exec', 'touch', '-t', '200001010000', '{}', '+']);
}

// ---------------------------------------------------------------- 3. 构建（复用清单的 build.steps）

console.log('  构建…');
// 并行度：与 Servon 端 build_jobs() 同一套公式（清单用 `?if:jobs:-j{jobs}` 声明）
const cpuCount = nodeOs.cpus().length;
const memGib = Math.floor(nodeOs.totalmem() / 1024 ** 3);
const safeJobs = Math.max(1, Math.min(8, cpuCount, Math.max(1, Math.floor(memGib / 2))));
console.log(`    机器：${cpuCount} 核 / ${memGib} GiB → make -j${safeJobs}`);

const build = manifest.build;
// 工具预检默认严格（`which` 可靠、报错可操作）；
// 清单把工具列多了时，用 overrides.json 的 skip_requires / strict_requires:false 按平台放宽。
const skipRequires = new Set(platformOverride.skip_requires ?? []);
const strictRequires = platformOverride.strict_requires !== false;
const absentTools = missingTools(build.requires ?? []).filter((tool) => !skipRequires.has(tool));
if (absentTools.length > 0) {
  const message = `缺少构建工具：${absentTools.join('、')}`;
  if (strictRequires) {
    throw new Error(`${message}（先在 runner 上安装；清单列多了可用 overrides.json 的 skip_requires 放宽）`);
  }
  console.warn(`  ⚠ ${message}（已放宽，继续构建）`);
}
// 额外前缀探测（与 Servon 端 probe_prefixes 一致）：只认 Homebrew 公式，探测不到就不注入
const extraVars = {};
for (const item of build.probe_prefixes ?? []) {
  const probe = spawnSync('brew', ['--prefix', item.brew], { encoding: 'utf8' });
  const prefix = (probe.stdout ?? '').trim();
  if (probe.status !== 0 || !prefix) continue;
  if (!existsSync(join(prefix, 'include', item.header))) continue;
  extraVars[item.var] = prefix;
  console.log(`    额外前缀 ${item.var}=${prefix}（brew ${item.brew}）`);
}

const { vars: libVars, missing: missingLibs } = probeLibs(build.requires_libs ?? [], build, version);
Object.assign(libVars, extraVars);
if (missingLibs.length > 0) {
  // 与应用侧源码构建一致：缺开发库头文件直接失败，不能发布功能不完整的包
  throw new Error(
    `未探测到开发库头文件：${missingLibs.join('、')}（请安装对应 *-dev / brew 包；检查 runner 缓存与路径）`,
  );
}
for (const [key, value] of Object.entries(libVars)) {
  console.log(`    库前缀 ${key}=${value}`);
}
const legacyVars = {};
if (legacyOpenSsl) {
  legacyVars.legacy_openssl = legacyOpenSsl;
  console.log(`    旧版 OpenSSL 前缀：${legacyVars.legacy_openssl}`);
}
if (legacyPcre) {
  legacyVars.legacy_pcre = legacyPcre;
  console.log(`    旧版 PCRE1 前缀：${legacyVars.legacy_pcre}`);
}
// 平台 / 旧版本工具链兼容参数由清单 build.variable_rules 声明（与应用侧
// services/generic.rs 使用同一套平台 + 版本条件计算），构建器只负责求值：
// 满足全部条件时按声明顺序把 value 以空格追加到对应变量。
const ruleVars = [];
for (const rule of build.variable_rules ?? []) {
  const ruleOs = rule.os ?? [];
  if (ruleOs.length > 0 && !ruleOs.includes(PLATFORM.os)) continue;
  if (rule.min_version && compareVersions(version, rule.min_version) < 0) continue;
  if (rule.below_version && compareVersions(version, rule.below_version) >= 0) continue;
  ruleVars.push([rule.var, rule.value]);
}
const buildVars = {
  ...vars,
  ...libVars,
  ...legacyVars,
  src,
  prefix,
  jobs: String(safeJobs),
  platform_cflags: '',
  // EOL 旧 OpenSSL 的 -L 放在 LDFLAGS 最前，避免 apr-util 自带的新版 OpenSSL 库路径抢先匹配；
  // 该前缀来自本次构建环境（SERVON_LEGACY_OPENSSL），不属于清单静态规则。
  platform_ldflags: legacyOpenSsl ? `-L${join(legacyOpenSsl, 'lib')}` : '',
  // 清单用 `?if:macos` / `?if:!macos` 区分平台（如 Apache 的 --with-z 参数）
  macos: osFamily === 'darwin' ? '1' : '',
};
for (const [key, value] of ruleVars) {
  const current = buildVars[key] ?? '';
  buildVars[key] = current ? `${current} ${value}` : value;
}
// 追加参数（overrides.json）：`brew:<公式>` 解析成 `brew --prefix <公式>`，并展开模板占位符
const addArgs = resolveOverrideAddArgs(platformOverride.add, buildVars);
if (addArgs.length > 0) {
  console.log(`  覆盖：追加 ${addArgs.join(' ')}（${platformOverride._原因 ?? '平台需要'}）`);
}
// Homebrew 的 apr-util 常链接 OpenSSL 3/4，apu-config 会把其 -L 路径带进 LDFLAGS，
// 使 EOL Apache 误链新库（缺 SSLeay_version/ENGINE_* 等旧符号）；EOL 构建时包一层
// 过滤 openssl 路径，只保留 platform_ldflags 前置的 legacy OpenSSL 路径。
let eolBinDir = '';
if (!dryRun && service === 'apache' && legacyOpenSsl) {
  const probe = spawnSync('which', ['apu-1-config'], { encoding: 'utf8' });
  const realApuConfig = (probe.stdout ?? '').trim().split(/\r?\n/)[0];
  if (probe.status === 0 && realApuConfig) {
    eolBinDir = join(work, 'eol-bin');
    mkdirSync(eolBinDir, { recursive: true });
    const quoted = `'${realApuConfig.replace(/'/g, `'\\''`)}'`;
    const wrapper = join(eolBinDir, 'apu-1-config');
    writeFileSync(
      wrapper,
      [
        '#!/bin/sh',
        `out="$(${quoted} "$@")" || exit $?`,
        'for arg in $out; do',
        '  case "$arg" in',
        '    *openssl*) ;;',
        '    *) printf "%s " "$arg" ;;',
        '  esac',
        'done',
        '',
      ].join('\n'),
    );
    chmodSync(wrapper, 0o755);
    console.log('    包装 apu-1-config：过滤自带 OpenSSL 库路径');
  }
}
if (!dryRun) {
  rmSync(prefix, { recursive: true, force: true });
  mkdirSync(prefix, { recursive: true });
}

// 旧依赖缓存/安装后补齐动态库链接名（libcrypto.dylib / libcrypto.so 等），
// 避免缓存恢复或安装只留下带版本号的文件，导致 configure 链接探测误判缺库。
const ensureLegacyLinkerNames = (root) => {
  if (!root) return;
  const libDir = join(root, 'lib');
  if (!existsSync(libDir)) return;
  const entries = readdirSync(libDir);
  for (const lib of ['crypto', 'ssl']) {
    const prefix = osFamily === 'darwin' ? `lib${lib}.` : `lib${lib}.so.`;
    const real = entries.find((name) => {
      if (!name.startsWith(prefix)) return false;
      if (osFamily === 'darwin' && !name.endsWith('.dylib')) return false;
      return !lstatSync(join(libDir, name)).isSymbolicLink();
    });
    if (!real) continue;
    const link = join(libDir, osFamily === 'darwin' ? `lib${lib}.dylib` : `lib${lib}.so`);
    let ok = false;
    try {
      ok = realpathSync(link) === realpathSync(join(libDir, real));
    } catch {
      ok = false;
    }
    if (ok) continue;
    try {
      unlinkSync(link);
    } catch {
      // 链接不存在时无需清理
    }
    symlinkSync(real, link);
    console.log(`    修复旧库链接：${basename(link)} -> ${real}`);
  }
};

// EOL 准备：旧 Apache/APR 的 config.guess/sub 不认新架构（aarch64/arm64），统一替换为系统版本
if (!dryRun && eolMode) {
  ensureLegacyLinkerNames(legacyOpenSsl);
  const guessSrc = process.env.SERVON_CONFIG_GUESS;
  const subSrc = process.env.SERVON_CONFIG_SUB;
  if (guessSrc && existsSync(guessSrc)) {
    let replaced = 0;
    for (const file of walk(src)) {
      const name = basename(file);
      if (name === 'config.guess') {
        cpSync(guessSrc, file);
        chmodSync(file, 0o755);
        replaced += 1;
      } else if (name === 'config.sub' && subSrc && existsSync(subSrc)) {
        cpSync(subSrc, file);
        chmodSync(file, 0o755);
        replaced += 1;
      }
    }
    if (replaced > 0) console.log(`    已替换旧 config.guess/sub：${replaced} 个文件`);
  }
}

// EOL 旧 OpenSSL 的 pkg-config 必须排在系统 / Homebrew 之前：Ruby 2.5 等 ext/openssl 会先
// pkg_config("openssl")，未选旧库时会误用 OpenSSL 3 头文件（例如缺少 RSA_SSLV23_PADDING）。
const legacyPkgConfig = legacyOpenSsl ? join(legacyOpenSsl, 'lib/pkgconfig') : null;
// macOS 源码构建统一预留 load command 空间：后续 install_name_tool 会删除/改写 LC_LOAD_DYLIB 与 LC_RPATH；
// Ruby 的 debug gem 等扩展 bundle 链接时默认不带 padding，会报 "larger updated load commands do not fit"。
const MACOS_HEADER_PAD_FLAG = '-Wl,-headerpad_max_install_names';
const withMacosLinkerPadding = (env) => {
  if (osFamily !== 'darwin') return env;
  const current = env.LDFLAGS ?? '';
  if (current.split(/\s+/).includes(MACOS_HEADER_PAD_FLAG)) return env;
  return { ...env, LDFLAGS: current ? `${current} ${MACOS_HEADER_PAD_FLAG}` : MACOS_HEADER_PAD_FLAG };
};
const stepBaseEnv = () => {
  const env = { ...process.env };
  if (legacyPkgConfig && existsSync(legacyPkgConfig)) {
    env.PKG_CONFIG_PATH = [legacyPkgConfig, env.PKG_CONFIG_PATH].filter(Boolean).join(':');
  }
  if (eolBinDir) {
    env.PATH = [eolBinDir, env.PATH].filter(Boolean).join(':');
  }
  return env;
};

for (const step of manifest.build.steps) {
  const program = expand(step.program, buildVars);
  // 追加参数只加到第一条构建步骤（通常是 configure）
  const base = expandArgs(step.args ?? [], buildVars).filter((item) => !removeArgs.has(item));
  const stepArgs = step === manifest.build.steps[0] ? [...base, ...addArgs] : base;
  const cwd = step.cwd ? expand(step.cwd, buildVars) : src;
  const configLog = join(cwd, 'config.log');
  const configLogStamp = () => {
    if (!existsSync(configLog)) return null;
    const info = statSync(configLog);
    return `${info.mtimeMs}:${info.size}`;
  };
  const configLogBefore = configLogStamp();
  console.log(`    · ${step.label ?? program}`);
  try {
    // 清单声明的 timeout_secs 必须真正生效：否则某步卡死会一直占着 runner
    // 直到 job 级 timeout-minutes 被杀，日志里看不出是哪一步
    const stepEnv = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([key, value]) => [key, expand(String(value), buildVars)]),
    );
    run(program, stepArgs, {
      cwd,
      env: withMacosLinkerPadding({ ...stepBaseEnv(), ...stepEnv }),
      ...(step.timeout_secs ? { timeout: step.timeout_secs * 1000 } : {}),
    });
  } catch (error) {
    // 清单可声明某步非零退出码不中断；超时 / 信号终止 / 启动失败绝不能按忽略继续
    if (step.ignore_exit_code && typeof error.exitCode === 'number') {
      console.warn(`    ⚠ 步骤失败但清单允许忽略：${error.message.split('\n')[0]}`);
      continue;
    }
    const configLogAfter = configLogStamp();
    if (error instanceof Error && configLogAfter !== null && configLogAfter !== configLogBefore) {
      const logText = readFileSync(configLog, 'utf8');
      const logLines = logText.split('\n');
      const formatLines = (slice) =>
        slice.map((line) => line.trim()).filter(Boolean);
      // 只归因本次 configure 失败所在的检查块（最后一次 checking 到 error 之间），
      // 避免命中此前预期失败的探测；mtime/size 未变的旧 config.log 不参与其他步骤报错
      const errorIndex = logLines.findLastIndex((line) =>
        /configure:\d+: error:/i.test(line),
      );
      const checkIndex =
        errorIndex >= 0
          ? logLines.findLastIndex(
              (line, index) =>
                index < errorIndex && /configure:\d+: checking /i.test(line),
            )
          : -1;
      const inFailureBlock = (index) =>
        errorIndex < 0 || (index > checkIndex && index < errorIndex);
      const undefIndex = logLines.findLastIndex(
        (line, index) =>
          inFailureBlock(index) && /Undefined symbols for architecture/i.test(line),
      );
      // configure 的 AC_TRY_RUN 失败（如 macOS 装载 dylib 失败）会在 `./conftest` 后输出
      // dyld/Library not loaded 等行，随后才是 `program exited with status`；取附近原文，
      // 不能只看 diagnosticLines 的 error: 关键词，也不对日志做全局去重
      const exitedIndex = logLines.findLastIndex(
        (line, index) =>
          inFailureBlock(index) && /program exited with status/i.test(line),
      );
      const failures =
        undefIndex >= 0
          ? formatLines(logLines.slice(undefIndex, undefIndex + 15))
          : exitedIndex >= 0
            ? formatLines(logLines.slice(Math.max(0, exitedIndex - 12), exitedIndex + 4))
            : [...new Set(diagnosticLines(logText))].slice(-10);
      if (failures.length > 0) {
        error.message += `\nconfig.log 摘要：\n${failures
          .map((line) => clipLine(line, 300))
          .join('\n')}`;
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------- 3.4b Ruby 脚本 shebang 可重定位
// `make install` / RubyGems 生成的 bin 脚本（gem / irb / erb / rdoc ...）首行会写死构建 prefix
// 下的 ruby 路径；安装到 ~/.servon 后这些路径不存在。改为 `#!/usr/bin/env ruby`，
// 由 PATH（Servon 运行时注入实例 bin 目录）解析到实例自带 ruby。
if (!dryRun && service === 'ruby') {
  const binDir = join(prefix, 'bin');
  let rewritten = 0;
  if (existsSync(binDir)) {
    for (const file of walk(binDir)) {
      const meta = lstatSync(file);
      if (!meta.isFile() || meta.size > 2 * 1024 * 1024) continue;
      const before = readFileSync(file, 'utf8');
      const firstLine = before.split(/\r?\n/, 1)[0] ?? '';
      if (!firstLine.startsWith('#!')) continue;
      const trimmedLine = firstLine.trim();
      if (trimmedLine === '#!/usr/bin/env ruby') continue;
      const target = `${prefix}/bin/ruby`;
      const tokens = trimmedLine.slice(2).trim().split(/\s+/).filter(Boolean);
      if (tokens[0] === target) {
        if (tokens.length > 1) {
          // 带参数 shebang 无法在目标平台可靠传递（env -S 并非所有系统支持），直接失败暴露问题
          throw new Error(`${file} 的 ruby shebang 带参数无法重定位：${firstLine}`);
        }
        writeFileSync(file, before.replace(/^#![^\n]*/, () => '#!/usr/bin/env ruby'));
        chmodSync(file, 0o755);
        rewritten += 1;
        continue;
      }
      // 其它 ruby shebang（含构建前缀、无法重定位或格式不符）直接失败；与 verify.mjs 判定口径一致
      if (/ruby/i.test(trimmedLine)) {
        throw new Error(`${file} 的 ruby shebang 无法重定位：${firstLine}`);
      }
    }
  }
  console.log(`    已重定位 Ruby bin 脚本 shebang（${rewritten} 个）`);
}

// ---------------------------------------------------------------- 3.5 PHP 工具脚本可重定位
// `make install` 生成的 php-config / phpize / phar 硬编码了构建机前缀（work/prefix）：
// 安装到 ~/.servon 后 `phpize` 找不到 build 文件、`php-config --extension-dir` 指向不存在的
// 构建目录，导致扩展无法编译与加载。这里把脚本前缀改为按脚本位置推导的运行时路径，并创建
// 本地扩展目录；二进制内置的 ini 路径 / extension_dir 由 Servon 通过 `-c` 与 php.ini 的
// 受管 `extension_dir` 覆盖。
if (!dryRun && service === 'php') {
  // 只改写脚本；链接目标由后续重定位逻辑处理
  const rewriteShebang = (file) => {
    if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return;
    const before = readFileSync(file, 'utf8');
    const firstLine = before.split(/\r?\n/, 1)[0];
    if (firstLine === '#!/usr/bin/env php') return;
    if (firstLine.startsWith(`#!${prefix}/bin/php`)) {
      writeFileSync(file, before.replace(/^#![^\n]*/, () => '#!/usr/bin/env php'));
      chmodSync(file, 0o755);
      return;
    }
    if (firstLine.startsWith('#!')) {
      throw new Error(`${file} 的 shebang 无法重定位：${firstLine}`);
    }
  };
  const phpConfig = join(prefix, 'bin/php-config');
  if (!existsSync(phpConfig)) {
    throw new Error('构建产物缺少 bin/php-config，无法重定位 PHP 工具脚本');
  }
  const configAfter = rewritePhpConfigScript(
    readFileSync(phpConfig, 'utf8'),
    prefix,
    PHP_RUNTIME_PREFIX,
  );
  writeFileSync(phpConfig, configAfter);
  chmodSync(phpConfig, 0o755);

  const phpize = join(prefix, 'bin/phpize');
  if (existsSync(phpize)) {
    const after = rewritePhpizeScript(readFileSync(phpize, 'utf8'), prefix, PHP_RUNTIME_PREFIX);
    writeFileSync(phpize, after);
    chmodSync(phpize, 0o755);
  }

  for (const name of PHP_PHAR_SCRIPTS) {
    rewriteShebang(join(prefix, 'bin', name));
  }

  // 先在原位置确认扩展目录能力并创建目录
  const extProbe = spawnSync(phpConfig, ['--extension-dir'], { encoding: 'utf8' });
  const extDir = (extProbe.stdout ?? '').trim();
  const realPrefix = realpathSync(prefix);
  if (
    extProbe.status !== 0 ||
    !extDir ||
    !(extDir === prefix || extDir.startsWith(`${realPrefix}/`) || extDir.startsWith(`${prefix}/`))
  ) {
    throw new Error(`php-config 重定位失败：--extension-dir=${extDir || '(空)'}`);
  }
  mkdirSync(extDir, { recursive: true });

  // 改名到临时路径后自检：确保脚本按自身位置推导前缀，而不是仍能靠原构建目录通过
  const probePrefix = `${prefix}.reloc-check-${process.pid}-${Date.now()}`;
  if (existsSync(probePrefix)) rmSync(probePrefix, { recursive: true, force: true });
  renameSync(prefix, probePrefix);
  try {
    const realProbe = realpathSync(probePrefix);
    const probeConfig = join(probePrefix, 'bin/php-config');
    const probeExt = spawnSync(probeConfig, ['--extension-dir'], { encoding: 'utf8' });
    const probeExtDir = (probeExt.stdout ?? '').trim();
    if (
      probeExt.status !== 0 ||
      !probeExtDir ||
      !(
        probeExtDir === probePrefix ||
        probeExtDir.startsWith(`${realProbe}/`) ||
        probeExtDir.startsWith(`${probePrefix}/`)
      ) ||
      !existsSync(probeExtDir)
    ) {
      throw new Error(`php-config 改名自检失败：--extension-dir=${probeExtDir || '(空)'}`);
    }
    const prefixProbe = spawnSync(probeConfig, ['--prefix'], { encoding: 'utf8' });
    const resolvedPrefix = (prefixProbe.stdout ?? '').trim();
    if (
      prefixProbe.status !== 0 ||
      !resolvedPrefix ||
      !existsSync(resolvedPrefix) ||
      realpathSync(resolvedPrefix) !== realProbe
    ) {
      throw new Error(`php-config 改名自检失败：--prefix=${resolvedPrefix || '(空)'}`);
    }
    const probePhpize = join(probePrefix, 'bin/phpize');
    if (existsSync(probePhpize)) {
      const phpizeProbe = spawnSync(probePhpize, ['--version'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(probePrefix, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      const raw = `${phpizeProbe.stdout ?? ''}${phpizeProbe.stderr ?? ''}`;
      // PHP <= 8.3 的 phpize --version 只打印 PHP Api Version / Zend Module Api No /
      // Zend Extension Api No；PHP 8.4+ 才额外加 PHP Version 行。按全版本共有字段校验。
      const apiOk = /PHP Api Version:\s*\d+/.test(raw);
      const moduleOk = /Zend Module Api No:\s*\d+/.test(raw);
      const extensionOk = /Zend Extension Api No:\s*\d+/.test(raw);
      if (phpizeProbe.status !== 0 || !apiOk || !moduleOk || !extensionOk) {
        const detail = raw.trim().split('\n').slice(-2).join(' | ');
        throw new Error(`phpize 改名自检失败：${detail || `退出码 ${phpizeProbe.status}`}`);
      }
    }
    for (const name of PHP_PHAR_SCRIPTS) {
      const file = join(probePrefix, 'bin', name);
      if (!existsSync(file) || lstatSync(file).isSymbolicLink()) continue;
      const firstLine = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0];
      if (firstLine !== '#!/usr/bin/env php') {
        throw new Error(`${name} shebang 重定位失败：${firstLine}`);
      }
    }
  } finally {
    if (existsSync(probePrefix) && !existsSync(prefix)) renameSync(probePrefix, prefix);
  }
  console.log('    已重定位 PHP 工具脚本（php-config / phpize / phar）并创建本地扩展目录');
}

/** 符号链接不处理（目标文件会单独处理，避免重复改写）。 */
const isSymlink = (file) => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * 只对「可执行文件 / 共享库」做重定位：
 * 目标文件（.o）、静态库（.a）、core dump 等 patchelf / install_name_tool 都不支持
 * （patchelf 会报 `wrong ELF type`）。
 */
const captureChecked = (cmd, args, label, env = null) => {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...(env ? { env } : {}) });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || `退出码 ${result.status}`).trim().split('\n').slice(-2).join(' | ');
    throw new Error(`${label} 失败（${cmd}）：${detail}`);
  }
  return result.stdout ?? '';
};

const cleanLddEnv = () => {
  const env = { ...process.env };
  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;
  return env;
};

// 收集依赖时把 EOL 旧库目录（OpenSSL 1.0.2/1.1.1 等）放进 ldd 搜索路径；
// 自检仍使用 cleanLddEnv，确保产物只靠自身 rpath 就能解析。
const legacyLddEnv = () => {
  const env = cleanLddEnv();
  const dirs = [legacyOpenSsl, legacyPcre]
    .filter(Boolean)
    .map((root) => join(root, 'lib'))
    .filter((dir) => existsSync(dir));
  if (dirs.length > 0) env.LD_LIBRARY_PATH = dirs.join(':');
  return env;
};

const binaryKind = (file) => {
  const out = captureChecked('file', ['-b', file], `识别二进制类型 ${file}`);
  if (out.includes('ELF')) {
    if (out.includes('relocatable')) return null;
    if (out.includes('shared object')) return 'shared';
    if (out.includes('executable')) return 'exec';
    return null;
  }
  if (out.includes('Mach-O')) {
    if (out.includes('object')) return null; // .o
    if (out.includes('dynamically linked shared library') || out.includes('bundle')) return 'shared';
    if (out.includes('executable')) return 'exec';
    return null;
  }
  return null;
};

// ---------------------------------------------------------------- 4. 可重定位：打包运行时库 + 改写 rpath

if (!dryRun) {
  const libDir = join(prefix, 'lib');
  mkdirSync(libDir, { recursive: true });

  // 处理队列：从前缀里已有的 Mach-O / ELF 起步，**复制进 lib/ 的库也入队**——
  // 否则它们的传递依赖（libssl → libcrypto）既不会被打包也不会被改写，
  // 产物在目标机器上就会报 "Library not loaded"。
  const queue = walk(prefix).filter((file) => !isSymlink(file) && binaryKind(file));
  const seen = new Set(queue);
  // basename -> 真实来源路径：同名但来自不同目录的库不能静默合并（会 ABI 不匹配）
  const copied = new Map();
  // 前缀内本就存在的库也先登记：否则「先在 prefix/lib 里、后又遇到同名不同来源的库」
  // 时 copied 没有记录，会被静默覆盖而不是按同名库冲突报错。
  for (const existing of walk(libDir)) {
    const name = basename(existing);
    if (copied.has(name)) continue;
    try {
      copied.set(name, realpathSync(existing));
    } catch {
      // 悬空链接等：保持未登记，由后续依赖/自检暴露
    }
  }
  // 被复制进 lib/ 的库的原始路径：解析它的 @loader_path / @rpath 依赖时还要看原始所在目录
  // （搬进 lib/ 后 @loader_path 变成 prefix/lib，而它的兄弟库其实还在 Homebrew 目录里）
  const origins = new Map();
  const enqueue = (file) => {
    if (!seen.has(file)) {
      seen.add(file);
      queue.push(file);
    }
  };

  /** 读取 Mach-O 的 LC_RPATH 列表（用于解析 @rpath 依赖）。 */
  const machORpaths = (bin) =>
    captureChecked('otool', ['-l', bin], `读取 LC_RPATH ${bin}`)
      .split('\n')
      // `     path /usr/local/opt/icu4c@79/lib (offset 12)` —— 用正则取，路径含空格也不会断
      .map((line) => line.trim().match(/^path (.+?)\s+\(offset \d+\)$/)?.[1] ?? '')
      .filter(Boolean);

  /** 读取 Mach-O 的依赖列表（`otool -L`，首行是文件自身）。 */
  const machODeps = (bin) =>
    captureChecked('otool', ['-L', bin], `读取依赖列表 ${bin}`)
      .split('\n')
      .slice(1)
      // `\t@rpath/libfoo.dylib (compatibility version 1.0.0, current version 1.0.0)`
      .map((line) => line.trim().match(/^(.+?)\s+\(compatibility version/)?.[1] ?? '')
      .filter(Boolean);

  /**
   * 把依赖解析成构建机上的真实文件：
   * 绝对路径直接用；`@rpath/…` / `@loader_path/…` / `@executable_path/…` 按当前目录与原始来源目录
   * 逐个尝试（`@loader_path` 相对二进制所在目录；`@executable_path` 同时看包内 bin/ 与
   * 原始来源库所在包根的 bin/）。解析不到就是真缺，必须失败而不是静默跳过。
   */
  const execDir = join(prefix, 'bin');
  const execDirsFor = (bin) => {
    const dirs = [execDir];
    const origin = origins.get(bin);
    if (origin) {
      // 原始来源库若在 <root>/lib（Homebrew Cellar / 哨兵前缀布局），主程序目录是其同级 <root>/bin
      let current = dirname(origin);
      while (current !== dirname(current)) {
        const base = basename(current);
        if (base === 'lib' || base === 'lib64') {
          const candidate = join(dirname(current), 'bin');
          if (existsSync(candidate) && !dirs.includes(candidate)) dirs.push(candidate);
          break;
        }
        if (base === 'bin') {
          if (existsSync(current) && !dirs.includes(current)) dirs.push(current);
          break;
        }
        current = dirname(current);
      }
    }
    return dirs;
  };
  const resolveDep = (bin, dep) => {
    if (dep.startsWith('/')) return existsSync(dep) ? dep : null;
    const name = basename(dep);
    // 当前目录 + 原始来源目录：被复制的库搬进 lib/ 后，@loader_path / @rpath 仍指向原目录
    const dirs = [dirname(bin)];
    const origin = origins.get(bin);
    if (origin && dirname(origin) !== dirs[0]) dirs.push(dirname(origin));
    // `@loader_path/...` 相对当前被检文件；`@executable_path/...` 同时看包内 bin/ 与原始来源 bin/
    if (dep.startsWith('@loader_path/')) {
      const rel = dep.slice('@loader_path/'.length);
      for (const dir of dirs) {
        const candidate = join(dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    } else if (dep.startsWith('@executable_path/')) {
      const rel = dep.slice('@executable_path/'.length);
      for (const dir of execDirsFor(bin)) {
        const candidate = join(dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
    const bases = [];
    for (const rp of machORpaths(bin)) {
      if (rp.startsWith('@loader_path')) {
        const suffix = rp === '@loader_path' ? '' : rp.slice('@loader_path/'.length);
        for (const dir of dirs) bases.push(join(dir, suffix));
      } else if (rp.startsWith('@executable_path')) {
        const suffix = rp === '@executable_path' ? '' : rp.slice('@executable_path/'.length);
        for (const dir of execDirsFor(bin)) bases.push(join(dir, suffix));
      } else {
        bases.push(rp);
      }
    }
    // 兜底：@rpath 依赖但没有任何 LC_RPATH 时，按所在目录同级找
    for (const dir of dirs) bases.push(dir);
    for (const base of bases) {
      const candidate = join(base, name);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  };

  const missing = [];

  if (osFamily === 'darwin') {
    console.log('  收集动态库并改写 install_name…');
    while (queue.length > 0) {
      const bin = queue.shift();
      ensureWritable(bin);
      // 与应用侧 core/libs.rs 的排除表保持一致（/Library/Apple/ 是系统库，不该打进包）
      const deps = machODeps(bin).filter((dep) => !isMacosSystemLib(dep));
      for (const dep of deps) {
        const name = basename(dep);
        const target = join(libDir, name);
        const source = resolveDep(bin, dep);
        if (!source) {
          missing.push(`${bin.replace(`${prefix}/`, '')} → ${dep}`);
          continue;
        }
        const realSource = realpathSync(source);
        // 依赖经 `@rpath`/`@loader_path` 命中 prefix/lib 里**自己刚复制出的那份**时，
        // realpath 是 lib/<name>（与 copied 里记录的原始 Cellar/系统来源不同），
        // 这是同一份文件而不是同名冲突：先判 sameFile(source, target) 再判冲突
        const sameAsTarget = sameFile(source, target);
        const known = copied.get(name);
        if (known !== undefined && !sameOrBuildCopy(known, realSource, target)) {
          throw new Error(
            `同名库来源冲突：${name}\n  已打包：${known}\n  又遇到：${realSource}\n` +
              '同一 basename 来自不同目录会在目标机上加载到错误版本，请显式处理后再构建',
          );
        }
        if (known === undefined && !sameAsTarget) {
          // 必须复制**真实文件**：ldd / otool 报的路径常是符号链接（如 libcrypt.so.1），
          // 默认复制会把链接原样带走（指向构建机绝对路径，用户机器上没有）。
          // 不能靠 cpSync 的 dereference 选项——Node 26 上它对符号链接会抛
          // ERR_FS_EISDIR（"cannot copy a directory"），改用 realpathSync 先解链。
          const real = realSource;
          cpSync(real, target);
          copied.set(name, real);
          origins.set(target, real);
          enqueue(target); // 复制进来的库同样要处理它的依赖与 rpath
        }
        if (dep !== `@rpath/${name}`) {
          run('install_name_tool', ['-change', dep, `@rpath/${name}`, bin]);
        }
      }
      // rpath 按到 lib/ 的相对路径算：bin/ → @loader_path/../lib，lib/ 下深层目录
      // （php 扩展在 lib/php/extensions/xxx/）→ @loader_path/../../..，不能再一刀切
      const rpathRel = relative(dirname(bin), libDir);
      const wantRpath = rpathRel === '' ? '@loader_path' : `@loader_path/${rpathRel}`;
      // 先删掉所有非 @loader_path 的 LC_RPATH（构建机的 Homebrew 绝对路径）。
      // dyld 按 LC_RPATH 顺序搜索，残留的 /opt/homebrew/lib 会排在随包 lib/ 之前，
      // 用户机上若装了同名旧库就会加载到错误版本——自检（只查 basename 是否在 lib/）发现不了。
      // 不在正确 @loader_path 相对深度的旧 rpath（含绝对路径与错误的 loader_path）都删掉，
      // 再补统一 wantRpath：否则嵌套扩展里错误深度的 @loader_path/../lib 也会通过前缀检查
      for (const rp of machORpaths(bin)) {
        if (rp !== wantRpath) {
          run('install_name_tool', ['-delete_rpath', rp, bin]);
        }
      }
      if (!machORpaths(bin).includes(wantRpath)) {
        run('install_name_tool', ['-add_rpath', wantRpath, bin]);
      }
      // arm64 必须有签名（ad-hoc 即可），否则无法执行
      run('codesign', ['-f', '-s', '-', bin]);
    }
    console.log(`    已打包 ${copied.size} 个动态库（含前缀自带）`);

    // 自检：① @rpath 指向的库必须都在 lib/ 里；② LC_RPATH 只允许 @loader_path 前缀
    for (const bin of [...seen]) {
      const refs = machODeps(bin).filter((dep) => dep.startsWith('@rpath/'));
      for (const dep of refs) {
        if (!existsSync(join(libDir, basename(dep)))) {
          missing.push(`${bin.replace(`${prefix}/`, '')} → ${dep}（lib/ 里没有）`);
        }
      }
      for (const rp of machORpaths(bin)) {
        if (!rp.startsWith('@loader_path')) {
          missing.push(`${bin.replace(`${prefix}/`, '')} → LC_RPATH ${rp}（应被删掉）`);
        }
      }
    }
  } else if (osFamily === 'linux') {
    console.log('  收集动态库并改写 rpath…');
    while (queue.length > 0) {
      const bin = queue.shift();
      ensureWritable(bin);
      const lddOut = captureChecked('ldd', [bin], `解析依赖 ${bin}`, legacyLddEnv());
      // 这里**不能**把 `not found` 记进 missing：此刻 rpath 还没被 patchelf 改写，
      // prefix 自带的库（如 PostgreSQL 的 libpq）本来就还找不到，属于必然现象。
      // 真正的缺库判定在下方「改写 rpath 之后」的自检里；这里只收集能解析到的依赖。
      const deps = lddOut
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.includes('=>') && !line.includes('not found'))
        .map((line) => line.split('=>')[1].trim().split(' ')[0])
        // 只排除必须与宿主一致的核心库（glibc / 加载器 / libstdc++），其余一律打包。
        // 之前按 `/usr/lib/` 路径排除，而 Debian/Ubuntu 的开发库全在 /usr/lib/<triple>/ 下，
        // 等于什么都没打包——产物会依赖目标机器上碰巧存在的同名库。
        .filter((dep) => dep.startsWith('/') && !isCoreSystemLib(basename(dep)));
      for (const dep of deps) {
        const name = basename(dep);
        const target = join(libDir, name);
        // 已打包到 lib/ 的同一文件（rpath 命中自复制副本）不算冲突
        const sameAsTarget = sameFile(dep, target);
        const realDep = existsSync(dep) ? realpathSync(dep) : null;
        // 前缀内部已安装到 lib/ 的库（libpq.so.5 等）不能重复复制
        const knownLinux = copied.get(name);
        if (
          knownLinux !== undefined &&
          realDep !== null &&
          !sameOrBuildCopy(knownLinux, realDep, target)
        ) {
          throw new Error(
            `同名库来源冲突：${name}\n  已打包：${knownLinux}\n  又遇到：${realDep}`,
          );
        }
        if (knownLinux === undefined && existsSync(dep) && !sameAsTarget) {
          // 同上：先 realpathSync 再复制，避免把符号链接带进 lib/
          const real = realDep;
          cpSync(real, target);
          copied.set(name, real);
          enqueue(target);
        }
      }
      // rpath 按到 lib/ 的相对路径算（嵌套目录如 lib/php/extensions/xxx 也要能回到 lib/）
      const rpathRel = relative(dirname(bin), libDir);
      run('patchelf', [
        '--set-rpath',
        rpathRel === '' ? '$ORIGIN' : `$ORIGIN/${rpathRel}`,
        bin,
      ]);
    }
    console.log(`    已打包 ${copied.size} 个动态库（含前缀自带）`);

    // 自检：不设 LD_LIBRARY_PATH，直接跑 ldd——只靠各对象自己的 rpath 解析，
    // 这样 rpath 写错（如嵌套目录算错）也能被发现
    for (const bin of [...seen]) {
      const lddCheck = spawnSync('ldd', [bin], { encoding: 'utf8', env: cleanLddEnv() });
      if (lddCheck.error || (lddCheck.status !== 0 && !(lddCheck.stderr ?? '').includes('not a dynamic executable'))) {
        throw new Error(`自检 ldd ${bin} 失败：${(lddCheck.error?.message ?? lddCheck.stderr ?? `退出码 ${lddCheck.status}`).trim().split('\n').slice(-2).join(' | ')}`);
      }
      const out = lddCheck.stdout ?? '';
      for (const line of out.split('\n')) {
        if (!line.includes('not found')) continue;
        missing.push(`${bin.replace(`${prefix}/`, '')} → ${line.trim().split(' ')[0]}`);
      }
    }
  }

  if (missing.length > 0) {
    // 静默产出缺库的包 = 用户装上跑不起来（dyld "Library not loaded"），必须让构建失败
    throw new Error(`重定位后仍缺 ${missing.length} 个库：\n  ${[...new Set(missing)].join('\n  ')}`);
  }
}

// 冒烟检查：产物能否在本机跑起来（只告警不中断——目标机器环境可能不同）
if (!dryRun) {
  const roles = resolveBinRoles(manifest, platform, entry);
  // 冒烟时把实例 bin/ 前置到 PATH：Ruby 等脚本型入口应使用包内解释器而不是构建机自带工具
  const smokeEnv = {
    ...process.env,
    PATH: `${join(prefix, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
  };
  for (const [role, relPath] of Object.entries(roles)) {
    const binPath = join(prefix, relPath);
    if (!existsSync(binPath)) {
      // 清单声明的可执行角色未产出：必须在打包/上传前失败（否则坏包会覆盖 Release）
      throw new Error(`构建产物缺少清单声明的 bin 角色：${role} = ${relPath}`);
    }
    let output = '';
    let ok = false;
    // 先试标准版本参数，再试 -h 兜底（旧版 memcached 无 --version/-V）：-h 必须输出里带当前版本号，
    // 避免把只打印 usage 的程序误判成功；-v 放最后（对部分服务是 verbose 且会启动进程阻塞）
    for (const flag of ['--version', '-V', '-h', '-v']) {
      const probe = spawnSync(binPath, [flag], { encoding: 'utf8', timeout: 15000, env: smokeEnv });
      const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.trim();
      output = text || probe.error?.message || '';
      if (!probe.error && probe.status === 0 && text && (flag !== '-h' || text.includes(version))) {
        ok = true;
        break;
      }
    }
    if (ok) {
      console.log(`    ✓ ${role}: ${output.split('\n')[0].slice(0, 80)}`);
    } else {
      console.warn(
        `    ⚠ ${role}（${relPath}）版本信息探测失败或没有输出（${output.split('\n')[0]?.slice(0, 120) || '无输出'}），可能缺少运行时库或 shebang 不可用`,
      );
    }
  }
}

// ---------------------------------------------------------------- 5. 打包 + sha256

const artifactName = artifactFileName({
  service,
  version,
  os: PLATFORM.os,
  arch: ARCH,
  archive: PLATFORM.archive,
  variant,
});
const artifactPath = join(outDir, artifactName);
if (!dryRun) mkdirSync(outDir, { recursive: true });

if (!dryRun) {
  console.log('  打包…');
  run('tar', ['-czf', artifactPath, '-C', prefix, '.']);
}
const sha256 = dryRun ? '<dry-run>' : sha256File(artifactPath);
console.log(`  产物：${artifactName}  sha256=${sha256}`);

// ---------------------------------------------------------------- 6. 产出索引（Servon「自定义版本源」格式）

const indexPath = join(outDir, 'index.json');
const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : { schema: 1, services: {} };
index.updated_at = new Date().toISOString();
const versions = (index.services[service] ??= []);
let target = versions.find((item) => item.version === version);
if (!target) {
  target = { version, status: entry?.status ?? 'stable' };
  versions.push(target);
}
const currentIdentity = artifactIdentity({ os: PLATFORM.os, arch: ARCH, variant });
target.artifacts = (target.artifacts ?? []).filter(
  (item) => !item || typeof item !== 'object' || artifactIdentity(item) !== currentIdentity,
);
// 预编译索引同时写入版本 vars 与源码校验和：主仓对「只在预编译索引、未进内置清单」的新版本
// 仍需要 series/vs/version_sha 才能展开平台模板与源码编译回退
const planVars = { ...(entry?.vars ?? {}), ...(planEntry?.vars ?? {}) };
if (Object.keys(planVars).length > 0) {
  target.vars = { ...(target.vars ?? {}), ...planVars };
}
const planSha = planEntry?.sha256 ?? entry?.sha256;
if (planSha) target.sha256 = planSha;
// 平台排除结果（verify_platforms / 清单 exclude）必须写进索引，否则应用侧会回落到清单平台模板（可能是死链）；
// 以本轮规划/清单为准整体替换本地旧 index 的 exclude，避免平台恢复后仍被历史排除键隐藏。
const planExclude = [...new Set(planEntry ? (planEntry.exclude ?? []) : (entry?.exclude ?? []))];
target.exclude = planExclude;
// Linux 产物记录构建机的 glibc：Servon 端会在安装前比对，本机更低时直接拒绝
let minGlibc;
if (osFamily === 'linux' && !dryRun) {
  const probe = spawnSync('getconf', ['GNU_LIBC_VERSION'], { encoding: 'utf8' });
  const value = (probe.stdout ?? '').trim().split(/\s+/).pop();
  if (probe.status === 0 && /^\d+(\.\d+)*$/.test(value ?? '')) minGlibc = value;
}
// macOS：从产物 Mach-O 的 LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX 取最高 minos；
// 无法解析时回退统一部署目标配置
let minMacos;
if (osFamily === 'darwin' && !dryRun) {
  const versions = [];
  if (existsSync(prefix)) {
    for (const file of walk(prefix)) {
      try {
        const macho = parseMachO(readFileSync(file));
        if (macho?.minos) versions.push(macho.minos);
      } catch {
        // 非 Mach-O / 不可读文件跳过
      }
    }
  }
  versions.sort((a, b) => compareVersions(a, b));
  minMacos = versions[versions.length - 1] ?? MACOS_DEPLOYMENT_TARGET ?? undefined;
}

target.artifacts.push({
  os: PLATFORM.os,
  arch: ARCH,
  ...(variant ? { variant } : {}),
  url: `${baseUrl.replace(/\/$/, '')}/${artifactName}`,
  sha256,
  skip_build: true,
  ...(minGlibc ? { min_glibc: minGlibc } : {}),
  ...(minMacos ? { min_macos: minMacos } : {}),
  // 平台模板的 bin 角色覆盖优先（与 Servon 端解析一致）
  bin: resolveBinRoles(manifest, platform, entry),
});
if (!dryRun) {
  // 写盘前先按与主仓一致的索引规则校验，避免非法 vars/sha256 产物上传后到 publish 阶段才失败
  validateIndexData(index, indexPath);
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
}

console.log(`  索引：${indexPath}`);
console.log('✓ 完成');
