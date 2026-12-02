# NyatBot plugins and marketplace

NyatBot can load data-only plugin bundles from a marketplace. A bundle may contain:

- **Skills** — the same HTTP JSON tool format as `skills/*.json`.
- **MCP servers** — HTTPS Streamable HTTP JSON-RPC servers. Their tools are exposed to the model as namespaced tools such as `MCP_<PLUGIN>_<SERVER>_<TOOL>`.

Plugins are installed as content-addressed JSON files under `PLUGIN_STATE_DIR/bundles` (default `./data/plugins`), with atomic state in `installed.json`. NyatBot never extracts archives, executes plugin scripts, or writes plugin-controlled paths.

## Enable

```env
PLUGIN_SYSTEM_ENABLED=true
PLUGIN_MARKET_INDEX_URL=https://raw.githubusercontent.com/ZYHUO/nyat-bot/preview/marketplace/index.json
# Example scoped grant; leave empty unless an installed MCP plugin needs a secret.
PLUGIN_MCP_ALLOWED_ENV=stepfun-search-mcp:stepfun-search:STEPFUN_SEARCH_API_KEY
PLUGIN_STATE_DIR=./data/plugins
```

The market index must be HTTPS. The checked-in example market contains one data-only skill example and one illustrative MCP server. Built-in skills remain available directly and are not republished as installable duplicates.

## Natural-language bot requests

Only authenticated owner/admin private chats can manage plugins, and only through natural language. Slash commands are not supported. Telegram uses the primary `MASTER_UID` plus the optional dedicated `PLUGIN_ADMIN_UIDS` allowlist; `MASTER_UID_EXTRA` alone does not grant plugin-management authority. QQ uses `ONEBOT_OWNER_ID` for the configured account.

```text
有什么插件
看看有哪些插件
查看插件市场
搜索插件 天气
查看插件详情 skill-weather
安装插件 skill-weather
把 skill-weather 插件安装上
查看已安装插件
检查插件更新
更新插件 skill-weather
卸载插件 skill-weather
启用插件 skill-weather
禁用插件 skill-weather
```

Install, uninstall, enable and disable hot-reload the tool registry. `检查插件更新` compares installed versions with the market using strict semantic-version precedence, including arbitrary-precision numeric identifiers and prerelease ordering. `更新插件 <id>` upgrades only an already installed plugin to a strictly newer market version; it rejects missing plugins, unchanged versions, and downgrades, and rechecks those preconditions inside the cross-process state lock so a concurrent uninstall cannot resurrect the plugin. State changes publish a Redis revision so worker, ingress, and cron processes reload together; every captured executor also revalidates the shared installed record before running. A failed MCP server is logged and skipped without disabling other plugins. Reload revokes previously captured plugin executors; if the reload fails, plugin tools stay unavailable until a later successful reload rather than leaving stale executors callable. Built-in skills remain available when installed plugin state cannot be read, and the read failure is surfaced so the role process retries the same revision instead of marking stale state applied. The revision listener also performs an initial reload at revision zero, so a transient startup preload failure is retried even before the first plugin mutation.

## Bundle format

A plugin bundle is one JSON document:

```json
{
  "schemaVersion": 1,
  "manifest": {
    "schemaVersion": 1,
    "id": "my-plugin",
    "name": "My Plugin",
    "version": "1.0.0",
    "description": "What this plugin adds",
    "author": "you",
    "permissions": ["skill"],
    "skills": [],
    "mcpServers": []
  }
}
```

Rules enforced by `src/plugins/schema.ts`:

- IDs are lowercase kebab-case.
- A plugin must contain at least one skill or MCP server.
- Permissions must exactly match the packaged capabilities.
- Skills must use uppercase tool names and HTTP execution. Script execution is rejected.
- Marketplace skills are normalized to `trusted:false` and stripped of `allowedHosts`, so every HTTP call uses the SSRF-pinned transport and the public package bytes match the reviewed security semantics even if the upload declared `trusted:true`.
- MCP endpoints must use HTTPS.
- Header values cannot contain CR/LF. `${ENV_VAR}` placeholders are resolved only in MCP header values and only when the uppercase variable name is granted to that exact plugin/server in `PLUGIN_MCP_ALLOWED_ENV` as `plugin-id:server-id:ENV_VAR` (comma-separated); mixed-case, leading-digit, leading-underscore, and malformed names are rejected, as are all placeholders in skill URLs/headers or MCP endpoints. Runtime enforces the same grammar before any MCP request, including custom-market and stored bundles. Arbitrary environment secrets are never exposed to marketplace plugins.
- Public uploads must be valid UTF-8 JSON. NyatBot stores canonical normalized bundle bytes and computes the published SHA-256/size from those exact served bytes.

## Market index

```json
{
  "schemaVersion": 1,
  "plugins": [
    {
      "id": "my-plugin",
      "name": "My Plugin",
      "version": "1.0.0",
      "description": "What this plugin adds",
      "kinds": ["skill"],
      "permissions": ["skill"],
      "packageUrl": "./packages/my-plugin.json",
      "sha256": "<64 lowercase hex characters>",
      "sizeBytes": 1234
    }
  ]
}
```

