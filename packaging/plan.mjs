#!/usr/bin/env node
/**
 * 生成构建矩阵：读取各清单的 `[latest]` 自动发现配置，解析官方来源的最新版本，
 * 挑出「需要源码构建」且尚未产出包的服务 × 版本，输出 GitHub Actions 矩阵。
 *
 * 用法：
 *   node plan.mjs                       # 输出 JSON 矩阵到 stdout（使用内置最低发行线默认值）
 *   node plan.mjs --min-versions "php=7.0,nginx=1.24" --per-line 1
 *   node plan.mjs --services redis,php  # 只规划指定服务
 *   node plan.mjs --index dist/index.json   # 已有产物索引（避免重复构建）
 */
import { appendFileSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  PLATFORM_KEYS,
  ROOT,
  VARIANT_RULE_HINT,
  artifactKey,
  compareVersions,
  compareVersionsDesc,
  expandVars,
  githubReleaseHaystack,
  hasUnresolvedPlaceholders,
  isSafeHttpUrl,
  isSafeVariant,
  parseArgs,
  platformVariantKey,
  resolveManifestDir,
  toJsRegex,
  validateBuildVariableRules,
} from './common.mjs';

const args = parseArgs();

const MANIFEST_DIR = resolveManifestDir(args);
const positiveIntArg = (raw, fallback, name) => {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw.trim())) {
    console.error(`  --${name} 必须是正整数（收到：${String(raw)}）`);
    process.exit(1);
  }
  return Number(raw.trim());
};
const NUMERIC_VERSION_RE = /^\d+(?:\.\d+)*$/;
const perLine = positiveIntArg(args['per-line'], 1, 'per-line');
// 各源码构建服务的默认最低构建发行线（单一下限，维护中 / EOL 仍由 eol_api 自动区分）：
// - 低于该发行线的版本不再构建；维护中版本随时变成 EOL 也无需调整本表；
// - 默认值覆盖两轮 lines=10 流水线（run 50359442031 / 50509042533）发现并构建的最低版本，
//   PHP 从 5.6 起（EOL cycle 补全 7.0–7.3 / 8.0）；
// - 可用 --min-versions 按 service=版本 逐个覆盖。
const DEFAULT_MIN_VERSIONS = {
  apache: '2.0',
  memcached: '1.2',
  nginx: '1.22',
  php: '5.6',
  postgresql: '10',
  redis: '7.0',
  ruby: '2.4',
};
// 默认两条分支都规划（维护中 + EOL）；--exclude-eol 只保留维护中版本（workflow include_eol=false）。
const excludeEol = Boolean(args['exclude-eol']);
// 清单只读取一次，后续服务过滤、规划与矩阵生成共用同一份解析结果
const manifests = new Map();
for (const file of readdirSync(MANIFEST_DIR).filter((name) => name.endsWith('.toml'))) {
  const manifest = parseToml(readFileSync(join(MANIFEST_DIR, file), 'utf8'));
  validateBuildVariableRules(manifest.build, `清单 ${file}`);
  for (const [platformKey, platform] of Object.entries(manifest.platforms ?? {})) {
    if (platform?.variant !== undefined && !isSafeVariant(platform.variant)) {
      console.error(
        `清单 ${file} 的平台 ${platformKey} variant 非法：${platform.variant}（${VARIANT_RULE_HINT}）`,
      );
      process.exit(1);
    }
  }
  manifests.set(manifest.id, manifest);
}
// 仅构建 macOS / Linux（Windows 官方预编译或清单未声明，不排构建 job）；平台键来自 common.mjs 单一来源
const SUPPORTED_PLATFORMS = new Set(
  PLATFORM_KEYS.filter((key) => key.startsWith('macos-') || key.startsWith('linux-')),
);
// 已实现的 [latest] 字段白名单：新增字段若未接入规划器直接失败，避免未来再次静默忽略
const IMPLEMENTED_LATEST_FIELDS = new Set([
  'kind',
  'url',
  'repo',
  'pattern',
  'json_key',
  'json_field',
  'json_items',
  'json_skip_flag',
  'json_sha256',
  'checksum_url',
  'vars_url',
  'vars_pattern',
  'github_repo',
  'github_pattern',
  'eol_api',
  'vars_template',
  'github_mode',
  'github_per_page',
  'verify_url',
  'verify_platforms',
]);

if (manifests.size === 0) {
  console.error(`清单目录没有任何 .toml 清单：${MANIFEST_DIR}`);
  process.exit(1);
}
if (args.services === true) {
  console.error('  --services 需要一个逗号分隔的服务列表');
  process.exit(1);
}
const only = typeof args.services === 'string'
  ? args.services.split(',').map((s) => s.trim()).filter(Boolean)
  : null;
if (only) {
  if (only.length === 0) {
    console.error('  --services 不能为空（也不允许只包含空白 / 逗号）');
    process.exit(1);
  }
  const unknown = only.filter((id) => !manifests.has(id));
  if (unknown.length > 0) {
    console.error(`  --services 包含未知服务：${unknown.join('、')}（可用：${[...manifests.keys()].sort().join(', ')}）`);
    process.exit(1);
  }
}
const indexPath = args.index ? resolve(args.index) : join(ROOT, 'packaging/dist/index.json');
if (args.index && !existsSync(indexPath)) {
  console.error(`  ⚠ --index 指定的文件不存在：${indexPath}（本轮不会跳过已构建版本）`);
}

