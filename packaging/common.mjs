/** plan.mjs / build.mjs 共用：参数解析、清单目录解析、正则与版本比较。 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录（`packaging/` 的上一级）。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 头文件首段 / 工具名 → Homebrew 公式名（很多库 keg-only 且带版本后缀）。 */
export const BREW_FORMULA = {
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
export const resolveManifestDir = (args) => {
  // 显式指定的目录不存在必须报错，不能静默回落到默认快照（会构建错版本 / 漏服务）
  const explicit = typeof args.manifests === 'string' ? args.manifests : process.env.SERVON_MANIFESTS;
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    console.error(`指定的清单目录不存在：${explicit}`);
    process.exit(1);
  }
  const fallback = join(ROOT, 'packaging/manifests');
  if (existsSync(fallback)) return fallback;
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

/** 版本比较：left < right（缺失段按 0 处理，与 Servon 端 version_less 一致）。 */
const versionLess = (left, right) => {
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
 * `build.brew_formula_rules[lib]`（规则列表，自上而下第一条命中的生效）；没有规则返回 null。
 */
export const resolveBrewFormula = (lib, version, build) => {
  for (const rule of build?.brew_formula_rules?.[lib] ?? []) {
    if (rule.min_version && versionLess(version, rule.min_version)) continue;
    if (rule.max_version && versionLess(rule.max_version, version)) continue;
    return rule.formula;
  }
  return null;
};

/**
 * 版本号分段：与 Servon 端 compare_versions 一致（数字段按数值、其余按字典序，
 * 字母数字切换处也分段；缺失段按空字符串 / 0 处理）。
 */
const versionChunks = (value) => {
  const out = [];
  let current = '';
  let numeric = false;
  for (const ch of String(value)) {
    const isNum = ch >= '0' && ch <= '9';
    if (current && isNum !== numeric) {
      out.push(current);
      current = '';
    }
    numeric = isNum;
    if (/[A-Za-z0-9]/.test(ch)) current += ch;
    else if (current) {
      out.push(current);
      current = '';
    }
  }
  if (current) out.push(current);
  return out;
};

/** 版本升序比较，语义对齐 Servon 端 compare_versions。 */
export const compareVersions = (a, b) => {
  const left = versionChunks(a);
  const right = versionChunks(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i] ?? '';
    const r = right[i] ?? '';
    if (l === '' && r !== '') {
      const prerelease = !/^\d/.test(r);
      return prerelease ? 1 : -1;
    }
    if (r === '' && l !== '') {
      const prerelease = !/^\d/.test(l);
      return prerelease ? -1 : 1;
    }
    if (/^\d+$/.test(l) && /^\d+$/.test(r)) {
      const ln = Number(l);
      const rn = Number(r);
      if (ln !== rn) return ln < rn ? -1 : 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
};

/** 版本降序比较（供 `sort` 用，最新的在前）。 */
export const compareVersionsDesc = (a, b) => compareVersions(b, a);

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
  if (buf.length < 28) return null;
  const slices = [];
  const beMagic = buf.readUInt32BE(0);
  if (beMagic === 0xcafebabe || beMagic === 0xcafebabf) {
    const count = buf.readUInt32BE(4);
    const fat64 = beMagic === 0xcafebabf;
    for (let i = 0; i < count; i += 1) {
      const base = 8 + i * (fat64 ? 32 : 20);
      if (base + 4 > buf.length) break;
      const off = fat64 ? Number(buf.readBigUInt64BE(base + 8)) : buf.readUInt32BE(base + 8);
      const size = fat64 ? Number(buf.readBigUInt64BE(base + 16)) : buf.readUInt32BE(base + 12);
      if (off + size <= buf.length) slices.push(buf.subarray(off, off + size));
    }
  } else {
    slices.push(buf);
  }
  const deps = new Set();
  const rpaths = new Set();
  let found = false;
  for (const slice of slices) {
    if (slice.length < 28) continue;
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
    const u32 = (o) => (le ? slice.readUInt32LE(o) : slice.readUInt32BE(o));
    const ncmds = u32(16);
    let off = is64 ? 32 : 28;
    for (let i = 0; i < ncmds && off + 8 <= slice.length; i += 1) {
      const cmd = u32(off);
      const cmdsize = u32(off + 4);
      if (cmdsize < 8 || off + cmdsize > slice.length) break;
      if (MACHO_DYLIB_CMDS.has(cmd)) {
        const name = readCString(slice, off + u32(off + 8), off + cmdsize);
        if (name) deps.add(name);
      } else if (cmd === LC_RPATH) {
        const rp = readCString(slice, off + u32(off + 8), off + cmdsize);
        if (rp) rpaths.add(rp);
      } else if (cmd === LC_ID_DYLIB) {
        // install name，不是依赖
      }
      off += cmdsize;
    }
    found = true;
  }
  return found ? { deps: [...deps], rpaths: [...rpaths] } : null;
}