`packageUrl` may be HTTPS or a safe relative path. NyatBot downloads with a timeout and byte limit, verifies the exact SHA-256 and size, validates the bundle, and rejects metadata mismatches before installation.

## Build the checked-in market

```bash
node --import tsx scripts/build-plugin-market.mts
```

The script packages `marketplace/examples/*.plugin.json`, writes `marketplace/packages/*.json`, and regenerates `marketplace/index.json`. Built-in skills in `skills/*.json` remain directly available and are intentionally not republished as installable duplicates. The fixture test `tests/unit/plugins/marketplace-fixtures.test.ts` verifies every checked-in hash and size.

## Security boundary

- Marketplace code is data, not a plugin SDK. There is no `eval`, dynamic `import`, shell execution, archive extraction, or arbitrary filesystem write.
- Market entries must match the downloaded bundle's id, version, exact byte size, SHA-256, kinds and permissions.
- Installation uses content-addressed bundle files plus an atomic state commit; every load verifies the stored SHA-256, and a failed upgrade leaves the previous bundle usable. Immutable bundles are retained after uninstall so a concurrent reader that already snapshotted installed state cannot race bundle deletion. Mutations take a kernel-owned `flock` on an inherited descriptor whose open file description is retained by the parent, so helper exit cannot drop the lock; the descriptor inode is rechecked immediately before the atomic state commit.
- Plugin tool names are checked against the authoritative built-in tool registry, built-in JSON skills, and other installed plugins; concurrent mutations are serialized. The `MCP_` namespace is reserved for MCP tools, and local skills always win over plugin collisions.
- Parameter names reject prototype-sensitive keys (`__proto__`, `prototype`, `constructor`) before Zod record parsing, so required parameters cannot be silently dropped or resolve through `Object.prototype`.
- Plugin state is revalidated from the shared store before every tool execution, and the active-generation check is repeated after that asynchronous validation immediately before dispatch. Revocation identity includes a unique installation id as well as bundle hash, so uninstall/reinstall of identical bytes cannot revive an old captured executor even when timestamps collide. Redis revision polling propagates installs and enable/disable changes to every role process.
- MCP calls use the shared SSRF-pinned HTTP transport, reject redirects, enforce a per-server timeout/tool allowlist, validate protocol versions and response ids, follow pagination with a 256-tool aggregate cap, preserve session/protocol-version headers, and close sessions with `DELETE` on reload, disposal, and shutdown. Close aborts in-flight POST/call/notify transports, bounds its drain wait, retries failed session cleanup, and rejects post-close traffic. A session learned after the drain deadline is synchronously cleaned up with `DELETE` before the late request rejects.
- Individual market and MCP-server failures are fail-soft. A failed registry reload clears plugin tools instead of leaving revoked executors callable, while built-in skills stay available and total installed-state read failures remain visible to the revision retry loop. In-flight plugin loads are tracked and closed when disposal or a newer load wins; superseded callers receive no usable tool map.

## Public marketplace website

The public catalog is separate from local plugin administration. It is opt-in and disabled by default:

```env
PLUGIN_MARKETPLACE_ENABLED=true
PLUGIN_MARKETPLACE_ADMIN_TOKEN=<at-least-16-characters>
PLUGIN_MARKETPLACE_SUBMIT_RATE_PER_HOUR=5
PLUGIN_MARKETPLACE_PUBLIC_ORIGIN=https://bot.example.com
```

When enabled, NyatBot serves:

- `/market/` — public catalog, search, filters, details, and install prompts.
- `/market/submit.html` — public data-only JSON submission form.
- `/market/admin/` — owner review queue; login uses `PLUGIN_MARKETPLACE_ADMIN_TOKEN` and an HTTP-only SameSite cookie.
- `/market/api/index.json` — approved-only market index for other NyatBot instances.
- `/market/api/packages/<id>/<version>.json` — approved-only package bytes.

A community submission moves through `reviewing → pending_owner → approved`. Deterministic checks reject non-HTTPS/local/private targets, embedded URL credentials, CR/LF headers, script execution, and schema violations. AI review receives a bounded projection of the manifest, never raw header values, treats all plugin text as untrusted data, and returns a validated structured decision. AI rejection or outage never auto-publishes; outages become `review_failed` and the owner can retry. Persisted `reviewing` jobs are recovered on startup through a Redis lease, and the owner can retry stalled reviews. The owner must explicitly approve a `pending_owner` submission before it appears in the public catalog or index. Checked-in examples are seeded once as owner-approved builtins. The admin queue is cursor-paginated so older submissions remain reachable.

The public **Install** action does not mutate the shared public bot. It returns a natural-language prompt such as `安装插件 <id>` plus a Telegram deep link, so the user installs the approved plugin into their own NyatBot instance. Local plugin administration remains owner/admin-only.

Public submissions and admin login are rate-limited by IP through Redis with atomic `INCR`+TTL repair. Deploy behind a trusted reverse proxy that overwrites `X-Forwarded-For`; otherwise the header is spoofable. Set `PLUGIN_MARKETPLACE_PUBLIC_ORIGIN` to the external HTTPS origin so admin mutations can enforce exact scheme/host/port same-origin checks without trusting forwarded host headers. Admin mutations require `Origin` and `application/json`; cookies are HTTP-only and SameSite=Strict.
