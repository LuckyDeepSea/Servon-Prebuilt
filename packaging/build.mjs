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
 *   <out>/<service>-<version>-<os>-<arch>.tar.gz   （Windows 为 .zip）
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
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  BREW_FORMULA,
  ROOT,
  parseArgs,
  resolveBrewFormula,
  resolveManifestDir,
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
const baseUrl = args['base-url'] ?? 'https://example.invalid/servon-prebuilt';

if (!service || !version) {
  console.error('用法：node build.mjs --service <id> --version <v> [--os darwin|linux|win32] [--arch arm64|x64] [--out dist] [--base-url https://...] [--dry-run]');
  process.exit(1);
}

// 统一用 tar.gz：Servon 的解压器在 Windows 上同样支持，省掉 zip 依赖
const PLATFORM = {
  darwin: { os: 'macos', archive: 'tar.gz' },
  linux: { os: 'linux', archive: 'tar.gz' },
  win32: { os: 'windows', archive: 'tar.gz' },
}[os] ?? { os, archive: 'tar.gz' };
const ARCH = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch;
const platformKey = `${PLATFORM.os}-${ARCH}`;

// ---------------------------------------------------------------- 工具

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
  const tail = (text, lines = 60) => String(text ?? '').split('\n').slice(-lines).join('\n');
  const output = [tail(result.stdout), tail(result.stderr)].filter((part) => part.trim()).join('\n');

  if (result.error) {
    // ENOBUFS（输出超限）/ 被信号终止（常见于 OOM）
    throw new Error(`${cmd} 未能正常结束：${result.error.code ?? result.error.message}\n${output}`);
  }
  if (result.signal) {
    throw new Error(`${cmd} 被信号 ${result.signal} 终止（多半是内存不足 OOM）\n${output}`);
  }
  if (result.status !== 0) {
    throw new Error(`${cmd} 失败（退出码 ${result.status}），以下为输出末尾 60 行：\n${output}`);
  }
  return result.stdout ?? '';
};

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** 判断两个路径是否指向同一个文件（软链也算），避免把前缀内已有的库再复制一份。 */
const sameFile = (a, b) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
};

const expand = (input, vars) => String(input).replace(/\{(\w+)\}/g, (_, key) => vars[key] ?? '');

/**
 * 展开构建步骤参数：`?if:<var>:<arg>` 仅在变量存在且非空时保留（与 Rust 端一致）。
 */
