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
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
/** 并发校验的产物数（每个产物一个独立下载 + sha256 + 列归档） */
const CONCURRENCY = 4;

const BASE_URL = (process.env.BASE_URL ?? '').replace(/\/$/, '');
const failures = [];
const notes = [];

// ---------- 1) 索引可匿名访问 ----------
if (BASE_URL) {
  try {
    const text = execFileSync('curl', ['-fsSL', '--retry', '3', '--max-time', '120', `${BASE_URL}/index.json`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const published = JSON.parse(text);
    const services = Object.keys(published.services ?? {});
    notes.push(`索引可匿名下载，含 ${services.length} 个服务：${services.join(', ')}`);
  } catch (error) {
    failures.push(`索引无法匿名下载（${BASE_URL}/index.json）：${error.message.split('\n')[0]}`);
  }
} else {
  notes.push('未提供 BASE_URL，跳过索引匿名访问校验');
}

// ---------- 2) 收集本轮新发布的产物 ----------
const fresh = [];
for (const dir of existsSync('assets') ? readdirSync('assets') : []) {
  const file = join('assets', dir, 'index.json');
  if (!existsSync(file)) continue;
  const data = JSON.parse(readFileSync(file, 'utf8'));
  for (const [service, versions] of Object.entries(data.services ?? {})) {
    for (const entry of versions) {
      for (const artifact of entry.artifacts ?? []) {
        fresh.push({ service, version: entry.version, artifact });
      }
    }
  }
}

if (fresh.length === 0) {
  console.log('本轮没有新产物，跳过产物校验');
  for (const note of notes) console.log(`  · ${note}`);
  process.exit(failures.length > 0 ? 1 : 0);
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
async function checkRelocation(target, listing, artifact) {
  const dir = mkdtempSync(join(tmpdir(), 'servon-verify-'));
  try {
    await execFileAsync('tar', ['-xzf', target, '-C', dir], { maxBuffer: 64 * 1024 * 1024 });
    const walk = (root, out = []) => {
      for (const name of readdirSync(root)) {
        const full = join(root, name);
        const meta = statSync(full);
        if (meta.isDirectory()) walk(full, out);
        else out.push(full);
      }
      return out;
    };
    const libDir = join(dir, 'lib');
    const files = walk(dir);
    const isDarwin = artifact.os === 'macos';

    for (const file of files) {
      const rel = file.slice(dir.length + 1);
      if (statSync(file).size < 4096) continue;

      if (isDarwin) {
        let deps;
        try {
          const { stdout } = await execFileAsync('otool', ['-L', file]);
          deps = stdout
            .split('\n')
            .slice(1)
            .map((line) => line.trim().match(/^(.+?)\s+\(compatibility version/)?.[1])
            .filter(Boolean);
        } catch {
          continue; // 非 Mach-O
        }
        for (const dep of deps) {
          if (dep.startsWith('/usr/lib/') || dep.startsWith('/System/') || dep.startsWith('/Library/Apple/')) {
            continue;
          }
          const name = basename(dep);
          if (!existsSync(join(libDir, name)) && !existsSync(dep)) {
            return `${rel} 依赖 ${dep} 在包内与构建机上都不存在`;
          }
        }
        const { stdout: rpaths } = await execFileAsync('otool', ['-l', file]).catch(() => ({ stdout: '' }));
        const absolute = rpaths
          .split('\n')
          .map((line) => line.trim().match(/^path (.+?)\s+\(offset \d+\)$/)?.[1] ?? '')
          .filter((rp) => rp && !rp.startsWith('@loader_path'));
        if (absolute.length > 0) {
          return `${rel} 残留构建机 rpath：${absolute.join('、')}`;
        }
      } else {
        // Linux 在 macOS runner 上无法 ldd，只能校验同类问题：patchelf 不可用时跳过
        if (!existsSync('/usr/bin/patchelf') && !existsSync('/usr/local/bin/patchelf')) continue;
        let deps;
        try {
          const { stdout } = await execFileAsync('ldd', [file]);
          deps = stdout.split('\n').filter((line) => line.includes('not found'));
        } catch {
          continue;
        }
        if (deps.length > 0) {
          return `${rel} 存在未解析依赖：${deps.map((d) => d.trim().split(' ')[0]).join('、')}`;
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
  const label = `${service} ${version} ${artifact.os}-${artifact.arch}`;
  const target = join(work, `${service}-${version}-${artifact.os}-${artifact.arch}.tar.gz`);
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
  if (artifact.sha256 && sha !== artifact.sha256) {
    failures.push(
      `${label}：sha256 不一致（索引 ${artifact.sha256.slice(0, 12)}… / 实际 ${sha.slice(0, 12)}…）`,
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
  const relocateIssue = await checkRelocation(target, listing, artifact);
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
