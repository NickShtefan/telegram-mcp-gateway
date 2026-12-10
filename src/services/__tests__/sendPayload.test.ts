import { describe, expect, it } from 'vitest';
import { autoKey, canonicalJson, fileNameProblem, idempotencyLookups, labelProblem, NAMESPACE_MS, namespaceOf, parseAssetRequest, parseLookupRequest, parsePrepareRequest,
  parseStrictJson, planAttachments, planDigest, planMessages, pollContent, requestFingerprint, resolveSchedule, retainedSince, type AlbumPlan, type MediaPlan, type PollSpec, type SendPlan, type TextPlan } from '../sendPayload.js';

const failure = (run: () => unknown): string => {
  try { run(); } catch (err) { return `${(err as { code?: string }).code}: ${(err as Error).message}`; }
  throw new Error('expected an error');
};

describe('strict request JSON', () => {
  it('parses ordinary JSON exactly like JSON.parse', () => {
    const source = '{"a":[1,-2.5,1e3,true,false,null,"x\\n\\u00e9 \\ud83d\\ude00"],"b":{"c":{}},"d":""}';
    expect(parseStrictJson(source)).toEqual(JSON.parse(source));
    expect(parseStrictJson(' [ ] ')).toEqual([]);
  });

  it('refuses duplicate keys at any depth instead of keeping the last one', () => {
    expect(failure(() => parseStrictJson('{"silent":false,"silent":true}'))).toContain('duplicate key "silent" at position');
    expect(failure(() => parseStrictJson('{"schedule":{"at":"a","at":"b"}}'))).toContain('duplicate key "at"');
    // The same key spelled with an escape is still the same key.
    expect(failure(() => parseStrictJson('{"kind":"text","k\\u0069nd":"rich"}'))).toContain('duplicate key "kind"');
  });

  it('refuses integers JSON cannot carry exactly, nonfinite numbers and malformed text', () => {
    expect(failure(() => parseStrictJson('{"id":9007199254740993}'))).toContain('integer too large for a JSON number; pass large IDs as decimal strings');
    expect(parseStrictJson('{"id":"9007199254740993","n":9007199254740991}')).toEqual({ id: '9007199254740993', n: 9007199254740991 });
    expect(failure(() => parseStrictJson('{"n":1e999}'))).toContain('number out of range');
    for (const bad of ['{"n":NaN}', '{"n":Infinity}', '{"n":01}', "{'a':1}", '{"a":1,}', '{"a":1} x', '{"a":"\t"}', '', '{"a":"\\x"}']) {
      expect(failure(() => parseStrictJson(bad)), bad).toContain('INVALID_ARGUMENT: request_json is not valid');
    }
    expect(failure(() => parseStrictJson('{"a":"\\ud83d"}'))).toContain('unpaired UTF-16 surrogate');
    expect(failure(() => parseStrictJson('['.repeat(30) + ']'.repeat(30)))).toContain('nesting deeper than 24 levels');
    expect(failure(() => parseStrictJson('"' + 'x'.repeat(600_000) + '"'))).toContain('Pass long text in "content"');
  });

  it('does not let __proto__ reach an object prototype', () => {
    const parsed = parseStrictJson('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(parsed)).toEqual(['__proto__', 'a']);
    expect(failure(() => parsePrepareRequest('{"__proto__":{"polluted":true}}'))).toContain('unknown key "__proto__"');
  });
});

describe('prepare request', () => {
  it('accepts an absent request and every documented key', () => {
    expect(parsePrepareRequest(undefined)).toEqual({ kind: 'text' });
    expect(parsePrepareRequest('  ')).toEqual({ kind: 'text' });
    // Naming an asset selects the media kind.
    expect(parsePrepareRequest('{"media":"as_0123456789ab","spoiler":true}')).toEqual({ kind: 'media', media: 'as_0123456789ab', spoiler: true });
    const full = { schema_version: 1, kind: 'text', format: 'plain', entities: [{ type: 'bold', offset: 0, length: 2 }], link_preview: 'https://example.org/a',
      preview_size: 'large', preview_position: 'top', reply_to: 5, topic: 7, silent: true, clear_draft: true, schedule: { in: '2h' },
      verify: 'receipt_only', idempotency_key: 'post-1' };
    expect(parsePrepareRequest(JSON.stringify(full))).toEqual(full);
  });

  it('names the unknown key and lists the valid ones', () => {
    const message = failure(() => parsePrepareRequest('{"replyTo":5}'));
    expect(message).toContain('INVALID_ARGUMENT: request_json: unknown key "replyTo". Keys: schema_version, kind, format, entities');
    expect(message).toContain('reply_to');
    expect(failure(() => parsePrepareRequest('{"schedule":{"when":"x"}}'))).toContain('request_json.schedule: unknown key "when"');
  });

  it('points at the wrong value', () => {
    expect(parsePrepareRequest('{"reply_to":"5"}')).toMatchObject({ reply_to: 5 });
    for (const link of ['https://t.me/news/5', 't.me/news/5', 'tg://resolve?domain=news&post=5', 'tg:resolve?domain=news&post=5']) {
      expect(parsePrepareRequest(JSON.stringify({ reply_to: link }))).toMatchObject({ reply_link: link });
    }
    expect(failure(() => parsePrepareRequest('{"forward":{"from":"@a","ids":[1]}}', { link: 'https://t.me/news/5', messageId: 5 }))).toContain('"chat" is a link to message 5: a forward goes to a chat');
    expect(failure(() => parsePrepareRequest('{"reply_to":true}'))).toContain('request_json.reply_to:');
    expect(failure(() => parsePrepareRequest('{"entities":[{"type":"url","offset":0,"length":1}],"format":"plain"}'))).toContain('request_json.entities.0.type:');
    expect(failure(() => parsePrepareRequest('{"schema_version":2}'))).toContain('request_json.schema_version:');
    expect(failure(() => parsePrepareRequest('{"kind":"html"}'))).toContain('request_json.kind:');
    expect(failure(() => parsePrepareRequest('[1]'))).toContain('request_json must be a JSON object');
  });

  it('keeps the keys of each kind apart', () => {
    expect(failure(() => parsePrepareRequest('{"spoiler":true}'))).toContain('request_json.spoiler belongs to "kind":"media"');
    expect(failure(() => parsePrepareRequest('{"kind":"text","media":"as_0123456789ab"}'))).toContain('request_json.media belongs to "kind":"media"');
    expect(failure(() => parsePrepareRequest('{"kind":"media"}'))).toContain('"kind":"media" needs "media"');
    expect(failure(() => parsePrepareRequest('{"media":"chart.png"}'))).toContain('expected an asset ID such as as_1a2b3c4d5e6f, printed by tg-mcp upload');
    expect(failure(() => parsePrepareRequest('{"media":"as_0123456789ab","link_preview":"auto"}'))).toContain('A media message carries no link card');
    expect(failure(() => parsePrepareRequest('{"media":"as_0123456789ab","filename":"a/b.pdf"}'))).toContain('file name without path separators');
    expect(failure(() => parsePrepareRequest('{"media":"as_0123456789ab","ttl_seconds":10,"schedule":{"in":"2h"}}'))).toContain('Self-destructing media cannot be scheduled');
    expect(failure(() => parsePrepareRequest('{"media":"as_0123456789ab","as":"gif"}'))).toContain('request_json.as:');
  });

  it('refuses combinations that would be silently ignored', () => {
    expect(failure(() => parsePrepareRequest('{"entities":[{"type":"bold","offset":0,"length":1}]}'))).toContain('entities needs "format":"plain"');
    expect(failure(() => parsePrepareRequest('{"preview_size":"small"}'))).toContain('need link_preview set to "auto" or a URL');
    expect(failure(() => parsePrepareRequest('{"link_preview":"off","preview_position":"top"}'))).toContain('need link_preview');
    expect(failure(() => parsePrepareRequest('{"schedule":{}}'))).toContain('exactly one of "at"');
    expect(failure(() => parsePrepareRequest('{"schedule":{"at":"2026-12-05T09:00:00Z","in":"2h"}}'))).toContain('exactly one of "at"');
    expect(failure(() => parsePrepareRequest('{"schedule":{"in":"2h","when_online":true}}'))).toContain('exactly one of "at"');
    expect(failure(() => parsePrepareRequest('{"schedule":{"when_online":false}}'))).toContain('request_json.schedule.when_online');
  });

  it('reads "when_online" written as a word, and a repeat only with its acknowledgement', () => {
    for (const written of ['when_online', 'when online', 'When-Online']) expect(parsePrepareRequest(JSON.stringify({ schedule: written })).schedule).toEqual({ when_online: true });
    expect(parsePrepareRequest('{"schedule":{"in":"2h","repeat":"weekly","acknowledge_unbounded":true}}').schedule).toEqual({ in: '2h', repeat: 'weekly', acknowledge_unbounded: true });
    // The acknowledgement is taken from older callers and is no longer needed: the preview says the series has no end.
    expect(parsePrepareRequest('{"schedule":{"in":"2h","repeat":"weekly"}}').schedule).toEqual({ in: '2h', repeat: 'weekly' });
    // false would say the series was not meant: it is refused, as it always was.
    expect(failure(() => parsePrepareRequest('{"schedule":{"in":"2h","repeat":"1w","acknowledge_unbounded":false}}'))).toContain('acknowledge_unbounded');
    expect(failure(() => parsePrepareRequest('{"schedule":{"in":"2h","repeat":"6h","acknowledge_unbounded":true}}'))).toContain('schedule.repeat is a period Telegram repeats by');
    // Written next to the schedule, the period and its acknowledgement are read as part of it.
    expect(parsePrepareRequest('{"schedule":{"at":"2030-01-15T09:00:00Z"},"repeat":"1w","acknowledge_unbounded":true}').schedule).toEqual({ at: '2030-01-15T09:00:00Z', repeat: '1w', acknowledge_unbounded: true });
    expect(parsePrepareRequest('{"schedule":"2h","repeat":"1w","acknowledge_unbounded":true}').schedule).toEqual({ in: '2h', repeat: '1w', acknowledge_unbounded: true });
    expect(parsePrepareRequest('{"schedule":{"in":"2h","repeat":"1w"},"acknowledge_unbounded":true}').schedule).toEqual({ in: '2h', repeat: '1w', acknowledge_unbounded: true });
    expect(failure(() => parsePrepareRequest('{"repeat":"1w","acknowledge_unbounded":true}'))).toContain('request_json.repeat belongs to "schedule", next to "at" or "in"');
    expect(failure(() => parsePrepareRequest('{"schedule":{"in":"2h","repeat":"1d"},"repeat":"1w","acknowledge_unbounded":true}'))).toContain('request_json.repeat is given twice');
  });

  it('validates intent lookups', () => {
    expect(parseLookupRequest('{"intent_id":"in_0123456789ab","page":2}')).toEqual({ intent_id: 'in_0123456789ab', page: 2 });
    expect(failure(() => parseLookupRequest('{"intent_id":"ap_0123456789"}'))).toContain('expected an intent ID such as in_1a2b3c4d5e6f');
    expect(failure(() => parseLookupRequest('{}'))).toContain('request_json needs "intent_id"');
    expect(parseLookupRequest('{"approval_id":"ap_0123456789"}')).toEqual({ approval_id: 'ap_0123456789' });
  });
});

describe('schedule resolution', () => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);

  it('resolves delays and absolute times to fixed Unix seconds', () => {
    expect(resolveSchedule({ in: '30m' }, now)).toBe(now / 1000 + 1800);
    expect(resolveSchedule({ in: '2h' }, now)).toBe(now / 1000 + 7200);
    expect(resolveSchedule({ in: '1w' }, now)).toBe(now / 1000 + 604800);
    const nine = Date.UTC(2026, 11, 5, 9, 0, 0) / 1000;
    for (const at of ['2026-12-05T09:00:00Z', '2026-12-05 09:00', '2026-12-05T11:00:00+02:00', '2026-12-05T11:00+0200', String(nine)]) {
      expect(resolveSchedule({ at }, now), at).toBe(nine);
    }
    expect(resolveSchedule({ at: nine }, now)).toBe(nine);
  });

  it('refuses dates without a time, impossible dates and unknown delay units', () => {
    for (const at of ['2026-12-05', 'tomorrow', '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '09:00']) {
      expect(failure(() => resolveSchedule({ at }, now)), at).toContain('schedule.at is a date-time');
    }
    for (const delay of ['2', '2y', 'soon', '6mo', '2H', '1M']) expect(failure(() => resolveSchedule({ in: delay }, now)), delay).toContain('schedule.in is a delay in lowercase units');
    for (const at of [now, String(now)]) expect(failure(() => resolveSchedule({ at }, now)), String(at)).toContain('looks like milliseconds');
  });
});

