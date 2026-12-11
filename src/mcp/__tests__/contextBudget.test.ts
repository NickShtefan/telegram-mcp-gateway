import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { makeTestGateway, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { defineTool } from '../tool.js';
import { ANALYTICS_TOOLS } from '../tools/analytics.js';
import { CORE_TOOLS } from '../tools/core.js';
import { DISCOVER_TOOLS } from '../tools/discover.js';
import { INDEX_TOOLS } from '../tools/indexTools.js';
import { WRITE_TOOLS } from '../tools/write.js';

/**
 * Every session pays for the tool catalog and the server instructions before its first call.
 * These ceilings keep that cost from growing unnoticed: raise one only together with the tool it pays for.
 * Sizes are UTF-8 bytes of the serialized `tools/list` result, not model tokens. The test users have two accounts each, so the
 * catalog offers them the choice of account; a profile with one account pays less (see below).
 */
const PROFILES: Array<{ name: string; toolsets: string[]; tools: number; catalogBytes: number; instructionBytes: number }> = [
  { name: 'core', toolsets: ['core'], tools: 11, catalogBytes: 14_900, instructionBytes: 260 },
  { name: 'core and write', toolsets: ['core', 'write'], tools: 15, catalogBytes: 22_000, instructionBytes: 500 },
  { name: 'every toolset', toolsets: ['core', 'discover', 'analytics', 'index', 'write'], tools: 21, catalogBytes: 28_700, instructionBytes: 500 },
];

let gw: TestGateway;
beforeEach(() => { gw = makeTestGateway(); });
afterEach(() => gw.cleanup());

const bytes = (value: unknown) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));

