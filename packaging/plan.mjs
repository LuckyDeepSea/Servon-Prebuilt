#!/usr/bin/env node
/**
 * 生成构建矩阵：读取各清单的 `[latest]` 自动发现配置，解析官方来源的最新版本，
 * 挑出「需要源码构建」且尚未产出包的服务 × 版本，输出 GitHub Actions 矩阵。
 *
 * 用法：
 *   node plan.mjs                       # 输出 JSON 矩阵到 stdout
 *   node plan.mjs --limit 2             # 每个服务最多构建最近 2 个版本
 *   node plan.mjs --services redis,php  # 只规划指定服务
 *   node plan.mjs --index dist/index.json   # 已有产物索引（避免重复构建）
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { ROOT, compareVersionsDesc, parseArgs, resolveManifestDir, toJsRegex } from './common.mjs';

const args = parseArgs();

const MANIFEST_DIR = resolveManifestDir(args);
const limit = Number(args.limit ?? 2);
const only = typeof args.services === 'string' ? args.services.split(',').map((s) => s.trim()) : null;
const indexPath = args.index ? resolve(args.index) : join(ROOT, 'packaging/dist/index.json');

// ---------------------------------------------------------------- 发现策略

const fetchText = async (url) => {
  const headers = { 'user-agent': 'servon-prebuilt' };
  // GitHub API 匿名限流 60 次/小时；CI 里给 GITHUB_TOKEN 可提到 5000 次
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith('https://api.github.com/')) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
  return response.text();
};

/** 目录页：按正则抓版本号（命名分组 `version`）。 */
const discoverListing = async (spec) => {
  const html = await fetchText(spec.url);
  const pattern = toJsRegex(spec.pattern, 'g');
  const found = new Set();
  for (const match of html.matchAll(pattern)) {
    const version = match.groups?.version ?? match[1];
    if (version) found.add(version);
  }
  return [...found];
};

/** GitHub Releases：按正则匹配 tag（兼容 `github_repo` 与 `repo` 两种写法）。 */
const discoverGithub = async (spec) => {
  const repo = spec.github_repo ?? spec.repo;
  const raw = spec.github_pattern ?? spec.pattern;
  const pattern = raw ? toJsRegex(raw) : null;
  const pick = (name) => (pattern ? pattern.exec(String(name))?.groups?.version : String(name).replace(/^v/, ''));
  const found = new Set();

  // 先看 Releases；不少项目（如 memcached）只有 tag，没有 release
  try {
    const releases = JSON.parse(
      await fetchText(`https://api.github.com/repos/${repo}/releases?per_page=30`),
    );
    for (const release of releases) {
      const version = pick(release.tag_name ?? '');
      if (version) found.add(version);
    }
  } catch (error) {
    console.error(`  ⚠ ${repo} releases 不可用（${error.message}），改用 tags`);
  }
  if (found.size === 0) {
    const tags = JSON.parse(await fetchText(`https://api.github.com/repos/${repo}/tags?per_page=100`));
    for (const tag of tags) {
      const version = pick(tag.name ?? '');
      if (version) found.add(version);
    }
  }
  return [...found];
};

/** JSON 接口：收集所有字符串值后按正则抓版本（php.net 这类结构各不相同，统一处理最稳）。 */
const discoverJson = async (spec) => {
  const data = JSON.parse(await fetchText(spec.url));
  const strings = [];
  const walk = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(data);
  const pattern = toJsRegex(spec.pattern, 'g');
  const found = new Set();
  for (const text of strings) {
    for (const match of text.matchAll(pattern)) {
      const version = match.groups?.version ?? match[1];
      if (version) found.add(version);
    }
  }
  return [...found];
};

const discoverVersions = async (spec) => {
  const strategies = [];
  if (spec.kind === 'listing' && spec.url && spec.pattern) strategies.push(['listing', () => discoverListing(spec)]);
  if (spec.kind === 'json' && spec.url && spec.pattern) strategies.push(['json', () => discoverJson(spec)]);
  if (spec.github_repo || spec.repo) strategies.push(['github', () => discoverGithub(spec)]);

  const merged = new Set();
  for (const [name, strategy] of strategies) {
    try {
      for (const version of await strategy()) merged.add(version);
    } catch (error) {
      console.error(`  ⚠ ${name} 失败：${error.message}`);
    }
  }
  return [...merged];
};