describe('plan digest', () => {
  const plan: TextPlan = { contract: 1, kind: 'text', account: 'agent', telegram_user_id: '1001', chat: '-1000000000500', text: 'Hello', entities: [],
    link_preview: null, reply_to: null, topic: null, silent: false, clear_draft: false, schedule_at: null, verify: 'required', max_stars: 0 };

  it('is independent of key order and changes with every approved field', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    const reordered = Object.fromEntries(Object.entries(plan).reverse()) as unknown as TextPlan;
    expect(planDigest(reordered)).toBe(planDigest(plan));
    const variants: Array<Partial<TextPlan>> = [{ text: 'Hello!' }, { chat: '-1000000000501' }, { account: 'user_a' }, { telegram_user_id: '1002' },
      { silent: true }, { schedule_at: 1790000000 }, { verify: 'receipt_only' }, { reply_to: 5 }, { topic: 9 }, { clear_draft: true },
      { entities: [{ type: 'bold', offset: 0, length: 5 }] }, { link_preview: { url: 'https://example.org/', size: 'auto', position: 'bottom' } }];
    const digests = new Set(variants.map(change => planDigest({ ...plan, ...change })));
    expect(digests.size).toBe(variants.length);
    expect(digests.has(planDigest(plan))).toBe(false);
  });

  it('identifies a file by its content and presentation, not by the staging handle it is read from', () => {
    const { link_preview: _card, ...common } = plan;
    const media: MediaPlan = { ...common, kind: 'media', caption_above: false, media: { asset: 'as_0123456789ab', sha256: 'a'.repeat(64), bytes: 5000, filename: 'chart.png',
      as: 'photo', mime: 'image/png', width: 640, height: 400, duration: null, spoiler: false, title: null, performer: null, ttl_seconds: null } };
    // The same bytes staged again get another handle: that is where the file is read from, not what was approved.
    expect(planDigest({ ...media, media: { ...media.media, asset: 'as_ba9876543210' } })).toBe(planDigest(media));
    const changes: Array<Partial<MediaPlan['media']>> = [{ sha256: 'b'.repeat(64) }, { bytes: 5001 }, { filename: 'other.png' }, { as: 'document' }, { mime: 'image/jpeg' },
      { width: 641 }, { height: 401 }, { duration: 3 }, { spoiler: true }, { title: 'T' }, { performer: 'P' }, { ttl_seconds: 10 }];
    const digests = new Set(changes.map(change => planDigest({ ...media, media: { ...media.media, ...change } })));
    digests.add(planDigest({ ...media, caption_above: true }));
    expect(digests.size).toBe(changes.length + 1);
    expect(digests.has(planDigest(media))).toBe(false);
  });
});

