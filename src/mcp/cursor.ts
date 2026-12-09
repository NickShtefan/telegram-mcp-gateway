/**
 * Opaque cursors. Agents return these strings unchanged; internally they
 * contain Telegram result positions (offsetId, offsetRate, offsetPeer).
 *
 * A sealed cursor stays in this process, and the model holds a random handle of it: it may hold a position in a chat the profile
 * may not read (a search across chats, a list of chats), so neither its content nor a forged one reaches the model or Telegram. A
 * handle is short, so that the model copies it back whole. It is held for the profile and account it was given to, and works for no
 * other. It does not outlive a restart of the gateway, nor many newer ones of the same profile and account; the model then starts
 * over.
 */
import { createHash, randomBytes } from 'node:crypto';
import { GatewayError } from '../core/errors.js';

const PREFIX = 'c1.';
const SEALED = 'c3.';
/** Random bytes of a handle: 96 bits, which no one guesses. */
const HANDLE_BYTES = 12;
/** Sealed cursors kept for one profile and account; its oldest goes first, so that one does not push out the cursors of another. */
export const SEALED_PER_OWNER = 2_000;
const sealedCursors = new Map<string, { owner: string; json: string }>();
/** The handles of each owner, oldest first. */
const owned = new Map<string, string[]>();

/** A fixed-length digest of free text a sealed cursor is bound to, so that the text does not set the length of the cursor. */
export function cursorDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url').slice(0, 22);
}

export type CursorData = Record<string, string | number | boolean | null>;

/** Who a sealed cursor is held for: the profile and the account it reads. */
export interface CursorOptions {
  sealed?: boolean;
  owner?: string;
}

export function encodeCursor(kind: string, data: CursorData, options?: CursorOptions): string {
  const json = JSON.stringify([kind, data]);
  if (options?.sealed !== true) return PREFIX + Buffer.from(json, 'utf8').toString('base64url');
  const owner = options.owner ?? '';
  const handle = SEALED + randomBytes(HANDLE_BYTES).toString('base64url');
  sealedCursors.set(handle, { owner, json });
  const handles = owned.get(owner) ?? [];
  handles.push(handle);
  owned.set(owner, handles);
  if (handles.length > SEALED_PER_OWNER) sealedCursors.delete(handles.shift()!);
  return handle;
}

/** The kind of a plain cursor, or null: a call may read on from a cursor of another kind of reading, which it names. */
export function plainCursorKind(cursor: string | undefined): string | null {
  if (typeof cursor !== 'string' || !cursor.startsWith(PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString('utf8'));
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : null;
  } catch {
    return null;
  }
}

/** Parses a cursor and checks its tool-kind tag. A plain one is not proof of origin; a sealed one is, and is refused if plain. */
export function decodeCursor<T extends CursorData>(kind: string, cursor: string, options?: CursorOptions): T {
  const fail = (): never => {
    throw new GatewayError(
      'INVALID_ARGUMENT',
      `Invalid cursor${options?.sealed === true ? ', or an old one, from before a restart of the gateway or many pages ago' : ''}. Pass next_cursor exactly as it was returned by the previous call of the same tool, or omit it to start over.`,
    );
  };
  const sealed = options?.sealed === true;
  if (typeof cursor !== 'string' || !cursor.startsWith(sealed ? SEALED : PREFIX)) return fail();
  let parsed: unknown;
  try {
    const held = sealed ? sealedCursors.get(cursor) : undefined;
    // A handle of another profile or account is no cursor of this one: it is refused as one not known.
    if (sealed && (held === undefined || held.owner !== (options?.owner ?? ''))) return fail();
    const json = held?.json ?? Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    return fail();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== kind) return fail();
  const data = parsed[1];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail();
  return data as T;
}
