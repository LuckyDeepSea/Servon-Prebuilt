/** plan.mjs / build.mjs 共用：参数解析、清单目录解析、正则与版本比较。 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录（`packaging/` 的上一级）。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 平台键白名单（与主仓 `manifest/model.rs::is_platform_key` 一致；索引 exclude / tools 等共用）。 */
export const PLATFORM_KEYS = Object.freeze([
  'macos-x86_64',
  'macos-aarch64',
  'linux-x86_64',
  'linux-aarch64',
  'windows-x86_64',
  'windows-aarch64',
]);
export const PLATFORM_KEY_SET = new Set(PLATFORM_KEYS);

/** 发布产物归档扩展名（构建统一输出 .tar.gz；索引合并识别上传目录时也需识别 .tar.xz / .zip）。 */
export const ARCHIVE_EXTENSIONS = Object.freeze(['.tar.gz', '.tar.xz', '.zip']);
export const isArchiveFileName = (name) =>
  typeof name === 'string' && ARCHIVE_EXTENSIONS.some((ext) => name.endsWith(ext));

/** 构建变体 token 规则说明（与主仓 `manifest/model.rs::VARIANT_RULE_HINT` 一致）。 */
export const VARIANT_RULE_HINT = '须为小写字母开头，仅含小写字母、数字、-、_，≤32 字符';

/** 构建变体 token（与主仓 `manifest/model.rs::is_safe_variant` 一致）：如 `nts` / 未来 `ts`。 */
export const isSafeVariant = (value) =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);

/** 产物文件名：variant 位于版本与平台之间（如 `php-8.6.1-nts-macos-x86_64.tar.gz`）。 */
export const artifactFileName = ({ service, version, os, arch, archive, variant }) =>
  `${service}-${version}${variant ? `-${variant}` : ''}-${os}-${arch}.${archive}`;

/** 平台 + 变体键（日志 / 已构建集合用，如 `macos-x86_64-nts`）。 */
export const platformVariantKey = (platformKey, variant) =>
  `${platformKey}${variant ? `-${variant}` : ''}`;

/** 产物平台 + 变体键（日志 / 索引展示用，如 `macos-x86_64-nts`）。 */
export const artifactKey = (artifact) =>
  platformVariantKey(`${artifact.os}-${artifact.arch}`, artifact.variant);

/** 产物身份键（同平台不同 variant 互不覆盖；用于索引校验 / 合并 / 校验）。 */
export const artifactIdentity = (artifact) =>
  `${artifact.os}\0${artifact.arch}\0${artifact.variant ?? ''}`;

/**
 * GitHub Release 的匹配文本：与主仓 `manifest/discover.rs` 一致，有显式 pattern 时把
 * tag_name 与全部 asset 名称按行拼接（assets 名称也可命中版本正则）；无 pattern 时只看 tag。
 */
export const githubReleaseHaystack = (tagName, assets, includeAssets) => {
  const names = [String(tagName ?? '')];
  if (includeAssets) {
    for (const asset of assets ?? []) {
      const name = typeof asset === 'string' ? asset : asset?.name;
      if (typeof name === 'string') names.push(name);
    }
  }
  return names.join('\n');
};

/**
 * 合并索引时的 bin 角色表：按优先级从低到高为 服务模板 → 平台模板 → 版本条目
 * （后者覆盖前者，与 Servon 端 `ServiceManifest::merged_bin` 一致）。
 */
export const resolveBinRoles = (manifest, platform, entry) => ({
  ...(manifest?.bin ?? {}),
  ...(platform?.bin ?? {}),
  ...(entry?.bin ?? {}),
});

/** 头文件首段 / 工具名 → Homebrew 公式名（很多库 keg-only 且带版本后缀）。 */
export const BREW_FORMULA = {
  // 与主仓 `services/generic.rs::BREW_FORMULAS` 手工同步（两仓无自动比对），改一处必须同步另一处。
  // 默认用 openssl@3（LTS，EOL 2030-04）：所有服务、所有版本都兼容。
  // OpenSSL 4 只支持到 2027-11，且 PHP < 8.4 / Ruby 尚未适配；
  // 清单可用 `build.brew_formula_rules` 按版本区间覆盖。
  openssl: ['openssl@3', 'openssl'],
  libxml: ['libxml2'],
  'libxml2-config': ['libxml2'],
  unicode: ['icu4c'],
  png: ['libpng'],
  gd: ['gd'],
  'libpq-fe': ['libpq'],
  zip: ['libzip'],
  event2: ['libevent'],
  yaml: ['libyaml'],
  oniguruma: ['oniguruma'],
  curl: ['curl'],
  pcre2: ['pcre2'],
  'pcre2-config': ['pcre2'],
  'apr-1.0': ['apr'],
  'apr-1': ['apr'],
  'apu-1': ['apr-util'],
  'apr-1-config': ['apr'],
  'apu-1-config': ['apr-util'],
  'pkg-config': ['pkg-config'],
  nghttp2: ['nghttp2'],
};

/** macOS 系统自带、不需要 brew 的库（装了反而会盖掉系统版本）。 */
export const MACOS_SYSTEM_LIBS = new Set(['zlib', 'sqlite3']);

/** 解析 `--key value` / `--key=value` / `--flag` 形式的参数（后跟 `--` 视为缺值布尔）。 */
export const parseArgs = (argv = process.argv.slice(2)) => {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const body = item.slice(2);
    const eq = body.indexOf('=');
    if (eq > 0) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      out[body] = true;
    } else {
      out[body] = next;
      index += 1;
    }
  }
  return out;
};

/**
 * 清单目录解析顺序：
 *   1. 参数 --manifests / 环境变量 SERVON_MANIFESTS
 *   2. packaging/manifests（清单快照）
 */
