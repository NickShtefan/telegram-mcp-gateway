/**
 * Tool framework. Tools are declared once without transport dependencies
 * (registerTool, zod schema, readOnlyHint). The wrapper adds shared audit,
 * user context, and errors as `isError` with clear text and `retry_after`.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { classifyError, GatewayError, isGatewayError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import type { Principal } from '../policy/access.js';
import { quotedLabel } from '../policy/envelope.js';
import type { ScopeAction } from '../policy/scopes.js';
import type { GatewayServices } from '../services/index.js';
import type { EntityRecord } from '../storage/port.js';
import { chatTitleOf, isBareUsername, type ParsedRef } from '../services/links.js';
import type { DialogDto } from '../services/dialogs.js';
import { chatTypeOf } from '../services/resolve.js';

/** Whether the chat is the supergroup of the direct messages of a channel. Lists and searches leave it out. */
export function isDirectChat(chat: Pick<EntityRecord, 'meta'>): boolean {
  return chat.meta.monoforum === true;
}

/**
 * The supergroup of the direct messages of a channel is not a chat of its own to the tools: it holds one thread per reader, and each
 * thread is a conversation with a person, read and written under the rights for that person. The tools take the channel with "direct".
 */
export function assertNotDirect(chat: EntityRecord): void {
  if (!isDirectChat(chat)) return;
  const channel = typeof chat.meta.channel === 'string' ? ` (the channel is id ${chat.meta.channel})` : '';
  throw new GatewayError('INVALID_ARGUMENT', `This chat holds the direct messages of a channel${channel}. Give the channel as "chat" and add "direct": `
    + 'tg_read_history reads them, tg_send writes there with "direct" in request_json.');
}

export interface ToolImage {
  /** base64 */
  data: string;
  mimeType: string;
}

export interface ToolOutput {
  text: string;
  structuredContent?: Record<string, unknown>;
  error?: GatewayError;
  images?: ToolImage[];
  /** Audit metadata: account, chat, and number of returned messages. */
  accountId?: string | null;
  peerKey?: string | null;
  count?: number | null;
}

export interface ToolContext {
  services: GatewayServices;
  principal: Principal;
  toolsets: string[];
  now(): number;
  /** Resolves the requested or default account with an access check. */
  account(requested?: string): string;
  /**
   * Resolves a chat by link, username, or ID and checks user scopes.
   * `action` defaults to `read`; `write` is for tools that only
   * write to a chat without displaying its messages.
   */
  openChat(ref: string, accountId: string, action?: ScopeAction): Promise<{ parsed: ParsedRef; chat: EntityRecord }>;
  /**
   * Finds a chat as openChat does, a title included, without checking scopes: for a tool that checks them its own way. `action`
   * is `write` when the chat is written to, so a username is looked up afresh.
   */
  findChat(ref: string, accountId: string, action?: ScopeAction): Promise<{ parsed: ParsedRef; chat: EntityRecord }>;
  /** Adds a line to the answer of this call, before its text: what the tool did other than asked, such as a limit it lowered. */
  note(text: string): void;
  /** Stops when the client cancels this call. */
  signal?: AbortSignal;
}

export type ToolShape = Record<string, z.ZodTypeAny>;

type Args<S extends ToolShape> = { [K in keyof S]: z.infer<S[K]> };

export interface ToolDef<S extends ToolShape = ToolShape, H extends ToolShape = ToolShape> {
  name: string;
  toolset: string;
  /** Always available regardless of toolset selection, so agents can inspect gateway status. */
  always?: boolean;
  /** An older name of a call another tool makes now: still answered, but left out of tools/list, so the catalog does not pay for it. */
  unlisted?: boolean;
  title: string;
  description: string;
  input: S;
  /**
   * Arguments of an older form of the call, or for programs: taken and checked as the schema would, but left out of the schema the
   * model reads, which shows only the current form.
   */
  hiddenInput?: H;
  /** Arguments that act only with the write toolset: a profile without it is not offered them, and may still pass them. */
  writeInput?: ReadonlyArray<keyof S & string>;
  /** Where a setting passed as an argument of its own belongs, appended to the refusal of an unknown argument. */
  strictInputHint?: string;
  /** What the tool takes instead of an argument it does not know, such as a name of another API; null when nothing is known. */
  argumentHint?: (key: string) => string | null;
  /**
   * Refuses an argument it does not take, as a write tool does, though it changes nothing in Telegram: the call starts work that
   * costs many requests or a job, which a guessed argument ("limit" for "max_rows") would spend on something other than asked.
   */
  strictInput?: boolean;
  /** Whether the tool leaves Telegram state unchanged. */
  readOnly: boolean;
  handler(args: Args<S> & Partial<Args<H>>, context: ToolContext): Promise<ToolOutput>;
}