describe('request fingerprint', () => {
  const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000500', text: 'Hello', entities: [] };

  it('is the request as written: a relative schedule does not depend on the clock', () => {
    const relative = requestFingerprint({ ...base, request: { schedule: { in: '2h' } } });
    expect(requestFingerprint({ ...base, request: { schedule: { in: '120m' } } })).toBe(relative);
    expect(requestFingerprint({ ...base, request: { schedule: { in: '3h' } } })).not.toBe(relative);
    expect(requestFingerprint({ ...base, request: { schedule: { at: '2026-12-05T09:00:00Z' } } })).toBe(requestFingerprint({ ...base, request: { schedule: { at: 1796461200 } } }));
    // Defaults written out are the same request as defaults left out; the client key is not part of it.
    expect(requestFingerprint({ ...base, request: { link_preview: 'off', silent: false, verify: 'required', kind: 'text', idempotency_key: 'k' } })).toBe(requestFingerprint({ ...base, request: {} }));
    const variants = [{ text: 'Hello!' }, { chat: '-1000000000501' }, { account: 'other' }, { telegramUserId: '1002' }, { entities: [{ type: 'bold', offset: 0, length: 5 }] }];
    expect(new Set(variants.map(change => requestFingerprint({ ...base, ...change, request: {} }))).size).toBe(variants.length);
    for (const request of [{ silent: true }, { reply_to: 5 }, { topic: 2 }, { link_preview: 'auto' }, { verify: 'receipt_only' as const }, { clear_draft: true }]) {
      expect(requestFingerprint({ ...base, request })).not.toBe(requestFingerprint({ ...base, request: {} }));
    }
  });

  it('tells a series and a message for when the recipient is online from a message at one time', () => {
    const once = requestFingerprint({ ...base, request: { schedule: { in: '2h' } } });
    const weekly = requestFingerprint({ ...base, request: { schedule: { in: '2h', repeat: '1w', acknowledge_unbounded: true } } });
    expect(weekly).not.toBe(once);
    // The period is the request, not its spelling.
    expect(requestFingerprint({ ...base, request: { schedule: { in: '2h', repeat: 'weekly', acknowledge_unbounded: true } } })).toBe(weekly);
    expect(requestFingerprint({ ...base, request: { schedule: { in: '2h', repeat: 86_400, acknowledge_unbounded: true } } })).not.toBe(weekly);
    expect(requestFingerprint({ ...base, request: { schedule: { when_online: true } } })).not.toBe(requestFingerprint({ ...base, request: {} }));
  });

  it('follows the content of the staged file: another handle for the same bytes is the same request', () => {
    const file = { sha256: 'a'.repeat(64), bytes: 5000, filename: 'chart.png' };
    const first = requestFingerprint({ ...base, file, request: { media: 'as_0123456789ab' } });
    expect(requestFingerprint({ ...base, file, request: { media: 'as_ba9876543210' } })).toBe(first);
    // The staged name is what the reader sees unless the request names another one.
    expect(requestFingerprint({ ...base, file, request: { media: 'as_0123456789ab', filename: 'chart.png' } })).toBe(first);
    for (const other of [{ ...file, sha256: 'b'.repeat(64) }, { ...file, bytes: 5001 }, { ...file, filename: 'other.png' }]) {
      expect(requestFingerprint({ ...base, file: other, request: { media: 'as_0123456789ab' } })).not.toBe(first);
    }
    for (const option of [{ as: 'document' as const }, { spoiler: true }, { caption_above: true }, { filename: 'new.png' }, { mime: 'image/x-png' }, { title: 'T' }, { performer: 'P' },
      { width: 10 }, { height: 10 }, { duration: 1 }, { ttl_seconds: 5 }]) {
      expect(requestFingerprint({ ...base, file, request: { media: 'as_0123456789ab', ...option } }), JSON.stringify(option)).not.toBe(first);
    }
  });
});