const manifestDirProblem = (dir) => {
  if (!existsSync(dir)) return '不存在';
  if (!statSync(dir).isDirectory()) return '不是目录';
  if (!readdirSync(dir).some((name) => name.endsWith('.toml'))) return '不包含任何 .toml 清单';
  return null;
};

export const resolveManifestDir = (args) => {
  // 显式指定的目录必须存在、是目录且含清单：否则不能静默回落到默认快照或产出空规划
  const explicit = typeof args.manifests === 'string' ? args.manifests : process.env.SERVON_MANIFESTS;
  if (explicit) {
    const problem = manifestDirProblem(explicit);
    if (!problem) return explicit;
    console.error(`指定的清单目录不可用（${problem}）：${explicit}`);
    process.exit(1);
  }
  const fallback = join(ROOT, 'packaging/manifests');
  const problem = manifestDirProblem(fallback);
  if (!problem) return fallback;
  console.error(`清单目录不可用（${problem}）：${fallback}（可用 --manifests 或 SERVON_MANIFESTS 指定）`);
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

/** Rust `manifest::model::version_matches_range`：按 `.` 数字段前缀比较，边界为闭区间。 */
export const versionMatchesRange = (version, minVersion, maxVersion) => {
  const parse = (value) =>
    String(value)
      .split('.')
      .map((part) => (/^\d+$/.test(part) ? BigInt(part) : 0n));
  const actual = parse(version);
  const cmpBound = (bound) => {
    const expected = parse(bound);
    for (let i = 0; i < expected.length; i += 1) {
      const a = actual[i] ?? 0n;
      const b = expected[i];
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  };
  return (
    (!minVersion || cmpBound(minVersion) >= 0) &&
    (!maxVersion || cmpBound(maxVersion) <= 0)
  );
};

/**
 * 解析某个库在指定版本下该用哪个 Homebrew 公式：
 * `build.brew_formula_rules[lib]`（规则列表，自上而下第一条命中的生效）；没有规则返回 null。
 */
export const resolveBrewFormula = (lib, version, build) => {
  for (const rule of build?.brew_formula_rules?.[lib] ?? []) {
    if (!versionMatchesRange(version, rule.min_version, rule.max_version)) continue;
    return rule.formula;
  }
  return null;
};

const RESERVED_BUILD_VARS = new Set([
  'src',
  'prefix',
  'version',
  'version_sha',
  'jobs',
  'macos',
  'source',
]);

/** 校验清单 `[[build.variable_rules]]`，语义与 Servon 端 manifest 校验保持一致。 */
export const validateBuildVariableRules = (build, label = '清单') => {
  const rules = build?.variable_rules ?? [];
  if (!Array.isArray(rules)) {
    throw new Error(`${label} 的 build.variable_rules 必须是数组`);
  }
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') {
      throw new Error(`${label} 的 build.variable_rules 条目必须是对象`);
    }
    const variable = typeof rule.var === 'string' ? rule.var : '';
    if (!/^[a-z_][a-z0-9_]{0,31}$/.test(variable)) {
      throw new Error(
        `${label} 的 build.variable_rules 变量名「${variable}」不合法：仅允许小写字母、数字与下划线，且不能以数字开头`,
      );
    }
    if (RESERVED_BUILD_VARS.has(variable)) {
      throw new Error(
        `${label} 的 build.variable_rules 变量名「${variable}」是保留构建变量，不能注入`,
      );
    }
    const osList = rule.os ?? [];
    if (
      !Array.isArray(osList) ||
      osList.some((item) => !['macos', 'linux', 'windows'].includes(item))
    ) {
      throw new Error(`${label} 的 build.variable_rules.os 只能包含 macos / linux / windows`);
    }
    for (const field of ['min_version', 'below_version']) {
      const value = rule[field];
      if (value === undefined || value === null) continue;
      if (
        typeof value !== 'string' ||
        value.length > 64 ||
        !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) ||
        value.includes('..')
      ) {
        throw new Error(`${label} 的 build.variable_rules.${field}「${String(value)}」不合法`);
      }
    }
    const value = rule.value;
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      Buffer.byteLength(value, 'utf8') > 512 ||
      /[\u0000-\u001f\u007f-\u009f{}]/.test(value)
    ) {
      throw new Error(
        `${label} 的 build.variable_rules 值不合法（不能为空、含控制字符或花括号，且不超过 512 字节）`,
      );
    }
  }
};

/**
 * 判断一个命令行 token 是否残留构建机绝对路径（用于 sanitize 与发布校验共用同一规则）。
 * 跳过含 URL（`https://.../home/...`）的 token，避免把合法 URL 误判为宿主路径。
 */
const HOST_BUILD_PATH_RE =
  /(?:\/opt\/homebrew|\/usr\/local(?:\/(?:opt|Cellar|include|lib|bin|share|var))?|\/Users\/|\/home\/|\/root\/|\/private\/var\/folders\/|\/var\/folders\/|\/var\/build\/|\/tmp\/|\/workspace\/)/;

export const tokenHasHostBuildPath = (token) =>
  typeof token === 'string' && !token.includes('://') && HOST_BUILD_PATH_RE.test(token);

const shellSingle = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * 把单引号赋值里生成的前缀占位符转为双引号（PHP <=8.3 的 `extension_dir='@EXTENSION_DIR@'`
 * 是单引号，直接替换成 `${prefix}` 不会展开，`php-config --extension-dir` 会输出字面量）。
 * 其余特殊字符转义为双引号安全，但保留 `${prefix}` 变量展开。
 */