/** Helps TypeScript infer argument types from the schema. */
export function defineTool<S extends ToolShape, H extends ToolShape = Record<never, z.ZodTypeAny>>(def: ToolDef<S, H>): ToolDef<S, H> {
  // An argument both advertised and hidden would be checked by the hidden schema after the advertised one, and the two can differ.
  const both = Object.keys(def.hiddenInput ?? {}).filter(key => Object.hasOwn(def.input, key));
  if (both.length > 0) throw new Error(`${def.name}: ${both.join(', ')} is both in input and in hiddenInput.`);
  return def;
}

/** Account choice: advertised only to a profile with more than one account, since with one there is nothing to choose. */
const ACCOUNT = 'account';

/** Whether an argument may be left out with nothing put in its place: only such an argument can be left out of the schema. */
const omissible = (schema: z.ZodTypeAny): boolean => {
  const empty = schema.safeParse(undefined);
  return empty.success && empty.data === undefined;
};

/** The schema a model reads, and the arguments taken besides it. */
function advertised(tool: ToolDef, principal: Principal, toolsets: readonly string[]): { shown: ToolShape; hidden: ToolShape } {
  const hidden: ToolShape = { ...(tool.hiddenInput ?? {}) };
  const shown: ToolShape = { ...tool.input };
  const unoffered = [
    ...(principal.accounts.length <= 1 ? [ACCOUNT] : []),
    ...(toolsets.includes('write') ? [] : tool.writeInput ?? []),
  ];
  for (const key of unoffered) {
    if (!Object.hasOwn(shown, key) || !omissible(shown[key]!)) continue;
    hidden[key] = shown[key]!;
    delete shown[key];
  }
  return { shown, hidden };
}

/**
 * Checks the hidden arguments of a call, which the SDK does not see in the schema, by their own schemas: types, bounds, defaults and
 * required ones hold as for the others. A wrong one is refused by the tool with INVALID_ARGUMENT, where the SDK answers a wrong
 * advertised one before the tool runs, with isError and "MCP error -32602: Input validation error".
 */
function checkHidden(hidden: ToolShape, args: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(hidden).length === 0) return args;
  const parsed = z.looseObject(hidden).safeParse(args);
  if (!parsed.success) {
    throw new GatewayError('INVALID_ARGUMENT', parsed.error.issues.slice(0, 3).map(issue => `Invalid argument "${issue.path.join('.')}": ${issue.message}.`).join(' '));
  }
  return parsed.data;
}

/** Names the arguments a tool does not take and the ones it does, as its schema shows them. */
function unknownArguments(tool: ToolDef, shown: ToolShape, extra: string[], strict: boolean): string {
  const names = extra.slice(0, 5).map(key => JSON.stringify(key.slice(0, 40))).join(', ') + (extra.length > 5 ? ` and ${extra.length - 5} more` : '');
  const verb = strict ? 'Unknown' : 'Ignored';
  const takes = Object.keys(shown);
  const hints = extra.map(key => tool.argumentHint?.(key) ?? null).filter(hint => hint !== null);
  return `${verb} argument${extra.length === 1 ? '' : 's'} ${names}: ${tool.name} takes ${takes.length > 0 ? takes.join(', ') : 'no arguments'}.${hints.length ? ` ${hints.join(' ')}` : ''}`;
}

/** Agent error text: code, explanation, and retry timing when available. */
export function formatToolError(err: GatewayError): string {
  const lines = [`Error: ${err.code}`, err.message];
  if (err.retryAfter !== undefined) lines.push(`retry_after: ${err.retryAfter}`);
  if (err.outcomeUnknown) lines.push('outcome: unknown');
  return lines.join('\n');
}

/** Converts errors to GatewayError without disguising gateway bugs as Telegram errors. */
function toGatewayError(err: unknown, log: Logger, tool: string): GatewayError {
  if (isGatewayError(err)) return err;
  const looksLikeTelegram =
    typeof err === 'object' && err !== null && ('errorMessage' in err || 'seconds' in err || /[A-Z]{3,}_[A-Z_]+/.test((err as Error).message ?? ''));
  if (looksLikeTelegram || (err as Error)?.name === 'DeadlineError') return classifyError(err);
  log.error('tool failed with an internal error', { tool, error: (err as Error)?.stack ?? String(err) });
  return new GatewayError('UNAVAILABLE', `Internal gateway error in ${tool}: ${(err as Error)?.message ?? 'unknown'}. This is a bug in the gateway, not in your request.`);
}

export interface RegisterOptions {
  services: GatewayServices;
  principal: Principal;
  toolsets: string[];
  log: Logger;
  now?: () => number;
}