describe('context cost of connecting to the gateway', () => {
  it.each(PROFILES)('$name: catalog and instructions stay within their byte ceilings', async profile => {
    const client = await gw.client('user_a', profile.toolsets);
    const tools = await client.tools();
    expect(tools).toHaveLength(profile.tools);
    expect(bytes({ tools })).toBeLessThanOrEqual(profile.catalogBytes);
    expect(bytes(client.instructions() ?? '')).toBeLessThanOrEqual(profile.instructionBytes);
    await client.close();
  });

  it('advertises the real bounds of every number, not the bounds of any safe integer', async () => {
    const client = await gw.client('user_a', ['core', 'discover', 'analytics', 'index', 'write']);
    const tools = await client.tools();
    expect(JSON.stringify(tools)).not.toContain('9007199254740991');
    const limit = (tools.find(tool => tool.name === 'tg_read_history')!.inputSchema as { properties: Record<string, object> }).properties.limit;
    expect(limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 100 });
    await client.close();
  });

  it('structured publishing costs a read-only session nothing and a write session three arguments', async () => {
    const reader = await gw.client('user_a', ['core']);
    expect(JSON.stringify(await reader.tools())).not.toMatch(/request_json|op=prepare/);
    await reader.close();

    const writer = await gw.client('user_a', ['core', 'write']);
    const tools = await writer.tools();
    const send = tools.find(tool => tool.name === 'tg_send')!;
    // The reference of each message kind is served by op=capabilities, not carried in the catalog.
    expect(bytes(send)).toBeLessThanOrEqual(1_900);
    // The argument for programs is not advertised: a model that took it would lose the preview in some clients.
    expect(JSON.stringify(tools)).not.toContain('response_format');
    expect(JSON.stringify(send)).not.toMatch(/tg-spoiler|formatted_date|idempotency/);
    // File bytes never travel through MCP: the catalog offers no operation that hands out an upload route.
    expect(JSON.stringify(send)).not.toMatch(/upload_prepare|\/upload/);
    // Confirmation takes no argument of structured sends: the approval ID itself is only issued after the full preview. The account
    // that other tools take is taken only to refuse another one than the request's, and the owner's own wording for the older reply
    // and edit forms: neither is advertised.
    expect(Object.keys((tools.find(tool => tool.name === 'tg_confirm')!.inputSchema as { properties: object }).properties)).toEqual(['approval_id', 'approval_ids', 'action']);
    await writer.close();
  });

  it('an edit of a post advertises its target, op and request_json, and serves the settings of each op on request', async () => {
    const writer = await gw.client('user_a', ['core', 'write']);
    const edit = (await writer.tools()).find(tool => tool.name === 'tg_edit_post')!;
    expect(Object.keys((edit.inputSchema as { properties: object }).properties)).toEqual(['link', 'chat', 'id', 'op', 'request_json', 'content', 'account']);
    // "content", the whole new text in Markdown, takes about 100 bytes of it.
    expect(bytes(edit)).toBeLessThanOrEqual(1_620);
    const reference = await writer.call('tg_edit_post', { op: 'capabilities' });
    expect(reference.isError).toBe(false);
    expect(reference.text).toContain('- replace_range {"find":"teh","replacement":"the"}');
    expect(bytes(reference.text)).toBeLessThanOrEqual(2_900);
    await writer.close();
  });

  it('a profile with one account is not offered the choice of account, and may still name it', async () => {
    gw.storage.accounts.revoke('user_b', 'user_b');
    const single = await gw.client('user_b', ['core', 'discover', 'analytics', 'index', 'write']);
    const tools = await single.tools();
    expect(bytes({ tools })).toBeLessThanOrEqual(26_700);
    expect(tools.filter(tool => Object.hasOwn((tool.inputSchema as { properties?: object }).properties ?? {}, 'account')).map(tool => tool.name)).toEqual([]);
    const status = await single.call('tg_status', {});
    expect(status.isError).toBe(false);
    const named = await single.call('tg_list_topics', { chat: '@fixture_market', account: 'agent' });
    expect(named.text).not.toContain('Ignored argument');
    // A hidden argument is checked as an advertised one is.
    const wrong = await single.call('tg_list_topics', { chat: '@fixture_market', account: 5 });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('Invalid argument "account"');
    const other = await single.call('tg_list_topics', { chat: '@fixture_market', account: 'user_a' });
    expect(other.text).toContain('Account "user_a" is not available to you.');
    await single.close();
  });

  it('a profile that cannot edit is not offered the edit views of tg_get_message, and may still name one', async () => {
    const reader = await gw.client('user_a', ['core']);
    const schema = (await reader.tools()).find(tool => tool.name === 'tg_get_message')!.inputSchema as { properties: object };
    expect(Object.keys(schema.properties)).not.toContain('view');
    const named = await reader.call('tg_get_message', { chat: '@fixture_channel', view: 'scheduled' });
    expect(named.text).not.toContain('Ignored argument');
    expect((await reader.call('tg_get_message', { chat: '@fixture_channel', id: 1, view: 'sideways' })).text).toContain('Invalid argument "view"');
    await reader.close();
    const writer = await gw.client('user_a', ['core', 'write']);
    expect(Object.keys(((await writer.tools()).find(tool => tool.name === 'tg_get_message')!.inputSchema as { properties: object }).properties)).toContain('view');
    await writer.close();
  });

  it('a first post of any kind needs one reference call, one preparation and one confirmation', async () => {
    const writer = await gw.client('user_a', ['core', 'write']);
    // The index gives a call of each kind and the settings every kind takes; nothing in it needs Telegram.
    const index = await writer.call('tg_send', { op: 'capabilities' });
    const kind = await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"text"}' });
    expect(index.text).toContain('- media: {"media":"https://a.example/chart.png"}');
    expect(index.text).toContain('schedule: "2h", "2030-01-15T09:00:00Z" or {"in":"2h","repeat":"1w"}');
    expect(index.text).toContain('link_preview: "auto" for a link card (off by default)');
    // The grammar of Markdown, HTML and entities is fetched only by a session that needs more than the content description gives.
    expect(index.text).not.toContain('kind=text: one message.');
    // Each ceiling sits a few percent above the measured size, so a reference that grows is noticed.
    expect(bytes(index.text)).toBeLessThanOrEqual(2_800);
    expect(bytes(kind.text)).toBeLessThanOrEqual(2_800);
    // The index of a gateway without downloads by URL, the default, fits the same ceiling.
    gw.config.urlFiles = false;
    expect(bytes((await writer.call('tg_send', { op: 'capabilities' })).text)).toBeLessThanOrEqual(2_800);
    gw.config.urlFiles = true;
    // The media reference is fetched only by a session that sends a file.
    expect(index.text).not.toContain('kind=media: one message');
    const media = await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"media"}' });
    expect(bytes(media.text)).toBeLessThanOrEqual(2_260);
    // The reference tells the model how to stage a file and what the confirmation of a long upload answers, in the words the gateway uses.
    expect(index.text).toContain('tg-mcp upload --client <codex|claude|cursor|hermes|opencode|openclaw> <file>...');
    expect(media.text).toContain('tg_confirm answers "Confirmed and still running"');
    // An album has its own reference, fetched only by a session that sends one.
    expect(index.text).not.toContain('kind=album: 2 to 10');
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"album"}' })).text)).toBeLessThanOrEqual(1_760);
    // A poll, a contact, a location and a dice add their names to the index and nothing to the catalog.
    for (const [kind, ceiling] of [['poll', 2_250], ['contact', 560], ['location', 780], ['dice', 520], ['parts', 1_680]] as const) {
      expect(index.text, kind).not.toContain(`kind=${kind}:`);
      expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: JSON.stringify({ kind }) })).text), kind).toBeLessThanOrEqual(ceiling);
    }
    // A forward has a reference of its own, fetched only by a session that forwards.
    expect(index.text).not.toContain('kind=forward:');
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"forward"}' })).text)).toBeLessThanOrEqual(1_220);
    // Reply targets beyond a message of the chat have a reference of their own, fetched only by a session that needs one.
    expect(index.text).not.toContain('comment_on: a post ID');
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"routes"}' })).text)).toBeLessThanOrEqual(2_500);
    // A suggested post has a reference of its own, fetched only by a session that suggests or answers one.
    expect(index.text).not.toContain('op=suggestion');
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"suggest"}' })).text)).toBeLessThanOrEqual(1_400);
    // A rich message has a reference of its own in Markdown, fetched only by a session that sends one; its JSON blocks and its HTML
    // are fetched apart, by a session that writes it that way.
    expect(index.text).not.toContain('kind=rich:');
    const rich = (await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"rich"}' })).text;
    expect(bytes(rich)).toBeLessThanOrEqual(3_950);
    expect(rich).toContain('--rich post.md stages the files a saved post');
    expect(rich).toContain('{"kind":"rich_json"}');
    expect(rich).not.toContain('JSON blocks: {"type":...}');
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"rich_json"}' })).text)).toBeLessThanOrEqual(1_350);
    expect(bytes((await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"rich_html"}' })).text)).toBeLessThanOrEqual(1_450);
    expect(gw.tg.calls).toHaveLength(0);
    await writer.close();
  });
});

describe('arguments taken without being advertised', () => {
  it('are never also advertised, so each argument has one schema', () => {
    for (const tool of [...CORE_TOOLS, ...DISCOVER_TOOLS, ...ANALYTICS_TOOLS, ...INDEX_TOOLS, ...WRITE_TOOLS]) {
      expect(Object.keys(tool.hiddenInput ?? {}).filter(key => Object.hasOwn(tool.input, key)), tool.name).toEqual([]);
    }
    expect(() => defineTool({
      name: 'tg_twice', toolset: 'core', title: 'Twice', description: 'Twice.', readOnly: true,
      input: { limit: z.number().optional() }, hiddenInput: { limit: z.string().optional() },
      handler: async () => ({ text: '' }),
    })).toThrow('tg_twice: limit is both in input and in hiddenInput.');
  });
});