const expandSingleQuotedPrefix = (line) => {
  const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)='([^']*)'$/);
  if (!match || !match[2].includes('${prefix}')) return line;
  const escaped = match[2]
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .split('${prefix}')
    .join('\u0000')
    .replace(/\$/g, '\\$')
    .replace(/\u0000/g, '${prefix}');
  return `${match[1]}="${escaped}"`;
};

/** PHP 工具脚本（php-config / phpize）按脚本位置推导运行时前缀的 shell 表达式。 */
export const PHP_RUNTIME_PREFIX = '$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)';

/** PHP 需要重定位 shebang 的 phar 脚本（非符号链接）列表。 */
export const PHP_PHAR_SCRIPTS = Object.freeze(['phar', 'phar.phar']);

/** 构建机工作目录前缀（`.../.work/<job>/prefix`）残留检测：PHP / Ruby 自检共用。 */
export const BUILD_PREFIX_RE = /\/\.work\/[^/\s"]+\/prefix/;

/** 重定位 `php-config`：前缀按脚本位置推导，清理构建机 ldflags/configure_options 路径。 */
export const rewritePhpConfigScript = (before, prefix, runtimePrefix = PHP_RUNTIME_PREFIX) => {
  const configPrefixLine = `prefix="${prefix}"`;
  if (!before.includes(configPrefixLine)) {
    throw new Error('php-config 未找到预期的构建前缀定义，无法重定位');
  }
  const sanitizeLine = (line) => {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/);
    if (!match || !['ldflags', 'configure_options'].includes(match[1])) return line;
    const tokens = match[2].match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const kept = tokens.filter(
      (token) => token.includes('${prefix}') || !tokenHasHostBuildPath(token),
    );
    return `${match[1]}="${kept.join(' ')}"`;
  };
  const rewritten = before
    .replace(configPrefixLine, () => `prefix="${runtimePrefix}"`)
    .split(prefix)
    .join('${prefix}')
    .split('\n')
    .map(expandSingleQuotedPrefix)
    .map(sanitizeLine)
    .join('\n');
  if (rewritten.includes(prefix)) {
    throw new Error('php-config 重定位后仍残留构建机前缀字面量');
  }
  return rewritten;
};

