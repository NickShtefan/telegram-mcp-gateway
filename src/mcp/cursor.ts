/**
 * Opaque cursors. Agents return these strings unchanged; internally they
 * contain Telegram result positions (offsetId, offsetRate, offsetPeer).
 *
 * A sealed cursor is encrypted and authenticated with a key of this process: it may hold a position in a chat the profile may
 * not read (a search across chats), so neither its content nor a forged one reaches the model or Telegram. It does not outlive
 * a restart of the gateway; the model then starts over.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { GatewayError } from '../core/errors.js';

const PREFIX = 'c1.';
const SEALED = 'c2.';
const KEY = randomBytes(32);
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type CursorData = Record<string, string | number | boolean | null>;

export function encodeCursor(kind: string, data: CursorData, options?: { sealed?: boolean }): string {
  const plain = Buffer.from(JSON.stringify([kind, data]), 'utf8');
  if (options?.sealed !== true) return PREFIX + plain.toString('base64url');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return SEALED + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** Parses a cursor and checks its tool-kind tag. A plain one is not proof of origin; a sealed one is, and is refused if plain. */
export function decodeCursor<T extends CursorData>(kind: string, cursor: string, options?: { sealed?: boolean }): T {
  const fail = (): never => {
    throw new GatewayError(
      'INVALID_ARGUMENT',
      `Invalid cursor${options?.sealed === true ? ', or one from before a restart of the gateway' : ''}. Pass next_cursor exactly as it was returned by the previous call of the same tool, or omit it to start over.`,
    );
  };
  const sealed = options?.sealed === true;
  if (typeof cursor !== 'string' || !cursor.startsWith(sealed ? SEALED : PREFIX)) return fail();
  let parsed: unknown;
  try {
    const bytes = Buffer.from(cursor.slice(PREFIX.length), 'base64url');
    let plain = bytes;
    if (sealed) {
      if (bytes.length <= IV_BYTES + TAG_BYTES) return fail();
      const decipher = createDecipheriv('aes-256-gcm', KEY, bytes.subarray(0, IV_BYTES));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
    }
    parsed = JSON.parse(plain.toString('utf8'));
  } catch {
    return fail();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== kind) return fail();
  const data = parsed[1];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail();
  return data as T;
}