// ---------------------------------------------------------------- 发现策略

const fetchText = async (url) => {
  const headers = { 'user-agent': 'servon-prebuilt' };
  // GitHub API 匿名限流 60 次/小时；CI 里给 GITHUB_TOKEN 可提到 5000 次
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith('https://api.github.com/')) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
  return response.text();
};

/** 与主仓库 discover 一致的轻量产物探活：2xx/3xx 存在；仅 404/410 视为不存在；
 *  其它 4xx（401/403/405/408/416/429/451 等 WAF / 限流 / 方法限制）与 5xx / 网络异常返回未知并保留候选。 */
const probeUrl = async (url) => {
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': 'servon-prebuilt', range: 'bytes=0-0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    try {
      await response.body?.cancel();
    } catch {
      // 忽略关闭响应体失败
    }
    if (response.status >= 200 && response.status < 400) return true;
    if (response.status === 404 || response.status === 410) return false;
    return null;
  } catch {
    return null;
  }
};

/** 有限并发执行异步任务（保持结果顺序），避免探活串行拖慢规划或无界并发压垮上游。 */
const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

// 逐平台探活总预算（与主仓库 MAX_PLATFORM_PROBES 对齐），耗尽后未探测平台保持不排除
const MAX_PLATFORM_PROBES = 120;

/** 目录页：按正则抓版本号（命名分组 `version`）。 */
const versionParts = (version) => {
  const parts = String(version).split('.');
  return { major: parts[0] ?? '', minor: parts[1] ?? '', patch: parts[2] ?? '' };
};

/** 发行线：与 Servon 端 line_of 一致（<=2 段取 major；其余取 major.minor） */
const releaseLine = (version) => {
  const parts = String(version).split('.');
  if (parts.length <= 2) return parts[0] ?? String(version);
  return `${parts[0] ?? ''}.${parts[1] ?? ''}`;
};

/** 解析 `service=最低发行线` 覆盖表（逗号/空白/换行分隔；版本按该服务实际发行线归一）。 */
const parseMinVersionOverrides = (raw, argName) => {
  const overrides = new Map();
  if (raw === undefined) return overrides;
  if (typeof raw !== 'string') {
    console.error(`  --${argName} 需要 service=版本,... 字符串`);
    process.exit(1);
  }
  for (const rawItem of raw.split(/[\s,]+/)) {
    const item = rawItem.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    const service = eq > 0 ? item.slice(0, eq).trim() : '';
    const version = eq > 0 ? item.slice(eq + 1).trim() : '';
    if (!service || !NUMERIC_VERSION_RE.test(version)) {
      console.error(`  --${argName} 项格式应为 service=版本（收到：${item}）`);
      process.exit(1);
    }
    if (!manifests.get(service)?.build?.steps?.length) {
      console.error(`  --${argName} 未知或非源码构建服务：${service}`);
      process.exit(1);
    }
    if (overrides.has(service)) {
      console.error(`  --${argName} 重复服务：${service}`);
      process.exit(1);
    }
    overrides.set(service, version);
  }
  return overrides;
};
const minVersionOverrides = parseMinVersionOverrides(args['min-versions'], 'min-versions');

/**
 * 把用户/默认的最低版本归一到该服务实际使用的发行线：
 * - 3 段版本（1.30.0）→ `major.minor`；
 * - 2 段且本服务存在 `major.minor` 发行线（PHP 5.6 / Nginx 1.30 / PostgreSQL 9.6）→ 保留 `major.minor`；
 * - 2 段但本服务发行线是 `major`（PostgreSQL 10.23 / 10）→ 取 `major`。
 */
const deriveFloorLine = (rawVersion, entries) => {
  const parts = String(rawVersion).split('.');
  if (parts.length === 1) return parts[0];
  const lines = new Set(entries.map((entry) => releaseLine(entry.version)));
  const minorLine = parts.length === 2 ? rawVersion : `${parts[0]}.${parts[1]}`;
  if (lines.has(minorLine)) return minorLine;
  if (parts.length === 2 && lines.has(parts[0])) return parts[0];
  return minorLine;
};

/**
 * 按最低发行线挑选：跳过低于 `minLine` 的发行线，
 * 每条发行线最多取前 `perLine` 个版本（entries 已按版本降序）。
 */
const selectEntriesByMinLine = (entries, minLine, perLine) => {
  const buckets = new Map();
  const orderedLines = [];
  for (const entry of entries) {
    const line = releaseLine(entry.version);
    if (compareVersions(line, minLine) < 0) continue;
    if (!buckets.has(line)) {
      buckets.set(line, []);
      orderedLines.push(line);
    }
    const bucket = buckets.get(line);
    if (bucket.length < perLine) bucket.push(entry);
  }
  return orderedLines.flatMap((line) => buckets.get(line));
};

/** 应用清单的 `vars_template`（`{version}` / `{major}` / `{minor}` / `{patch}`）。 */
const applyVarsTemplate = (spec, entry) => {
  for (const [name, template] of Object.entries(spec.vars_template ?? {})) {
    const { major, minor, patch } = versionParts(entry.version);
    entry.vars[name] = String(template)
      .replaceAll('{version}', entry.version)
      .replaceAll('{major}', major)
      .replaceAll('{minor}', minor)
      .replaceAll('{patch}', patch);
  }
};

/**
 * 从文本里按正则提取版本条目：命名分组 `version`（或 major/minor/patch 组合），
 * 其余命名分组写入 vars，`sha256` 作为校验和 —— 与 Servon 端 extract_from_text 一致。
 */
