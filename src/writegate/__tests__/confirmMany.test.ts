import { Api } from 'teleproto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage } from '../../__tests__/helpers/fakeTg.js';

// tg_confirm with approval_ids over requests of several tools: an edit of a post that fails stops what comes after it.
const link = 'https://t.me/fixture_channel/42';
const text = 'see here https://t.me/old';
const channel = rawChannel(500, { username: 'fixture_channel' });
let gw: TestGateway;
let client: TestClient;
let post: Record<string, unknown>;

beforeEach(async () => {
  gw = makeTestGateway({ ownerToolsets: true });
  gw.storage.users.update('user_a', { managedWrites: true });
  client = await gw.client('user_a', ['core', 'write']);
  post = rawMessage(500, 42, { message: text, post: true, entities: [new Api.MessageEntityTextUrl({ offset: 4, length: 4, url: 'https://t.me/old' })] });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { channelId: 500n }, chats: [channel] }));
  gw.tg.on('channels.GetMessages', () => ({ messages: [post], chats: [channel] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.EditMessage', req => { post.entities = req.entities; post.message = req.message; post.editDate = 123; return { className: 'Updates', updates: [] }; });
  gw.tg.on('messages.SendReaction', () => ({ className: 'Updates', updates: [] }));
});
afterEach(async () => { await client.close(); gw.cleanup(); });

it('stops at an edit of a post that fails, and sets no reaction after it', async () => {
  const edit = await client.call('tg_edit_post', { response_format: 'structured',  link, op: 'replace_link_url', request_json: JSON.stringify({ old_url: 'https://t.me/old', new_url: 'https://t.me/new' }) });
  const editId = edit.structured!.approval_id as string;
  const react = await client.call('tg_manage', { op: 'react', link, emoji: '👍' });
  const reactId = react.text.match(/approval_id (ap_[0-9a-f]+)/)![1]!;
  // The post changes after the preview: the edit stops with nothing changed.
  post.message = 'see here, now https://t.me/old';
  post.editDate = 99;
  const both = await client.call('tg_confirm', { approval_ids: [editId, reactId] });
  expect(both.isError, both.text).toBe(true);
  expect(both.text).toContain(`Not confirmed after ${editId}: ${reactId}.`);
  expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  expect(gw.tg.callsOf('messages.SendReaction')).toHaveLength(0);
  // Each request answers in the structured results too, the edit with its own fields.
  const results = both.structured?.results as Array<Record<string, unknown>>;
  expect(results.map(result => result.approval_id)).toEqual([editId]);
  expect(results[0]!.structured).toMatchObject({ state: 'failed' });
});

it('confirms an edit asked for in text with a reaction, each answering in text, and no structured results', async () => {
  const edit = await client.call('tg_edit_post', { link, op: 'replace_link_url', request_json: JSON.stringify({ old_url: 'https://t.me/old', new_url: 'https://t.me/new' }) });
  const editId = /approval_id: (ap_[0-9a-f]+)/.exec(edit.text)![1]!;
  const react = await client.call('tg_manage', { op: 'react', link, emoji: '👍' });
  const reactId = react.text.match(/approval_id (ap_[0-9a-f]+)/)![1]!;
  const both = await client.call('tg_confirm', { approval_ids: [editId, reactId] });
  expect(both.isError, both.text).toBe(false);
  expect(both.text).toContain(`${editId}: Edit status.`);
  expect(both.text).toContain('outcome: verified');
  expect(both.text).toContain(`${reactId}: Done: Reaction 👍 is set`);
  expect(both.structured).toBeUndefined();
});

it('answers a request prepared before its form was marked in text and in structured fields, as edits then answered', async () => {
  const edit = await client.call('tg_edit_post', { link, op: 'replace_link_url', request_json: JSON.stringify({ old_url: 'https://t.me/old', new_url: 'https://t.me/new' }) });
  const editId = /approval_id: (ap_[0-9a-f]+)/.exec(edit.text)![1]!;
  const { store } = gw.services.writeGate;
  const { structured: _mark, ...older } = store.getApproval(editId)!.payload;
  store.updateApproval(editId, { payload: older });
  const done = await client.call('tg_confirm', { approval_id: editId });
  expect(done.isError, done.text).toBe(false);
  expect(done.text).toContain('outcome: verified');
  expect(done.structured).toMatchObject({ approval_id: editId, state: 'executed' });
});
