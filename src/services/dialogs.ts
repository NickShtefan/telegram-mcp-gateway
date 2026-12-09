/**
 * Account dialogs: channels, groups, and private conversations. Tools
 * decide which results to expose according to scopes.
 *
 * messages.GetDialogs returns pages newest first. Next-page positions
 * use the final dialog's latest message date and ID and
 * the dialog peer. Read archive folder 1 in a separate pass
 * so archived chats are not omitted.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { entityFromApi, peerKeyOfPeer, toInputPeer, type EntityInfo } from '../core/entities.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { EntitiesRepo, EntityRecord } from '../storage/port.js';
import { chatTypeOf, type ChatType } from './resolve.js';

const DIALOGS_PAGE_MAX = 100;
/** How long the titles of an account's chats are taken from the last reading of its list. */
const TITLE_INDEX_TTL_MS = 10 * 60_000;
/** A title found only in part, or not at all, reads the list again once it is older than this: a chat may have been joined since. */
const TITLE_REREAD_MS = 60_000;
/** A part of a title shorter than this many characters matches only the whole title; two in a script written without spaces. */
const TITLE_PART_MIN = 3;

/** Dialog folder: 0 for the main list, 1 for archive. */
export type DialogFolder = 0 | 1;

export interface DialogsPosition {
  offsetDate: number;
  offsetId: number;
  offsetPeerKey: string;
}

export interface DialogDto {
  chat: EntityInfo;
  type: ChatType;
  members: number | null;
  unread: number;
  /** Unread mentions of the account. */
  mentions: number;
  /** The owner marked the chat unread by hand. */
  marked: boolean;
  /** Notifications of the chat are off for now. */
  muted: boolean;
  /** Latest message time in Unix seconds, or null when absent. */
  lastDate: number | null;
  pinned: boolean;
  archived: boolean;
  /** Position immediately after this dialog, suitable for resuming the list. */
  position: DialogsPosition | null;
}

/** How far the account has read a chat or a forum topic. */
export interface ReadMark {
  /** The newest incoming message the account has read; the unread ones are newer. */
  readInboxMaxId: number;
  /** Unread messages, as Telegram counts them. */
  unread: number;
  /** The newest message of the chat or topic, when Telegram names it. */
  top: number | null;
  /** The owner marked the chat unread by hand: only a chat, not a topic, carries the mark. */
  marked: boolean;
}

/**
 * A title as the account's chats are matched by it: case, width forms, accents and other marks (ё and е, İ and i), and runs of
 * spaces do not count.
 */