describe('album requests', () => {
  const a = 'as_0123456789ab';
  const b = 'as_ba9876543210';

  it('reads an item as an asset ID or as an object with its own options', () => {
    expect(parsePrepareRequest(JSON.stringify({ album: [a, { media: b, caption: 'Second', spoiler: true }] }))).toEqual({
      kind: 'album', album: [{ media: a }, { media: b, caption: 'Second', spoiler: true }] });
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a] })))).toContain('request_json.album: an album has 2 to 10 items.');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: Array.from({ length: 11 }, () => a) })))).toContain('an album has 2 to 10 items');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, { media: b, as: 'sticker' }] })))).toContain('request_json.album.1.as:');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, { media: b, ttl_seconds: 3 }] })))).toContain('request_json.album.1: unknown key "ttl_seconds"');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, { caption: 'x' }] })))).toContain('request_json.album.1.media:');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, a] })))).toContain(`asset ${a} is already item 1`);
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, { media: b, filename: 'x/y.png' }] })))).toContain('request_json.album.1.filename is a file name without path separators.');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: [a, b], as: 'photo' })))).toContain('request_json.as describes one file: in an album it goes into the item');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ album: 'x' })))).toContain('request_json.album:');
    expect(failure(() => parsePrepareRequest(JSON.stringify({ kind: 'text', album: [a, b] })))).toContain('request_json.album belongs to "kind":"album".');
  });

  it('keeps the fingerprint of a request that names no second file, and tells requests apart by the content of the second file', () => {
    const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000500' };
    const file = { sha256: 'a'.repeat(64), bytes: 5000, filename: 'chart.png' };
    const items = [{ file, text: 'First', entities: [] }, { file: { ...file, sha256: 'b'.repeat(64), filename: 'two.png' }, text: 'Second', entities: [] }];
    // Computed with the release before a cover, a starting second and a moving part existed: a stored request is still recognized.
    expect(requestFingerprint({ ...base, request: parsePrepareRequest('{"silent":true}'), text: 'Hello', entities: [] })).toBe('551f1993d8feb9ebcfcf9e683df09aee1c7f35ff9ee06b613ee3a209b38b50c4');
    expect(requestFingerprint({ ...base, request: parsePrepareRequest('{"media":"as_0123456789ab","spoiler":true}'), text: 'Caption', entities: [], file })).toBe('782a7d6e75003b5f8769aa06ea40eb58fcf4d752fa2a67981f8ef4205f238dff');
    expect(requestFingerprint({ ...base, request: parsePrepareRequest('{"album":["as_0123456789ab",{"media":"as_ba9876543210","caption":"Second"}]}'), text: '', entities: [], album: items }))
      .toBe('2723ebd42532be977930e02f45d34661faede07b00657cda60d8c9cc8a7cf48b');
    expect(requestFingerprint({ ...base, request: parsePrepareRequest('{"reply_to":7,"quote":"words"}'), text: 'Hello', entities: [] })).toBe('1f3bf7f9c1657bd38faa48b49f8a36f69a40b802b790a7e13b3c53097f804d6b');

    const second = (sha: string) => ({ sha256: sha.repeat(64), bytes: 700 });
    const video = (request: string, extra: Record<string, unknown> = {}) => requestFingerprint({ ...base, request: parsePrepareRequest(request), text: '', entities: [], file: { ...file, filename: 'talk.mp4', ...extra } });
    const covered = video('{"media":"as_0123456789ab","cover":"as_ba9876543210","start_at":5}', { cover: second('c') });
    // The handle of the cover is no part of the request; its content, the starting second and the presence of a cover are.
    expect(video('{"media":"as_0123456789ab","cover":"as_111111111111","start_at":5}', { cover: second('c') })).toBe(covered);
    const others = [video('{"media":"as_0123456789ab","cover":"as_ba9876543210","start_at":5}', { cover: second('d') }), video('{"media":"as_0123456789ab","cover":"as_ba9876543210","start_at":6}', { cover: second('c') }),
      video('{"media":"as_0123456789ab","cover":"as_ba9876543210"}', { cover: second('c') }), video('{"media":"as_0123456789ab","start_at":5}'), video('{"media":"as_0123456789ab"}'),
      video('{"media":"as_0123456789ab","motion":"as_ba9876543210"}', { motion: second('c') }), video('{"media":"as_0123456789ab","motion":"as_ba9876543210"}', { motion: second('d') })];
    expect(new Set([covered, ...others]).size).toBe(others.length + 1);
    // The same for the item of an album.
    const album = (request: string, cover?: { sha256: string; bytes: number }) => requestFingerprint({ ...base, request: parsePrepareRequest(request), text: '', entities: [],
      album: [items[0]!, { ...items[1]!, file: { ...items[1]!.file, ...(cover ? { cover } : {}) } }] });
    const withCover = album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","cover":"as_cccccccccccc","start_at":3}]}', second('c'));
    expect(album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","cover":"as_dddddddddddd","start_at":3}]}', second('c'))).toBe(withCover);
    const changed = [album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","cover":"as_cccccccccccc","start_at":3}]}', second('d')),
      album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","cover":"as_cccccccccccc","start_at":4}]}', second('c')),
      album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","cover":"as_cccccccccccc"}]}', second('c')), album('{"album":["as_0123456789ab",{"media":"as_ba9876543210","start_at":3}]}'),
      album('{"album":["as_0123456789ab","as_ba9876543210"]}')];
    expect(new Set([withCover, ...changed]).size).toBe(changed.length + 1);
  });

  it('tells every reply target and route apart, and keeps the fingerprint of a request that names none', () => {
    const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000600', text: 'Hello', entities: [] };
    const print = (request: Record<string, unknown>, extra: Record<string, unknown> = {}) => requestFingerprint({ ...base, request: parsePrepareRequest(JSON.stringify(request)), ...extra });
    // Computed before routes existed: a stored request is still recognized.
    expect(requestFingerprint({ ...base, chat: '-1000000000500', request: parsePrepareRequest('{"reply_to":7,"quote":"words"}') })).toBe('1f3bf7f9c1657bd38faa48b49f8a36f69a40b802b790a7e13b3c53097f804d6b');
    const prints = [print({ reply_to: 7 }), print({ reply_to: { story: 7 } }), print({ reply_to: 7 }, { replyChat: '-1000000000700' }), print({ reply_to: 7 }, { replyChat: '-1000000000800' }),
      print({ reply_to: 7, poll_option: 1 }), print({ reply_to: 7, poll_option: 2 }), print({ reply_to: 7, checklist_item: 1 }),
      print({ comment_on: 30 }, { commentOn: { channel: '-1000000000500', post: 30 } }), print({ comment_on: 31 }, { commentOn: { channel: '-1000000000500', post: 31 } }),
      print({ comment_on: 30, reply_to: 7 }, { commentOn: { channel: '-1000000000500', post: 30 } })];
    expect(new Set(prints).size).toBe(prints.length);
    // The chat of the answered message is read as it was written only to find that chat: the request names it by its key.
    expect(print({ reply_to: { chat: '@other', id: 7 } }, { replyChat: '-1000000000700' })).toBe(print({ reply_to: { chat: -1000000000700, id: 7 } }, { replyChat: '-1000000000700' }));
    expect(parsePrepareRequest('{"reply_to":{"chat":"@other","id":7}}')).toMatchObject({ reply_to: 7, reply_chat: '@other' });
    expect(parsePrepareRequest('{"reply_to":{"story":7}}')).toEqual({ kind: 'text', reply_story: 7 });
  });

  it('identifies a cover and a moving part by their content, and uploads them before the file they belong to', () => {
    const common = { contract: 1 as const, account: 'agent', telegram_user_id: '1001', chat: '-1000000000500', text: 'Hello', entities: [], reply_to: null, topic: null, silent: false,
      clear_draft: false, schedule_at: null, verify: 'required' as const, max_stars: 0 as const };
    const spec = (asset: string, sha: string, filename: string, as: MediaPlan['media']['as']): MediaPlan['media'] => ({ asset, sha256: sha.repeat(64), bytes: 5000, filename, as,
      mime: as === 'photo' ? 'image/png' : 'video/mp4', width: 640, height: 400, duration: as === 'photo' ? null : 12, spoiler: false, title: null, performer: null, ttl_seconds: null });
    const video: MediaPlan = { ...common, kind: 'media', caption_above: false, media: { ...spec('as_0123456789ab', 'a', 'talk.mp4', 'video'), cover: spec('as_ba9876543210', 'b', 'cover.png', 'photo'), start_at: 5 } };
    expect(planAttachments(video).map(file => file.filename)).toEqual(['cover.png', 'talk.mp4']);
    // Other handles for the same bytes are the same message.
    expect(planDigest({ ...video, media: { ...video.media, asset: 'as_111111111111', cover: { ...video.media.cover!, asset: 'as_222222222222' } } })).toBe(planDigest(video));
    const { cover: _cover, ...uncovered } = video.media;
    const { start_at: _start, ...unstarted } = video.media;
    const changes: MediaPlan[] = [
      { ...video, media: { ...video.media, cover: { ...video.media.cover!, sha256: 'c'.repeat(64) } } }, { ...video, media: { ...video.media, start_at: 6 } },
      { ...video, media: uncovered }, { ...video, media: unstarted },
    ];
    const digests = new Set(changes.map(planDigest));
    expect(digests.size).toBe(changes.length);
    expect(digests.has(planDigest(video))).toBe(false);
    // A Live Photo: the moving part is stored before the photo, and is a part of what is approved.
    const live: MediaPlan = { ...common, kind: 'media', caption_above: false, media: { ...spec('as_0123456789ab', 'a', 'still.png', 'photo'), motion: spec('as_ba9876543210', 'b', 'moving.mp4', 'video') } };
    expect(planAttachments(live).map(file => file.filename)).toEqual(['moving.mp4', 'still.png']);
    expect(planDigest({ ...live, media: { ...live.media, motion: { ...live.media.motion!, asset: 'as_333333333333' } } })).toBe(planDigest(live));
    const { motion: _motion, ...still } = live.media;
    expect(planDigest({ ...live, media: still })).not.toBe(planDigest(live));
    expect(planDigest({ ...live, media: { ...live.media, motion: { ...live.media.motion!, bytes: 5001 } } })).not.toBe(planDigest(live));
    // In an album each item brings its cover before itself.
    const album: AlbumPlan = { contract: 1, kind: 'album', account: 'agent', telegram_user_id: '1001', chat: '-1000000000500', reply_to: null, topic: null, silent: false, clear_draft: false,
      schedule_at: null, verify: 'required', max_stars: 0, caption_above: false, items: [{ media: spec('as_aaaaaaaaaaaa', 'd', 'first.png', 'photo'), text: '', entities: [] }, { media: video.media, text: '', entities: [] }] };
    expect(planAttachments(album).map(file => file.filename)).toEqual(['first.png', 'cover.png', 'talk.mp4']);
    expect(planDigest({ ...album, items: [album.items[0]!, { ...album.items[1]!, media: { ...video.media, cover: { ...video.media.cover!, asset: 'as_444444444444' } } }] })).toBe(planDigest(album));
    expect(planDigest({ ...album, items: [album.items[0]!, { ...album.items[1]!, media: uncovered }] })).not.toBe(planDigest(album));
  });

  it('identifies the files of a poll by their content and their place, not by their staging handles', () => {
    const spec = (asset: string, sha: string, filename: string): MediaPlan['media'] => ({ asset, sha256: sha.repeat(64), bytes: 5000, filename, as: 'photo', mime: 'image/png',
      width: 640, height: 400, duration: null, spoiler: false, title: null, performer: null, ttl_seconds: null });
    const bare: PollSpec = { question: 'Which cover?', answers: ['Red', 'Green', 'Blue'], multiple: false, public_voters: false, quiz: true, correct: [1], solution: 'Green.', solution_entities: [],
      open_answers: false, revoting_disabled: false, shuffle: false, hide_results: false, subscribers_only: false, countries: [], close_period: null, close_date: null };
    const poll: PollSpec = { ...bare, media: spec(a, 'a', 'cover.png'), solution_media: spec(b, 'b', 'proof.png'), answer_media: [null, spec('as_cccccccccccc', 'c', 'green.png'), null] };
    const planOf = (value: PollSpec): SendPlan => ({ contract: 1, kind: 'poll', account: 'agent', telegram_user_id: '1001', chat: '-1000000000500', reply_to: null, topic: null, silent: false,
      clear_draft: false, schedule_at: null, verify: 'required', max_stars: 0, text: '', entities: [], poll: value });
    // A poll without files is its own content: plans stored before polls took files keep their digest.
    expect(pollContent(bare)).toStrictEqual(bare);
    expect(planDigest(planOf(bare))).toBe(planDigest(planOf({ ...bare })));
    expect(JSON.stringify(pollContent(poll))).not.toContain('as_');
    expect(pollContent(poll)).toMatchObject({ media: { sha256: 'a'.repeat(64), filename: 'cover.png' }, solution_media: { sha256: 'b'.repeat(64) }, answer_media: [null, { sha256: 'c'.repeat(64) }, null] });
    // Every file the plan uploads, in the order of the upload: the poll's, the explanation's, then the answers'.
    expect(planAttachments(planOf(poll)).map(file => file.filename)).toEqual(['cover.png', 'proof.png', 'green.png']);
    expect(planAttachments(planOf(bare))).toEqual([]);
    // The same bytes staged again get other handles: the poll is the same.
    const restaged: PollSpec = { ...poll, media: { ...poll.media!, asset: 'as_111111111111' }, solution_media: { ...poll.solution_media!, asset: 'as_222222222222' },
      answer_media: [null, { ...poll.answer_media![1]!, asset: 'as_333333333333' }, null] };
    expect(planDigest(planOf(restaged))).toBe(planDigest(planOf(poll)));
    // Another file, another place, another answer or another presentation is another poll.
    const changes: PollSpec[] = [
      bare, { ...poll, media: { ...poll.media!, sha256: 'd'.repeat(64) } }, { ...poll, media: { ...poll.media!, spoiler: true } },
      { ...poll, media: poll.solution_media, solution_media: poll.media }, { ...poll, answer_media: [poll.answer_media![1]!, null, null] },
      { ...poll, answer_media: undefined }, { ...poll, solution_media: undefined },
    ];
    const digests = new Set(changes.map(change => planDigest(planOf(change))));
    expect(digests.size).toBe(changes.length);
    expect(digests.has(planDigest(planOf(poll)))).toBe(false);
  });

  it('identifies an album by the content, order, presentation and caption of its items', () => {
    const spec = (asset: string, sha: string, filename: string): MediaPlan['media'] => ({ asset, sha256: sha.repeat(64), bytes: 5000, filename, as: 'photo', mime: 'image/png',
      width: 640, height: 400, duration: null, spoiler: false, title: null, performer: null, ttl_seconds: null });
    const plan: AlbumPlan = { contract: 1, kind: 'album', account: 'agent', telegram_user_id: '1001', chat: '-1000000000500', reply_to: null, topic: null, silent: false,
      clear_draft: false, schedule_at: null, verify: 'required', max_stars: 0, caption_above: false,
      items: [{ media: spec(a, 'a', 'one.png'), text: 'First', entities: [] }, { media: spec(b, 'b', 'two.png'), text: '', entities: [] }] };
    expect(planMessages(plan).map(message => message.media?.filename)).toEqual(['one.png', 'two.png']);
    // Other staging handles for the same files are the same album.
    const restaged: AlbumPlan = { ...plan, items: plan.items.map((item, index) => ({ ...item, media: { ...item.media, asset: `as_${String(index).repeat(12)}` } })) };
    expect(planDigest(restaged)).toBe(planDigest(plan));
    const changes: AlbumPlan[] = [
      { ...plan, items: [...plan.items].reverse() }, { ...plan, caption_above: true },
      { ...plan, items: [plan.items[0]!, { ...plan.items[1]!, text: 'Second' }] },
      { ...plan, items: [plan.items[0]!, { ...plan.items[1]!, media: { ...plan.items[1]!.media, spoiler: true } }] },
      { ...plan, items: [plan.items[0]!, { ...plan.items[1]!, media: { ...plan.items[1]!.media, sha256: 'c'.repeat(64) } }] },
      { ...plan, items: [...plan.items, { media: spec('as_cccccccccccc', 'c', 'three.png'), text: '', entities: [] }] },
    ];
    const digests = new Set(changes.map(planDigest));
    expect(digests.size).toBe(changes.length);
    expect(digests.has(planDigest(plan))).toBe(false);

    const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000500', text: '', entities: [] };
    const file = (sha: string, filename: string) => ({ sha256: sha.repeat(64), bytes: 5000, filename });
    const items = [{ file: file('a', 'one.png'), text: 'First', entities: [] }, { file: file('b', 'two.png'), text: '', entities: [] }];
    const first = requestFingerprint({ ...base, request: { album: [{ media: a }, { media: b }] }, album: items });
    expect(requestFingerprint({ ...base, request: { album: [{ media: 'as_111111111111' }, { media: 'as_222222222222' }] }, album: items })).toBe(first);
    expect(requestFingerprint({ ...base, request: { album: [{ media: b }, { media: a }] }, album: [...items].reverse() })).not.toBe(first);
    expect(requestFingerprint({ ...base, request: { album: [{ media: a }, { media: b, spoiler: true }] }, album: items })).not.toBe(first);
    expect(requestFingerprint({ ...base, request: { album: [{ media: a }, { media: b }] }, album: [items[0]!, { ...items[1]!, text: 'Second' }] })).not.toBe(first);
    expect(requestFingerprint({ ...base, request: { album: [{ media: a }, { media: b }], caption_above: true }, album: items })).not.toBe(first);
  });
});