/** 重定位 `phpize`：前缀按脚本位置推导，重写 phpize_replace_prefix 的 sed 调用并安全转义。 */
export const rewritePhpizeScript = (before, prefix, runtimePrefix = PHP_RUNTIME_PREFIX) => {
  const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixAssign = new RegExp(`^prefix=(['"])${escapeRegex(prefix)}\\1\\s*$`, 'm');
  if (!prefixAssign.test(before)) {
    throw new Error('phpize 未找到预期的构建前缀定义，无法重定位');
  }
  let after = before.replace(prefixAssign, () => `prefix="${runtimePrefix}"`);
  const datarootAssign = /^datarootdir=(['"])(.*?)\1\s*$/m;
  const dataMatch = after.match(datarootAssign);
  if (dataMatch && dataMatch[2].includes(prefix)) {
    after = after.replace(dataMatch[0], () => 'datarootdir="${prefix}/php"');
  }
  const replaceFn = /phpize_replace_prefix\(\)\s*\n\{[\s\S]*?\n\}/;
  if (!replaceFn.test(after)) {
    throw new Error('phpize 未找到 phpize_replace_prefix，无法安全重定位');
  }
  const sedEscapedPattern = prefix.replace(/([.\[\]^$*\\#])/g, '\\$1');
  const sedPatternShell = shellSingle(`s#${sedEscapedPattern}#`);
  const safeFn = [
    'phpize_replace_prefix()',
    '{',
    '  _servon_prefix=$(printf \'%s\' "$prefix" | $SED -e \'s/[\\\\&#]/\\\\&/g\')',
    '  $SED \\',
    `  -e ${sedPatternShell}"\${_servon_prefix}"'#g' \\`,
    '  < "$phpdir/phpize.m4" > configure.ac',
    '}',
  ].join('\n');
  after = after.replace(replaceFn, () => safeFn);
  if (after.includes(prefix)) {
    throw new Error('phpize 重定位后仍残留构建机前缀字面量');
  }
  return after;
};

/**
 * 版本号分段：与 Servon 端 compare_versions 一致（数字段按数值、其余按字典序，
 * 字母数字切换处也分段；缺失段按空字符串 / 0 处理）。
 */
const versionTokens = (value) => {
  const out = [];
  let current = '';
  let numeric = false;
  for (const ch of String(value)) {
    const isNum = ch >= '0' && ch <= '9';
    if (current && isNum !== numeric) {
      out.push({ numeric, value: current });
      current = '';
    }
    numeric = isNum;
    if (/[A-Za-z0-9]/.test(ch)) current += ch;
    else if (current) {
      out.push({ numeric, value: current });
      current = '';
    }
  }
  if (current) out.push({ numeric, value: current });
  return out;
};

/** 数字段比较：去掉前导 0 后按长度与字典序，避免 Number 精度丢失（与 Rust cmp_numeric 一致）。 */
const cmpNumericText = (a, b) => {
  const left = a.replace(/^0+/, '');
  const right = b.replace(/^0+/, '');
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

/** 版本升序比较，语义对齐 Servon 端 compare_versions（数字段/文本段分类比较）。 */
export const compareVersions = (a, b) => {
  const left = versionTokens(a);
  const right = versionTokens(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i];
    const r = right[i];
    if (!l && !r) return 0;
    if (!l) return r.numeric ? -1 : 1;
    if (!r) return l.numeric ? 1 : -1;
    if (l.numeric !== r.numeric) return l.numeric ? 1 : -1;
    const cmp = l.numeric
      ? cmpNumericText(l.value, r.value)
      : l.value === r.value
        ? 0
        : l.value < r.value
          ? -1
          : 1;
    if (cmp !== 0) return cmp;
  }
  return 0;
};

/** 版本降序比较（供 `sort` 用，最新的在前）。 */
export const compareVersionsDesc = (a, b) => compareVersions(b, a);

/**
 * 版本需求比较：与主仓库 `core/libs.rs::version_less` / `util::compare_versions_padded` 同构——
 * 按字母 / 数字分段比较，缺失尾部纯零数字段视为 0（`2.39 == 2.39.0`、`11.0 == 11.0.0`），
 * 保留预发布文本段语义（`8.4.0RC1 < 8.4.0`）；用于索引 `min_macos` 等版本门槛校验。
 */
export const compareVersionRequirement = (left, right) => {
  const splitTokens = (value) => {
    const out = [];
    let current = '';
    let numeric = false;
    for (const ch of String(value)) {
      const isNum = ch >= '0' && ch <= '9';
      if (current && isNum !== numeric) {
        out.push([numeric, current]);
        current = '';
      }
      numeric = isNum;
      if (/[0-9A-Za-z]/.test(ch)) {
        current += ch;
      } else if (current) {
        out.push([numeric, current]);
        current = '';
      }
    }
    if (current) out.push([numeric, current]);
    return out;
  };
  const cmpNumeric = (a, b) => {
    const x = a.replace(/^0+/, '');
    const y = b.replace(/^0+/, '');
    if (x.length !== y.length) return x.length - y.length;
    if (x === y) return 0;
    return x < y ? -1 : 1;
  };
  const isZero = (value) => /^0+$/.test(value);
  const leftTokens = splitTokens(left);
  const rightTokens = splitTokens(right);
  for (let index = 0; index < Math.max(leftTokens.length, rightTokens.length); index += 1) {
    const l = leftTokens[index];
    const r = rightTokens[index];
    if (!l && !r) return 0;
    let order = 0;
    if (!l && r) {
      order = r[0] ? (isZero(r[1]) ? 0 : -1) : 1;
    } else if (l && !r) {
      order = l[0] ? (isZero(l[1]) ? 0 : 1) : -1;
    } else if (l[0] && r[0]) {
      order = cmpNumeric(l[1], r[1]);
    } else if (l[0] && !r[0]) {
      order = 1;
    } else if (!l[0] && r[0]) {
      order = -1;
    } else if (l[1] !== r[1]) {
      order = l[1] < r[1] ? -1 : 1;
    }
    if (order !== 0) return order;
  }
  return 0;
};

/**
 * 占位符名可含 `-`（如 `{libpq-fe_prefix}`）；与 Servon 端 `manifest::expand_with` 一致：
 * 只替换 vars 中存在的 key，未知 `{...}` 与步骤脚本里的 shell `${...}` / C 代码花括号原样保留，
 * 且不递归展开替换值。
 */
export const expandVars = (input, vars = {}) => {
  const text = String(input);
  let out = '';
  let rest = text;
  while (rest) {
    const start = rest.indexOf('{');
    if (start === -1) {
      out += rest;
      break;
    }
    out += rest.slice(0, start);
    const after = rest.slice(start + 1);
    const end = after.indexOf('}');
    if (end === -1) {
      out += rest.slice(start);
      break;
    }
    const key = after.slice(0, end);
    const has = Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null;
    out += has ? String(vars[key]) : `{${key}}`;
    rest = after.slice(end + 1);
  }
  return out;
};

/** 清单模板占位符命名规则：字母 / 下划线开头，可含数字、连字符与大写（与 Rust missing_template_vars 一致） */
const PLACEHOLDER_NAMES_RE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;
const UNRESOLVED_PLACEHOLDER_RE = /\{[A-Za-z_][A-Za-z0-9_-]*\}/;

/** 模板中是否仍有可识别的 `{name}` 占位符未展开 */
export const hasUnresolvedPlaceholders = (template) =>
  UNRESOLVED_PLACEHOLDER_RE.test(String(template ?? ''));

/** 提取模板中引用的所有占位符名（去重前） */
export const placeholderNames = (template) =>
  [...String(template ?? '').matchAll(PLACEHOLDER_NAMES_RE)].map((match) => match[1]);

/**
 * 条件表达式：`var`（变量存在且非空）、`!var`（变量不存在或为空）、
 * `ver>=1.25.0`（版本比较），支持 `&&` 组合。
 * 例如 `?if:openssl_quic&&ver>=1.25.0:--with-http_v3_module`。
 */
export const conditionHolds = (expr, vars) =>
  expr.split('&&').every((rawTerm) => {
    const term = rawTerm.trim();
    const match = term.match(/^ver(>=|<=|==|!=|>|<)(.+)$/);
    if (match) {
      const cmp = compareVersions(String(vars.version ?? ''), match[2].trim());
      switch (match[1]) {
        case '>=': return cmp >= 0;
        case '<=': return cmp <= 0;
        case '>': return cmp > 0;
        case '<': return cmp < 0;
        case '==': return cmp === 0;
        case '!=': return cmp !== 0;
        default: return false;
      }
    }
    const negated = term.startsWith('!');
    const key = (negated ? term.slice(1) : term).trim();
    const present = typeof vars[key] === 'string' && vars[key].length > 0;
    return negated ? !present : present;
  });

/** 解析 `?if:<cond>:<value>`；条件不成立返回 null，非条件项原样返回。 */
export const conditionalValue = (spec, vars) => {
  const text = String(spec);
  if (!text.startsWith('?if:')) return text;
  const rest = text.slice('?if:'.length);
  const index = rest.indexOf(':');
  if (index === -1) return null;
  const expr = rest.slice(0, index);
  const value = rest.slice(index + 1);
  return conditionHolds(expr, vars) ? value : null;
};

/** macOS 系统库前缀：不需要随包分发，也不应出现在残留 rpath 里。 */
export const MACOS_SYSTEM_LIB_PREFIXES = ['/usr/lib/', '/System/', '/Library/Apple/'];

export const isMacosSystemLib = (dep) =>
  MACOS_SYSTEM_LIB_PREFIXES.some((prefix) => dep.startsWith(prefix));

/** 必须与宿主保持一致的核心库（Linux）：glibc / 动态加载器 / libstdc++ / libgcc。 */
export const CORE_SYSTEM_LIBS = [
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

export const isCoreSystemLib = (name) => CORE_SYSTEM_LIBS.some((pattern) => pattern.test(name));

const MACHO_DYLIB_CMDS = new Set([
  0x0c, // LC_LOAD_DYLIB
  0x80000018, // LC_LOAD_WEAK_DYLIB
  0x8000001f, // LC_REEXPORT_DYLIB
  0x20, // LC_LAZY_LOAD_DYLIB
  0x80000023, // LC_LOAD_UPWARD_DYLIB
]);
const LC_ID_DYLIB = 0x0d;
const LC_RPATH = 0x8000001c;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_BUILD_VERSION = 0x32;

/** 索引 artifact.arch → Mach-O cputype / ELF e_machine（用于发布校验核对架构）。 */
export const MACHO_CPU_TYPES = Object.freeze({
  x86_64: 0x01000007, // CPU_TYPE_X86_64
  aarch64: 0x0100000c, // CPU_TYPE_ARM64
});
export const ELF_MACHINES = Object.freeze({
  x86_64: 62, // EM_X86_64
  aarch64: 183, // EM_AARCH64
});

function readCString(buf, start, end) {
  if (start < 0 || start >= buf.length) return null;
  const limit = Math.min(end, buf.length);
  let i = start;
  while (i < limit && buf[i] !== 0) i += 1;
  return buf.subarray(start, i).toString('utf8');
}

/**
 * 解析 Mach-O（含 fat/universal）的依赖列表与 LC_RPATH。
 *
 * 纯 JS 实现：`verify.mjs` 在 ubuntu runner 上校验 macOS 产物，那里没有 `otool`；
 * 顶部再调用 otool 会因为命令不存在被 catch 吞掉，整段依赖检查等于不存在。
 * 不是 Mach-O 时返回 null。
 */
export function parseMachO(buf) {
  if (buf.length < 4) return null;
  const slices = [];
  const beMagic = buf.readUInt32BE(0);
  if (beMagic === 0xcafebabe || beMagic === 0xcafebabf) {
    if (buf.length < 8) return null;
    const count = buf.readUInt32BE(4);
    const fat64 = beMagic === 0xcafebabf;
    if (count === 0) return null;
    for (let i = 0; i < count; i += 1) {
      const base = 8 + i * (fat64 ? 32 : 20);
      const entrySize = fat64 ? 32 : 20;
      if (base + entrySize > buf.length) return null;
      const off = fat64 ? Number(buf.readBigUInt64BE(base + 8)) : buf.readUInt32BE(base + 8);
      const size = fat64 ? Number(buf.readBigUInt64BE(base + 16)) : buf.readUInt32BE(base + 12);
      if (!Number.isSafeInteger(off) || !Number.isSafeInteger(size) || off <= 0 || size <= 0 || off + size > buf.length) {
        return null;
      }
      slices.push(buf.subarray(off, off + size));
    }
  } else {
    slices.push(buf);
  }
  const deps = new Set();
  const rpaths = new Set();
  const minosSet = new Set();
  const cputypes = new Set();
  let found = false;
  for (const slice of slices) {
    if (slice.length < 4) return null;
    let is64 = false;
    let le = true;
    const magicLE = slice.readUInt32LE(0);
    if (magicLE === 0xfeedfacf) is64 = true;
    else if (magicLE === 0xfeedface) is64 = false;
    else {
      const magicBE = slice.readUInt32BE(0);
      if (magicBE === 0xfeedfacf) {
        is64 = true;
        le = false;
      } else if (magicBE === 0xfeedface) {
        is64 = false;
        le = false;
      } else continue;
    }
    const headerSize = is64 ? 32 : 28;
    if (slice.length < headerSize) return null;
    const u32 = (o) => (le ? slice.readUInt32LE(o) : slice.readUInt32BE(o));
    // 校验包内 Mach-O 架构与 artifact.arch 一致（避免异架构文件被打进同平台包）
    cputypes.add(u32(4));
    const ncmds = u32(16);
    if (ncmds > 100_000) return null;
    let off = headerSize;
    for (let i = 0; i < ncmds; i += 1) {
      if (off + 8 > slice.length) return null;
      const cmd = u32(off);
      const cmdsize = u32(off + 4);
      if (cmdsize < 8 || off + cmdsize > slice.length) return null;
      if (MACHO_DYLIB_CMDS.has(cmd)) {
        if (cmdsize < 12) return null;
        const name = readCString(slice, off + u32(off + 8), off + cmdsize);
        if (name) deps.add(name);
      } else if (cmd === LC_RPATH) {
        if (cmdsize < 12) return null;
        const rp = readCString(slice, off + u32(off + 8), off + cmdsize);
        if (rp) rpaths.add(rp);
      } else if (cmd === LC_VERSION_MIN_MACOSX || cmd === LC_BUILD_VERSION) {
        if (cmdsize < (cmd === LC_VERSION_MIN_MACOSX ? 12 : 16)) return null;
        const version = cmd === LC_VERSION_MIN_MACOSX ? u32(off + 8) : u32(off + 12);
        if (version) {
          const minos = `${(version >>> 16) & 0xffff}.${(version >>> 8) & 0xff}.${version & 0xff}`;
          minosSet.add(minos);
        }
      } else if (cmd === LC_ID_DYLIB) {
        // install name，不是依赖
      }
      off += cmdsize;
    }
    found = true;
  }
  if (!found) return null;
  const minos = [...minosSet].sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i += 1) {
      if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
  }).pop();
  const cpuList = [...cputypes];
  return {
    deps: [...deps],
    rpaths: [...rpaths],
    cputype: cpuList[0],
    cputypes: cpuList,
    ...(minos ? { minos } : {}),
  };
}


// ---------------------------------------------------------------- 索引校验（构建 / 合并 / 发布共用）

/** 与消费侧 `is_safe_version` 一致的版本标识规则。 */
export function isSafeVersion(value) {
  return (
    typeof value === 'string' &&
    /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(value) &&
    !value.includes('..')
  );
}

/** 单段路径组件跨平台安全（拒绝 `.`/`..` 整段、路径分隔符、控制字符、Windows 保留名与尾随点/空格）。 */
export function isSafePathComponent(part) {
  if (typeof part !== 'string' || part.length === 0 || part.length > 255) return false;
  if (part === '.' || part === '..') return false;
  if (/[\\/:\0]/.test(part) || /[\u0000-\u001f\u007f-\u009f]/.test(part)) return false;
  if (part.endsWith('.') || part.endsWith(' ')) return false;
  const stem = part.split('.')[0].toUpperCase();
  return !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem);
}

/** 归档内相对路径：非空、非绝对路径，逐段跨平台安全。 */
export function isSafeRelativePath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    value.split('/').every(isSafePathComponent)
  );
}

/** 归档条目路径校验（tar / zip 列表与解压前共用）：拒绝绝对路径、`..` 路径段、反斜杠、盘符与控制字符（允许文件名内含 `..`）。 */
export function validateArchiveEntries(entries, label = '归档') {
  for (const raw of entries) {
    let entry = String(raw).trim();
    if (!entry) continue;
    if (entry.startsWith('./')) entry = entry.slice(2);
    if (!entry || entry === '.') continue;
    while (entry.endsWith('/')) entry = entry.slice(0, -1);
    if (!entry) continue;
    if (!isSafeRelativePath(entry)) {
      throw new Error(`${label} 含不安全路径：${raw}`);
    }
  }
}

/**
 * tar 归档符号链接 / 硬链接目标预检：要求 `-tf` 与 `-tvf` 行数一致，并解析链接目标；
 * 拒绝绝对目标、反斜杠、盘符以及符号链接相对解析后越出归档根（硬链接目标按归档根相对路径校验）。
 */
export function validateTarLinks(entries, verboseLines, label = '归档') {
  if (!Array.isArray(verboseLines) || verboseLines.length !== entries.length) {
    throw new Error(`${label} 条目列表与详细列表数量不一致，拒绝解压`);
  }
  for (let index = 0; index < entries.length; index += 1) {
    const line = String(verboseLines[index] ?? '').trim();
    if (!/^[lh]/.test(line)) continue;
    const isHardLink = line.startsWith('h');
    const separator = line.lastIndexOf(' -> ') >= 0 ? ' -> ' : ' link to ';
    const pos = line.lastIndexOf(separator);
    if (pos < 0) {
      throw new Error(`${label} 含无法解析的链接条目：${line}`);
    }
    const target = line.slice(pos + separator.length).trim();
    if (
      !target ||
      target.startsWith('/') ||
      target.includes('\\') ||
      /^[A-Za-z]:/.test(target) ||
      /[\u0000-\u001f\u007f-\u009f]/.test(target)
    ) {
      throw new Error(`${label} 含不安全链接目标：${target}`);
    }
    if (isHardLink) {
      let normalizedTarget = target;
      while (normalizedTarget.startsWith('./')) normalizedTarget = normalizedTarget.slice(2);
      if (!isSafeRelativePath(normalizedTarget)) {
        throw new Error(`${label} 含越界硬链接目标：${target}`);
      }
      continue;
    }
    let entry = String(entries[index] ?? '').trim();
    if (entry.startsWith('./')) entry = entry.slice(2);
    const baseDir = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/')) : '';
    const resolved = posix.normalize(baseDir ? `${baseDir}/${target}` : target);
    if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
      throw new Error(`${label} 符号链接越出归档根：${entry} -> ${target}`);
    }
  }
}

