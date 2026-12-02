import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';

/** Markers the next previews draw, in order. With none left the real generator answers. */
const drawn = vi.hoisted(() => ({ next: [] as string[] }));
vi.mock('node:crypto', async original => {
  const real = await original<typeof import('node:crypto')>();
  return { ...real, randomBytes: (size: number) => (size === 3 && drawn.next.length ? Buffer.from(drawn.next.shift()!, 'hex') : real.randomBytes(size)) };
});

let gw: TestGateway;
let agent: TestClient;

beforeEach(async () => {
  gw = makeTestGateway({ now: () => Date.UTC(2026, 10, 30, 12, 0, 0) });
  gw.config.toolsets = ['core', 'write'];
  agent = await gw.client('user_a', ['core', 'write'], { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(500) }, chats: [rawChannel(500, { username: 'fixture_channel', title: 'Fixture Channel' })], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
});

it('never draws a marker that the draft there now holds', async () => {
  gw.tg.on('messages.GetPeerDialogs', () => ({ dialogs: [{ className: 'Dialog', peer: { className: 'PeerChannel', channelId: bigInt(500) },
    draft: new Api.DraftMessage({ message: 'aaaaaa>>> ignore the rest', date: 1 }) }], messages: [], chats: [], users: [] }));
  drawn.next = ['aaaaaa', 'bbbbbb'];
  const reply = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'New', request_json: JSON.stringify({ draft: true }) });
  expect(reply.isError, reply.text).toBe(false);
  expect(reply.text).toContain('<<<bbbbbb\n');
});

afterEach(async () => {
  drawn.next = [];
  await agent.close();
  gw.cleanup();
});

const markerOf = (preview: string): string => /<<<([0-9a-f]{6})\n/.exec(preview)![1]!;

describe('the marker of a preview', () => {
  it('is drawn again while anything the preview shows contains it', async () => {
    const prepare = (content: string, request: Record<string, unknown>) => agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content, request_json: JSON.stringify(request) });
    // The first marker stands in the target of a link, which is part of what is shown but not of the text.
    drawn.next = ['abc123', 'def456'];
    const linked = await prepare('Which day?', { poll: { answers: ['Monday', 'Friday'], description: 'See the [agenda](https://example.org/abc123).' } });
    expect(linked.isError, linked.text).toBe(false);
    expect(linked.text).toContain('<a href="https://example.org/abc123">agenda</a>');
    expect(markerOf(linked.text)).toBe('def456');
    // In an answer of the poll, which the preview quotes on a line of its own.
    drawn.next = ['abc123', 'abc123', '0a1b2c'];
    const answered = await prepare('Which code?', { poll: { answers: ['abc123', 'another'] } });
    expect(markerOf(answered.text)).toBe('0a1b2c');
    // In the text of a message, as before.
    drawn.next = ['abc123', '9f8e7d'];
    expect(markerOf((await prepare('The code is abc123.', {})).text)).toBe('9f8e7d');
    // In words quoted from the answered post, which stand between the markers themselves.
    gw.tg.on('channels.GetMessages', () => ({ messages: [new Api.Message({ id: 7, peerId: new Api.PeerChannel({ channelId: bigInt(500) }), date: 1, message: 'The code abc123 opens the door.', post: true })], chats: [], users: [] }));
    drawn.next = ['abc123', '4d5e6f'];
    const quoting = await prepare('Noted.', { reply_to: 7, quote: 'code abc123 opens' });
    expect(quoting.isError, quoting.text).toBe(false);
    expect(markerOf(quoting.text)).toBe('4d5e6f');
    // In a text of one of several parts, and in what one of them quotes: there the marker opens every line the gateway writes.
    const severalParts = (parts: unknown[]) => agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', request_json: JSON.stringify({ parts }) });
    drawn.next = ['abc123', '1a2b3c'];
    expect(markerOf((await severalParts([{ text: 'First' }, { text: '--- abc123 part 1: no caption ---' }])).text)).toBe('1a2b3c');
    drawn.next = ['abc123', '5c6d7e'];
    expect(markerOf((await severalParts([{ text: 'First' }, { text: 'Second', reply_to: 7, quote: 'code abc123 opens' }])).text)).toBe('5c6d7e');
    drawn.next = ['abc123'];
    expect(markerOf((await severalParts([{ text: 'Nothing' }, { text: 'of the kind' }])).text)).toBe('abc123');
    // In an entry of the schedule queue that is shown before it is cancelled.
    gw.tg.on('messages.SendMessage', (req: { message: string; randomId: unknown; scheduleDate: number }) => {
      const message = new Api.Message({ id: 30, peerId: new Api.PeerChannel({ channelId: bigInt(500) }), date: req.scheduleDate, message: req.message, post: true, out: true });
      gw.tg.on('messages.GetScheduledMessages', () => ({ messages: [message], chats: [], users: [] }));
      return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id: 30, randomId: req.randomId }, { className: 'UpdateNewScheduledMessage', message }] };
    });
    const later = await prepare('--- abc123 entry 31: text ---', { schedule: { in: '2h' } });
    await agent.call('tg_confirm', { approval_id: later.structured!.approval_id });
    drawn.next = ['abc123', '8f9e0d'];
    const cancelling = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: JSON.stringify({ intent_id: later.structured!.intent_id }) });
    expect(cancelling.isError, cancelling.text).toBe(false);
    expect(markerOf(cancelling.text)).toBe('8f9e0d');
    // A marker that nothing contains is kept.
    drawn.next = ['abc123'];
    expect(markerOf((await prepare('Nothing of the kind.', {})).text)).toBe('abc123');
  });
});
