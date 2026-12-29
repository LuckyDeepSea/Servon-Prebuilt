#!/usr/bin/env node
/**
 * 纯函数自测（不依赖网络 / 测试框架）：覆盖索引校验与 GitHub 发现拼接等共享口径。
 * 运行：node packaging/selftest.mjs
 */
import assert from 'node:assert/strict';
import {
  ARCHIVE_EXTENSIONS,
  ED25519_PKCS8_DER_PREFIX,
  ED25519_SPKI_DER_PREFIX,
  MACHO_CPU_TYPES,
  artifactFileName,
  artifactIdentity,
  artifactKey,
  githubReleaseHaystack,
  isArchiveFileName,
  isLoopbackUrl,
  isSafeHttpUrl,
  isSafeVariant,
  isSha256Hex,
  isVersionRequirement,
  parseMachO,
  resolveBinRoles,
  validateIndexData,
} from './common.mjs';

// ---- URL / 回环（与主仓 util.rs 单测同组向量） ----
assert.equal(isLoopbackUrl('http://127.0.0.1:8080/health'), true);
assert.equal(isLoopbackUrl('http://127.10.20.30/health'), true);
assert.equal(isLoopbackUrl('https://localhost/health'), true);
assert.equal(isLoopbackUrl('https://LOCALHOST/health'), true);
assert.equal(isLoopbackUrl('http://[::1]:8080/health'), true);
assert.equal(isLoopbackUrl('http://[0:0:0:0:0:0:0:1]/health'), true);
assert.equal(isLoopbackUrl('https://example.com/health'), false);
assert.equal(isLoopbackUrl('http://10.0.0.1/health'), false);
assert.equal(isLoopbackUrl('http://[::]/health'), false);

assert.equal(isSafeHttpUrl('https://example.com/a.tar.gz'), true);
assert.equal(isSafeHttpUrl('  https://example.com/a.tar.gz  '), true);
assert.equal(isSafeHttpUrl('http://127.0.0.1:8080/a'), true);
assert.equal(isSafeHttpUrl('http://[::1]/a'), true);
assert.equal(isSafeHttpUrl('http://example.com/a'), false);
assert.equal(isSafeHttpUrl('https://user@example.com/a'), false);
assert.equal(isSafeHttpUrl('https://example.com/a\n'), true);
assert.equal(isSafeHttpUrl('https://example.com/\u0001'), false);
assert.equal(isSafeHttpUrl('https://example.com:0/a'), false);
assert.equal(isSafeHttpUrl('https://example.com:99999/a'), false);
assert.equal(isSafeHttpUrl('https://:8080/a'), false);
assert.equal(isSafeHttpUrl('https://example.com:abc/a'), false);
assert.equal(isSafeHttpUrl('https://[::1]:8080/a'), true);
assert.equal(isSafeHttpUrl('https://[not-ipv6]/a'), false);

// ---- sha256 / 版本要求（与主仓 util.rs 单测同组向量） ----
const sha = 'a'.repeat(64);
assert.equal(isSha256Hex(sha), true);
assert.equal(isSha256Hex(`  ${sha.toUpperCase()}\n`), true);
assert.equal(isSha256Hex('abc'), false);
assert.equal(isSha256Hex('g'.repeat(64)), false);

assert.equal(isVersionRequirement('2.39'), true);
assert.equal(isVersionRequirement(' 11.0 '), true);
assert.equal(isVersionRequirement('1.2.3.4'), true);
assert.equal(isVersionRequirement(''), false);
assert.equal(isVersionRequirement('2.'), false);
assert.equal(isVersionRequirement('.2'), false);
assert.equal(isVersionRequirement('2..39'), false);
assert.equal(isVersionRequirement('2.39rc1'), false);
assert.equal(isVersionRequirement(`1.${'0'.repeat(31)}`), false);

// ---- 归档扩展名 / bin 角色 / GitHub release 拼接 ----
assert.deepEqual(ARCHIVE_EXTENSIONS, ['.tar.gz', '.tar.xz', '.zip']);
assert.equal(isArchiveFileName('nginx-1.0-linux-x86_64.tar.gz'), true);
assert.equal(isArchiveFileName('nginx-1.0-linux-x86_64.tar.xz'), true);
assert.equal(isArchiveFileName('nginx-1.0-windows-x86_64.zip'), true);
assert.equal(isArchiveFileName('index.json'), false);