/** 版本自定义 vars 校验（与主仓库 `is_safe_template_var` 一致）。 */
export function isSafeTemplateVar(key, value) {
  if (['source', 'version', 'version_sha'].includes(key)) return false;
  if (typeof key !== 'string' || typeof value !== 'string') return false;
  if (!/^[a-z_][a-z0-9_]{0,31}$/.test(key)) return false;
  if (!value || value.length > 128 || value.includes('..')) return false;
  return /^[A-Za-z0-9._\-+/:@~]+$/.test(value);
}

/** 64 位十六进制 SHA-256（忽略首尾空白，与主仓 `util::is_sha256_hex` 一致）。 */
export function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value.trim());
}

/** 平台最低版本要求（如 glibc `2.39` / macOS `11.0`）：数字点分段、trim、长度上限 32（与主仓 `util::is_version_requirement` 一致）。 */
export function isVersionRequirement(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 32 &&
    trimmed.split('.').every((part) => /^\d+$/.test(part))
  );
}

const isLoopbackIpv4 = (host) => {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  return octets.every((value) => value <= 255) && octets[0] === 127;
};

const isLoopbackIpv6 = (host) => {
  if (!/^[0-9A-Fa-f:]+$/.test(host) || !host.includes(':')) return false;
  const doubleColon = host.indexOf('::');
  if (doubleColon !== -1 && host.indexOf('::', doubleColon + 2) !== -1) return false;
  const chunks = (text) => (text ? text.split(':') : []);
  const left = chunks(doubleColon === -1 ? host : host.slice(0, doubleColon));
  const right = doubleColon === -1 ? [] : chunks(host.slice(doubleColon + 2));
  if (doubleColon === -1) {
    if (left.length !== 8) return false;
  } else if (left.length + right.length >= 8) {
    return false;
  }
  if (![...left, ...right].every((part) => /^[0-9A-Fa-f]{1,4}$/.test(part))) return false;
  const zeros = doubleColon === -1 ? 0 : 8 - left.length - right.length;
  const groups = doubleColon === -1 ? left : [...left, ...Array(zeros).fill('0'), ...right];
  return (
    groups.length === 8 &&
    groups.slice(0, 7).every((part) => Number.parseInt(part, 16) === 0) &&
    Number.parseInt(groups[7], 16) === 1
  );
};

