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
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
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
  // 结构校验：历史索引若是空文件 / 半截 JSON / 旧格式，静默当成「空索引」继续合并
  // 会把历史产物一次性抹掉（发布不可逆）。这里直接失败，让人修好再发。
  const servicesOk =
    old &&
    typeof old === 'object' &&
    old.services &&
    typeof old.services === 'object' &&
    !Array.isArray(old.services);
  if (!servicesOk) {
    // 历史索引结构异常时直接失败：静默当成空索引会把已发布产物一次性抹掉
    throw new Error(
      `${existing} 结构异常（services 必须是对象，实际为 ${Array.isArray(old?.services) ? 'array' : typeof old?.services}），` +
        '拒绝用它合并以免覆盖历史索引',
    );
  }
  for (const [service, versions] of Object.entries(old.services ?? {})) {
    if (!Array.isArray(versions)) {
      throw new Error(`${existing} 中 ${service} 的版本列表不是数组，拒绝合并`);
    }
    merged.services[service] = JSON.parse(JSON.stringify(versions));
  }
} else if (args['allow-missing-existing']) {
  console.warn(`  ⚠ 显式允许缺失历史索引（${existing}），本次只发布本轮产物`);
} else {
  throw new Error(
    `历史索引不存在：${existing}。首次发布必须显式传 --allow-missing-existing，` +
      '否则拉取失败（网络 / 权限 / 路径错）会被当成首次发布而覆盖历史索引',
  );
}

// 2) 再让本轮构建覆盖同服务同版本同平台
let artifactCount = 0;
if (existsSync(assetsDir)) {
  for (const dir of readdirSync(assetsDir)) {
    const file = join(assetsDir, dir, 'index.json');
    if (!existsSync(file)) {
      // 该目录含产物归档却没有 index.json：静默跳过会导致「上传了 tar.gz 但索引未更新」
      const dirPath = join(assetsDir, dir);
      const hasArchive = existsSync(dirPath) &&
        statSync(dirPath).isDirectory() &&
        readdirSync(dirPath).some((name) => name.endsWith('.tar.gz') || name.endsWith('.zip'));
      if (hasArchive) {
        throw new Error(`产物目录缺少 index.json：${dirPath}（构建 job 未写出索引）`);
      }
      continue;
    }
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !data.services || typeof data.services !== 'object' || Array.isArray(data.services)) {
      throw new Error(`本轮索引结构异常（缺少 services 对象）：${file}`);
    }
    for (const [service, versions] of Object.entries(data.services)) {
      if (!Array.isArray(versions)) throw new Error(`本轮索引 ${file} 中 ${service} 的版本列表不是数组`);
      const list = (merged.services[service] ??= []);
      for (const entry of versions) {
        if (!entry || typeof entry.version !== 'string' || !Array.isArray(entry.artifacts ?? [])) {
          throw new Error(`本轮索引 ${file} 中 ${service} 的版本条目结构异常`);
        }
        for (const artifact of entry.artifacts ?? []) {
          const valid =
            artifact &&
            typeof artifact.os === 'string' &&
            typeof artifact.arch === 'string' &&
            ['macos', 'linux', 'windows'].includes(artifact.os) &&
            ['x86_64', 'aarch64'].includes(artifact.arch) &&
            typeof artifact.url === 'string' &&
            /^https?:\/\//.test(artifact.url) &&
            typeof artifact.sha256 === 'string' &&
            /^[a-fA-F0-9]{64}$/.test(artifact.sha256);
          if (!valid) {
            throw new Error(`本轮索引 ${file} 中 ${service} ${entry.version} 的产物字段不完整或不合法`);
          }
        }
      }
      for (const entry of versions) {
        const hit = list.find((item) => item.version === entry.version);
        if (!hit) {
          list.push(entry);
          artifactCount += (entry.artifacts ?? []).length;
          continue;
        }
        const incoming = entry.artifacts ?? [];
        const keys = new Set(incoming.map((artifact) => `${artifact.os}-${artifact.arch}`));
        const replaced = (hit.artifacts ?? []).filter((artifact) =>
          keys.has(`${artifact.os}-${artifact.arch}`),
        ).length;
        hit.artifacts = [
          ...(hit.artifacts ?? []).filter((artifact) => !keys.has(`${artifact.os}-${artifact.arch}`)),
          ...incoming,
        ];
        // 只在非默认状态时覆盖：本轮新版本一律写 `stable`，
        // 无条件覆盖会把历史 `latest` 降级成 `stable`
        if (entry.status && entry.status !== 'stable') hit.status = entry.status;
        // 计数只算「净新增」：被同平台覆盖掉的旧条目不算本轮新产物
        artifactCount += Math.max(0, incoming.length - replaced);
      }
    }
  }
}

writeFileSync(out, JSON.stringify(merged, null, 2));
const services = Object.keys(merged.services);
console.log(`  合并服务：${services.join(', ') || '（无）'}`);
console.log(`  本轮产物：${artifactCount} 个 → ${out}`);