describe('requests without text or file', () => {
  const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000500', text: 'Question?', entities: [] };

  it('selects the kind by its key and keeps the kinds apart', () => {
    expect(parsePrepareRequest('{"poll":{"answers":["Yes","No"]}}')).toMatchObject({ kind: 'poll' });
    expect(parsePrepareRequest('{"contact":{"phone":"+15550100","first_name":"Ann"}}')).toMatchObject({ kind: 'contact' });
    expect(parsePrepareRequest('{"location":{"lat":1.5,"lon":-2.5}}')).toMatchObject({ kind: 'location' });
    expect(parsePrepareRequest(JSON.stringify({ dice: String.fromCodePoint(0x1f3b2) }))).toMatchObject({ kind: 'dice' });
    expect(failure(() => parsePrepareRequest('{"poll":{"answers":["Yes","No"]},"contact":{"phone":"+15550100","first_name":"Ann"}}'))).toContain('request_json names "poll" and "contact": a message is one of them.');
    expect(failure(() => parsePrepareRequest('{"kind":"media","media":"as_0123456789ab","poll":{"answers":["Yes","No"]}}'))).toContain('request_json.poll belongs to "kind":"poll".');
    expect(failure(() => parsePrepareRequest('{"kind":"contact"}'))).toContain('"kind":"contact" needs "contact", for example {"phone":"+15550100","first_name":"Ann"}.');
    expect(failure(() => parsePrepareRequest('{"location":{"lat":1,"lon":1},"format":"html"}'))).toContain('request_json.format does not apply to "kind":"location".');
    expect(failure(() => parsePrepareRequest('{"location":{"lat":"1","lon":1}}'))).toContain('request_json.location.lat:');
    expect(failure(() => parsePrepareRequest('{"poll":{"answers":["Yes","No"],"countries":["DE","DE"]}}'))).toContain('request_json.poll.countries names a country twice.');
    expect(failure(() => parsePrepareRequest('{"poll":{"answers":["Yes","No"],"correct":[1,1],"multiple":true}}'))).toContain('request_json.poll.correct names an answer twice.');
  });

  it('fingerprints a poll, a contact, a location and a dice by their approved form, and leaves other requests as they were', () => {
    const of = (special: unknown, text = '') => requestFingerprint({ ...base, text, request: {}, special: special as never });
    const poll = { question: 'Q?', answers: ['Yes', 'No'], correct: [0] };
    expect(of(poll)).toBe(of({ answers: ['Yes', 'No'], correct: [0], question: 'Q?' }));
    expect(of(poll)).not.toBe(of({ ...poll, answers: ['No', 'Yes'] }));
    expect(of(poll)).not.toBe(of({ ...poll, question: 'Another?' }));
    expect(new Set([of(poll), of({ phone: '+15550100', first_name: 'Ann', last_name: '', vcard: '' }), of({ lat: 1, lon: 2 }), of(String.fromCodePoint(0x1f3b2))]).size).toBe(4);
    // A request of another kind carries no trace of these kinds: its fingerprint is the one earlier builds computed.
    const text = requestFingerprint({ ...base, request: { silent: true } });
    expect(requestFingerprint({ ...base, request: { silent: true }, special: undefined })).toBe(text);
    expect(text).toBe('20d6efeacebce71592991f341d362dff7b410cf57b7deb5e9dbbef9717ce8d40');
  });

  it('answers a mistaken key with the keys that exist where it stands', () => {
    expect(failure(() => parsePrepareRequest('{"poll":{"question":"Q?","answers":["Yes","No"]}}')))
      .toContain('request_json.poll: unknown key "question". Keys: answers, multiple, public_voters, correct, solution, description, media, solution_media, answer_media, open_answers, revoting_disabled, shuffle, hide_results, subscribers_only, countries, close_in, close_at. The question of a poll is the "content" of the request.');
    expect(failure(() => parsePrepareRequest('{"contact":{"phone":"+15550100","first_name":"Ann","email":"a@example.org"}}'))).toContain('unknown key "email". Keys: phone, first_name, last_name, vcard.');
    expect(failure(() => parsePrepareRequest('{"location":{"lat":1,"lon":1,"altitude":5}}'))).toContain('unknown key "altitude". Keys: lat, lon, accuracy, title, address, live_for, heading, proximity_radius.');
    // The kind is known before a key is judged: no answer sends the model to a key the kind does not take.
    const poll = '"poll":{"answers":["Yes","No"]}';
    expect(failure(() => parsePrepareRequest(`{${poll},"entities":[]}`))).toContain('request_json.entities does not apply to "kind":"poll".');
    expect(failure(() => parsePrepareRequest(`{${poll},"preview_size":"large"}`))).toContain('request_json.preview_size does not apply to "kind":"poll".');
    expect(failure(() => parsePrepareRequest(`{${poll},"link_preview":"auto"}`))).toContain('request_json.link_preview does not apply to "kind":"poll".');
    expect(parsePrepareRequest(`{${poll},"link_preview":"off"}`)).toMatchObject({ kind: 'poll' });
    // A timer of up to a month is naturally written in minutes or hours.
    expect(parsePrepareRequest('{"poll":{"answers":["Yes","No"],"close_in":"10080m"}}')).toMatchObject({ kind: 'poll' });
    expect(failure(() => parsePrepareRequest('{"contact":{"phone":"15550100","first_name":"Ann"}}'))).toContain('expected a phone number in international form with its plus sign');
    expect(failure(() => parsePrepareRequest('{"contact":{"phone":"+15550100","first_name":"  "}}'))).toContain('request_json.contact.first_name is a name, not blank space.');
    expect(failure(() => parsePrepareRequest('{"location":{"lat":1,"lon":1,"title":" ","address":"x"}}'))).toContain('request_json.location.title is a text, not blank space.');
    const nfc = 'Caf' + String.fromCharCode(0xe9);
    const nfd = 'Cafe' + String.fromCharCode(0x301);
    expect(failure(() => parsePrepareRequest(JSON.stringify({ poll: { answers: [nfc, nfd] } })))).toContain('request_json.poll.answers.1 repeats an earlier answer.');
    for (const code of [0x2028, 0x202e, 0x85, 9]) {
      expect(failure(() => parsePrepareRequest(JSON.stringify({ poll: { answers: ['Yes', 'No' + String.fromCharCode(code) + 'x'] } }))), code.toString(16))
        .toContain('request_json.poll.answers.1 is one line without control characters, line breaks or directional marks.');
    }
  });
});

