import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it, vi } from 'vitest';
import { randomToken, safeEqualHex, seal, sha256Hex, unseal } from '../crypto.js';
import { createLogger, parseLogLevel, redactFields } from '../log.js';
import { normalizeReactions, reactionKey, totalReactions } from '../reactions.js';
import { DeadlineError, withTimeout } from '../time.js';

describe('crypto', () => {
  it('encrypts and decrypts sessions', () => {
    const sealed = seal('1BQANOTAREALSESSION==', 'secret-key');
    expect(sealed.data).not.toContain('1BQANOTAREALSESSION');
    expect(unseal(sealed, 'secret-key')).toBe('1BQANOTAREALSESSION==');
  });

  it('uses a unique IV for each record', () => {
    expect(seal('same', 'k').iv).not.toBe(seal('same', 'k').iv);
  });

  it('rejects the wrong key and corrupted data', () => {
    const sealed = seal('payload', 'right');
    expect(() => unseal(sealed, 'wrong')).toThrow();
    expect(() => unseal({ ...sealed, data: 'zz' }, 'right')).toThrow();
  });

  it('compares token hashes in constant time', () => {
    const token = randomToken();
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(safeEqualHex(sha256Hex(token), sha256Hex(token))).toBe(true);
    expect(safeEqualHex(sha256Hex(token), sha256Hex(token + 'x'))).toBe(false);
    expect(safeEqualHex('', '')).toBe(false);
  });
});

