# Client connections

Start one daemon and connect each client to its Streamable HTTP endpoint (default `http://127.0.0.1:7777/mcp`). Stdio clients can launch the proxy instead. Client configuration below uses placeholders; never commit real bearer tokens.

Managed installation provides a separate service identity and owner setup; fresh platform/client qualification and broader owner management remain pending. Administration examples describe the current CLI and must run in the authorized daemon-owner environment. They do not define a universal sudo policy.

## Users and accounts

```bash
tg-mcp user add user_a --account account_a
tg-mcp account grant account_a user_b
```

The new user's token is printed once; the database stores its hash. Give each client its own user's token. Put it in `TG_MCP_TOKEN` through a private environment or credential store.

## Claude Code

An isolated headless configuration file:

```json
{
  "mcpServers": {
    "telegram": {
      "type": "http",
      "url": "http://127.0.0.1:7777/mcp",
      "headers": { "Authorization": "Bearer ${TG_MCP_TOKEN}" }
    }
  }
}
```

Pass the file to `claude -p --strict-mcp-config --mcp-config <config-file>`. Configure client permissions so each `tg_confirm` call requires owner approval. Allowing other tools does not authorize confirmation.

## Codex

```toml
[mcp_servers.telegram]
url = "http://127.0.0.1:7777/mcp"
bearer_token_env_var = "TG_MCP_TOKEN"
tool_timeout_sec = 90
```

The timeout allows export/index calls to wait up to 20 seconds before returning a job ID. A one-off run can provide these settings through `codex exec -c` without editing the user's configuration.

## OpenCode

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "telegram": {
      "type": "remote",
      "url": "http://127.0.0.1:7777/mcp",
      "headers": { "Authorization": "Bearer {env:TG_MCP_TOKEN}" }
    }
  }
}
```

A model provider must also be configured to run an agent. MCP connection checks alone do not prove a full `opencode run` scenario.

## Any stdio client

```json
{
  "command": "tg-mcp",
  "args": ["stdio"],
  "env": { "TG_MCP_TOKEN": "<user-token>" }
}
```

The proxy opens no MTProto sessions. Set `TG_MCP_URL` for a non-default endpoint. Only JSON-RPC goes to stdout; logs go to stderr.

## Staging files for publishing

`tg-mcp upload --client <name> <file>...` stages local files for `tg_send` with `"kind":"media"` and prints one asset ID per file. `tg-mcp upload --client <name> --rich <document>` stages the files a saved rich message names by paths relative to it and prints the document with their asset IDs. It needs a profile with writes enabled.

- With `--client codex`, `claude`, `cursor`, `hermes`, `opencode` or `openclaw` the helper uses the gateway entry that `tg-mcp-owner setup` wrote into that client's default profile: its loopback address and its token. This is the form for a managed installation, where the client's shell has no token of its own. The helper reads that one registration only.
- Without `--client` it uses `TG_MCP_TOKEN` and `TG_MCP_URL` from the environment, as `tg-mcp stdio` does. This is the form for a development setup.
- By default it reads files inside the current working directory only. To allow other directories, the owner sets `TG_MCP_UPLOAD_ROOTS` in the daemon `.env`: directories of the client's machine, each absolute or starting with `~/` for the home of the user the helper runs as (from the system's user database: `HOME` of the shell does not move it), separated by `:` (`;` on Windows, so a POSIX daemon cannot list a Windows drive path), at most 32. The listed directories then replace the working directory. The helper asks the gateway for this list before it reads a file; a gateway older than the helper names no list, and the helper then reads the working directory only and says so. A `TG_MCP_UPLOAD_ROOTS` in the client's own shell widens nothing: the helper ignores it and says so. The helper has no option that widens the list and no option that names another gateway address.

The installed POSIX agent command `<prefix>/bin/tg-mcp` admits `upload` next to `stdio` and gives it a clean environment: `TG_MCP_TOKEN`, `TG_MCP_URL` and `TG_MCP_UPLOAD_ROOTS` of the caller, the last of which the helper ignores. A managed Windows installation has no agent command, so staging files from a Windows client is not qualified in this build. Details: [tools](tools.md#send-a-photo-a-video-or-a-file).

## Toolsets and private conversations

For the managed service use the [owner setup access choice](owner-setup.md#telegram-access-for-a-managed-profile). For a source daemon, set `TG_MCP_TOOLSETS=core,discover,analytics,index,write` in the daemon's private configuration to enable all five toolsets. Enable only those needed; restart the daemon after changing its configuration.

Private chats are closed by default. Owner commands, effective immediately:

```bash
tg-mcp scope allow user_a account_a @example_seller
tg-mcp scope private user_a account_a send
tg-mcp scope private user_a account_a closed
tg-mcp scope remove user_a account_a @example_seller
```

`send` permits sending without conversation reading; `open` also exposes every private conversation on that account. Daily write limits and confirmation still apply. Service chats remain closed.

## Agent-owned workflows

The gateway does not schedule work. A client can reread history, compare post IDs with its own memory, and prepare a summary or reply. Show a write preview to the owner; send only after consent through `tg_confirm`. Requests expire after 30 minutes, so prepare a fresh request when approval arrives later.

See [tools.md](tools.md), [architecture.md](architecture.md), [risks.md](risks.md) and [scenarios.md](scenarios.md). These examples define connection contracts, not a claim that every client/platform combination has passed release testing.