export function titleKey(title: string): string {
  return title.normalize('NFKD').replace(/\p{M}+/gu, '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/** Scripts written without spaces between words: any place between two of their characters may part words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const wordChar = (c: string): boolean => WORD_CHAR.test(c) && !UNSPACED.test(c);

/** Whether `wanted` (a title key) stands in `key` (another) as whole words: "family" in "family chat", not "me" in "memes". */
export function titleHasWords(key: string, wanted: string): boolean {
  const chars = [...wanted];
  if (chars.length < (chars.every(c => UNSPACED.test(c)) ? 2 : TITLE_PART_MIN)) return false;
  for (let at = key.indexOf(wanted); at !== -1; at = key.indexOf(wanted, at + 1)) {
    // The characters next to the match, whole: one outside the Basic Multilingual Plane is two code units.
    const before = [...key.slice(Math.max(0, at - 2), at)].pop() ?? '';
    const after = [...key.slice(at + wanted.length, at + wanted.length + 2)][0] ?? '';
    const edge = (inner: string, outer: string): boolean => outer === '' || !wordChar(inner) || !wordChar(outer);
    if (edge(chars[0]!, before) && edge(chars[chars.length - 1]!, after)) return true;
  }
  return false;
}

/** The chats of an account found by a title: those titled so, then those whose title holds it as whole words. */
export interface TitleMatches {
  exact: DialogDto[];
  partial: DialogDto[];
}

export interface DialogsPage {
  dialogs: DialogDto[];
  /** Next-page position, or null when the folder is exhausted. */
  next: DialogsPosition | null;
}

interface RawDialog {
  className?: string;
  peer?: unknown;
  topMessage?: number;
  unreadCount?: number;
  unreadMentionsCount?: number;
  unreadMark?: boolean;
  notifySettings?: { muteUntil?: number };
  pinned?: boolean;
}

interface RawMessage {
  id?: number;
  date?: number;
  peerId?: unknown;
}

interface RawDialogs {
  className?: string;
  dialogs?: RawDialog[];
  messages?: RawMessage[];
  chats?: unknown[];
  users?: unknown[];
}

export class DialogsService {
  /** The chats of each account as last read, for lookups by title, with the Telegram user the account was then. */
  private readonly titles = new Map<string, { at: number; user: string; dialogs: DialogDto[] }>();

  constructor(
    private readonly tg: Tg,
    private readonly entities: EntitiesRepo,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async page(
    accountId: string,
    params: { folder: DialogFolder; limit: number; position?: DialogsPosition | null },
    options?: TgCallOptions,
  ): Promise<DialogsPage> {
    const limit = Math.min(Math.max(1, params.limit), DIALOGS_PAGE_MAX);
    const position = params.position ?? null;
    const offsetEntity = position ? this.entities.get(accountId, position.offsetPeerKey) : null;

    const result = (await this.tg.invoke(
      accountId,
      new Api.messages.GetDialogs({
        folderId: params.folder,
        offsetDate: position?.offsetDate ?? 0,
        offsetId: position?.offsetId ?? 0,
        offsetPeer: offsetEntity ? toInputPeer(offsetEntity) : new Api.InputPeerEmpty(),
        limit,
        hash: bigInt.zero,
      }),
      options,
    )) as unknown as RawDialogs;

    const infos = new Map<string, EntityInfo>();
    for (const item of [...(result.chats ?? []), ...(result.users ?? [])]) {
      const info = entityFromApi(item);
      if (info) infos.set(info.peerKey, info);
    }
    const dates = new Map<string, number>();
    for (const m of result.messages ?? []) {
      const key = peerKeyOfPeer(m.peerId);
      if (key !== null && typeof m.id === 'number' && typeof m.date === 'number') dates.set(`${key}:${m.id}`, m.date);
    }

    const all = result.dialogs ?? [];
    const raw = all.filter(d => d.className === 'Dialog');
    const dialogs: DialogDto[] = [];
    let lastPosition: DialogsPosition | null = null;
    let lastPinned = false;
    for (const d of raw) {
      const key = peerKeyOfPeer(d.peer);
      const chat = key !== null ? infos.get(key) : undefined;
      if (key === null || !chat) continue;
      const lastDate = typeof d.topMessage === 'number' ? (dates.get(`${key}:${d.topMessage}`) ?? null) : null;
      const pos: DialogsPosition | null = lastDate !== null && typeof d.topMessage === 'number' ? { offsetDate: lastDate, offsetId: d.topMessage, offsetPeerKey: key } : null;
      // Pinned dialogs ignore date order; use them for positions only when no ordinary dialogs exist.
      if (pos && (d.pinned !== true || lastPosition === null || lastPinned)) {
        lastPosition = pos;
        lastPinned = d.pinned === true;
      }
      const members = typeof chat.meta.participants === 'number' ? chat.meta.participants : null;
      dialogs.push({
        chat,
        type: chatTypeOf(chat),
        members,
        unread: d.unreadCount ?? 0,
        mentions: d.unreadMentionsCount ?? 0,
        marked: d.unreadMark === true,
        muted: typeof d.notifySettings?.muteUntil === 'number' && d.notifySettings.muteUntil * 1000 > this.now(),
        lastDate,
        pinned: d.pinned === true,
        archived: params.folder === 1,
        position: pos,
      });
    }

    // messages.Dialogs means fewer than a page of results, with no more to read. The archive entry of the main list counts within
    // the limit, so a page is short by what Telegram returned, not by the chats kept.
    const complete = result.className === 'messages.Dialogs' || all.length < limit || lastPosition === null;
    return { dialogs, next: complete ? null : lastPosition };
  }

  /** Every dialog of the account, the main list and then the archive, that `keep` keeps. */
  async all(accountId: string, keep: (dialog: DialogDto) => boolean, options?: TgCallOptions): Promise<DialogDto[]> {
    const kept: DialogDto[] = [];
    // A chat Telegram gives on two pages (pinned ones may come again) is one chat.
    const seen = new Set<string>();
    for (const folder of [0, 1] as const) {
      let position: DialogsPosition | null = null;
      // A position Telegram gives again would read the same page forever; no account has a hundred pages of chats.
      for (let pages = 0; pages < 100; pages++) {
        const page: DialogsPage = await this.page(accountId, { folder, limit: DIALOGS_PAGE_MAX, position }, options);
        for (const d of page.dialogs) {
          if (seen.has(d.chat.peerKey)) continue;
          seen.add(d.chat.peerKey);
          if (keep(d)) kept.push(d);
        }
        if (page.next === null || (position !== null && page.next.offsetId === position.offsetId && page.next.offsetPeerKey === position.offsetPeerKey)) break;
        position = page.next;
      }
    }
    return kept;
  }

  /**
   * The dialogs of the account found by `title` that `keep` keeps: titled so, or holding it as whole words. The list is read again
   * when it is older than a few minutes, or, after a minute, when the very title is not found in it: a chat joined since may have
   * it. With `cachedOnly`, a list read within the last minutes is taken as it is. The caller takes a chat only when exactly one is
   * found in all.
   */
  async byTitle(accountId: string, title: string, keep: (dialog: DialogDto) => boolean, options?: TgCallOptions & { cachedOnly?: boolean }): Promise<TitleMatches> {
    const wanted = titleKey(title);
    if (wanted === '') return { exact: [], partial: [] };
    const match = (dialogs: DialogDto[]): TitleMatches => {
      const exact: DialogDto[] = [];
      const partial: DialogDto[] = [];
      // The title first: `keep` checks scopes in storage, which is costly over thousands of chats.
      for (const d of dialogs) {
        const key = titleKey(d.chat.title ?? '');
        if (key === wanted) { if (keep(d)) exact.push(d); } else if (titleHasWords(key, wanted) && keep(d)) partial.push(d);
      }
      return { exact, partial };
    };
    const { cachedOnly, ...callOptions } = options ?? {};
    const cached = await this.kept(accountId);
    const age = cached ? this.now() - cached.at : Infinity;
    if (cached && age < TITLE_INDEX_TTL_MS) {
      const found = match(cached.dialogs);
      if (found.exact.length > 0 || cachedOnly === true || age < TITLE_REREAD_MS) return found;
    }
    return match(await this.list(accountId, callOptions));
  }

  /** Whether the account has a dialog with `peerKey`, by its list as read within the last minutes. */
  async listed(accountId: string, peerKey: string, options?: TgCallOptions): Promise<boolean> {
    const cached = await this.kept(accountId);
    const dialogs = cached && this.now() - cached.at < TITLE_INDEX_TTL_MS ? cached.dialogs : await this.list(accountId, options);
    return dialogs.some(d => d.chat.peerKey === peerKey);
  }

  /** Reads the whole list of the account's chats and keeps it for lookups by title. */
  private async list(accountId: string, options?: TgCallOptions): Promise<DialogDto[]> {
    const user = (await this.tg.whoami(accountId)).tgUserId;
    const dialogs = await this.all(accountId, () => true, options);
    this.titles.set(accountId, { at: this.now(), user, dialogs });
    return dialogs;
  }

  /** The list kept for an account, unless the account has since logged in as another Telegram user. */
  private async kept(accountId: string): Promise<{ at: number; dialogs: DialogDto[] } | null> {
    const cached = this.titles.get(accountId);
    if (!cached) return null;
    return cached.user === (await this.tg.whoami(accountId)).tgUserId ? cached : null;
  }

  /** The read mark of a chat in the account's list, or of one topic of a forum; null when the account has none there. */
  async readMark(accountId: string, chat: EntityRecord, topicId?: number, options?: TgCallOptions): Promise<ReadMark | null> {
    if (topicId) {
      const result = (await this.tg.invoke(accountId, new Api.messages.GetForumTopicsByID({ peer: toInputPeer(chat), topics: [topicId] }), options)) as unknown as {
        topics?: Array<{ className?: string; id?: number; readInboxMaxId?: number; unreadCount?: number; topMessage?: number }>;
      };
      const topic = (result.topics ?? []).find(t => t.className === 'ForumTopic' && t.id === topicId);
      return topic && typeof topic.readInboxMaxId === 'number'
        ? { readInboxMaxId: topic.readInboxMaxId, unread: topic.unreadCount ?? 0, top: typeof topic.topMessage === 'number' ? topic.topMessage : null, marked: false } : null;
    }
    const result = (await this.tg.invoke(
      accountId,
      new Api.messages.GetPeerDialogs({ peers: [new Api.InputDialogPeer({ peer: toInputPeer(chat) }) as never] }),
      options,
    )) as unknown as { dialogs?: Array<{ className?: string; peer?: unknown; readInboxMaxId?: number; unreadCount?: number; topMessage?: number; unreadMark?: boolean }> };
    const dialog = (result.dialogs ?? []).find(d => d.className === 'Dialog' && peerKeyOfPeer(d.peer) === chat.peerKey);
    return dialog && typeof dialog.readInboxMaxId === 'number'
      ? { readInboxMaxId: dialog.readInboxMaxId, unread: dialog.unreadCount ?? 0, top: typeof dialog.topMessage === 'number' ? dialog.topMessage : null, marked: dialog.unreadMark === true }
      : null;
  }
}
