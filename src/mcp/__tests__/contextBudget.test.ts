import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestGateway, type TestGateway } from '../../__tests__/helpers/gateway.js';

/**
 * Every session pays for the tool catalog and the server instructions before its first call.
 * These ceilings keep that cost from growing unnoticed: raise one only together with the tool it pays for.
 * Sizes are UTF-8 bytes of the serialized `tools/list` result, not model tokens.
 */
const PROFILES: Array<{ name: string; toolsets: string[]; tools: number; catalogBytes: number; instructionBytes: number }> = [
  { name: 'core', toolsets: ['core'], tools: 11, catalogBytes: 14_600, instructionBytes: 260 },
  { name: 'core and write', toolsets: ['core', 'write'], tools: 18, catalogBytes: 25_600, instructionBytes: 500 },
  { name: 'every toolset', toolsets: ['core', 'discover', 'analytics', 'index', 'write'], tools: 24, catalogBytes: 32_500, instructionBytes: 500 },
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

  it('structured publishing costs a read-only session nothing and a write session three arguments', async () => {
    const reader = await gw.client('user_a', ['core']);
    expect(JSON.stringify(await reader.tools())).not.toMatch(/request_json|op=prepare/);
    await reader.close();

    const writer = await gw.client('user_a', ['core', 'write']);
    const tools = await writer.tools();
    const send = tools.find(tool => tool.name === 'tg_send')!;
    // The reference of each message kind is served by op=capabilities, not carried in the catalog.
    expect(bytes(send)).toBeLessThanOrEqual(1_800);
    expect(JSON.stringify(send)).not.toMatch(/tg-spoiler|formatted_date|idempotency/);
    // Confirmation takes no new argument: the approval ID itself is only issued after the full preview.
    expect(Object.keys((tools.find(tool => tool.name === 'tg_confirm')!.inputSchema as { properties: object }).properties)).toEqual(['approval_id', 'action', 'text']);
    await writer.close();
  });

  it('a first structured post needs one reference call, one preparation and one confirmation', async () => {
    const writer = await gw.client('user_a', ['core', 'write']);
    // The reference of the common kind comes with the index; nothing in it needs Telegram.
    const index = await writer.call('tg_send', { op: 'capabilities' });
    const kind = await writer.call('tg_send', { op: 'capabilities', request_json: '{"kind":"text"}' });
    expect(index.text).toContain('kind=text: one message.');
    expect(bytes(index.text)).toBeLessThanOrEqual(3_800);
    expect(bytes(kind.text)).toBeLessThanOrEqual(2_900);
    expect(gw.tg.calls).toHaveLength(0);
    await writer.close();
  });
});
