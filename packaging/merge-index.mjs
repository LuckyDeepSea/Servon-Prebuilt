#!/usr/bin/env node
/**
 * 合并版本索引：已发布索引（可选）+ 本轮各构建 job 的 index.json → index.json。
 *
 * 规则：同服务同版本，按平台覆盖——本轮构建的产物替换同平台旧产物，其余平台保留。
 *
 * 用法：
 *   node merge-index.mjs                     # 默认读 existing/index.json（可缺省）+ assets 下各子目录的 index.json
 *   node merge-index.mjs --assets <目录> --existing <索引> --out <索引>
 *
 * 发布 job 与「从已有 run 的产物手动补发」共用这一份逻辑，避免两边写歪。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from './common.mjs';

const args = parseArgs();
const assetsDir = args.assets ?? 'assets';
const existing = args.existing ?? 'existing/index.json';
const out = args.out ?? 'index.json';

const merged = { schema: 1, updated_at: new Date().toISOString(), services: {} };

// 1) 先放已发布的
if (existsSync(existing)) {
  const old = JSON.parse(readFileSync(existing, 'utf8'));
  for (const [service, versions] of Object.entries(old.services ?? {})) {
    merged.services[service] = JSON.parse(JSON.stringify(versions));
  }
} else {
  console.warn(`  ⚠ 没有历史索引（${existing}），本次只发布本轮产物`);
}

// 2) 再让本轮构建覆盖同服务同版本同平台
let artifactCount = 0;
if (existsSync(assetsDir)) {
  for (const dir of readdirSync(assetsDir)) {
    const file = join(assetsDir, dir, 'index.json');
    if (!existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    for (const [service, versions] of Object.entries(data.services ?? {})) {
      const list = (merged.services[service] ??= []);
      for (const entry of versions) {
        const hit = list.find((item) => item.version === entry.version);
        if (!hit) {
          list.push(entry);
          artifactCount += (entry.artifacts ?? []).length;
          continue;
        }
        const incoming = entry.artifacts ?? [];
        const keys = new Set(incoming.map((artifact) => `${artifact.os}-${artifact.arch}`));
        hit.artifacts = [
          ...(hit.artifacts ?? []).filter((artifact) => !keys.has(`${artifact.os}-${artifact.arch}`)),
          ...incoming,
        ];
        // 只在非默认状态时覆盖：本轮新版本一律写 `stable`，
        // 无条件覆盖会把历史 `latest` 降级成 `stable`
        if (entry.status && entry.status !== 'stable') hit.status = entry.status;
        artifactCount += incoming.length;
      }
    }
  }
}

writeFileSync(out, JSON.stringify(merged, null, 2));
const services = Object.keys(merged.services);
console.log(`  合并服务：${services.join(', ') || '（无）'}`);
console.log(`  本轮产物：${artifactCount} 个 → ${out}`);
