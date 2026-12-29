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
import { artifactIdentity, isArchiveFileName, parseArgs, validateIndexData } from './common.mjs';

const args = parseArgs();
const assetsDir = args.assets ?? 'assets';
const existing = args.existing ?? 'existing/index.json';
const out = args.out ?? 'index.json';

const merged = { schema: 1, updated_at: new Date().toISOString(), services: {} };

// 1) 先放已发布的
if (existsSync(existing)) {
  const old = JSON.parse(readFileSync(existing, 'utf8'));
  // 历史索引与本轮索引都按同一规则全量校验（含历史条目）：结构异常时直接失败，
  // 不能静默当成空索引覆盖历史产物，也不能让坏条目继续发布。
  validateIndexData(old, existing);
  for (const [service, versions] of Object.entries(old.services)) {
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
        readdirSync(dirPath).some(isArchiveFileName);
      if (hasArchive) {
        throw new Error(`产物目录缺少 index.json：${dirPath}（构建 job 未写出索引）`);
      }
      continue;
    }
    const data = JSON.parse(readFileSync(file, 'utf8'));
    validateIndexData(data, file);
    for (const [service, versions] of Object.entries(data.services)) {
      const list = (merged.services[service] ??= []);
      for (const entry of versions) {
        const hit = list.find((item) => item.version === entry.version);
        if (!hit) {
          list.push(entry);
          artifactCount += (entry.artifacts ?? []).length;
          continue;
        }
        const incoming = entry.artifacts ?? [];
        const incomingIdentities = new Set(incoming.map(artifactIdentity));
        // 新变体产物取代同平台旧的未声明 variant 遗留产物；其它 variant 原样保留
        const incomingVariantPlatforms = new Set(
          incoming.filter((artifact) => artifact.variant).map((artifact) => `${artifact.os}-${artifact.arch}`),
        );
        const isReplaced = (artifact) => {
          if (incomingIdentities.has(artifactIdentity(artifact))) return true;
          return (
            !artifact.variant &&
            incomingVariantPlatforms.has(`${artifact.os}-${artifact.arch}`)
          );
        };
        const replaced = (hit.artifacts ?? []).filter(isReplaced).length;
        hit.artifacts = [
          ...(hit.artifacts ?? []).filter((artifact) => !isReplaced(artifact)),
          ...incoming,
        ];
        // 同版本元数据：保留历史值，但用本轮非空字段覆盖 / 合并（vars、bin、sources 等）；
        // exclude 例外：以本轮条目整体替换，不能并集历史排除键
        for (const field of ['sha256', 'release_date', 'notes']) {
          if (entry[field] !== undefined) hit[field] = entry[field];
        }
        if (entry.sources !== undefined) hit.sources = [...entry.sources];
        if (entry.vars !== undefined) hit.vars = { ...(hit.vars ?? {}), ...entry.vars };
        if (entry.bin !== undefined) hit.bin = { ...(hit.bin ?? {}), ...entry.bin };
        if (entry.exclude !== undefined) {
          // 同版本 exclude 以本轮条目为准整体替换：平台恢复后不能保留历史排除键。
          hit.exclude = [...new Set(entry.exclude)];
        }
        // 只在非默认状态时覆盖：本轮新版本一律写 `stable`，
        // 无条件覆盖会把历史 `latest` 降级成 `stable`
        if (entry.status && entry.status !== 'stable') hit.status = entry.status;
        // 计数只算「净新增」：被同平台覆盖掉的旧条目不算本轮新产物
        artifactCount += Math.max(0, incoming.length - replaced);
      }
    }
  }
}

validateIndexData(merged, out);
writeFileSync(out, JSON.stringify(merged, null, 2));
const services = Object.keys(merged.services);
console.log(`  合并服务：${services.join(', ') || '（无）'}`);
console.log(`  本轮产物：${artifactCount} 个 → ${out}`);