describe('log', () => {
  it('logs level, tag, and fields', () => {
    const lines: string[] = [];
    const log = createLogger('core', { level: 'debug', write: l => lines.push(l), now: () => new Date(0) });
    log.child('limiter').info('queued', { account: 'agent', n: 2 });
    expect(lines).toEqual(['1970-01-01T00:00:00.000Z INFO [core:limiter] queued {"account":"agent","n":2}']);
  });

  it.each(['constructor', '__proto__', 'toString', 'nonsense', '', undefined])('uses a filtering fallback for invalid level %s', value => {
    const level = parseLogLevel(value);
    expect(level).toBe('info');
    expect(parseLogLevel(value, 'warn')).toBe('warn');
    const lines: string[] = [];
    const log = createLogger('test', { level, write: line => lines.push(line) });
    log.debug('hidden');
    log.info('visible');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('visible');
  });

  it.each(['debug', 'info', 'warn', 'error', 'silent'] as const)('accepts the supported level %s', level => {
    expect(parseLogLevel(` ${level.toUpperCase()} `)).toBe(level);
  });

  it('honors the log level and redacts secrets', () => {
    const lines: string[] = [];
    const log = createLogger('t', { level: 'warn', write: l => lines.push(l) });
    log.info('skipped');
    log.warn('auth', { token: 'abc', apiHash: 'def', sessionString: 'x', user: 'user_a' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('abc');
    expect(lines[0]).not.toContain('def');
    expect(lines[0]).toContain('"user":"user_a"');
    expect(redactFields({ Authorization: 'Bearer 1', n: 1n })).toEqual({ Authorization: '[redacted]', n: '1' });
    expect(parseLogLevel('nonsense')).toBe('info');
  });

  it('keeps file references, access hashes, sessions and message words of a nested object off stderr', () => {
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as never);
    const fileReference = Buffer.from('file-reference-bytes');
    const fields = {
      intent: 'in_0123456789ab',
      // A request logged whole, as a caller might pass it: what Telegram sent, with what identifies the file and the person.
      request: {
        className: 'messages.SendMedia',
        message: 'private words of the owner',
        media: { id: { id: 9001n, accessHash: 77777777777n, fileReference }, caption: 'more private words' },
        entities: [{ className: 'MessageEntityTextUrl', url: 'https://private.example/link', text: 'private link words' }],
        peer: { className: 'InputPeerUser', userId: 42n, access_hash: '88888888888' },
      },
      account: { id: 'agent', auth: { session: '1BQANOTAREALSESSIONSTRING==', apiHash: 'abcdef0123456789' } },
      parts: [{ bytes: new Uint8Array([1, 2, 3, 4]) }, Buffer.from('raw-part-bytes')],
    };
    try {
      createLogger('test', { level: 'info' }).warn('a send failed', fields);
    } finally {
      stderr.mockRestore();
    }
    expect(written).toHaveLength(1);
    const line = written[0]!;
    for (const secret of ['private words', 'more private words', 'private link words', 'private.example', '77777777777', '88888888888', '1BQANOTAREALSESSIONSTRING',
      'abcdef0123456789', 'file-reference-bytes', fileReference.toString('base64'), JSON.stringify([...fileReference]).slice(1, -1), 'raw-part-bytes', '"data":[']) {
      expect(line, secret).not.toContain(secret);
    }
    // The rest of the line keeps its form: time, level, tag, message, then the fields as JSON.
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z WARN \[test\] a send failed \{.*\}\n$/);
    const logged = JSON.parse(line.slice(line.indexOf('{')));
    expect(logged).toMatchObject({
      intent: 'in_0123456789ab',
      request: { className: 'messages.SendMedia', message: '[redacted]', media: { id: { id: '9001', accessHash: '[redacted]', fileReference: '[redacted]' }, caption: '[redacted]' },
        entities: [{ className: 'MessageEntityTextUrl', url: '[redacted]', text: '[redacted]' }], peer: { className: 'InputPeerUser', userId: '42', access_hash: '[redacted]' } },
      account: { id: 'agent', auth: { session: '[redacted]', apiHash: '[redacted]' } },
      parts: [{ bytes: '[4 bytes]' }, '[14 bytes]'],
    });
  });

  it('replaces every kind of key and every form of words when nested, and keeps names that only end in "key"', () => {
    const nested = {
      encryptionKey: 'S-enc', privateKey: 'S-priv', authKey: 'S-auth', masterKey: 'S-master', signing_key: 'S-sign', accessKey: 'S-access', secretKey: 'S-secret',
      api_key: 'S-api', key: 'S-key', cookie: 'S-cookie', Cookie: 'S-cookie2', phoneCode: 'S-code', phone_code_hash: 'S-codehash',
      phone: 'S-phone', phoneNumber: 'S-number', phone_number: 'S-number2', email: 'S-mail', source: 'S-formula', html: 'S-html', fileName: 'S-name', file_name: 'S-name2',
      url: 'S-url', quoteText: 'S-quote', caption: 'S-caption',
      // Words in another form than a plain string: an array of them, or a String object, which would otherwise print character by character.
      text: ['S-array'], message: new String('S-boxed'),
      // A number under a content name is an ID, and an object under it is followed.
      content: 7, quote: { text: 'S-inner', offset: 3 },
      peerKey: 'u42', chatKey: '-100500', idempotencyKey: 'k1:digest', scopeKey: 'write', keyboard: 'kept',
    };
    const out = redactFields({ nested }).nested as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toMatch(/S-/);
    expect(out).toMatchObject({ content: 7, quote: { text: '[redacted]', offset: 3 }, peerKey: 'u42', chatKey: '-100500', idempotencyKey: 'k1:digest', scopeKey: 'write', keyboard: 'kept' });
    for (const name of ['encryptionKey', 'privateKey', 'authKey', 'masterKey', 'signing_key', 'accessKey', 'secretKey', 'api_key', 'key', 'cookie', 'Cookie', 'phoneCode',
      'phone_code_hash', 'phone', 'phoneNumber', 'phone_number', 'email', 'source', 'html', 'fileName', 'file_name', 'url', 'quoteText', 'caption', 'text', 'message']) {
      expect(out[name], name).toBe('[redacted]');
    }
    // Secret names are replaced at the top level too; the words and personal data of a caller's own field are its choice.
    expect(redactFields({ cookie: 'c', encryptionKey: 'k', phoneCode: '12345', peerKey: 'u42', url: 'https://example.org/', phone: '15550001' }))
      .toEqual({ cookie: '[redacted]', encryptionKey: '[redacted]', phoneCode: '[redacted]', peerKey: 'u42', url: 'https://example.org/', phone: '15550001' });
  });

  it('writes real Telegram objects without their words, hashes, phone numbers or file references, and with their deep IDs', () => {
    const fileReference = Buffer.from('tl-file-reference');
    const request = new Api.messages.SendMedia({
      peer: new Api.InputPeerChannel({ channelId: bigInt(500), accessHash: bigInt('9123456789') }),
      media: new Api.InputMediaPhoto({ id: new Api.InputPhoto({ id: bigInt('5000000001'), accessHash: bigInt('9223456789'), fileReference }) }),
      message: 'caption words of the owner',
      entities: [new Api.MessageEntityTextUrl({ offset: 0, length: 7, url: 'https://words.example/' })],
      randomId: bigInt('4000000001'),
    });
    const photo = new Api.Photo({ id: bigInt('6000000001'), accessHash: bigInt('9323456789'), fileReference, date: 1, dcId: 2, sizes: [new Api.PhotoSize({ type: 'x', w: 800, h: 600, size: 1000 })] });
    // A message as Telegram returns it. The types of teleproto do not name its rich message, which the library parses.
    const message = new Api.Message({
      id: 100, peerId: new Api.PeerChannel({ channelId: bigInt(500) }), date: 1, message: 'message words of the owner',
      entities: [new Api.MessageEntityBold({ offset: 0, length: 7 }), new Api.MessageEntityTextUrl({ offset: 8, length: 5, url: 'https://words.example/' })],
      media: new Api.MessageMediaPhoto({ photo }),
      richMessage: new Api.RichMessage({ blocks: [
        new Api.PageBlockMath({ source: 'formula words' }),
        new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextBold({ text: new Api.TextPlain({ text: 'rich words' }) }),
          new Api.TextEmail({ text: new Api.TextPlain({ text: 'mail words' }), email: 'owner@words.example' }), new Api.TextPhone({ text: new Api.TextPlain({ text: 'call' }), phone: '+15550001' }),
          new Api.TextMath({ source: 'inline formula words' })] }) }),
        new Api.PageBlockEmbed({ html: '<p>embedded words</p>', caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'embed caption words' }), credit: new Api.TextEmpty() }) }),
      ], photos: [], documents: [] }),
    } as unknown as ConstructorParameters<typeof Api.Message>[0]);
    const updates = new Api.Updates({
      updates: [new Api.UpdateNewChannelMessage({ message, pts: 1, ptsCount: 1 })],
      users: [new Api.User({ id: bigInt(42), accessHash: bigInt('9423456789'), firstName: 'Ann', phone: '15550002' })],
      chats: [new Api.Channel({ id: bigInt(500), accessHash: bigInt('9523456789'), title: 'Fixture', photo: new Api.ChatPhotoEmpty(), date: 1 })], date: 1, seq: 0,
    });
    const file = new Api.Document({ id: bigInt('7000000001'), accessHash: bigInt('9623456789'), fileReference, date: 1, mimeType: 'application/pdf', size: bigInt(10), dcId: 2,
      attributes: [new Api.DocumentAttributeFilename({ fileName: 'private-name.pdf' })] });
    const lines: string[] = [];
    createLogger('t', { level: 'info', write: l => lines.push(l) }).warn('telegram objects', { request, updates, file });
    const line = lines[0]!;
    for (const secret of ['words', '9123456789', '9223456789', '9323456789', '9423456789', '9523456789', '9623456789', '15550001', '15550002', 'tl-file-reference',
      fileReference.toString('base64'), JSON.stringify([...fileReference]).slice(1, -1), 'private-name', '_client', 'originalArgs', '[too deep]']) {
      expect(line, secret).not.toContain(secret);
    }
    const logged = JSON.parse(line.slice(line.indexOf('{')));
    // A Telegram object is written as its fields, IDs included, however deep they lie.
    expect(logged.request).toMatchObject({ className: 'messages.SendMedia', message: '[redacted]', randomId: '4000000001',
      media: { className: 'InputMediaPhoto', id: { className: 'InputPhoto', id: '5000000001', accessHash: '[redacted]', fileReference: '[redacted]' } },
      entities: [{ className: 'MessageEntityTextUrl', offset: 0, length: 7, url: '[redacted]' }] });
    const sent = logged.updates.updates[0].message;
    expect(sent).toMatchObject({ className: 'Message', id: 100, message: '[redacted]', media: { photo: { id: '6000000001', accessHash: '[redacted]', fileReference: '[redacted]', sizes: [{ type: 'x', w: 800 }] } } });
    expect(sent.entities).toEqual([{ className: 'MessageEntityBold', offset: 0, length: 7 }, { className: 'MessageEntityTextUrl', offset: 8, length: 5, url: '[redacted]' }]);
    expect(sent.richMessage.blocks[0]).toEqual({ className: 'PageBlockMath', source: '[redacted]' });
    expect(sent.richMessage.blocks[1].text.texts.map((text: { className: string }) => text.className)).toEqual(['TextBold', 'TextEmail', 'TextPhone', 'TextMath']);
    expect(sent.richMessage.blocks[1].text.texts[0]).toEqual({ className: 'TextBold', text: { className: 'TextPlain', text: '[redacted]' } });
    expect(sent.richMessage.blocks[2]).toMatchObject({ className: 'PageBlockEmbed', html: '[redacted]' });
    expect(logged.updates.users[0]).toMatchObject({ className: 'User', id: '42', firstName: 'Ann', phone: '[redacted]', accessHash: '[redacted]' });
    expect(logged.file.attributes).toEqual([{ className: 'DocumentAttributeFilename', fileName: '[redacted]' }]);
  });

  it('redacts nested fields to a bounded depth, survives cycles and keeps the top level as it was', () => {
    const lines: string[] = [];
    const log = createLogger('t', { level: 'info', write: l => lines.push(l) });
    // A cycle is named, not followed, and an object shared by two fields is shown at both.
    const shared = { kind: 'shared' };
    const cyclic: Record<string, unknown> = { name: 'loop', shared, other: shared };
    cyclic.self = cyclic;
    log.info('cycle', { cyclic });
    expect(JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{')))).toEqual({ cyclic: { name: 'loop', shared: { kind: 'shared' }, other: { kind: 'shared' }, self: '[circular]' } });
    // Past the depth bound a value is replaced, so a deep secret is never printed.
    let deep: Record<string, unknown> = { token: 'deep-secret', session: 'deep-secret', note: 'deep-secret' };
    for (let level = 0; level < 20; level++) deep = { next: deep };
    log.info('deep', { deep });
    expect(lines[1]).not.toContain('deep-secret');
    expect(lines[1]).toContain('[too deep]');
    // The top level keeps the fields callers pass as they were: an ID named message, a count of bytes, an error by its text, the plain text the audit keeps.
    expect(redactFields({ message: 42, bytes: 1024, error: new Error('boom'), text: 'kept for the audit', session: 's', n: 1n }))
      .toEqual({ message: 42, bytes: 1024, error: 'boom', text: 'kept for the audit', session: '[redacted]', n: '1' });
    const at = new Date(Date.UTC(2026, 11, 10));
    expect(redactFields({ nested: { at, list: [1, 'two', null] } })).toEqual({ nested: { at: at.toISOString(), list: [1, 'two', null] } });
    // A value that throws when it is read costs the fields of the line, never the line or the caller.
    const hostile = { get broken() { throw new Error('no'); } };
    expect(() => log.warn('hostile', { hostile, other: { toJSON: () => { throw new Error('no'); } } })).not.toThrow();
    expect(lines[2]).toMatch(/ WARN \[t\] hostile \{"log":"unserializable fields"\}$/);
  });
});