describe('a forward', () => {
  const base = { account: 'agent', telegramUserId: '1001', chat: '-1000000000500', text: '', entities: [] };

  it('is selected by its key and takes nothing that would write a new message', () => {
    expect(parsePrepareRequest('{"forward":{"from":"@source","ids":[120,121]}}')).toMatchObject({ kind: 'forward' });
    expect(parsePrepareRequest('{"forward":{"from":-1000000000800,"ids":[5],"as":"copy","drop_captions":true},"silent":true,"schedule":{"in":"2h"},"topic":7}')).toMatchObject({ kind: 'forward' });
    expect(failure(() => parsePrepareRequest('{"kind":"forward"}'))).toContain('"kind":"forward" needs "forward", for example {"from":"@source","ids":[120]}.');
    expect(failure(() => parsePrepareRequest('{"forward":{"from":"@source","ids":[1,1]}}'))).toContain('request_json.forward.ids names message 1 twice.');
    expect(failure(() => parsePrepareRequest('{"forward":{"from":"@source","ids":[1],"drop_captions":true}}'))).toContain('request_json.forward.drop_captions applies to a copy');
    expect(failure(() => parsePrepareRequest('{"forward":{"from":"  ","ids":[1]}}'))).toContain('request_json.forward.from is the source chat');
    expect(failure(() => parsePrepareRequest('{"forward":{"chat":"@source","ids":[1]}}'))).toContain('request_json.forward: unknown key "chat". Keys: from, ids, as, drop_captions.');
    // The links that reads print name the messages, alone, as a list of one chat, or as "from".
    expect(parsePrepareRequest('{"forward":"https://t.me/source/42"}').forward).toEqual({ from: '@source', ids: [42] });
    expect(parsePrepareRequest('{"forward":["https://t.me/source/42","t.me/Source/43"],"silent":true}').forward).toEqual({ from: '@source', ids: [42, 43] });
    expect(parsePrepareRequest('{"forward":"https://t.me/c/800/5"}').forward).toEqual({ from: '-1000000000800', ids: [5] });
    expect(parsePrepareRequest('{"forward":{"from":"https://t.me/source/42","as":"copy"}}').forward).toEqual({ from: '@source', ids: [42], as: 'copy' });
    expect(failure(() => parsePrepareRequest('{"forward":["https://t.me/source/42","https://t.me/other/1"]}'))).toContain('request_json.forward takes messages of one chat');
    expect(failure(() => parsePrepareRequest('{"forward":"@source"}'))).toContain('request_json.forward is the t.me link of a message, a list of such links of one chat, or {"from":"@chat","ids":[41,42]}.');
    expect(failure(() => parsePrepareRequest('{"forward":"https://t.me/source/42?comment=7"}'))).toContain('request_json.forward is the t.me link of a message');
    for (const key of ['reply_to', 'clear_draft', 'format', 'entities', 'media', 'album', 'preview_size']) {
      const value = key === 'reply_to' ? 5 : key === 'clear_draft' ? true : key === 'entities' ? [] : key === 'album' ? ['as_0123456789ab', 'as_0123456789ac'] : key === 'media' ? 'as_0123456789ab' : key === 'format' ? 'html' : 'large';
      expect(failure(() => parsePrepareRequest(JSON.stringify({ forward: { from: '@source', ids: [1] }, [key]: value }))), key).toContain(`request_json.${key} does not apply to "kind":"forward".`);
    }
    expect(failure(() => parsePrepareRequest('{"forward":{"from":"@source","ids":[1]},"poll":{"answers":["a","b"]}}'))).toContain('request_json names "poll" and "forward": a message is one of them.');
  });

  it('is fingerprinted by its source and messages, and leaves other requests as they were', () => {
    const of = (forward: { source: string; ids: number[]; copy: boolean; drop_captions: boolean }, request = {}) => requestFingerprint({ ...base, request, forward });
    const plain = { source: '-1000000000800', ids: [120, 121], copy: false, drop_captions: false };
    expect(of(plain)).toBe(of({ ...plain }));
    expect(new Set([of(plain), of({ ...plain, ids: [120] }), of({ ...plain, copy: true }), of({ ...plain, copy: true, drop_captions: true }), of({ ...plain, source: '-1000000000801' }), of(plain, { silent: true })]).size).toBe(6);
    expect(requestFingerprint({ ...base, text: 'Question?', request: { silent: true }, forward: undefined })).toBe('20d6efeacebce71592991f341d362dff7b410cf57b7deb5e9dbbef9717ce8d40');
  });
});

