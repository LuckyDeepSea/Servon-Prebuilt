#!/usr/bin/env node
/**
 * 把应用仓库的内置清单同步到 packaging/manifests，
 * 让预编译流水线可以脱离应用仓库独立运行（独立仓库只带清单快照）。
 *
 * 用法：node sync-manifests.mjs [--from <内置清单目录>] [--to <目标目录>]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const from = resolve(value('from', join(ROOT, 'src-tauri/src/manifest/builtin')));
const to = resolve(value('to', join(ROOT, 'packaging/manifests')));

if (!existsSync(from)) {
  console.error(`源目录不存在：${from}`);
  process.exit(1);
}

rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
let count = 0;
for (const file of readdirSync(from)) {
  if (!file.endsWith('.toml')) continue;
  cpSync(join(from, file), join(to, file));
  count += 1;
}
console.log(`已同步 ${count} 份清单 → ${to}`);