const extractEntries = (spec, text, pattern) => {
  const out = new Map();
  for (const match of String(text).matchAll(pattern)) {
    const groups = match.groups ?? {};
    const version =
      groups.version ?? [groups.major, groups.minor, groups.patch].filter(Boolean).join('.');
    if (!version || out.has(version)) continue;
    const entry = { version, vars: {}, sha256: groups.sha256 };
    for (const [key, value] of Object.entries(groups)) {
      if (['version', 'sha256', 'major', 'minor', 'patch'].includes(key)) continue;
      if (value) entry.vars[key] = value;
    }
    applyVarsTemplate(spec, entry);
    out.set(version, entry);
  }
  return [...out.values()];
};

const mergeEntries = (target, entries) => {
  for (const entry of entries) {
    if (!target.has(entry.version)) target.set(entry.version, entry);
  }
};

const discoverListing = async (spec) => {
  const html = await fetchText(spec.url);
  return extractEntries(spec, html, toJsRegex(spec.pattern, 'g'));
};

const takeGithubRelease = (found, spec, pattern, release, includeAssets) => {
  mergeEntries(
    found,
    extractEntries(
      spec,
      githubReleaseHaystack(release?.tag_name, release?.assets, includeAssets),
      pattern,
    ),
  );
};

/**
 * GitHub Releases / tags：按正则匹配 tag（兼容 `github_repo` 与 `repo`）。
 * 与应用侧 `manifest/discover.rs` 一致：显式 pattern 时同时匹配 release assets 名称
 * （tag + assets 按行拼接），Releases 最多 2 页（每页 100），
 * 无 Releases 结果时兜底 Tags 最多 8 页（800 个标签，覆盖到老发行线）。
 */
const discoverGithub = async (spec) => {
  const repo = spec.github_repo ?? spec.repo;
  const raw = spec.github_pattern ?? spec.pattern;
  const pattern = raw ? toJsRegex(raw, 'g') : /(?:^|v)(?<version>\d+(?:\.\d+)*)$/;
  const found = new Map();
  const take = (name) => mergeEntries(found, extractEntries(spec, String(name ?? ''), pattern));
  const takeRelease = (release) =>
    takeGithubRelease(found, spec, pattern, release, Boolean(raw));
  let releasesError = null;

  const releasesPerPage = Math.min(100, Math.max(1, Number(spec.github_per_page) || 100));
  for (let page = 1; page <= 2; page += 1) {
    let releases;
    try {
      releases = JSON.parse(
        await fetchText(
          `https://api.github.com/repos/${repo}/releases?per_page=${releasesPerPage}&page=${page}`,
        ),
      );
    } catch (error) {
      releasesError = error;
      break;
    }
    if (!Array.isArray(releases) || releases.length === 0) break;
    for (const release of releases) takeRelease(release);
  }
  if (releasesError) {
    console.error(`  ⚠ ${repo} releases 不可用（${releasesError.message}），尝试 tags`);
  }
  if (found.size === 0) {
    let tagsError = null;
    for (let page = 1; page <= 8; page += 1) {
      let tags;
      try {
        tags = JSON.parse(
          await fetchText(`https://api.github.com/repos/${repo}/tags?per_page=100&page=${page}`),
        );
      } catch (error) {
        tagsError = error;
        break;
      }
      if (!Array.isArray(tags) || tags.length === 0) break;
      for (const tag of tags) take(tag.name);
    }
    // Releases 与 Tags 均失败时必须向上报错，不能静默当作「该服务无新版本」
    if (found.size === 0 && (tagsError || releasesError)) {
      throw tagsError ?? releasesError;
    }
  }
  return [...found.values()];
};

// 简单内联自测（不联网）：验证 release assets 拼接匹配与去重口径
if (args['self-test']) {
  const spec = {};
  const pattern = toJsRegex('pkg-(?P<version>\\d+\\.\\d+\\.\\d+)', 'g');
  const release = {
    tag_name: 'pkg-1.0.0',
    assets: [
      { name: 'pkg-1.2.3.tar.gz' },
      { name: 'pkg-1.2.3.tar.xz' },
      { name: 'pkg-1.2.4.tar.gz' },
    ],
  };
  const found = new Map();
  takeGithubRelease(found, spec, pattern, release, true);
  const tagOnly = new Map();
  takeGithubRelease(tagOnly, spec, pattern, release, false);
  if (JSON.stringify([...found.keys()]) !== JSON.stringify(['1.0.0', '1.2.3', '1.2.4'])) {
    throw new Error(`plan self-test 失败（assets 匹配/去重）：${[...found.keys()].join(',')}`);
  }
  if (JSON.stringify([...tagOnly.keys()]) !== JSON.stringify(['1.0.0'])) {
    throw new Error(`plan self-test 失败（无 pattern 仅匹配 tag）：${[...tagOnly.keys()].join(',')}`);
  }
  if (
    platformVariantKey('linux-x86_64', '') !== 'linux-x86_64' ||
    platformVariantKey('linux-x86_64', 'nts') !== 'linux-x86_64-nts'
  ) {
    throw new Error('plan self-test 失败（variant 平台键）');
  }
  console.log('plan self-test 通过');
  process.exit(0);
}

/** 点路径取值（支持数组下标，如 `source.0.filename`）。 */
const jsonPath = (value, path) =>
  String(path)
    .split('.')
    .reduce((acc, key) => (acc == null ? acc : acc[/^\d+$/.test(key) ? Number(key) : key]), value);