describe('names of files and audio tags', () => {
  const c = (code: number) => String.fromCharCode(code);

  it('accepts ordinary names in any script and refuses what could forge or disguise a preview line', () => {
    for (const name of ['chart.png', 'Отчёт за ноябрь.pdf', '报告 (final).docx', 'my "quoted" name.pdf', 'a'.repeat(255), 'emoji 👩‍💻.txt', 'می' + c(0x200c) + 'خواهم.txt']) {
      expect(fileNameProblem(name), name).toBeNull();
    }
    for (const name of ['', '.', '..', 'a/b', 'a' + c(92) + 'b', 'я'.repeat(128), 'line' + c(10) + 'break', 'tab' + c(9), 'nul' + c(0), 'sep' + c(0x2028), 'par' + c(0x2029),
      'rlo' + c(0x202e) + 'fdp.exe', 'isolate' + c(0x2066), 'mark' + c(0x200f), 'alm' + c(0x061c), c(0xd800), 42, null, undefined]) {
      expect(fileNameProblem(name), JSON.stringify(name)).toEqual(expect.any(String));
    }
    expect(labelProblem('A "live" take, part 2')).toBeNull();
    expect(labelProblem('Song"' + c(10) + 'To: @other')).toContain('one line');
    expect(labelProblem('Band' + c(0x202e))).toContain('directional marks');
  });

  it('applies them to the request, with the type of a document as an optional key', () => {
    const request = (extra: Record<string, unknown>) => JSON.stringify({ media: 'as_0123456789ab', ...extra });
    expect(parsePrepareRequest(request({ filename: 'Отчёт.pdf', mime: 'application/pdf', title: 'T', performer: 'P' }))).toMatchObject({ kind: 'media', mime: 'application/pdf' });
    expect(failure(() => parsePrepareRequest(request({ filename: '..' })))).toContain('request_json.filename is a single file name of up to 255 bytes.');
    expect(failure(() => parsePrepareRequest(request({ title: 'a' + c(0x2028) + 'b' })))).toContain('request_json.title is one line without control characters, line breaks or directional marks.');
    expect(failure(() => parsePrepareRequest(request({ performer: 'x' + c(0x202e) })))).toContain('request_json.performer is one line');
    for (const mime of ['PDF', 'application/', 'text/plain; charset=utf-8', 'a b/c', 'image/png' + c(10)]) {
      expect(failure(() => parsePrepareRequest(request({ mime }))), JSON.stringify(mime)).toContain('expected a MIME type such as application/pdf');
    }
    expect(failure(() => parsePrepareRequest('{"mime":"application/pdf"}'))).toContain('request_json.mime belongs to "kind":"media"');
    // upload_status lists the staged files when no asset is named.
    expect(parseAssetRequest(undefined)).toEqual({});
    expect(parseAssetRequest('{"asset_id":"as_0123456789ab"}')).toEqual({ asset_id: 'as_0123456789ab' });
    expect(failure(() => parseAssetRequest('{"asset_id":"chart.png"}'))).toContain('expected an asset ID such as as_1a2b3c4d5e6f');
  });
});

