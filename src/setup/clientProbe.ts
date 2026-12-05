import { RELEASE_VERSION } from '../core/version.js';
/** Fresh bounded SDK proof, distinct from model/provider tool loading. Never return private tool content. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { withTimeout } from '../core/time.js';
import { CORE_TOOLS } from '../mcp/tools/core.js';
import { WRITE_TOOLS } from '../mcp/tools/write.js';
export async function probeConfiguredGateway(port: number, token: string, managedWrites: boolean | 'either' = false): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) return false;
  const client = new Client({ name: 'telegram-gateway-owner-setup', version: RELEASE_VERSION });
  try {
    await withTimeout(client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } })), 10000, 'MCP initialize');
    const catalog = await withTimeout(client.listTools(), 10000, 'MCP tools/list');
    const actual = new Set(catalog.tools.map(tool => tool.name));
    const matches = (writes: boolean): boolean => {
      // A tool still answered for older clients but no longer listed is not in the catalog.
      const expected = (writes ? [...CORE_TOOLS, ...WRITE_TOOLS] : CORE_TOOLS).filter(tool => tool.unlisted !== true);
      return actual.size === expected.length && expected.every(tool => actual.has(tool.name));
    };
    if (!(managedWrites === 'either' ? matches(false) || matches(true) : matches(managedWrites))) return false;
    const status = await withTimeout(client.callTool({ name: 'tg_status', arguments: {} }), 10000, 'MCP status');
    return status.isError !== true;
  } catch { return false; }
  finally { await withTimeout(client.close(), 5000, 'MCP close').catch(() => undefined); }
}