/**
 * 解析 JSON 里的单个版本条目（如 php.net 单版本响应的根对象，或主索引里的每个版本值）：
 * - `json_skip_flag` 为 true 的归档条目跳过（如 php.net `museum`）；
 * - `json_items` 遍历条目内的记录数组（如 `source`），逐记录读取 `json_field` / `json_sha256`。
 */
const extractJsonItem = (spec, item, pattern) => {
  if (!spec.json_field) return [];
  if (spec.json_skip_flag && jsonPath(item, spec.json_skip_flag) === true) return [];
  let records = [item];
  if (spec.json_items) {
    const nested = jsonPath(item, spec.json_items);
    records = Array.isArray(nested)
      ? nested
      : nested && typeof nested === 'object'
        ? Object.values(nested)
        : [];
  }
  const out = [];
  for (const record of records) {
    const raw = jsonPath(record, spec.json_field);
    if (typeof raw !== 'string') continue;
    const sha = spec.json_sha256 ? jsonPath(record, spec.json_sha256) : undefined;
    for (const entry of extractEntries(spec, raw, pattern)) {
      if (sha && !entry.sha256) entry.sha256 = sha;
      out.push(entry);
    }
  }
  return out;
};

/**
 * JSON 接口发现：优先按清单的 `json_field` / `json_sha256`（与 Servon 端一致），
 * `json_items` 遍历条目内记录数组（如 php.net source），`json_skip_flag` 跳过指定布尔字段
 * 为 true 的归档条目（如 php.net museum）；
 * 没声明时兜底为「收集所有字符串按正则抓版本」。
 */
const extractJsonEntries = (spec, data) => {
  const found = new Map();
  const pattern = toJsRegex(spec.pattern, 'g');

  if (spec.json_field) {
    const target = spec.json_key ? jsonPath(data, spec.json_key) : data;
    const items = Array.isArray(target)
      ? target
      : target && typeof target === 'object'
        ? Object.values(target)
        : [];
    for (const item of items) mergeEntries(found, extractJsonItem(spec, item, pattern));
    return [...found.values()];
  }

  const strings = [];
  const walk = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(data);
  for (const text of strings) mergeEntries(found, extractEntries(spec, text, pattern));
  return [...found.values()];
};

const discoverJson = async (spec) =>
  extractJsonEntries(spec, JSON.parse(await fetchText(spec.url)));

/** 补齐缺少 sha256 的候选（例如 GitHub 合并进来的 PHP 旧补丁版本）。 */
const fillChecksums = async (spec, entries) => {
  const template = spec.checksum_url;
  if (!template || spec.kind !== 'json') return;
  const pattern = toJsRegex(spec.pattern, 'g');
  for (const entry of entries) {
    if (entry.sha256) continue;
    const url = expandVars(template, { ...(entry.vars ?? {}), version: entry.version });
    try {
      const data = JSON.parse(await fetchText(url));
      // 与 Rust enrich_checksums 一致：先按单版本根对象解析，再回落主索引遍历
      const found = [
        ...extractJsonItem(spec, data, pattern),
        ...extractJsonEntries(spec, data),
      ].find((item) => item.version === entry.version && item.sha256);
      if (!found) throw new Error('校验和响应中没有该版本的匹配文件');
      entry.sha256 = found.sha256;
    } catch (error) {
      throw new Error(`${entry.version} 源码校验和获取失败（${url}）：${error.message}`);
    }
  }
};

/**
 * 按 `latest.vars_url` + `vars_pattern` 给条目补充版本变量（如 PHP Windows NTS 预编译包的 `vs`），
 * 不覆盖条目已有 vars；与 Servon 端 `manifest/discover.rs::enrich_vars` 语义一致。
 */
const enrichVars = async (spec, entries) => {
  if (!spec.vars_url || !spec.vars_pattern) return;
  try {
    const text = await fetchText(spec.vars_url);
    // 与 Rust extract_var_map 一致：只取正则命名分组，不套用 vars_template / strip_prefix
    const found = extractEntries({}, text, toJsRegex(spec.vars_pattern, 'g'));
    const byVersion = new Map();
    for (const item of found) {
      const vars = byVersion.get(item.version) ?? {};
      for (const [key, value] of Object.entries(item.vars ?? {})) {
        if (!(key in vars)) vars[key] = value;
      }
      byVersion.set(item.version, vars);
    }
    for (const entry of entries) {
      const extra = byVersion.get(entry.version);
      if (!extra) continue;
      entry.vars = { ...extra, ...(entry.vars ?? {}) };
    }
  } catch (error) {
    console.error(`  ⚠ 附加变量来源失败（${spec.vars_url}）：${error.message}`);
  }
};