describe('idempotency keys', () => {
  const now = 20 * NAMESPACE_MS + 5 * 86_400_000;
  const current = namespaceOf(now);
  const previous = namespaceOf(now, -1);

  it('searches a bare key in the current and the previous namespace', () => {
    expect(idempotencyLookups('post-42', now)).toEqual({ create: `${current}:post-42`, lookups: [`${current}:post-42`, `${previous}:post-42`], bare: 'post-42' });
    // Qualified with the current namespace it is the bare key.
    expect(idempotencyLookups(`${current}:post-42`, now)).toEqual(idempotencyLookups('post-42', now));
    expect(idempotencyLookups(`${previous}:post-42`, now)).toEqual({ create: `${previous}:post-42`, lookups: [`${previous}:post-42`], bare: 'post-42' });
  });

  it('never revives a key from a retired namespace and rejects unknown namespaces', () => {
    const retired = `${namespaceOf(now, -2)}:post-42`;
    // Only the record still kept under it can answer; nothing new is ever created under it.
    expect(idempotencyLookups(retired, now)).toEqual({ create: null, lookups: [retired], bare: null });
    expect(failure(() => idempotencyLookups(`${namespaceOf(now, 3)}:post-42`, now))).toContain('names a namespace this gateway never issued');
    for (const bad of ['', 'has space', 'auto-abc', 'x'.repeat(65), 'ключ']) {
      expect(failure(() => idempotencyLookups(bad, now)), bad).toContain('INVALID_ARGUMENT: idempotency_key takes');
    }
  });

  it('keeps both active namespaces through housekeeping', () => {
    expect(retainedSince(now)).toBe(19 * NAMESPACE_MS);
    expect(autoKey('a'.repeat(64), now, 'f00d')).toBe(`${current}:auto-${'a'.repeat(20)}-f00d`);
  });
});
