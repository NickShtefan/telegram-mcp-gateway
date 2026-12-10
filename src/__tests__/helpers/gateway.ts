/**
 * Test gateway with real services, in-memory storage, and fake Telegram.
 * Two users, each with a personal account and one shared account.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { addUser } from '../../cli/admin.js';
import type { QueueObserver } from '../../core/clientPool.js';
import type { GatewayConfig } from '../../core/config.js';
import { seal } from '../../core/crypto.js';
import { createLogger } from '../../core/log.js';
import { createMcpServer } from '../../mcp/server.js';
import type { Runtime } from '../../runtime.js';
import { buildServices, type GatewayServices } from '../../services/index.js';
import { SqliteStorage } from '../../storage/sqlite.js';
import { FakeTg } from './fakeTg.js';
import { FakeWeb } from './fakeWeb.js';
import type { OpenUrl } from '../../services/urlFile.js';

export interface TestGateway {
  home: string;
  config: GatewayConfig;
  storage: SqliteStorage;
  tg: FakeTg;
  services: GatewayServices;
  tokens: { user_a: string; user_b: string };
  /**
   * An update about entries of a schedule queue, as the connection of an account delivers it to what observes it: Telegram's word,
   * unasked, that it published or removed them.
   */
  queueUpdate: QueueObserver;
  /** MCP client connected to the user's in-memory server. */
  /** `structuredSends`: every tg_send call with op asks for structuredContent, so a test can read the fields of the reply. */
  client(userId: 'user_a' | 'user_b', toolsets?: string[], options?: { structuredSends?: boolean }): Promise<TestClient>;
  cleanup(): void;
}

export interface ToolReply {
  text: string;
  structured?: Record<string, unknown>;
  isError: boolean;
  images: number;
}

export interface TestClient {
  /** `signal` cancels the call as a client does: the server is told, and the call rejects. */
  call(name: string, args?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<ToolReply>;
  tools(): Promise<Array<{ name: string; description?: string; annotations?: Record<string, unknown>; inputSchema: Record<string, unknown> }>>;
  instructions(): string | undefined;
  close(): Promise<void>;
}

export function makeTestGateway(options: { now?: () => number; writeLimits?: GatewayConfig['writeLimits']; ownerToolsets?: boolean; openUrl?: OpenUrl; urlFiles?: boolean; uploads?: GatewayConfig['uploads'] } = {}): TestGateway {
  const home = mkdtempSync(join(tmpdir(), 'tgmcp-gw-'));
  const storage = new SqliteStorage({ path: ':memory:' });
  const tg = new FakeTg(storage.entities);
  const log = createLogger('test', { level: 'silent' });
  const config: GatewayConfig = {
    home,
    dbPath: ':memory:',
    filesDir: join(home, 'files'),
    host: '127.0.0.1',
    port: 0,
    toolsets: ['core'],
    apiId: 1,
    apiHash: 'hash',
    writeLimits: options.writeLimits ?? {},
    // Tests of files named by URL answer from a fake web: downloads are on unless a test turns them off.
    urlFiles: options.urlFiles ?? true,
    ...(options.uploads ? { uploads: options.uploads } : {}),
  };

  const user_a = addUser(storage, { id: 'user_a', accounts: ['user_a', 'agent'] });
  const user_b = addUser(storage, { id: 'user_b', accounts: ['user_b', 'agent'] });
  for (const id of ['user_a', 'user_b', 'agent']) {
    storage.accounts.upsert({ id, status: 'active', username: `${id}_acc`, tgUserId: '1001' });
    storage.sessions.put(id, seal('session', 'secret'));
  }
  storage.users.update('user_a', { defaultAccount: 'agent' });

  const observers: QueueObserver[] = [];
  const pool = { connectionState: () => 'not_connected', observeQueue: (observer: QueueObserver) => { observers.push(observer); } };
  const runtime = { config, storage, tg, log, pool, close: async () => undefined } as unknown as Runtime;
  // Windows ACL attestation of the files directory is a fake here; core/__tests__/sharedFiles.test.ts runs the real one.
  // Downloads of files named by URL never reach the network in a test: without answers of its own a test gets a web that has none.
  const services = buildServices(runtime, { now: options.now, ownerToolsets: options.ownerToolsets, attestDirectories: async () => null, openUrl: options.openUrl ?? new FakeWeb().open });

  return {
    home,
    config,
    storage,
    tg,
    services,
    tokens: { user_a: user_a.token, user_b: user_b.token },
    queueUpdate: (accountId, telegramUserId, update) => { for (const observer of observers) observer(accountId, telegramUserId, update); },
    client: async (userId, toolsets = ['core'], clientOptions = {}) => {
      const { server } = createMcpServer({ services, principal: services.access.principalOf(userId), toolsets, version: 'test', log, now: options.now });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-agent', version: '1.0.0' });
      await server.connect(serverSide);
      await client.connect(clientSide);
      return {
        call: async (name, args = {}, callOptions = {}) => {
          const asked = clientOptions.structuredSends && name === 'tg_send' && args.op !== undefined && args.response_format === undefined ? { ...args, response_format: 'structured' } : args;
          const result = (await client.callTool({ name, arguments: asked }, undefined, callOptions.signal ? { signal: callOptions.signal } : undefined)) as {
            content?: Array<{ type: string; text?: string }>;
            isError?: boolean;
            structuredContent?: Record<string, unknown>;
          };
          const content = result.content ?? [];
          return {
            text: content
              .filter(c => c.type === 'text')
              .map(c => c.text ?? '')
              .join('\n'),
            isError: result.isError === true,
            structured: result.structuredContent,
            images: content.filter(c => c.type === 'image').length,
          };
        },
        tools: async () => (await client.listTools()).tools as never,
        instructions: () => client.getInstructions(),
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    },
    cleanup: () => {
      services.jobs.stop();
      storage.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
