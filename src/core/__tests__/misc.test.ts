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
        entities: [{ className: 'MessageEntityTextUrl', url: 'https://a.example/', text: 'private link words' }],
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
    for (const secret of ['private words', 'more private words', 'private link words', '77777777777', '88888888888', '1BQANOTAREALSESSIONSTRING', 'abcdef0123456789',
      'file-reference-bytes', fileReference.toString('base64'), JSON.stringify([...fileReference]).slice(1, -1), 'raw-part-bytes', '"data":[']) {
      expect(line, secret).not.toContain(secret);
    }
    // The rest of the line keeps its form: time, level, tag, message, then the fields as JSON.
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z WARN \[test\] a send failed \{.*\}\n$/);
    const logged = JSON.parse(line.slice(line.indexOf('{')));
    expect(logged).toMatchObject({
      intent: 'in_0123456789ab',
      request: { className: 'messages.SendMedia', message: '[redacted]', media: { id: { id: '9001', accessHash: '[redacted]', fileReference: '[redacted]' }, caption: '[redacted]' },
        entities: [{ className: 'MessageEntityTextUrl', url: 'https://a.example/', text: '[redacted]' }], peer: { className: 'InputPeerUser', userId: '42', access_hash: '[redacted]' } },
      account: { id: 'agent', auth: { session: '[redacted]', apiHash: '[redacted]' } },
      parts: [{ bytes: '[4 bytes]' }, '[14 bytes]'],
    });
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