/** 判断 http / https URL 是否指向本机回环（localhost 不区分大小写、127.0.0.0/8、完整 IPv6 回环 ::1）。 */
export function isLoopbackUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const match = trimmed.match(/^https?:\/\/(.*)$/);
  if (!match) return false;
  const authority = match[1].split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  let host;
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    host = end >= 1 ? hostPort.slice(1, end) : hostPort.slice(1);
  } else {
    const colon = hostPort.indexOf(':');
    host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
  }
  if (host.toLowerCase() === 'localhost') return true;
  return isLoopbackIpv4(host) || isLoopbackIpv6(host);
}

/**
 * http(s) URL：拒绝控制字符（含 C1）、authority 空白 / 空 host / 模板前缀与非回环明文 http；
 * 与主仓 `util::validate_download_url` / `validate_http_url` / `is_loopback_url` 口径一致。
 */
export function isSafeHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//.test(trimmed)) return false;
  if (/^http:\/\//.test(trimmed) && !isLoopbackUrl(trimmed)) return false;
  if ([...trimmed].some((ch) => {
    const code = ch.codePointAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  })) return false;
  const rest = trimmed.replace(/^https?:\/\//, '');
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd);
  if (
    !authority ||
    authority.startsWith('{') ||
    authority.includes('@') ||
    authority.includes('\\') ||
    /\s/.test(authority)
  ) {
    return false;
  }
  // 严格 authority：与主仓 util::parse_authority 一致（主机名 / IPv4 / 方括号 IPv6 + 1–65535 端口）
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 2) return false;
    const host = authority.slice(1, end);
    if (!/^[0-9A-Fa-f:]+$/.test(host) || !host.includes(':')) return false;
    const port = authority.slice(end + 1);
    if (port) {
      const match = port.match(/^:(\d{1,5})$/);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) return false;
    }
    return true;
  }
  const hostPort = authority.match(/^([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)(?::(\d{1,5}))?$/);
  if (!hostPort) return false;
  if (hostPort[2] !== undefined) {
    const port = Number(hostPort[2]);
    if (port < 1 || port > 65535) return false;
  }
  return hostPort[1].length <= 253;
}

