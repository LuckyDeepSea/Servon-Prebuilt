#!/usr/bin/env node
/**
 * 按清单推导某个服务在 macOS 上需要的 Homebrew 公式（空格分隔，供 workflow 使用）。
 *
 * 依据：build.requires_libs（头文件）+ build.probe_prefixes（brew 公式）
 *      + build.requires（工具）+ EXTRA（清单没表达但构建确实需要的）。
 * 不手写整张依赖表：清单改了这里自动跟着变。
 *
 * 用法：node deps.mjs --service php
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  BREW_FORMULA,
  conditionalValue,
  MACOS_SYSTEM_LIBS,
  parseArgs,
  resolveBrewFormula,
  resolveManifestDir,
} from './common.mjs';

/** 清单的 requires_libs / requires 没表达、但 configure 确实需要的公式 */
const EXTRA = {
  ruby: ['libffi'], // fiddle 扩展（清单的 requires_libs 没声明）
};

const args = parseArgs();
// --service <id> [--version <v>]      单个目标
// --targets a@1.0,b@2.0               多个目标取并集（缓存预热 job 用）
const targets = args.service
  ? [{ service: args.service, version: args.version ?? '' }]
  : String(args.targets ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => {
        const index = item.lastIndexOf('@');
        return index > 0
          ? { service: item.slice(0, index), version: item.slice(index + 1) }
          : { service: item, version: '' };
      });
if (targets.length === 0) {
  console.error('用法：node deps.mjs --service <id> [--version <v>] | --targets a@1.0,b@2.0');
  process.exit(1);
}

const manifestDir = resolveManifestDir(args);
const manifests = new Map();
for (const { service } of targets) {
  if (manifests.has(service)) continue;
  try {
    manifests.set(service, parseToml(readFileSync(join(manifestDir, `${service}.toml`), 'utf8')));
  } catch (error) {
    // 显式指定的服务缺清单必须失败：静默跳过只会装出不完整的依赖集合
    console.error(`  清单 ${join(manifestDir, `${service}.toml`)} 读取失败：${error.message}`);
    process.exit(1);
  }
}

const formulas = new Set(['pkg-config']); // 探测与 configure 都要用

for (const { service, version } of targets) {
  const manifest = manifests.get(service);
  if (!manifest) continue;
  const build = manifest.build ?? {};

  const pick = (name) => {
    // 头文件可能是 `openssl/opensslv.h`（取首段）或 `pcre2.h`（去掉扩展名）
    const key = String(name).split('/')[0].replace(/\.h$/, '');
    if (MACOS_SYSTEM_LIBS.has(key)) return;
    // 清单指定的公式优先（`build.brew_formula_rules` 按版本区间）
    const explicit = resolveBrewFormula(key, version, build);
    if (!explicit && !BREW_FORMULA[key]) {
      console.error(`  ⚠ ${service}：${name} 没有公式映射，按原名尝试 brew install ${key}`);
    }
    formulas.add(explicit ?? BREW_FORMULA[key]?.[0] ?? key);
  };

  for (const header of build.requires_libs ?? []) {
    const lib = conditionalValue(header, { version });
    if (lib !== null) pick(lib);
  }
  for (const tool of build.requires ?? []) {
    const formula = resolveBrewFormula(tool, version, build) ?? BREW_FORMULA[tool]?.[0];
    if (formula) formulas.add(formula);
  }
  for (const item of build.probe_prefixes ?? []) formulas.add(item.brew);
  for (const formula of EXTRA[service] ?? []) formulas.add(formula);
}

// 同一批 targets 里，同一个库被不同版本升级到不同「版本化公式」（如 openssl@3 / openssl@4），
// 预热 job 会把两个都装上。构建期按清单规则只用一个（probeLibs 优先用 brew --prefix），
// 所以不影响产物正确性；但 `brew link --overwrite` 会让后装的覆盖 symlink，
// 且多装一份要额外几分钟——这里显式提示，便于决定是否拆开 targets。
const versioned = new Map();
for (const formula of formulas) {
  const match = formula.match(/^([a-z0-9_-]+)@(\d+)$/);
  if (!match) continue;
  const [, base, major] = match;
  if (!versioned.has(base)) versioned.set(base, new Set());
  versioned.get(base).add(major);
}
for (const [base, majors] of versioned) {
  if (majors.size > 1) {
    console.error(
      `  ⚠ ${base} 在本轮 targets 里命中多个主版本（${[...majors].sort().join(', ')}）：` +
        '预热会同时安装，构建期按清单规则只会用其中一个',
    );
  }
}

process.stdout.write([...formulas].sort().join(' '));
