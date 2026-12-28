#!/usr/bin/env node
/**
 * 用 Ed25519 私钥给 `index.json` 生成裸签名文件 `index.json.sig`（base64，无换行）。
 *
 * 私钥来自环境变量 `PREBUILT_INDEX_SIGNING_KEY`：32 字节 seed 的 base64
 * （GitHub Actions secret 同名，不落盘、不进仓库）。
 *
 * 用法：
 *   PREBUILT_INDEX_SIGNING_KEY=... node sign-index.mjs [index.json] [index.json.sig]
 */
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { INDEX_PUBLIC_KEY } from './common.mjs';

const [input = 'index.json', output = 'index.json.sig'] = process.argv.slice(2);
const encoded = process.env.PREBUILT_INDEX_SIGNING_KEY?.trim();
if (!encoded) {
  console.error('缺少 PREBUILT_INDEX_SIGNING_KEY（Ed25519 32 字节 seed 的 base64）');
  process.exit(1);
}
let seed;
try {
  seed = Buffer.from(encoded, 'base64');
} catch {
  seed = Buffer.alloc(0);
}
if (seed.length !== 32) {
  console.error(`PREBUILT_INDEX_SIGNING_KEY 必须是 32 字节 seed 的 base64（实际 ${seed.length} 字节）`);
  process.exit(1);
}

const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
  format: 'der',
  type: 'pkcs8',
});
const data = readFileSync(input);
const signature = sign(null, data, privateKey);
const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
if (publicKey.toString('base64') !== INDEX_PUBLIC_KEY) {
  console.error(
    `PREBUILT_INDEX_SIGNING_KEY 派生公钥与官方 INDEX_PUBLIC_KEY 不一致：${publicKey.toString('base64')} != ${INDEX_PUBLIC_KEY}`,
  );
  process.exit(1);
}
if (!verify(null, data, createPublicKey(privateKey), signature)) {
  console.error('签名自检失败');
  process.exit(1);
}
writeFileSync(output, signature.toString('base64'));
console.log(
  `已签名 ${input} → ${output}（Ed25519 公钥 ${publicKey.toString('base64')}，${data.length} 字节）`,
);