const expandArgs = (args, vars) =>
  args.flatMap((arg) => {
    if (!arg.startsWith('?if:')) return [expand(arg, vars)];
    const rest = arg.slice('?if:'.length);
    const index = rest.indexOf(':');
    if (index === -1) return [];
    const name = rest.slice(0, index);
    const value = rest.slice(index + 1);
    const present = typeof vars[name] === 'string' && vars[name].length > 0;
    return present ? [expand(value, vars)] : [];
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
  '/usr/local/opt/openssl/include',
  '/opt/homebrew/opt/openssl/include',
  '/usr/local/opt/openssl@4/include',
  '/opt/homebrew/opt/openssl@4/include',
  '/usr/local/opt/openssl@3/include',
  '/opt/homebrew/opt/openssl@3/include',
];

const probeLibs = (requiresLibs, build, version) => {
  const vars = {};
  const missing = [];
  // macOS 的系统头文件在 Xcode SDK 里，不在 /usr/include
  const sdk = spawnSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' });
  const extraRoots = sdk.status === 0 && sdk.stdout.trim() ? [`${sdk.stdout.trim()}/usr/include`] : [];
  for (const lib of requiresLibs) {
    const name = lib.split('/')[0];
    // brew 前缀优先：系统 SDK 里常有同名但更旧的头文件（如 unicode/uversion.h），
    // 用 brew 的才符合「始终用最新依赖」
    // 注意：brew --prefix 对「未安装」的公式也会返回路径并成功，
    // 所以不能遇到第一个成功就 break——要把候选公式的根都收集起来，再靠头文件存在性判定
    const brewRoots = [];
    // 清单指定的公式优先（按版本区间 `brew_formula_rules` 或固定 `brew_formulas`）
    const explicit = resolveBrewFormula(name, version, build);
    const candidates = explicit ? [explicit] : (BREW_FORMULA[name] ?? [name]);
    for (const formula of candidates) {
      const brew = spawnSync('brew', ['--prefix', formula], { encoding: 'utf8' });
      if (brew.status === 0 && brew.stdout.trim()) {
        brewRoots.push(`${brew.stdout.trim()}/include`);
      }
    }
    const roots = [...brewRoots, ...LIB_ROOTS, ...extraRoots];
    const hit = roots.find((root) => existsSync(join(root, lib)));
    if (hit) {
      vars[`${name}_prefix`] = hit.replace(/\/include$/, '');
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
const platform = manifest.platforms?.[platformKey];
if (!platform) {
  console.error(`清单 ${service} 没有平台 ${platformKey} 的产物模板`);
  process.exit(1);
}
if (!manifest.build?.steps?.length) {
  console.error(`清单 ${service} 没有 build.steps，无需预编译（官方已提供产物）`);
  process.exit(1);
}
const entry = (manifest.versions ?? []).find((item) => item.version === version);

// plan.mjs 传来的完整条目：发现时抓到的模板变量（如 {series}）与源码校验和。
// 找不到文件必须报错——静默跳过会让模板变量缺失，报成「变量未提供」这种误导性错误。
let planEntry = null;
if (typeof args.plan === 'string') {
  const candidates = [args.plan, join(args.plan, 'plan.json'), join(args.plan, 'dist/plan.json')];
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

// 追加参数；`brew:<公式>` 会在构建时解析成 `brew --prefix <公式>`（keg-only 库需要显式前缀）
const addArgs = (platformOverride.add ?? []).map((arg) =>
  arg.replace(/brew:([\w@.-]+)/g, (_, formula) => {
    const probe = spawnSync('brew', ['--prefix', formula], { encoding: 'utf8' });
    if (probe.status !== 0 || !probe.stdout.trim()) {
      throw new Error(`overrides.json 要求 Homebrew 包 ${formula}，但本机未安装（brew install ${formula}）`);
    }
    return probe.stdout.trim();
  }),
);
if (addArgs.length > 0) {
  console.log(`  覆盖：追加 ${addArgs.join(' ')}（${platformOverride._原因 ?? '平台需要'}）`);
}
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

// 模板变量没给全就直接失败——必须在展开前检查：expand() 会把缺失变量替换成空串，
// 之后才查就查不出来了（会拼出 `pub/ruby//ruby-x.tar.gz` 这种 404 地址）
const placeholders = (template) =>
  [...String(template ?? '').matchAll(/\{([a-z_]+)\}/g)].map((match) => match[1]);
const available = new Set([...Object.keys(vars), 'source']);
const missing = (templates) =>
  [...new Set(templates.flatMap(placeholders).filter((name) => !available.has(name)))];

// 下载地址的变量必须齐全，否则拼出来的 URL 是错的
const missingUrlVars = missing([platform.url]);
if (missingUrlVars.length > 0) {
  throw new Error(
    `平台模板 ${platformKey} 的下载地址引用了未提供的变量：${missingUrlVars.join('、')}（在清单 ${service}.toml 的 vars 或 plan.json 里补上）`,
  );
}
// 校验和模板的变量缺失只跳过源码校验（产物自身的 sha256 仍会写进索引）
const missingChecksumVars = missing([platform.sha256, platform.checksum_url].filter(Boolean));
if (missingChecksumVars.length > 0) {
  console.warn(`  ⚠ 校验和模板引用了未提供的变量：${missingChecksumVars.join('、')}，跳过源码校验`);
}

console.log(`▸ ${service} ${version} · ${platformKey}`);
console.log(`  源: ${expand(platform.url, { ...vars, source: manifest.sources?.[0]?.base ?? '' })}`);

// ---------------------------------------------------------------- 2. 下载 + 校验

const work = join(outDir, '.work', `${service}-${version}-${platformKey}`);
const src = join(work, 'src');
const prefix = join(work, 'prefix');
mkdirSync(work, { recursive: true });

// 路径里的重复斜杠（base 结尾 + 模板开头）统一折叠，避免个别站点对 `//` 返回 404
const sourceUrl = expand(platform.url, { ...vars, source: manifest.sources?.[0]?.base ?? '' }).replace(
  /^(https?:\/\/[^/]+)(\/.*)$/,
  (_, origin, path) => `${origin}${path.replace(/\/{2,}/g, '/')}`,
);
const tarball = join(work, basename(new URL(sourceUrl).pathname));

if (!dryRun) {
  console.log('  下载源码…');
  run('curl', ['-fSL', '--retry', '3', '-o', tarball, sourceUrl]);
  const expected = platform.sha256 ? expand(platform.sha256, vars) : versionSha;
  if (expected && !/\{[a-z_]+\}/.test(expected)) {
    const actual = sha256File(tarball);
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`源码校验失败：期望 ${expected}，实际 ${actual}`);
    }
    console.log('  源码 sha256 校验通过');
  } else {
    console.warn('  ⚠ 清单未提供源码校验和（建议补 checksum_url）');
  }

  console.log('  解压…');
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  // zip：优先 unzip（GNU tar 不认 zip），没有再用 bsdtar
  if (tarball.endsWith('.zip')) {
    const hasUnzip = spawnSync('which', ['unzip'], { encoding: 'utf8' }).status === 0;
    if (hasUnzip) run('unzip', ['-q', tarball, '-d', src]);
    else run('tar', ['-xf', tarball, '-C', src]);
  } else {
    run('tar', ['-xf', tarball, '-C', src]);
  }
  // 多数源码包会多一层目录
  const inner = readdirSync(src);
  if (inner.length === 1 && statSync(join(src, inner[0])).isDirectory()) {
    cpSync(join(src, inner[0]), src, { recursive: true, force: true });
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
  // 只告警：configure 自己会给出更准确的报错（macOS 的 SDK 头文件探测本就不可靠）
  console.warn(`  ⚠ 未探测到开发库头文件：${missingLibs.join('、')}（若 configure 失败请补装 *-dev / brew 包）`);
}
for (const [key, value] of Object.entries(libVars)) {
  console.log(`    库前缀 ${key}=${value}`);
}
const buildVars = { ...vars, ...libVars, src, prefix, jobs: String(safeJobs) };
if (!dryRun) rmSync(prefix, { recursive: true, force: true });
mkdirSync(prefix, { recursive: true });

for (const step of manifest.build.steps) {
  const program = expand(step.program, buildVars);
  // 追加参数只加到第一条构建步骤（通常是 configure）
  const base = expandArgs(step.args ?? [], buildVars).filter((item) => !removeArgs.has(item));
  const stepArgs = step === manifest.build.steps[0] ? [...base, ...addArgs] : base;
  const cwd = step.cwd ? expand(step.cwd, buildVars) : src;
  console.log(`    · ${step.label ?? program}`);
  try {
    run(program, stepArgs, { cwd, env: { ...process.env, ...(step.env ?? {}) } });
  } catch (error) {
    // 清单可声明某步失败不中断（如可选步骤）
    if (step.ignore_exit_code) {
      console.warn(`    ⚠ 步骤失败但清单允许忽略：${error.message.split('\n')[0]}`);
      continue;
    }
    throw error;
  }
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
const binaryKind = (file) => {
  const out = spawnSync('file', ['-b', file], { encoding: 'utf8' }).stdout ?? '';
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

/** 必须与宿主保持一致的核心库：glibc / 动态加载器 / libstdc++ / libgcc。 */
const CORE_SYSTEM_LIBS = [
  /^libc\.so/,
  /^libm\.so/,
  /^libpthread\.so/,
  /^libdl\.so/,
  /^librt\.so/,
  /^libutil\.so/,
  /^libresolv\.so/,
  /^libnss_/,
  /^ld-linux/,
  /^ld-musl/,
  /^libgcc_s\.so/,
  /^libstdc\+\+\.so/,
];
const isCoreSystemLib = (name) => CORE_SYSTEM_LIBS.some((pattern) => pattern.test(name));

// ---------------------------------------------------------------- 4. 可重定位：打包运行时库 + 改写 rpath

if (!dryRun) {
  const libDir = join(prefix, 'lib');
  mkdirSync(libDir, { recursive: true });

  if (os === 'darwin') {
    console.log('  收集动态库并改写 install_name…');
    const binaries = walk(prefix).filter((file) => !isSymlink(file) && binaryKind(file));
    const copied = new Set();
    for (const bin of binaries) {
      const deps = (spawnSync('otool', ['-L', bin], { encoding: 'utf8' }).stdout ?? '')
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(' ')[0])
        .filter((dep) => dep && !dep.startsWith('/usr/lib/') && !dep.startsWith('/System/'));
      for (const dep of deps) {
        const name = basename(dep);
        const target = join(libDir, name);
        if (!existsSync(dep)) {
          // 静默跳过会产出指向不存在库的包，必须喊出来
          console.warn(`    ⚠ ${bin.replace(`${prefix}/`, '')} 依赖的库在构建机上不存在：${dep}`);
          continue;
        }
        // 前缀内部已安装到 lib/ 的库（libpq.dylib 等）不能重复复制
        if (!copied.has(name) && !sameFile(dep, target)) {
          cpSync(dep, target);
          copied.add(name);
        }
        run('install_name_tool', ['-change', dep, `@rpath/${name}`, bin]);
      }
      const rpaths = (spawnSync('otool', ['-l', bin], { encoding: 'utf8' }).stdout ?? '');
      if (!rpaths.includes('@loader_path/../lib')) {
        run('install_name_tool', ['-add_rpath', '@loader_path/../lib', bin]);
      }
      // arm64 必须有签名（ad-hoc 即可），否则无法执行
      run('codesign', ['-f', '-s', '-', bin]);
    }
    console.log(`    已打包 ${copied.size} 个动态库`);

    // 重定位后自检：@rpath 指向的库必须都在 lib/ 里
    for (const bin of binaries) {
      const refs = (spawnSync('otool', ['-L', bin], { encoding: 'utf8' }).stdout ?? '')
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(' ')[0])
        .filter((dep) => dep.startsWith('@rpath/'));
      const broken = refs.filter((dep) => !existsSync(join(libDir, basename(dep))));
      if (broken.length > 0) {
        console.warn(`    ⚠ ${bin.replace(`${prefix}/`, '')} 仍缺库：${broken.join(', ')}`);
      }
    }
  } else if (os === 'linux') {
    console.log('  收集动态库并改写 rpath…');
    const copied = new Set();
    for (const bin of walk(prefix)) {
      if (isSymlink(bin) || !binaryKind(bin)) continue;
      const lddOut = spawnSync('ldd', [bin], { encoding: 'utf8' }).stdout ?? '';
      const notFound = lddOut
        .split('\n')
        .filter((line) => line.includes('not found'))
        .map((line) => line.trim().split(' ')[0]);
      if (notFound.length > 0) {
        console.warn(`    ⚠ ${bin.replace(`${prefix}/`, '')} 依赖的库在构建机上找不到：${notFound.join(', ')}`);
      }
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
        // 前缀内部已安装到 lib/ 的库（libpq.so.5 等）不能重复复制
        if (!copied.has(name) && existsSync(dep) && !sameFile(dep, target)) {
          cpSync(dep, target);
          copied.add(name);
        }
      }
      run('patchelf', ['--set-rpath', '$ORIGIN/../lib', bin]);
    }
    console.log(`    已打包 ${copied.size} 个动态库`);

    // 重定位后自检：把 lib/ 加入搜索路径再跑 ldd，仍找不到就是真缺
    for (const bin of walk(prefix).filter((file) => !isSymlink(file) && binaryKind(file))) {
      const out = spawnSync('ldd', [bin], {
        encoding: 'utf8',
        env: { ...process.env, LD_LIBRARY_PATH: libDir },
      }).stdout ?? '';
      const broken = out
        .split('\n')
        .filter((line) => line.includes('not found'))
        .map((line) => line.trim().split(' ')[0]);
      if (broken.length > 0) {
        console.warn(`    ⚠ ${bin.replace(`${prefix}/`, '')} 仍缺库：${broken.join(', ')}`);
      }
    }
  }
}

// 冒烟检查：产物能否在本机跑起来（只告警不中断——目标机器环境可能不同）
if (!dryRun) {
  const roles = { ...(manifest.bin ?? {}), ...(platform.bin ?? {}) };
  for (const [role, relative] of Object.entries(roles)) {
    const binPath = join(prefix, relative);
    if (!existsSync(binPath)) continue;
    let output = '';
    for (const flag of ['--version', '-v', '-V']) {
      const probe = spawnSync(binPath, [flag], { encoding: 'utf8', timeout: 15000 });
      output = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.trim();
      if (output) break;
    }
    if (output) {
      console.log(`    ✓ ${role}: ${output.split('\n')[0].slice(0, 80)}`);
    } else {
      console.warn(`    ⚠ ${role}（${relative}）没有输出任何版本信息，可能缺少运行时库`);
    }
  }
}

// ---------------------------------------------------------------- 5. 打包 + sha256

const artifactName = `${service}-${version}-${PLATFORM.os}-${ARCH}.${PLATFORM.archive}`;
const artifactPath = join(outDir, artifactName);
mkdirSync(outDir, { recursive: true });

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
target.artifacts = (target.artifacts ?? []).filter(
  (item) => !(item.os === PLATFORM.os && item.arch === ARCH),
);
// Linux 产物记录构建机的 glibc：Servon 端会在安装前比对，本机更低时直接拒绝
let minGlibc;
if (os === 'linux' && !dryRun) {
  const probe = spawnSync('getconf', ['GNU_LIBC_VERSION'], { encoding: 'utf8' });
  const value = (probe.stdout ?? '').trim().split(/\s+/).pop();
  if (probe.status === 0 && /^\d+(\.\d+)*$/.test(value ?? '')) minGlibc = value;
}

target.artifacts.push({
  os: PLATFORM.os,
  arch: ARCH,
  url: `${baseUrl.replace(/\/$/, '')}/${artifactName}`,
  sha256,
  skip_build: true,
  ...(minGlibc ? { min_glibc: minGlibc } : {}),
  // 平台模板的 bin 角色覆盖优先（与 Servon 端解析一致）
  bin: { ...(manifest.bin ?? {}), ...(platform.bin ?? {}) },
});
if (!dryRun) writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);

console.log(`  索引：${indexPath}`);
console.log('✓ 完成');