// ---------------------------------------------------------------- 规划

const built = new Set();
if (existsSync(indexPath)) {
  try {
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    for (const [service, versions] of Object.entries(index.services ?? {})) {
      for (const entry of versions) {
        for (const artifact of entry.artifacts ?? []) {
          built.add(`${service}@${entry.version}@${artifact.os}-${artifact.arch}`);
        }
      }
    }
  } catch {
    console.error('  ⚠ 已有索引解析失败，忽略');
  }
}

const matrix = [];
const summary = [];

for (const file of (await import('node:fs')).readdirSync(MANIFEST_DIR)) {
  if (!file.endsWith('.toml')) continue;
  const manifest = parseToml(readFileSync(join(MANIFEST_DIR, file), 'utf8'));
  const id = manifest.id;
  if (only && !only.includes(id)) continue;
  // 只有「需要源码构建」的服务才需要预编译包
  if (!manifest.build?.steps?.length) continue;
  if (!manifest.latest) {
    console.error(`  ⚠ ${id} 没有 [latest] 自动发现配置，跳过`);
    continue;
  }

  const versions = (await discoverVersions(manifest.latest)).sort(compareVersionsDesc).slice(0, limit);
  if (versions.length === 0) {
    console.error(`  ⚠ ${id} 未发现任何版本`);
    continue;
  }
  summary.push(`${id}: ${versions.join(', ')}`);

  for (const version of versions) {
    // 已有全部「需要构建的平台」产物的版本跳过
    const buildable = Object.entries(manifest.platforms ?? {})
      .filter(([, tpl]) => !tpl.skip_build)
      .map(([key]) => key);
    const already = buildable.length > 0 && buildable.every((key) => built.has(`${id}@${version}@${key}`));
    if (already) continue;
    matrix.push({ service: id, version });
  }
}

console.error(`规划结果：\n  ${summary.join('\n  ')}`);
console.error(`待构建：${matrix.length} 个（服务 × 版本）`);

// GitHub Actions 矩阵
// runner 标签：Linux 固定 22.04（glibc 2.35 基线，兼容旧发行版），其余用最新镜像
// macOS arm64 runner 可用性因账号/区域而异：MACOS_ARM64=true 时才排任务
const MACOS_ARM64 = /^(1|true|yes|on)$/i.test(process.env.MACOS_ARM64 ?? '');
const MACOS_ARM64_RUNNER = process.env.MACOS_ARM64_RUNNER || 'macos-15';
const LINUX_X64_RUNNER = process.env.LINUX_X64_RUNNER || 'ubuntu-latest';

const TARGETS = [
  { os: 'macos-13', target_os: 'darwin', arch: 'x64', key: 'macos-x86_64' },
  // 账号拿不到 arm64 macOS runner 时留空，直接跳过（Servon 会回落到源码构建）
  ...(MACOS_ARM64
    ? [{ os: MACOS_ARM64_RUNNER, target_os: 'darwin', arch: 'arm64', key: 'macos-aarch64' }]
    : []),
  { os: LINUX_X64_RUNNER, target_os: 'linux', arch: 'x64', key: 'linux-x86_64' },
  { os: 'ubuntu-24.04-arm', target_os: 'linux', arch: 'arm64', key: 'linux-aarch64' },
  { os: 'windows-latest', target_os: 'win32', arch: 'x64', key: 'windows-x86_64' },
];

const jobs = [];
for (const item of matrix) {
  const manifest = parseToml(readFileSync(join(MANIFEST_DIR, `${item.service}.toml`), 'utf8'));
  for (const target of TARGETS) {
    const platform = manifest.platforms?.[target.key];
    // 清单没有该平台（如 apache/memcached/ruby 无 Windows）→ 不排任务
    if (!platform) continue;
    // 官方已提供预编译产物（skip_build）→ 无需构建
    if (platform.skip_build) continue;
    jobs.push({
      os: target.os,
      target_os: target.target_os,
      arch: target.arch,
      service: item.service,
      version: item.version,
    });
  }
}

process.stdout.write(JSON.stringify({ include: jobs }));