/**
 * 校验完整版本索引（已发布历史索引与本轮产物索引共用）。
 * 只接受当前索引 schema，不保留旧格式 / 兼容分支。
 */
export function validateIndexData(data, label = '索引') {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} 结构异常（不是对象）`);
  }
  if (data.schema !== 1) {
    throw new Error(`${label} schema 必须为 1（实际：${data.schema}）`);
  }
  const services = data.services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) {
    throw new Error(`${label} 结构异常（services 必须是对象）`);
  }
  let artifactCount = 0;
  for (const [service, versions] of Object.entries(services)) {
    if (!/^[a-z0-9_-]{1,32}$/.test(service)) {
      throw new Error(`${label} 包含非法服务 id：${service}`);
    }
    if (!Array.isArray(versions)) {
      throw new Error(`${label} 中 ${service} 的版本列表不是数组`);
    }
    const seenVersions = new Set();
    for (const entry of versions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${label} 中 ${service} 存在非对象版本条目`);
      }
      if (!isSafeVersion(entry.version)) {
        throw new Error(`${label} 中 ${service} 含非法版本号：${entry.version}`);
      }
      if (seenVersions.has(entry.version)) {
        throw new Error(`${label} 中 ${service} 版本重复：${entry.version}`);
      }
      seenVersions.add(entry.version);
      if (entry.sha256 !== undefined && entry.sha256 !== null && !isSha256Hex(entry.sha256)) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 sha256 非法`);
      }
      if (entry.bin !== undefined) {
        if (!entry.bin || typeof entry.bin !== 'object' || Array.isArray(entry.bin)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 bin 映射非法`);
        }
        for (const [role, relative] of Object.entries(entry.bin)) {
          if (!role || !isSafeRelativePath(relative)) {
            throw new Error(`${label} 中 ${service} ${entry.version} 的 bin 路径非法：${role}=${relative}`);
          }
        }
      }
      if (entry.artifacts === null) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 artifacts 不能为 null`);
      }
      if (entry.artifacts !== undefined && !Array.isArray(entry.artifacts)) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 artifacts 不是数组`);
      }
      const allowedStatus = ['latest', 'active', 'lts', 'stable', 'beta', 'deprecated', 'eol'];
      if (entry.status !== undefined && !allowedStatus.includes(entry.status)) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 status 非法：${entry.status}`);
      }
      if (entry.notes !== undefined && entry.notes !== null && typeof entry.notes !== 'string') {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 notes 必须是字符串`);
      }
      if (entry.release_date !== undefined && entry.release_date !== null && typeof entry.release_date !== 'string') {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 release_date 必须是字符串`);
      }
      if (
        entry.vars !== undefined &&
        (!entry.vars ||
          typeof entry.vars !== 'object' ||
          Array.isArray(entry.vars) ||
          Object.entries(entry.vars).some(([key, value]) => !isSafeTemplateVar(key, value)))
      ) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 vars 非法`);
      }
      if (
        entry.sources !== undefined &&
        (!Array.isArray(entry.sources) ||
          entry.sources.length > 64 ||
          entry.sources.some(
            (source) =>
              typeof source !== 'string' ||
              source.trim().length === 0 ||
              /[\u0000-\u001f\u007f-\u009f]/.test(source),
          ))
      ) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的来源标记非法`);
      }
      if (
        entry.exclude !== undefined &&
        (!Array.isArray(entry.exclude) ||
          entry.exclude.some((v) => typeof v !== 'string' || !PLATFORM_KEY_SET.has(v)))
      ) {
        throw new Error(`${label} 中 ${service} ${entry.version} 的 exclude 非法（应为 <os>-<arch> 平台键）`);
      }
      const artifacts = entry.artifacts ?? [];
      const seenPlatforms = new Set();
      for (const artifact of artifacts) {
        const valid =
          artifact &&
          typeof artifact === 'object' &&
          ['macos', 'linux', 'windows'].includes(artifact.os) &&
          ['x86_64', 'aarch64'].includes(artifact.arch) &&
          typeof artifact.url === 'string' &&
          isSafeHttpUrl(artifact.url) &&
          isSha256Hex(artifact.sha256) &&
          (artifact.checksum_url === undefined ||
            artifact.checksum_url === null ||
            isSafeHttpUrl(artifact.checksum_url));
        if (!valid) {
          throw new Error(
            `${label} 中 ${service} ${entry.version} 的产物字段不完整或不合法（os/arch/url/sha256）`,
          );
        }
        if (artifact.variant !== undefined && artifact.variant !== null && !isSafeVariant(artifact.variant)) {
          throw new Error(
            `${label} 中 ${service} ${entry.version} 的 artifact.variant 非法：${artifact.variant}（${VARIANT_RULE_HINT}）`,
          );
        }
        if (artifact.skip_build !== undefined && typeof artifact.skip_build !== 'boolean') {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 skip_build 必须是布尔值`);
        }
        if (artifact.unpinned !== undefined && typeof artifact.unpinned !== 'boolean') {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 unpinned 必须是布尔值`);
        }
        if (artifact.min_glibc !== undefined && artifact.min_glibc !== null && !isVersionRequirement(artifact.min_glibc)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 min_glibc 非法：${artifact.min_glibc}`);
        }
        if (artifact.min_macos !== undefined && artifact.min_macos !== null && !isVersionRequirement(artifact.min_macos)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 min_macos 非法：${artifact.min_macos}`);
        }
        if (artifact.archive !== undefined && artifact.archive !== null && !['tar.gz', 'tar.xz', 'zip', 'none'].includes(artifact.archive)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 artifact.archive 非法：${artifact.archive}`);
        }
        if (artifact.strip_components !== undefined && (!Number.isInteger(artifact.strip_components) || artifact.strip_components < 0)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 strip_components 非法`);
        }
        if (artifact.file_name !== undefined && artifact.file_name !== null && !isSafePathComponent(artifact.file_name)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 file_name 非法：${artifact.file_name}`);
        }
        if (artifact.bin !== undefined && (!artifact.bin || typeof artifact.bin !== 'object' || Array.isArray(artifact.bin))) {
          throw new Error(`${label} 中 ${service} ${entry.version} 的 artifact.bin 必须是对象`);
        }
        const platform = artifactKey(artifact);
        if (seenPlatforms.has(platform)) {
          throw new Error(`${label} 中 ${service} ${entry.version} 重复平台产物：${platform}`);
        }
        seenPlatforms.add(platform);
        for (const [role, b] of Object.entries(artifact.bin ?? {})) {
          if (!role || !isSafeRelativePath(b)) {
            throw new Error(
              `${label} 中 ${service} ${entry.version} ${platform} 的 bin 路径非法：${role}=${b}`,
            );
          }
        }
        artifactCount += 1;
      }
    }
  }
  return artifactCount;
}

/** 索引签名默认公钥（应用默认源预置同一把 Ed25519 公钥）。 */
export const INDEX_PUBLIC_KEY = 'DQUYN/YTAIQbBsndmoVg5OsykpgGfv6DeomumEl0cGU=';

/** Ed25519 DER 前缀：PKCS#8 私钥（32 字节 seed 前）/ SPKI 公钥（32 字节公钥前）。 */
export const ED25519_PKCS8_DER_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
export const ED25519_SPKI_DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** 校验 `index.json` 原始字节的 Ed25519 裸签名（base64 64 字节）。 */
export function verifyIndexSignature(indexBytes, signatureBase64, publicKeyBase64 = INDEX_PUBLIC_KEY) {
  const rawKey = Buffer.from(String(publicKeyBase64).trim(), 'base64');
  if (rawKey.length !== 32) return false;
  const spki = Buffer.concat([ED25519_SPKI_DER_PREFIX, rawKey]);
  const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  const signature = Buffer.from(String(signatureBase64).trim(), 'base64');
  if (signature.length !== 64) return false;
  return verifySignature(null, indexBytes, key, signature);
}