// ---- 构建变体（variant）命名与身份键 ----
assert.equal(isSafeVariant('nts'), true);
assert.equal(isSafeVariant('ts'), true);
assert.equal(isSafeVariant('thread-safe_1'), true);
assert.equal(isSafeVariant('NTS'), false);
assert.equal(isSafeVariant('../nts'), false);
assert.equal(isSafeVariant(''), false);
assert.equal(
  artifactFileName({
    service: 'php',
    version: '8.6.1',
    os: 'macos',
    arch: 'x86_64',
    archive: 'tar.gz',
    variant: 'nts',
  }),
  'php-8.6.1-nts-macos-x86_64.tar.gz',
);
assert.equal(
  artifactFileName({
    service: 'redis',
    version: '8.12.2',
    os: 'linux',
    arch: 'x86_64',
    archive: 'tar.gz',
  }),
  'redis-8.12.2-linux-x86_64.tar.gz',
);
assert.equal(artifactKey({ os: 'macos', arch: 'x86_64', variant: 'nts' }), 'macos-x86_64-nts');
assert.equal(artifactIdentity({ os: 'macos', arch: 'x86_64', variant: 'nts' }), 'macos\0x86_64\0nts');
assert.deepEqual(
  resolveBinRoles({ bin: { cli: 'bin/a' } }, { bin: { cli: 'bin/b' } }, { bin: { extra: 'bin/c' } }),
  { cli: 'bin/b', extra: 'bin/c' },
);
assert.equal(
  githubReleaseHaystack('v1.2.3', [{ name: 'pkg-1.2.4.tar.gz' }, { name: 'pkg-1.2.5.tar.gz' }], true),
  'v1.2.3\npkg-1.2.4.tar.gz\npkg-1.2.5.tar.gz',
);
assert.equal(
  githubReleaseHaystack('v1.2.3', [{ name: 'pkg-1.2.4.tar.gz' }], false),
  'v1.2.3',
);

// ---- Mach-O cputype 解析 ----
const thinMachO = Buffer.alloc(32);
thinMachO.writeUInt32LE(0xfeedfacf, 0);
thinMachO.writeUInt32LE(MACHO_CPU_TYPES.aarch64, 4);
thinMachO.writeUInt32LE(0, 16); // ncmds = 0
const parsed = parseMachO(thinMachO);
assert.equal(parsed?.cputype, MACHO_CPU_TYPES.aarch64);
assert.deepEqual(parsed?.cputypes, [MACHO_CPU_TYPES.aarch64]);

// ---- Ed25519 DER 前缀 ----
assert.equal(ED25519_PKCS8_DER_PREFIX.length, 16);
assert.equal(ED25519_SPKI_DER_PREFIX.length, 12);

// ---- 索引校验：trim 后合法的 sha256 / min_glibc / min_macos / URL ----
const baseArtifact = {
  os: 'linux',
  arch: 'x86_64',
  url: ' https://example.com/a.tar.gz ',
  sha256: ` ${'A'.repeat(64)} `,
  min_glibc: ' 2.39 ',
  min_macos: ' 11.0 ',
};
const index = {
  schema: 1,
  services: {
    redis: [
      {
        version: '7.0.0',
        sha256: ` ${'b'.repeat(64)} `,
        artifacts: [baseArtifact],
      },
    ],
  },
};
assert.doesNotThrow(() => validateIndexData(index, 'selftest'));
// 同平台不同 variant（如 nts / ts 并存）应通过；同 variant 重复仍拒绝
const variantIndex = (artifacts) => ({
  schema: 1,
  services: { php: [{ version: '8.6.1', artifacts }] },
});
assert.doesNotThrow(() =>
  validateIndexData(
    variantIndex([
      { ...baseArtifact, variant: 'nts', url: 'https://example.com/php-8.6.1-nts-linux-x86_64.tar.gz' },
      { ...baseArtifact, variant: 'ts', url: 'https://example.com/php-8.6.1-ts-linux-x86_64.tar.gz' },
    ]),
    'selftest',
  ),
);
assert.throws(
  () =>
    validateIndexData(
      variantIndex([{ ...baseArtifact, variant: 'NTS' }]),
      'selftest',
    ),
  /variant/,
);
assert.throws(
  () =>
    validateIndexData(
      variantIndex([
        { ...baseArtifact, variant: 'nts' },
        { ...baseArtifact, variant: 'nts' },
      ]),
      'selftest',
    ),
  /重复平台产物/,
);
assert.throws(
  () =>
    validateIndexData(
      { ...index, services: { redis: [{ version: '7.0.0', artifacts: [{ ...baseArtifact, min_glibc: '2.' }] }] } },
      'selftest',
    ),
  /min_glibc/,
);
assert.throws(
  () =>
    validateIndexData(
      { ...index, services: { redis: [{ version: '7.0.0', artifacts: [{ ...baseArtifact, url: 'http://example.com/a' }] }] } },
      'selftest',
    ),
  /产物字段不完整或不合法/,
);

console.log('selftest 通过');