const discoverVersions = async (spec) => {
  const merged = new Map();
  const errors = [];
  let primaryOk = false;
  if (spec.kind === 'listing' && spec.url && spec.pattern) {
    try {
      mergeEntries(merged, await discoverListing(spec));
      primaryOk = true;
    } catch (error) {
      errors.push(`listing 失败：${error.message}`);
      console.error(`  ⚠ listing 失败：${error.message}`);
    }
  } else if (spec.kind === 'json' && spec.url && spec.pattern) {
    try {
      mergeEntries(merged, await discoverJson(spec));
      primaryOk = true;
    } catch (error) {
      errors.push(`json 失败：${error.message}`);
      console.error(`  ⚠ json 失败：${error.message}`);
    }
  }
  if (spec.github_repo || spec.repo) {
    // github_mode：fallback（默认，主解析失败或为空时才用）| merge（与主解析合并）
    const useGithub = spec.github_mode === 'merge' || !primaryOk || merged.size === 0;
    if (useGithub) {
      try {
        mergeEntries(merged, await discoverGithub(spec));
      } catch (error) {
        errors.push(`github 失败：${error.message}`);
        console.error(`  ⚠ github 失败：${error.message}`);
      }
    }
  }
  return { entries: [...merged.values()], errors };
};

/** endoflife.date 生命周期数据缓存：product slug -> cycles */
const ENDOFLIFE_API_BASE = 'https://endoflife.date/api/';
const EOL_TRUE_DATE = '1970-01-01';
const eolCache = new Map();
const loadEolCycles = async (slug) => {
  if (eolCache.has(slug)) return eolCache.get(slug);
  let cycles = [];
  try {
    const data = JSON.parse(await fetchText(`${ENDOFLIFE_API_BASE}${slug}.json`));
    if (Array.isArray(data)) {
      cycles = data
        .filter((item) => item && typeof item.cycle === 'string')
        .map((item) => ({
          cycle: item.cycle,
          eol:
            typeof item.eol === 'string'
              ? item.eol
              : item.eol === true
                ? EOL_TRUE_DATE
                : null,
          latest: typeof item.latest === 'string' && item.latest ? item.latest : null,
        }));
    }
  } catch (error) {
    console.error(`  ⚠ 生命周期数据 ${slug} 不可用（${error.message}），本次 EOL 无法判定，全部按维护中处理`);
  }
  eolCache.set(slug, cycles);
  return cycles;
};

const matchesCycle = (version, cycle) =>
  version === cycle || version.startsWith(`${cycle}.`);

/** 判定是否 EOL（与应用侧 select_versions 口径一致：全局最新始终视为维护中） */
const isEolVersion = (version, newest, cycles, today) => {
  if (version === newest) return false;
  if (!cycles.length) return false;
  const matched = cycles
    .filter((item) => matchesCycle(version, item.cycle))
    .sort((a, b) => b.cycle.length - a.cycle.length)[0];
  if (!matched) {
    // 未匹配到周期：比最新周期还新 → 新发行线尚未收录（维护中）；否则视为 EOL
    // （与 Rust `discover::classify` 一致）
    const newestCycle = cycles
      .map((item) => item.cycle)
      .sort((a, b) => compareVersions(b, a))[0];
    return Boolean(newestCycle && compareVersions(version, newestCycle) <= 0);
  }
  return Boolean(matched.eol && matched.eol < today);
};

// ---------------------------------------------------------------- 规划

