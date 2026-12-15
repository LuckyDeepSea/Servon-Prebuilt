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
import { BREW_FORMULA, MACOS_SYSTEM_LIBS, parseArgs, resolveManifestDir } from './common.mjs';

/** 清单的 requires_libs / requires 没表达、但 configure 确实需要的公式 */
const EXTRA = {
  ruby: ['libffi'], // fiddle 扩展（清单的 requires_libs 没声明）
};

const args = parseArgs();
// --service 单个；--services a,b 取并集（缓存预热 job 用）
const services = args.service
  ? [args.service]
  : String(args.services ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
if (services.length === 0) {
  console.error('用法：node deps.mjs --service <id> | --services a,b');
  process.exit(1);
}

const manifestDir = resolveManifestDir(args);
const manifests = services.map((id) => {
  try {
    return parseToml(readFileSync(join(manifestDir, `${id}.toml`), 'utf8'));
  } catch {
    console.error(`  ⚠ 清单 ${id}.toml 不存在，已跳过`);
    return null;
  }
}).filter(Boolean);

const formulas = new Set(['pkg-config']); // 探测与 configure 都要用
const add = (name, build, service) => {
  // 头文件可能是 `openssl/opensslv.h`（取首段）或 `pcre2.h`（去掉扩展名）
  const key = String(name).split('/')[0].replace(/\.h$/, '');
  if (MACOS_SYSTEM_LIBS.has(key)) return;
  // 清单显式指定的公式优先（`build.brew_formulas`，如 ruby 固定 openssl@3）
  const explicit = build.brew_formulas?.[key];
  const mapped = explicit ? [explicit] : BREW_FORMULA[key];
  if (!explicit && !mapped) {
    console.error(`  ⚠ ${service}：${name} 没有公式映射，按原名尝试 brew install ${key}`);
  }
  formulas.add((mapped ?? [key])[0]);
};

for (const manifest of manifests) {
  const build = manifest.build ?? {};
  const service = manifest.id;
  for (const header of build.requires_libs ?? []) add(header, build, service);
  for (const tool of build.requires ?? []) {
    const explicit = build.brew_formulas?.[tool];
    const mapped = explicit ? [explicit] : BREW_FORMULA[tool];
    if (mapped) formulas.add(mapped[0]);
  }
  for (const item of build.probe_prefixes ?? []) formulas.add(item.brew);
  for (const formula of EXTRA[service] ?? []) formulas.add(formula);
}

process.stdout.write([...formulas].sort().join(' '));