/**
 * A chat by any form of reference, or by the title of a chat of the account. A title is taken only when exactly one chat of the
 * account's list (main and archive) the profile may read has it or holds it as whole words; otherwise the candidates are named. The
 * answer then says which chat it was, by the reference to pass next time.
 */
async function findChat(services: GatewayServices, principal: Principal, ref: string, accountId: string, action: ScopeAction, note: (text: string) => void): Promise<{ parsed: ParsedRef; chat: EntityRecord }> {
  const title = chatTitleOf(ref);
  if (title !== null) return chatTitled(services, principal, title, accountId, note);
  const resolve = (): Promise<{ parsed: ParsedRef; chat: EntityRecord }> => services.resolver.resolve(accountId, ref, { refreshUsername: action === 'write' });
  if (!isBareUsername(ref)) return resolve();

  // A bare word is the username of a chat of the account, or the title of one; it never reaches someone the account has no chat
  // with, who takes "@". A word no one holds is remembered for a few minutes, so a paged read by title does not look it up again.
  const word = ref.trim();
  let held: { parsed: ParsedRef; chat: EntityRecord } | null = null;
  if (!(await services.resolver.isFree(accountId, word))) {
    try {
      held = await resolve();
    } catch (err) {
      if (isGatewayError(err, 'FLOOD_WAIT')) {
        // Usernames have a tight budget of their own: a chat of the account may still be found by its title.
        return chatTitled(services, principal, word, accountId, note).catch(titled => { throw isGatewayError(titled, 'CHAT_NOT_FOUND') ? err : titled; });
      }
      if (!isGatewayError(err, 'CHAT_NOT_FOUND')) throw err;
      await services.resolver.markFree(accountId, word);
    }
  }
  if (held === null) return chatTitled(services, principal, word, accountId, note, `Nothing found by username @${word}, and no chat`);
  if (await accountHas(services, accountId, held.chat)) return held;
  const holder = held.chat;
  return chatTitled(services, principal, word, accountId, note,
    `@${word} is ${quotedLabel(holder.title, 60) || 'untitled'} [${chatTypeOf(holder)}], not a chat of this account: pass "@${word}" to mean it. No chat`, { cachedOnly: true });
}

/** Whether a chat is one of the account's: a channel or group it is in, or a person it has a chat with. */
async function accountHas(services: GatewayServices, accountId: string, chat: EntityRecord): Promise<boolean> {
  if (chat.kind === 'chat') return true;
  if (chat.kind === 'channel' && chat.meta.member !== undefined) return chat.meta.member === true;
  return services.dialogs.listed(accountId, chat.peerKey);
}

/** The chats of the account's list a profile may find by title: neither closed private chats nor ones it may not read. */
function readableBy(services: GatewayServices, principal: Principal, accountId: string): (d: DialogDto) => boolean {
  return d => d.chat.meta.forbidden !== true && d.chat.meta.member !== false && !isDirectChat(d.chat)
    && services.scopes.isAllowed(principal.userId, accountId, d.chat);
}

function candidate(d: DialogDto): string {
  return `${quotedLabel(d.chat.title, 60)} (${d.chat.username ? `@${d.chat.username}` : `id ${d.chat.peerKey}`})`;
}

async function chatTitled(
  services: GatewayServices, principal: Principal, title: string, accountId: string, note: (text: string) => void, none = 'No chat',
  options?: { cachedOnly?: boolean },
): Promise<{ parsed: ParsedRef; chat: EntityRecord }> {
  const { exact, partial } = await services.dialogs.byTitle(accountId, title, readableBy(services, principal, accountId), options);
  const found = [...exact, ...partial];
  const shown = JSON.stringify(title.slice(0, 80));
  if (found.length === 0) {
    throw new GatewayError('CHAT_NOT_FOUND', `${none} of this account is titled ${shown}. Pass its @username, t.me link or id; tg_list_dialogs lists the chats of the account.`);
  }
  if (found.length > 1) {
    throw new GatewayError('INVALID_ARGUMENT', `${shown} matches ${found.length} chats of this account: ${found.slice(0, 5).map(candidate).join(', ')}${found.length > 5 ? ', ...' : ''}. Pass the @username or id of one.`);
  }
  const chat = found[0]!.chat;
  note(`Chat ${shown} found by its title: ${quotedLabel(chat.title, 60)}, ${chat.username ? `@${chat.username}` : `id ${chat.peerKey}`}.`);
  return { parsed: { chat: { type: 'peer', peerKey: chat.peerKey } }, chat: services.resolver.byKey(accountId, chat.peerKey) };
}

