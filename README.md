# Servon 预编译包

Servon 的免编译安装包流水线：自动检测各服务最新版本 → 在 4 个平台上构建 → 发布到 Releases，
并产出 Servon「自定义版本源（JSON 索引）」可直接消费的 `index.json`。

- 构建平台：macOS x64 / arm64、Linux x64 / arm64（Windows 各服务均为官方预编译或清单未声明，不构建）
- 构建说明、产物格式与注意事项见 [`packaging/README.md`](packaging/README.md)
- 在 Servon 里使用：设置 → 自定义版本源（JSON 索引）→ 填
  `https://github.com/<账号>/<仓库>/releases/download/prebuilt/index.json` → 刷新版本源
