# NyatBot Mods

Mod 是 NyatBot 的统一扩展单元：一个 Mod 可以同时包含多个 data-only Skill 和多个 MCP server。它替代了旧 plugin 包的用户面概念；内部存储、哈希校验和热重载仍复用原有兼容层。

## 本地 Mod

默认目录是 `mods/`。支持两种布局。

单文件：

```text
mods/demo.mod.json
```

```json
{
  "schemaVersion": 1,
  "type": "mod",
  "manifest": {
    "schemaVersion": 1,
    "id": "demo-mod",
    "name": "Demo Mod",
    "version": "1.0.0",
    "description": "一个本地 Mod 示例",
    "skills": [],
    "mcpServers": []
  }
}
```

目录形式：

```text
mods/demo-mod/
  mod.json
  skills/
    PING.json
```

`mod.json` 省略 `skills` 时，会自动加载 `skills/*.json`。`permissions` 可以省略，由宿主按实际能力推导。

安装：

```text
安装 mod demo-mod
```

导入任意本地 JSON 文件或目录：

```text
导入 mod /opt/nyatbot/mods/demo.mod.json
```

导入只接受 data-only JSON 和 HTTPS 端点，不接受脚本、压缩包或任意文件写入。

## 私有市场

市场是自托管、闭源的：

- 不向 GitHub 上传或发布包。
- 浏览、导入、审核、批准全部要求管理员登录。
- 管理员在 `/market/admin/` 登录，在 `/market/submit.html` 导入本地 JSON。
- 每个导入先经过确定性校验和 AI 风险评估，再由主人明确批准。
- 自然语言安装从私有目录读取已批准版本：

```text
有什么 mod
搜索 mod 天气
查看 mod 详情 demo-mod
安装 mod demo-mod
检查 mod 更新
更新 mod demo-mod
查看已安装 mod
卸载 mod demo-mod
启用 mod demo-mod
禁用 mod demo-mod
```

旧的“插件”说法继续兼容。

## 配置

```env
MODS_SYSTEM_ENABLED=true
MODS_DIR=./mods
PLUGIN_MARKETPLACE_ENABLED=true
PLUGIN_MARKETPLACE_ADMIN_TOKEN=at-least-16-characters
PLUGIN_MARKETPLACE_PUBLIC_ORIGIN=https://bot.example.com
```

MCP header 中的环境变量仍使用精确白名单：

```env
PLUGIN_MCP_ALLOWED_ENV=my-mod:search:SEARCH_API_KEY
```

## 安全边界

- Mod 是数据，不是可执行代码；没有 `eval`、动态 `import`、shell 或归档解压。
- Skill 统一使用 SSRF-pinned HTTP transport。
- MCP endpoint 必须 HTTPS，header 禁止 CR/LF，环境变量按 Mod/server 精确授权。
- 安装使用内容寻址 bundle 和原子状态提交；更新失败保留旧版本。
- 每个工具执行前重新校验安装状态，卸载或禁用后旧 executor 立即失效。
