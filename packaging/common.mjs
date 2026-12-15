/** plan.mjs / build.mjs 共用：参数解析、清单目录解析、正则与版本比较。 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 头文件首段 / 工具名 → Homebrew 公式名（很多库 keg-only 且带版本后缀）。 */
export const BREW_FORMULA = {
  // 默认用 openssl@3（LTS，EOL 2030-04）：所有服务、所有版本都兼容。
  // OpenSSL 4 只支持到 2027-11，且 PHP < 8.4 / Ruby 尚未适配；
  // 清单可用 `build.brew_formulas` 单独覆盖。
  openssl: ['openssl@3', 'openssl'],
  libxml: ['libxml2'],
  'libxml2-config': ['libxml2'],
  unicode: ['icu4c'],
  png: ['libpng'],
  'libpq-fe': ['libpq'],
  zip: ['libzip'],
  event2: ['libevent'],
  yaml: ['libyaml'],
  oniguruma: ['oniguruma'],
  curl: ['curl'],
  pcre2: ['pcre2'],
  'pcre2-config': ['pcre2'],
  'apr-1.0': ['apr'],
  'apr-1-config': ['apr'],
  'apu-1-config': ['apr-util'],
  'pkg-config': ['pkg-config'],
  nghttp2: ['nghttp2'],
};

/** macOS 系统自带、不需要 brew 的库（装了反而会盖掉系统版本）。 */
export const MACOS_SYSTEM_LIBS = new Set(['zlib', 'sqlite3']);

/** 解析 `--key value` / `--flag` 形式的参数。 */
export const parseArgs = (argv = process.argv.slice(2)) =>
  Object.fromEntries(
    argv.reduce((acc, item, index, all) => {
      if (!item.startsWith('--')) return acc;
      const next = all[index + 1];
      acc.push([item.slice(2), next === undefined || next.startsWith('--') ? true : next]);
      return acc;
    }, []),
  );

/**
 * 清单目录解析顺序：
 *   1. 参数 --manifests / 环境变量 SERVON_MANIFESTS
 *   2. packaging/manifests（清单快照）
 *   3. src-tauri/src/manifest/builtin（与应用同仓时）
 */
export const resolveManifestDir = (args) => {
  const candidates = [
    typeof args.manifests === 'string' ? args.manifests : null,
    process.env.SERVON_MANIFESTS,
    join(ROOT, 'packaging/manifests'),
    join(ROOT, 'src-tauri/src/manifest/builtin'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  console.error('找不到清单目录（可用 --manifests 或 SERVON_MANIFESTS 指定）');
  process.exit(1);
};

/**
 * 清单里的正则是 Rust 语法：命名分组 `(?P<name>…)`、行内修饰符 `(?m)` 等。
 * JS 不支持行内修饰符，需要转成 flags；命名分组改成 `(?<name>…)`。
 */
export const toJsRegex = (pattern, flags = '') => {
  let source = String(pattern);
  const extra = new Set(flags);
  const inline = source.match(/^\(\?([imsux]+)\)/);
  if (inline) {
    for (const flag of inline[1]) {
      if ('ims'.includes(flag)) extra.add(flag);
    }
    source = source.slice(inline[0].length);
  }
  return new RegExp(source.replace(/\(\?P</g, '(?<'), [...extra].join(''));
};

/** 版本号按段比较（倒序：新的在前）。 */
/** 版本比较：left < right（缺失段按 0 处理，与 Servon 端 version_less 一致）。 */
export const versionLess = (left, right) => {
  const parse = (value) =>
    String(value)
      .split(/[.\-+]/)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const l = a[i] ?? 0;
    const r = b[i] ?? 0;
    if (l !== r) return l < r;
  }
  return false;
};

/**
 * 解析某个库在指定版本下该用哪个 Homebrew 公式：
 * 先看 `build.brew_formula_rules`（按版本区间，自上而下第一条命中），再看固定的 `build.brew_formulas`。
 */
export const resolveBrewFormula = (lib, version, build) => {
  for (const rule of build?.brew_formula_rules ?? []) {
    if (rule.lib !== lib) continue;
    if (rule.min_version && versionLess(version, rule.min_version)) continue;
    if (rule.max_version && versionLess(rule.max_version, version)) continue;
    return rule.formula;
  }
  return build?.brew_formulas?.[lib] ?? null;
};

export const compareVersionsDesc = (a, b) => {
  const parse = (value) => String(value).split(/[.\-+]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i];
    const r = right[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (typeof l === 'number' && typeof r === 'number') {
      if (l !== r) return r - l;
    } else if (String(l) !== String(r)) {
      return String(r).localeCompare(String(l));
    }
  }
  return 0;
};