function createToolContext(options: RegisterOptions, note: (text: string) => void = () => {}, signal?: AbortSignal): ToolContext {
  const { services, principal } = options;
  const now = options.now ?? (() => Date.now());
  return {
    services,
    principal,
    toolsets: options.toolsets,
    now,
    account: requested => services.access.resolveAccount(principal, requested || undefined),
    openChat: async (ref, accountId, action = 'read') => {
      const found = await findChat(services, principal, ref, accountId, action, note);
      services.scopes.assertAllowed(principal.userId, accountId, found.chat, action);
      assertNotDirect(found.chat);
      return found;
    },
    findChat: (ref, accountId, action = 'read') => findChat(services, principal, ref, accountId, action, note),
    note,
    ...(signal ? { signal } : {}),
  };
}

/** Registers enabled toolsets on a per-user server. */
export function registerTools(server: McpServer, tools: ToolDef[], options: RegisterOptions): string[] {
  const context = createToolContext(options);
  const registered: string[] = [];
  const unlisted = new Set(tools.filter(tool => tool.unlisted).map(tool => tool.name));
  if (unlisted.size > 0) {
    // The SDK lists every registered tool and answers only registered ones: its list is narrowed as it is installed.
    const protocol = server.server;
    const install = protocol.setRequestHandler.bind(protocol) as (schema: unknown, handler: (request: unknown, extra: unknown) => unknown) => void;
    (protocol as unknown as { setRequestHandler: typeof install }).setRequestHandler = (schema, handler) => install(schema, schema !== ListToolsRequestSchema ? handler
      : async (request, extra) => {
        const listed = await handler(request, extra) as { tools: Array<{ name: string }> };
        return { ...listed, tools: listed.tools.filter(tool => !unlisted.has(tool.name)) };
      });
  }

  for (const tool of tools) {
    if (!tool.always && !options.toolsets.includes(tool.toolset)) continue;
    registered.push(tool.name);
    const { shown, hidden } = advertised(tool, options.principal, options.toolsets);

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Loose, so that an argument the tool does not take reaches the handler wrapper and is named rather than dropped unseen.
        inputSchema: z.looseObject(shown),
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: !tool.readOnly,
          // Telegram is external: the gateway cannot control response contents.
          openWorldHint: true,
        },
      },
      async (input: Record<string, unknown>, call?: { signal?: AbortSignal }) => {
        const startedAt = context.now();
        // Only the arguments of the tool reach the services and the audit journal. One it does not take is never dropped unseen:
        // a write, or a read that starts costly work, would do something other than asked (a post meant for later sent now), so it is
        // refused; another read answers with a note.
        const known = (key: string): boolean => Object.hasOwn(shown, key) || Object.hasOwn(hidden, key);
        const extra = Object.keys(input).filter(key => !known(key));
        let args = extra.length === 0 ? input : Object.fromEntries(Object.entries(input).filter(([key]) => known(key)));
        const strict = !tool.readOnly || tool.strictInput === true;
        const unknown = extra.length === 0 ? '' : unknownArguments(tool, shown, extra, strict);
        // Notes come before the answer, and after an error, which is read first.
        const notes = unknown && !strict ? [unknown] : [];
        const noted = (): string => notes.map(note => `Note: ${note}`).join('\n');
        try {
          if (unknown && strict) throw new GatewayError('INVALID_ARGUMENT', unknown + (tool.strictInputHint ? ' ' + tool.strictInputHint : ''));
          args = checkHidden(hidden, args);
          const output = await tool.handler(args as never, createToolContext(options, text => { if (!notes.includes(text)) notes.push(text); }, call?.signal));
          if (notes.length > 0) {
            output.text = output.error ? `${output.text}\n${noted()}` : `${noted()}\n${output.text}`;
            // A client may show the model only structuredContent: the notes go there too.
            const own = output.structuredContent?.notes;
            if (output.structuredContent) output.structuredContent = { ...output.structuredContent, notes: [...notes, ...(Array.isArray(own) ? own : [])] };
          }
          options.services.audit.record({
            userId: options.principal.userId,
            accountId: output.accountId ?? null,
            tool: tool.name,
            args,
            peerKey: output.peerKey ?? null,
            resultCount: output.count ?? null,
            startedAt,
            error: output.error,
          });
          return {
            ...(output.structuredContent ? { structuredContent: output.structuredContent } : {}),
            ...(output.error ? { isError: true } : {}),
            content: [
              { type: 'text' as const, text: output.text },
              ...(output.images ?? []).map(image => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType })),
            ],
          };
        } catch (err) {
          const error = toGatewayError(err, options.log, tool.name);
          options.services.audit.record({
            userId: options.principal.userId,
            accountId: typeof args.account === 'string' && args.account ? args.account : null,
            tool: tool.name,
            args,
            startedAt,
            error,
          });
          return { content: [{ type: 'text' as const, text: formatToolError(error) + (notes.length > 0 ? `\n${noted()}` : '') }], isError: true };
        }
      },
    );
  }
  return registered;
}
