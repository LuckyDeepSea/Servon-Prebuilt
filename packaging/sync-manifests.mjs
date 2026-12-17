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

const from = resolve(
  value('from', join(ROOT, '..', 'Servon/src-tauri/src/manifest/builtin')),
);
const defaultTo = join(ROOT, 'packaging/manifests');
const to = resolve(value('to', defaultTo));
if (to !== defaultTo) {
  console.error(`--to 只能指向仓库内的 packaging/manifests（收到：${to}）`);
  process.exit(1);
}

if (!existsSync(from)) {
  console.error(`源目录不存在：${from}（用 --from 指定应用仓库的 manifest/builtin）`);
  process.exit(1);
}
if (from === to) {
  console.error('--from 与 --to 不能是同一个目录');
  process.exit(1);
}
// 先确认源里确有清单，再删目标：防止源指错时把快照删空
if (readdirSync(from).filter((f) => f.endsWith('.toml')).length === 0) {
  console.error(`源目录没有 .toml 清单：${from}`);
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