// `--force-build nginx,php`（或 `all`）：忽略这些服务在已发布索引里的记录，强制重编。
// 用于「产物已发布但有问题」的情况——否则它们会被索引跳过，永远修不好。
const forceBuild = new Set(
  String(args['force-build'] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);
const forceAll = forceBuild.has('all');
if (forceBuild.size > 0) {
  console.log(`  强制重建：${forceAll ? '全部服务' : [...forceBuild].join(', ')}`);
}

const built = new Set();
if (existsSync(indexPath) && !forceAll) {
  try {
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    for (const [service, versions] of Object.entries(index.services ?? {})) {
      if (forceBuild.has(service)) continue;
      for (const entry of versions) {
        for (const artifact of entry.artifacts ?? []) {
          built.add(`${service}@${entry.version}@${artifactKey(artifact)}`);
        }
      }
    }
  } catch {
    console.error('  ⚠ 已有索引解析失败，忽略');
  }
}

const matrix = [];
const planEntries = [];
const summary = [];
const floorSummary = [];
const discoveryFailures = new Map();

let plannedServices = 0;
let discoveredServices = 0;
const today = new Date().toISOString().slice(0, 10);
for (const manifest of manifests.values()) {
  const id = manifest.id;
  if (only && !only.includes(id)) continue;
  // 只有「需要源码构建」的服务才需要预编译包
  if (!manifest.build?.steps?.length) continue;
  if (!manifest.latest) {
    console.error(`  ⚠ ${id} 没有 [latest] 自动发现配置，跳过`);
    continue;
  }
  plannedServices += 1;
  const unsupportedLatest = Object.keys(manifest.latest).filter(
    (field) => !IMPLEMENTED_LATEST_FIELDS.has(field),
  );
  if (unsupportedLatest.length > 0) {
    console.error(
      `${id} 的 [latest] 使用了 plan.mjs 尚未支持的字段：${unsupportedLatest.join('、')}；请先实现或移除后再规划，避免静默忽略导致版本提取错误`,
    );
    process.exit(1);
  }

  const defaultFloor = DEFAULT_MIN_VERSIONS[id];
  if (!defaultFloor) {
    throw new Error(`${id} 未配置最低发行线（DEFAULT_MIN_VERSIONS），请补充默认范围`);
  }
  const cycles = manifest.latest.eol_api
    ? await loadEolCycles(manifest.latest.eol_api)
    : [];
  const { entries: discovered, errors: discoveryErrors } = await discoverVersions(manifest.latest);
  if (discovered.length === 0) {
    if (discoveryErrors.length > 0) {
      discoveryFailures.set(id, discoveryErrors);
      console.error(`  ✗ ${id} 版本发现失败：${discoveryErrors.join('；')}`);
    } else {
      console.error(`  ⚠ ${id} 未发现任何版本`);
    }
    continue;
  }
  const merged = new Map(discovered.map((entry) => [entry.version, entry]));
  // 与 Servon 端 discover 一致：生命周期数据里每个周期的最新版本也是候选，
  // 避免主索引/GitHub Releases 只覆盖当前分支时漏掉已归档分支（如 PHP 7.0–7.3 / 8.0）
  for (const cycle of cycles) {
    if (
      !cycle.latest ||
      !NUMERIC_VERSION_RE.test(cycle.latest) ||
      merged.has(cycle.latest)
    ) {
      continue;
    }
    const entry = { version: cycle.latest, vars: {} };
    applyVarsTemplate(manifest.latest, entry);
    merged.set(entry.version, entry);
  }
  await enrichVars(manifest.latest, [...merged.values()]);
  const entries = [...merged.values()].sort((a, b) =>
    compareVersionsDesc(a.version, b.version),
  );
  // 已在内置清单中的版本沿用版本级 vars / sha256 / exclude（如 mysql 5.7 的旧包命名与排除平台），
  // 避免发现模板（统一 macos=15）覆盖版本特定变量
  for (const entry of entries) {
    const builtin = (manifest.versions ?? []).find((item) => item.version === entry.version);
    if (!builtin) continue;
    entry.vars = { ...(entry.vars ?? {}), ...(builtin.vars ?? {}) };
    if (builtin.sha256) entry.sha256 = builtin.sha256;
    entry.exclude = [...new Set([...(entry.exclude ?? []), ...(builtin.exclude ?? [])])];
  }
  const minLine = deriveFloorLine(minVersionOverrides.get(id) ?? defaultFloor, entries);
  // verify_url：探测源码 / 二进制包是否存在（取排序后的最新 30 个条目，必须在按发行线选择之前执行，
  // 这样某条线最新补丁 404 时还能回退到上一补丁，与主仓库发现口径一致）
  if (manifest.latest.verify_url) {
    const preferredSources = (manifest.sources ?? []).filter((source) => source.region !== 'cn');
    const base = (preferredSources[0] ?? manifest.sources?.[0])?.base ?? '';
    const head = entries.slice(0, 30);
    const tail = entries.slice(30);
    const probes = await mapLimit(head, 8, async (entry) => {
      const url = expandVars(manifest.latest.verify_url, {
        ...(entry.vars ?? {}),
        version: entry.version,
        source: base,
      });
      if (!url || !isSafeHttpUrl(url) || hasUnresolvedPlaceholders(url)) {
        return { entry, url: null, exists: null };
      }
      return { entry, url, exists: await probeUrl(url) };
    });
    const kept = [];
    for (const { entry, url, exists } of probes) {
      if (exists === false) {
        console.error(`  ⚠ ${id} ${entry.version} 产物不可用，跳过：${url}`);
        continue;
      }
      kept.push(entry);
    }
    entries.splice(0, entries.length, ...kept, ...tail);
  }
  let candidates = selectEntriesByMinLine(entries, minLine, perLine);
  // 探活丢弃了 404/410 的最新条目后，最新版本以剩余条目为准（影响 EOL 判定基准）
  const newest = entries[0]?.version ?? '';
  // verify_platforms：逐平台探活，上游停止发布的平台写入 exclude
  if (manifest.latest.verify_platforms && manifest.sources?.length) {
    const preferredSources = manifest.sources.filter((source) => source.region !== 'cn');
    const base = (preferredSources[0] ?? manifest.sources[0])?.base ?? '';
    let probeBudget = MAX_PLATFORM_PROBES;
    for (const entry of candidates) {
      if (probeBudget <= 0) break;
      const vars = { ...(entry.vars ?? {}), version: entry.version, source: base };
      const urlToKeys = new Map();
      for (const [key, template] of Object.entries(manifest.platforms ?? {})) {
        if (!SUPPORTED_PLATFORMS.has(key)) continue;
        if ((entry.exclude ?? []).includes(key)) continue;
        const url = expandVars(template.url ?? '', vars);
        if (!url || !isSafeHttpUrl(url) || hasUnresolvedPlaceholders(url)) continue;
        const keys = urlToKeys.get(url) ?? [];
        keys.push(key);
        urlToKeys.set(url, keys);
      }
      const urls = [...urlToKeys.keys()].slice(0, probeBudget);
      probeBudget -= urls.length;
      const results = await mapLimit(urls, 8, async (url) => ({ url, exists: await probeUrl(url) }));
      for (const { url, exists } of results) {
        if (exists !== false) continue;
        for (const key of urlToKeys.get(url) ?? []) {
          entry.exclude = [...new Set([...(entry.exclude ?? []), key])];
          console.error(`  ⚠ ${id} ${entry.version} 平台产物不可用，排除 ${key}`);
        }
      }
    }
  }
  const maintainedEntries = [];
  const eolEntries = [];
  for (const entry of candidates) {
    if (isEolVersion(entry.version, newest, cycles, today)) {
      if (!excludeEol) eolEntries.push(entry);
    } else {
      maintainedEntries.push(entry);
    }
  }
  const selectedEntries = [...maintainedEntries, ...eolEntries];
  discoveredServices += 1;
  floorSummary.push(`${id}: >=${minLine}`);
  if (selectedEntries.length === 0) {
    console.error(`  ⚠ ${id} 发现 ${entries.length} 个版本但均低于最低发行线（>=${minLine}）`);
    summary.push(`${id}: 无满足最低发行线的版本`);
    continue;
  }
  await fillChecksums(manifest.latest, selectedEntries);
  const requiresVersionSha = Object.values(manifest.platforms ?? {}).some((template) =>
    `${template.sha256 ?? ''}${template.checksum_url ?? ''}`.includes('{version_sha}'),
  );
  if (requiresVersionSha) {
    const missing = selectedEntries.find((entry) => !entry.sha256);
    if (missing) {
      throw new Error(`${id} ${missing.version} 缺少源码校验和（清单平台模板引用 {version_sha}）`);
    }
  }
  const summaryPart = (label, list) =>
    list.length ? `${label} ${list.map((entry) => entry.version).join(', ')}` : '';
  summary.push(
    `${id}: ${[summaryPart('维护', maintainedEntries), summaryPart('EOL', eolEntries)]
      .filter(Boolean)
      .join('；')}`,
  );

  const buildable = Object.entries(manifest.platforms ?? {})
    .filter(([key, tpl]) => SUPPORTED_PLATFORMS.has(key) && !tpl.skip_build)
    .map(([key]) => key);
  const addTrack = (list, track) => {
    for (const entry of list) {
      // 已有全部「需要构建的平台」产物的版本跳过；已排除平台（verify_platforms / 清单 exclude）不参与判断
      const entryBuildable = buildable.filter((key) => !(entry.exclude ?? []).includes(key));
      const already =
        entryBuildable.length > 0 &&
        entryBuildable.every((key) => built.has(`${id}@${entry.version}@${key}`));
      if (already) continue;
      matrix.push({ service: id, version: entry.version, track });
      // 交给 build.mjs 的完整条目：模板变量与源码校验和（发现时抓到的）
      planEntries.push({
        service: id,
        version: entry.version,
        vars: entry.vars,
        sha256: entry.sha256,
        exclude: entry.exclude ?? [],
      });
    }
  };
  addTrack(maintainedEntries, 'maintained');
  addTrack(eolEntries, 'eol');
}

// 没有任何可规划的源码构建服务时不能静默成功（配置错误 / 清单缺失 / --services 选错服务）
if (plannedServices === 0) {
  console.error('没有可规划的源码构建服务（请检查 --services、清单 build.steps 与 [latest] 配置；空规划不是成功）');
  process.exit(1);
}
// 部分服务发现失败不能静默当作「无新版本」：记录失败服务，显式 --services / --force-build
// 涉及失败服务时直接失败，其余情况在日志中明确告警（全部失败时下方也会失败退出）。
if (discoveryFailures.size > 0) {
  const failedIds = [...discoveryFailures.keys()];
  const details = failedIds.map((id) => `${id}: ${discoveryFailures.get(id).join('；')}`).join('、');
  console.error(`版本发现失败的服务：${details}`);
  const explicitFailed = only ? failedIds.filter((id) => only.includes(id)) : [];
  const forcedFailed = failedIds.filter((id) => forceAll || forceBuild.has(id));
  const mustFail = [...new Set([...explicitFailed, ...forcedFailed])];
  if (mustFail.length > 0) {
    console.error(`显式指定的服务版本发现失败，不能按 0 个版本静默成功：${mustFail.join('、')}`);
    process.exit(1);
  }
}
// 所有待规划服务都发现失败时不能当「没有新版本」成功结束，否则上游/限流故障会被静默吞掉
if (plannedServices > 0 && discoveredServices === 0) {
  console.error('所有服务均未发现任何版本（上游不可用 / 限流 / 解析失败？）');
  process.exit(1);
}
console.error(`最低发行线（可被 --min-versions 覆盖）：\n  ${floorSummary.join('\n  ')}`);
console.error(`规划结果：\n  ${summary.join('\n  ')}`);
console.error(`待构建：${matrix.length} 个（服务 × 版本）`);

// GitHub Actions 矩阵
// runner 标签：维护中默认最新镜像；EOL 分支 Linux 默认 ubuntu-22.04（glibc 2.35 基线，可用 EOL_LINUX_*_RUNNER / workflow 输入覆盖）
const MACOS_ARM64_RUNNER = process.env.MACOS_ARM64_RUNNER || 'macos-26';
// macos-13 已下线；Intel 标签现在是 macos-15-intel / macos-26-intel
const MACOS_X64_RUNNER = process.env.MACOS_X64_RUNNER || 'macos-26-intel';
const LINUX_X64_RUNNER = process.env.LINUX_X64_RUNNER || 'ubuntu-latest';
// GitHub 没有 ubuntu-latest-arm：ARM 必须显式指定，默认可用 LINUX_ARM_RUNNER 覆盖
const LINUX_ARM_RUNNER = process.env.LINUX_ARM_RUNNER || 'ubuntu-26.04-arm';

// EOL 分支使用较旧系统：更老的 glibc / GCC / Xcode 降低旧源码编译失败率
const EOL_MACOS_ARM64_RUNNER = process.env.EOL_MACOS_ARM64_RUNNER || 'macos-15';
const EOL_MACOS_X64_RUNNER = process.env.EOL_MACOS_X64_RUNNER || 'macos-15-intel';
const EOL_LINUX_X64_RUNNER = process.env.EOL_LINUX_X64_RUNNER || 'ubuntu-22.04';
const EOL_LINUX_ARM_RUNNER = process.env.EOL_LINUX_ARM_RUNNER || 'ubuntu-22.04-arm';

const targetsFor = (macX64, macArm64, linuxX64, linuxArm) => {
  const runners = {
    'macos-x64': macX64,
    'macos-arm64': macArm64,
    'linux-x64': linuxX64,
    'linux-arm64': linuxArm,
  };
  return PLATFORM_KEYS.filter((key) => SUPPORTED_PLATFORMS.has(key)).map((key) => {
    const [osName, archName] = key.split('-');
    const arch = archName === 'x86_64' ? 'x64' : 'arm64';
    return {
      os: runners[`${osName}-${arch}`],
      target_os: osName === 'macos' ? 'darwin' : 'linux',
      arch,
      key,
    };
  });
};
const TARGETS_BY_TRACK = {
  maintained: targetsFor(MACOS_X64_RUNNER, MACOS_ARM64_RUNNER, LINUX_X64_RUNNER, LINUX_ARM_RUNNER),
  eol: targetsFor(EOL_MACOS_X64_RUNNER, EOL_MACOS_ARM64_RUNNER, EOL_LINUX_X64_RUNNER, EOL_LINUX_ARM_RUNNER),
};

const jobs = [];
for (const item of matrix) {
  const manifest = manifests.get(item.service);
  const planned = planEntries.find(
    (entry) => entry.service === item.service && entry.version === item.version,
  );
  const excludedPlatforms = new Set(planned?.exclude ?? []);
  for (const target of TARGETS_BY_TRACK[item.track]) {
    const platform = manifest.platforms?.[target.key];
    // 清单没有该平台（如 apache/memcached/ruby 无 Windows）→ 不排任务
    if (!platform) continue;
    // 上游平台产物被 verify_platforms 判定不存在 → 不排任务
    if (excludedPlatforms.has(target.key)) continue;
    // 官方已提供预编译产物（skip_build）→ 无需构建
    if (platform.skip_build) continue;
    // 该平台（含变体）已有产物 → 只补缺失的平台，不整版重编
    const variant = platform.variant ?? '';
    if (built.has(`${item.service}@${item.version}@${platformVariantKey(target.key, variant)}`)) continue;
    jobs.push({
      os: target.os,
      target_os: target.target_os,
      arch: target.arch,
      service: item.service,
      version: item.version,
      track: item.track,
      variant,
    });
  }
}

// 供 build.mjs 读取的完整规划（含 vars / sha256 / exclude）
const planOut = typeof args['plan-out'] === 'string' ? resolve(args['plan-out']) : join(ROOT, 'packaging/plan.json');
mkdirSync(dirname(planOut), { recursive: true });
writeFileSync(planOut, `${JSON.stringify(planEntries, null, 2)}\n`);
console.error(`规划文件：${planOut}`);

// 维护中与 EOL 分成两条独立矩阵分支
const groupJobs = (list) => {
  const macos = list.filter((job) => job.target_os === 'darwin');
  return {
    macos_arm64: { include: macos.filter((job) => job.arch === 'arm64') },
    macos_x64: { include: macos.filter((job) => job.arch === 'x64') },
    other: { include: list.filter((job) => job.target_os !== 'darwin') },
    targets: [...new Set(list.map((job) => `${job.service}@${job.version}`))].sort().join(','),
  };
};
const maintained = groupJobs(jobs.filter((job) => job.track === 'maintained'));
const eol = groupJobs(jobs.filter((job) => job.track === 'eol'));

// GitHub Actions 单个 matrix 最多 256 个任务；force 全量构建前给出明确提示而不是等到 workflow 报错
for (const [trackLabel, group] of [['维护中', maintained], ['EOL', eol]]) {
  for (const [matrixName, matrixGroup] of Object.entries({
    macos_arm64: group.macos_arm64,
    macos_x64: group.macos_x64,
    other: group.other,
  })) {
    if (matrixGroup.include.length > 256) {
      console.error(
        `${trackLabel} ${matrixName} 矩阵包含 ${matrixGroup.include.length} 个任务，超过 GitHub Actions 单矩阵 256 上限；请用 services / min_versions 缩小构建范围`,
      );
      process.exit(1);
    }
  }
}

const result = {
  macos_arm64: maintained.macos_arm64,
  macos_x64: maintained.macos_x64,
  other: maintained.other,
  targets: maintained.targets,
  eol_macos_arm64: eol.macos_arm64,
  eol_macos_x64: eol.macos_x64,
  eol_other: eol.other,
  targets_eol: eol.targets,
  empty: jobs.length === 0,
};
process.stdout.write(JSON.stringify(result));

// 在 GitHub Actions 里直接写 job outputs，省得 workflow 再解析 stdout
if (process.env.GITHUB_OUTPUT) {
  const lines = [
    `matrix_macos_arm64=${JSON.stringify(result.macos_arm64)}`,
    `matrix_macos_x64=${JSON.stringify(result.macos_x64)}`,
    `matrix_other=${JSON.stringify(result.other)}`,
    `matrix_eol_macos_arm64=${JSON.stringify(result.eol_macos_arm64)}`,
    `matrix_eol_macos_x64=${JSON.stringify(result.eol_macos_x64)}`,
    `matrix_eol_other=${JSON.stringify(result.eol_other)}`,
    `targets=${result.targets}`,
    `targets_eol=${result.targets_eol}`,
    `empty=${result.empty}`,
  ];
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}
