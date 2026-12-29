#!/usr/bin/env node
/**
 * 发布后端到端校验：确认 Servon 真的能装上刚发布的产物。
 *
 * 1) 索引可**匿名**下载（仓库是私有的话，Servon 拉不到——这里会暴露出来）
 * 2) 每个新产物的 URL 可达，且 sha256 与索引一致（防上传损坏 / 覆盖错位）
 * 3) 归档里确实包含清单声明的每个 bin 角色（防角色路径错导致「装完找不到可执行文件」）
 *
 * 用法：node verify.mjs            （在 publish job 里、index.json 与 assets/ 就位后运行）
 *      BASE_URL=... node verify.mjs （校验索引可匿名访问）
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  BUILD_PREFIX_RE,
  ELF_MACHINES,
  MACHO_CPU_TYPES,
  PHP_PHAR_SCRIPTS,
  PHP_RUNTIME_PREFIX,
  artifactFileName,
  artifactIdentity,
  artifactKey,
  compareVersionRequirement,
  isCoreSystemLib,
  isMacosSystemLib,
  isSha256Hex,
  parseMachO,
  tokenHasHostBuildPath,
  validateArchiveEntries,
  validateTarLinks,
  validateIndexData,
  verifyIndexSignature,
} from './common.mjs';

const execFileAsync = promisify(execFile);

/** 某个外部工具是否可用（用 `--version` 探测，不依赖硬编码路径）。 */
const hasTool = (name) => {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
/** 并发校验的产物数（每个产物一个独立下载 + sha256 + 列归档） */
const CONCURRENCY = 4;

const BASE_URL = (process.env.BASE_URL ?? '').replace(/\/$/, '');
const failures = [];
const notes = [];
/** `${service}\0${version}\0${os}\0${arch}\0${variant}` → 已发布索引里的 artifact */
const publishedArtifacts = new Map();
const artifactLookupKey = (service, version, artifact) =>
  `${service}\0${version}\0${artifactIdentity(artifact)}`;
/** `${service}\0${version}` → 已发布索引里的版本级元数据（vars / sha256 / exclude） */
const publishedEntries = new Map();

// ---------- 1) 索引可匿名访问 ----------
if (BASE_URL) {
  let text = null;
  try {
    text = execFileSync('curl', ['-fsSL', '--retry', '3', '--max-time', '120', `${BASE_URL}/index.json`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    failures.push(`索引无法匿名下载（${BASE_URL}/index.json）：${String(error.message).split('\n')[0]}`);
  }
  let published = null;
  if (text !== null) {
    try {
      published = JSON.parse(text);
      validateIndexData(published, `${BASE_URL}/index.json`);
    } catch (error) {
      failures.push(`已发布索引结构非法（${BASE_URL}/index.json）：${String(error.message).split('\n')[0]}`);
      published = null;
    }
  }
  if (published !== null) {
    // 索引必须带有效 Ed25519 签名（应用默认源会校验 `<url>.sig`）；下载失败与验签失败分开报
    let sigText = null;
    try {
      sigText = execFileSync('curl', ['-fsSL', '--retry', '3', '--max-time', '120', `${BASE_URL}/index.json.sig`], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
      });
    } catch (error) {
      failures.push(`索引签名无法匿名下载（${BASE_URL}/index.json.sig）：${String(error.message).split('\n')[0]}`);
    }
    if (sigText !== null && !verifyIndexSignature(Buffer.from(text), sigText)) {
      failures.push('已发布索引的 Ed25519 签名校验失败');
    }
    const services = Object.keys(published.services);
    for (const [service, versions] of Object.entries(published.services)) {
      for (const entry of versions) {
        publishedEntries.set(`${service}\0${entry.version}`, entry);
        for (const artifact of entry.artifacts ?? []) {
          publishedArtifacts.set(
            artifactLookupKey(service, entry.version, artifact),
            artifact,
          );
        }
      }
    }
    notes.push(`索引可匿名下载，含 ${services.length} 个服务：${services.join(', ')}`);
  }
} else {
  notes.push('未提供 BASE_URL，跳过索引匿名访问校验');
}

// ---------- 2) 收集本轮新发布的产物 ----------
const fresh = [];
/** `${service}\0${version}` → 本轮产物索引里的版本级元数据（vars / sha256 / exclude），按 key 收集全部 asset */
const freshEntries = new Map();
for (const dir of existsSync('assets') ? readdirSync('assets') : []) {
  const file = join('assets', dir, 'index.json');
  if (!existsSync(file)) continue;
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
    validateIndexData(data, file);
  } catch (error) {
    failures.push(`本轮产物索引校验失败（${file}）：${error.message}`);
    continue;
  }
  for (const [service, versions] of Object.entries(data.services)) {
    for (const entry of versions) {
      const key = `${service}\0${entry.version}`;
      const list = freshEntries.get(key) ?? [];
      list.push({
        service,
        version: entry.version,
        vars: entry.vars ?? {},
        sha256: entry.sha256,
        exclude: entry.exclude ?? [],
        file,
      });
      freshEntries.set(key, list);
      for (const artifact of entry.artifacts ?? []) {
        fresh.push({ service, version: entry.version, artifact });
      }
    }
  }
}

// 已发布索引必须逐个包含本轮产物，且 URL / sha256 一致（防止上传了新产物但索引仍是旧的 / 漏合并）
if (BASE_URL) {
  for (const item of fresh) {
    const { service, version, artifact } = item;
    const key = artifactLookupKey(service, version, artifact);
    const label = artifactKey(artifact);
    const published = publishedArtifacts.get(key);
    if (!published) {
      failures.push(`已发布索引缺少本轮产物：${service} ${version} ${label}`);
    } else if (
      published.url !== artifact.url ||
      (published.sha256 ?? null) !== (artifact.sha256 ?? null)
    ) {
      failures.push(
        `已发布索引与本轮产物不一致：${service} ${version} ${label}`,
      );
    }
  }
}

// 本地发布产物（publish job 刚生成并上传的索引）同样必须结构合法且签名正确
const localEntries = new Map();
if (!existsSync('index.json')) {
  failures.push('缺少本地 index.json（发布前未合并索引）');
} else {
  const localBytes = readFileSync('index.json');
  try {
    const localIndex = JSON.parse(localBytes.toString('utf8'));
    validateIndexData(localIndex, 'index.json');
    for (const [service, versions] of Object.entries(localIndex.services ?? {})) {
      for (const entry of versions) {
        localEntries.set(`${service}\0${entry.version}`, entry);
      }
    }
  } catch (error) {
    failures.push(`本地 index.json 校验失败：${error.message}`);
  }
  const sigFile = 'index.json.sig';
  if (!existsSync(sigFile)) {
    failures.push('本地 index.json 缺少签名文件 index.json.sig');
  } else if (!verifyIndexSignature(localBytes, readFileSync(sigFile, 'utf8'))) {
    failures.push('本地 index.json 的 Ed25519 签名校验失败');
  }
}

// 版本级元数据（vars / sha256 / exclude）也必须被合并进发布索引，避免 S-88-11 新增字段静默丢失
const entryMetaFingerprint = (entry) =>
  JSON.stringify({
    sha256: entry.sha256 ?? null,
    vars: Object.fromEntries(
      Object.entries(entry.vars ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ),
    exclude: [...new Set(entry.exclude ?? [])].sort(),
  });
const checkFreshEntryMeta = (label, map) => {
  for (const [key, entries] of freshEntries) {
    const first = entries[0];
    const target = map.get(key);
    if (!target) {
      failures.push(`${label}缺少本轮版本条目：${first.service} ${first.version}`);
      continue;
    }
    if (entries.some((entry) => entryMetaFingerprint(entry) !== entryMetaFingerprint(first))) {
      failures.push(`本轮各产物索引的版本级元数据不一致：${first.service} ${first.version}`);
    }
    for (const freshEntry of entries) {
      if (
        freshEntry.sha256 !== undefined &&
        (target.sha256 ?? null) !== (freshEntry.sha256 ?? null)
      ) {
        failures.push(`${label}丢失版本级 sha256：${freshEntry.service} ${freshEntry.version}`);
      }
      for (const [name, value] of Object.entries(freshEntry.vars ?? {})) {
        if ((target.vars ?? {})[name] !== value) {
          failures.push(`${label}丢失版本级 vars.${name}：${freshEntry.service} ${freshEntry.version}`);
        }
      }
      for (const platformKey of freshEntry.exclude ?? []) {
        if (!(target.exclude ?? []).includes(platformKey)) {
          failures.push(
            `${label}丢失版本级 exclude.${platformKey}：${freshEntry.service} ${freshEntry.version}`,
          );
        }
      }
    }
    // exclude 以本轮为准替换历史值：发布索引不能残留本轮未声明的旧排除键（平台恢复后应重新可见）
    const declaredExcludes = new Set(first.exclude ?? []);
    for (const platformKey of target.exclude ?? []) {
      if (!declaredExcludes.has(platformKey)) {
        failures.push(
          `${label}残留本轮未声明的旧 exclude.${platformKey}：${first.service} ${first.version}`,
        );
      }
    }
  }
};
if (BASE_URL && publishedEntries.size > 0) checkFreshEntryMeta('已发布索引', publishedEntries);
if (localEntries.size > 0) checkFreshEntryMeta('本地 index.json', localEntries);

if (fresh.length === 0) {
  // publish job 只在有 tar.gz 时才会调用 verify；assets 下没有任何 index.json 说明产物与索引不一致
  failures.push('assets 下没有任何产物索引（没有可校验的新产物；请检查构建/合并步骤）');
  for (const note of notes) console.log(`  · ${note}`);
  process.exit(1);
}

// ---------- 3) 逐个下载校验（并发） ----------
const work = mkdtempSync(join(tmpdir(), 'verify-'));
let checked = 0;

/**
 * 检查归档内的二进制的依赖是否自足：
 * - Linux：`ldd` 全部解析成功（包内 lib/ + 系统核心库）；且 patchelf 的 rpath 不含构建机绝对路径。
 * - macOS：`otool -L` 的依赖都能在包内 lib/ 或 /usr/lib、/System 找到；LC_RPATH 只允许 @loader_path。
 *
 * 不做「执行二进制」式的冒烟（runner 与目标机 ABI 可能不同），只做静态依赖检查。
 */
async function checkRelocation(target, artifact, service) {
  const dir = mkdtempSync(join(tmpdir(), 'servon-verify-'));
  try {
    // 解压前先校验归档条目路径与链接目标，拒绝绝对路径 / `..` / 反斜杠 / 越界链接（防归档路径穿越）
    const { stdout: tarEntries } = await execFileAsync('tar', ['-tzf', target], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const { stdout: tarVerbose } = await execFileAsync('tar', ['-tvzf', target], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const entries = tarEntries.split('\n').filter((line) => line.trim());
    validateArchiveEntries(entries, `归档 ${basename(target)}`);
    validateTarLinks(
      entries,
      tarVerbose.split('\n').filter((line) => line.trim()),
      `归档 ${basename(target)}`,
    );
    await execFileAsync('tar', ['-xzf', target, '-C', dir, '--no-same-owner'], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const walk = (root, out = []) => {
      for (const name of readdirSync(root)) {
        const full = join(root, name);
        const meta = lstatSync(full);
        if (meta.isSymbolicLink()) {
          out.push({ file: full, symlink: true });
        } else if (meta.isDirectory()) {
          walk(full, out);
        } else {
          out.push({ file: full, symlink: false });
        }
      }
      return out;
    };
    const files = walk(dir);
    if (service === 'php') {
      const configPath = join(dir, 'bin/php-config');
      if (!existsSync(configPath)) return 'PHP 产物缺少 bin/php-config';
      const configText = readFileSync(configPath, 'utf8');
      if (!configText.includes(`prefix="${PHP_RUNTIME_PREFIX}"`)) {
        return 'bin/php-config 前缀未改为按脚本位置推导（预编译包无法重定位）';
      }
      if (BUILD_PREFIX_RE.test(configText)) {
        return 'bin/php-config 残留构建机前缀路径';
      }
      const configOptionLine = configText
        .split('\n')
        .filter((line) => /^(?:ldflags|configure_options)=/.test(line))
        .join('\n');
      const configTokens = configOptionLine.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      if (configTokens.some(tokenHasHostBuildPath)) {
        return 'bin/php-config 的 ldflags / configure_options 残留构建机路径';
      }
      const phpizePath = join(dir, 'bin/phpize');
      if (existsSync(phpizePath)) {
        const phpizeText = readFileSync(phpizePath, 'utf8');
        if (!phpizeText.includes(`prefix="${PHP_RUNTIME_PREFIX}"`)) {
          return 'bin/phpize 前缀未改为按脚本位置推导（预编译包无法重定位）';
        }
        if (BUILD_PREFIX_RE.test(phpizeText)) {
          return 'bin/phpize 残留构建机前缀路径';
        }
      }
      for (const name of PHP_PHAR_SCRIPTS) {
        const pharPath = join(dir, 'bin', name);
        if (!existsSync(pharPath) || lstatSync(pharPath).isSymbolicLink()) continue;
        const firstLine = readFileSync(pharPath).subarray(0, 256).toString('utf8').split(/\r?\n/, 1)[0];
        if (firstLine !== '#!/usr/bin/env php') {
          return `bin/${name} shebang 未重定位为 #!/usr/bin/env php`;
        }
      }
      if (
        !existsSync(join(dir, 'lib/php/extensions')) &&
        !existsSync(join(dir, 'lib64/php/extensions'))
      ) {
        return 'PHP 产物缺少本地扩展目录 lib/php/extensions';
      }
    }
    if (service === 'ruby') {
      const rbconfigs = files.filter(
        ({ file, symlink }) => !symlink && basename(file) === 'rbconfig.rb',
      );
      if (rbconfigs.length === 0) return 'Ruby 产物缺少 rbconfig.rb';
      for (const { file } of rbconfigs) {
        let text = '';
        try {
          text = readFileSync(file, 'utf8');
        } catch {
          return `Ruby rbconfig 无法读取：${file.slice(dir.length + 1)}`;
        }
        // load-relative 构建的 rbconfig 以 TOPDIR（相对 rbconfig 所在目录）推导 prefix；
        // rbconfig 内保留字面 prefix 属正常生成内容，不能按“残留构建路径”误报。
        // 关键判据是 LIBRUBY_RELATIVE = yes（TOPDIR/prefix 两行是所有 ruby rbconfig 的固定格式，无法区分）。
        if (
          !/CONFIG\["LIBRUBY_RELATIVE"\]\s*=\s*"yes"/.test(text) ||
          !/TOPDIR\s*=\s*File\.dirname\(__FILE__\)/.test(text) ||
          !/CONFIG\["prefix"\]\s*=\s*\(TOPDIR\s*\|\|/.test(text)
        ) {
          return 'Ruby rbconfig.rb 未启用 load-relative（缺少 CONFIG["LIBRUBY_RELATIVE"]="yes" 或 TOPDIR prefix 推导）';
        }
      }
      const binDir = join(dir, 'bin');
      for (const { file, symlink } of files) {
        if (symlink || !file.startsWith(`${binDir}${sep}`)) continue;
        let text;
        try {
          const meta = statSync(file);
          if (!meta.isFile() || meta.size > 2 * 1024 * 1024) continue;
          text = readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
        if (!firstLine.startsWith('#!')) continue;
        const relPath = file.slice(dir.length + 1);
        if (BUILD_PREFIX_RE.test(firstLine)) {
          return `Ruby bin 脚本 shebang 残留构建机前缀：${relPath}`;
        }
        if (/ruby/i.test(firstLine) && firstLine.trim() !== '#!/usr/bin/env ruby') {
          return `Ruby bin 脚本 shebang 未重定位为 #!/usr/bin/env ruby：${relPath}`;
        }
      }
    }
    const isDarwin = artifact.os === 'macos';
    if (!isDarwin && !hasTool('readelf')) {
      return `校验环境缺少 readelf，无法检查 ELF 依赖（应在 publish action 中安装 binutils）`;
    }
    const resolveInside = (base, rel) => {
      const resolved = resolve(base, rel);
      if (resolved !== dir && !resolved.startsWith(`${dir}${sep}`)) {
        return null;
      }
      return resolved;
    };

    for (const { file, symlink } of files) {
      const rel = file.slice(dir.length + 1);
      if (symlink) {
        // 归档里只允许符号链接指向包内且目标存在，悬空 / 绝对路径 / 相对越界都不行
        const targetPath = readlinkSync(file);
        if (targetPath.startsWith('/')) return `${rel} 符号链接指向绝对路径：${targetPath}`;
        const resolved = resolve(dirname(file), targetPath);
        if (!resolved.startsWith(`${dir}${sep}`)) {
          return `${rel} 符号链接越出解压根目录：${targetPath}`;
        }
        if (!existsSync(resolved)) return `${rel} 符号链接悬空：${targetPath}`;
        continue;
      }

      if (isDarwin) {
        // 纯 JS 解析 Mach-O：publish 跑在 ubuntu 上没有 otool，调 otool 只会被
        // catch 吞成「非 Mach-O」，整段 macOS 依赖/LC_RPATH 检查形同不存在。
        const header = readFileSync(file).subarray(0, 4);
        const fileDir = dirname(file);
        const macho = parseMachO(readFileSync(file));
        if (!macho) {
          // 已知 Mach-O magic 却解析失败：不能当作「非 Mach-O」跳过
          if (header.length === 4) {
            const be = header.readUInt32BE(0);
            const le = header.readUInt32LE(0);
            const machoMagic = [0xfeedface, 0xfeedfacf, 0xcafebabe, 0xcafebabf];
            if (machoMagic.includes(be) || machoMagic.includes(le)) {
              return `${rel} Mach-O 解析失败（头部损坏或截断）`;
            }
          }
          continue; // 非 Mach-O（脚本 / 数据文件）
        }
        const expectedCpu = MACHO_CPU_TYPES[artifact.arch];
        const actualCpus =
          macho.cputypes ?? (macho.cputype !== undefined ? [macho.cputype] : []);
        if (
          expectedCpu !== undefined &&
          (actualCpus.length === 0 || actualCpus.some((cpu) => cpu !== expectedCpu))
        ) {
          return `${rel} Mach-O 架构不匹配：cputype=${actualCpus
            .map((cpu) => `0x${cpu.toString(16)}`)
            .join(',')}，期望 ${artifact.arch}（0x${expectedCpu.toString(16)}）`;
        }
        const rpathDirs = [];
        if (macho.minos && artifact.min_macos && compareVersionRequirement(macho.minos, artifact.min_macos) > 0) {
          return `${rel} 最低 macOS 版本 ${macho.minos} 高于索引声明 ${artifact.min_macos}`;
        }
        for (const rp of macho.rpaths) {
          if (!(rp === '@loader_path' || rp.startsWith('@loader_path/'))) {
            return `${rel} 残留构建机 rpath：${rp}`;
          }
          const suffix = rp === '@loader_path' ? '' : rp.slice('@loader_path/'.length);
          const resolved = resolveInside(fileDir, suffix);
          if (!resolved) return `${rel} rpath 越出包根：${rp}`;
          if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
            return `${rel} LC_RPATH 指向不存在的目录：${rp}`;
          }
          rpathDirs.push(resolved);
        }
        const locateLib = (name) =>
          rpathDirs.find((candidate) => existsSync(join(candidate, name)));
        for (const dep of macho.deps) {
          if (isMacosSystemLib(dep)) continue;
          if (dep.startsWith('@rpath/')) {
            const name = basename(dep);
            if (!locateLib(name)) {
              return `${rel} 依赖 ${dep} 在 rpath 解析范围内不存在`;
            }
            continue;
          }
          if (dep.startsWith('@loader_path/') || dep.startsWith('@executable_path/')) {
            const isExecutablePath = dep.startsWith('@executable_path/');
            const prefix = isExecutablePath ? '@executable_path/' : '@loader_path/';
            // `@executable_path` 相对主可执行文件所在目录（包内统一按 bin/ 解析），
            // 不能按当前被检文件的目录解析（lib/ 下的 dylib 会被误判存在）。
            const base = isExecutablePath ? join(dir, 'bin') : fileDir;
            const resolved = resolveInside(base, dep.slice(prefix.length));
            if (!resolved || !existsSync(resolved)) {
              return `${rel} 依赖 ${dep} 解析失败`;
            }
            continue;
          }
          return `${rel} 残留构建机绝对依赖：${dep}`;
        }
      } else {
        // Linux：用 readelf 做架构无关的静态检查（ldd 对异架构 ELF 会失败，
        // 且会借用 runner 宿主机系统库掩盖漏打包，不能作为判定依据）。
        // 只对 ELF magic 的文件调用 readelf；ELF 上 readelf 失败必须报错，
        // 不能 catch 后当作「非 ELF」跳过整段依赖 / rpath 检查
        let header;
        try {
          header = readFileSync(file).subarray(0, 20);
        } catch (error) {
          return `${rel} 无法读取：${String(error.message).split('\n')[0]}`;
        }
        if (header.length < 4 || header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
          continue; // 非 ELF（文档 / 脚本等）
        }
        if (header.length < 20) return `${rel} ELF 头部截断，无法核对架构`;
        if (header[5] !== 1 && header[5] !== 2) {
          return `${rel} ELF 数据编码非法：${header[5]}`;
        }
        const eMachine =
          header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
        const expectedMachine = ELF_MACHINES[artifact.arch];
        if (expectedMachine !== undefined && eMachine !== expectedMachine) {
          return `${rel} ELF 架构不匹配：e_machine=${eMachine}，期望 ${artifact.arch}（${expectedMachine}）`;
        }
        let dynamic;
        try {
          dynamic = (await execFileAsync('readelf', ['-d', file], { maxBuffer: 16 * 1024 * 1024 })).stdout;
        } catch (error) {
          return `${rel} 无法用 readelf 读取动态段：${String(error.message).split('\n')[0]}`;
        }
        const needed = [...dynamic.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map((m) => m[1]);
        // RPATH / RUNPATH 只允许 $ORIGIN 前缀，且按对象实际目录解析后必须仍在包内且存在
        const fileDir = dirname(file);
        const rpathDirs = [];
        for (const line of dynamic.split('\n')) {
          const match = line.match(/\((?:RPATH|RUNPATH)\).*\[(.+)\]/);
          if (!match) continue;
          const entries = match[1].split(':').filter(Boolean);
          // 只允许严格 `$ORIGIN` 或 `$ORIGIN/<相对路径>`；`$ORIGINevil` 等前缀伪装也要拒绝
          const absolute = entries.filter(
            (entry) => entry !== '$ORIGIN' && !entry.startsWith('$ORIGIN/'),
          );
          if (absolute.length > 0) {
            return `${rel} 残留构建机 rpath：${absolute.join('、')}`;
          }
          for (const entry of entries) {
            const suffix = entry === '$ORIGIN' ? '' : entry.slice('$ORIGIN/'.length);
            const resolved = resolveInside(fileDir, suffix);
            if (!resolved) return `${rel} rpath 越出包根：${entry}`;
            if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
              return `${rel} RPATH 指向不存在的目录：${entry}`;
            }
            rpathDirs.push(resolved);
          }
        }
        for (const lib of needed) {
          if (isCoreSystemLib(lib)) continue;
          if (!rpathDirs.some((dir) => existsSync(join(dir, lib)))) {
            return `${rel} 依赖 ${lib} 不在自身 RPATH/RUNPATH 解析范围或包内缺失`;
          }
        }
      }
    }
    return null;
  } catch (error) {
    return `重定位检查失败：${String(error.message).split('\n')[0]}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 校验单个产物；失败信息追加到共享的 failures */
const checkOne = async ({ service, version, artifact }) => {
  const label = `${service} ${version} ${artifactKey(artifact)}`;
  const target = join(
    work,
    artifactFileName({
      service,
      version,
      os: artifact.os,
      arch: artifact.arch,
      archive: 'tar.gz',
      variant: artifact.variant,
    }),
  );
  try {
    await execFileAsync(
      'curl',
      ['-fsSL', '--retry', '3', '--max-time', '900', '-o', target, artifact.url],
      { maxBuffer: 8 * 1024 * 1024 },
    );
  } catch (error) {
    failures.push(`${label}：下载失败（${artifact.url}）${String(error.message).split('\n')[0]}`);
    return;
  }

  const sha = createHash('sha256').update(readFileSync(target)).digest('hex');
  if (!isSha256Hex(artifact.sha256)) {
    failures.push(`${label}：索引缺少合法的 64 位 sha256`);
    return;
  }
  if (sha.toLowerCase() !== artifact.sha256.trim().toLowerCase()) {
    failures.push(
      `${label}：sha256 不一致（索引 ${artifact.sha256.trim().slice(0, 12)}… / 实际 ${sha.slice(0, 12)}…）`,
    );
    return;
  }

  // 归档内是否包含声明的 bin 角色
  let listing;
  try {
    const { stdout } = await execFileAsync('tar', ['-tzf', target], {
      maxBuffer: 64 * 1024 * 1024,
    });
    listing = stdout
      .split('\n')
      .map((line) => line.trim().replace(/^\.\//, ''))
      .filter(Boolean);
  } catch (error) {
    failures.push(`${label}：归档无法读取（${String(error.message).split('\n')[0]}）`);
    return;
  }
  const missingRoles = Object.entries(artifact.bin ?? {})
    .filter(([, relative]) => !listing.includes(relative.replace(/^\.\//, '')))
    .map(([role, relative]) => `${role}=${relative}`);
  if (missingRoles.length > 0) {
    failures.push(`${label}：归档缺少 bin 角色 ${missingRoles.join('、')}`);
    return;
  }

  // 重定位是否真的成功：只看「能解压 + bin 存在」发现不了 rpath 写错或漏打包。
  // 这里检查归档内每个 ELF / Mach-O 的依赖是否都能在包内 lib/ 或系统库里找到。
  const relocateIssue = await checkRelocation(target, artifact, service);
  if (relocateIssue) {
    failures.push(`${label}：${relocateIssue}`);
    return;
  }

  checked += 1;
  console.log(
    `  ✓ ${label}（${(statSync(target).size / 1048576).toFixed(1)} MB，sha256 一致，bin 角色齐全，依赖自足）`,
  );
};

// 分批并发：既省时间，又不至于同时开太多连接
for (let index = 0; index < fresh.length; index += CONCURRENCY) {
  await Promise.all(fresh.slice(index, index + CONCURRENCY).map(checkOne));
}
rmSync(work, { recursive: true, force: true });

for (const note of notes) console.log(`  · ${note}`);
console.log(`校验通过 ${checked}/${fresh.length} 个产物`);
if (failures.length > 0) {
  console.error('\n校验失败：');
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