describe('reactions', () => {
  it('identifies standard, custom, and paid reactions', () => {
    expect(reactionKey({ className: 'ReactionEmoji', emoticon: '👍' })).toBe('👍');
    expect(reactionKey({ className: 'ReactionCustomEmoji', documentId: 5368324170671202286n })).toBe('custom:5368324170671202286');
    expect(reactionKey({ className: 'ReactionPaid' })).toBe('paid');
    expect(reactionKey(null)).toBe('null');
  });

  it('normalizes counters in descending order', () => {
    const reactions = normalizeReactions({
      results: [
        { reaction: { emoticon: '🔥' }, count: 2 },
        null,
        { reaction: { emoticon: '👍' }, count: 7 },
        { reaction: { emoticon: '😡' } },
      ],
    });
    expect(reactions).toEqual([
      { reaction: '👍', count: 7 },
      { reaction: '🔥', count: 2 },
    ]);
    expect(totalReactions(reactions)).toBe(9);
    expect(normalizeReactions(undefined)).toEqual([]);
  });
});

describe('time', () => {
  it('withTimeout returns the result and clears its timer', async () => {
    await expect(withTimeout(Promise.resolve(5), 1000, 'op')).resolves.toBe(5);
  });

  it('withTimeout throws DeadlineError for a hung promise', async () => {
    vi.useFakeTimers();
    try {
      const hung = new Promise<never>(() => undefined);
      const p = withTimeout(hung, 5000, 'messages.GetHistory');
      const assertion = expect(p).rejects.toBeInstanceOf(DeadlineError);
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

});
