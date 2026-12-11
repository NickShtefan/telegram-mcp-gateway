/**
 * Gateway logger: stderr ONLY. Any stdout line in stdio mode
 * breaks JSON-RPC. Gateway code never uses `console.log`.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/**
 * Field names whose values are never written, at any depth: tokens, hashes (access hashes, phone code hashes), sessions, passwords,
 * secrets, authorization, cookies, API keys, a field named `key`, file references, phone codes, and private, encryption, auth,
 * master, signing and access keys. Names such as peerKey, chatKey or idempotencyKey are not secrets and keep their values.
 */
const SECRET_KEY = /token|hash|session|password|secret|authorization|cookie|api_?key|^key$|file_?reference|phone_?code|(?:private|encryption|auth|master|signing|access)_?key/i;
/**
 * Field names that hold what people wrote or who they are inside an object logged whole, such as a Telegram request, reply or
 * update: the words of a message or caption, a quote, the source of a formula, an e-mail address, a phone number, embedded HTML, a
 * file name and a link. A string, a String object or an array under such a name is replaced; an object under it (a Message under
 * `message`, a text of a rich message under `text`) is followed like any other. A field a caller names at the top level keeps its
 * value: there `message` is a message ID and `text` the argument the audit keeps.
 */
const CONTENT_KEY = /^(?:message|text|caption|content|quote(?:_?text)?|source|email|phone(?:_?number)?|html|file_?name|url)$/i;
/**
 * How many levels of nested objects and arrays are followed; a value deeper than this is replaced, never printed. Writing a value as
 * its JSON form (a Telegram object, a date, a big integer) is no level of its own, so a Telegram object counts as one level.
 */
const MAX_DEPTH = 12;

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(tag: string): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  write?: (line: string) => void;
  now?: () => Date;
}

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  const v = (raw ?? '').trim().toLowerCase();
  return Object.hasOwn(ORDER, v) ? (v as LogLevel) : fallback;
}

/**
 * Fields as they may be written. A field of the top level keeps its value unless its name is a secret, with three changes that make it
 * printable: an error is written as its text, a bigint as its digits and bytes as their count. Nested objects and arrays are followed
 * to a bounded depth without following a cycle; inside them secrets are replaced by name as at the top level, and so are the words of
 * a message and what identifies a person (`CONTENT_KEY`).
 */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ancestors = new Set<object>([fields]);
  for (const [key, value] of Object.entries(fields)) out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactValue(value, 1, ancestors, false);
  return out;
}

/**
 * One value at `depth`; `ancestors` are the objects it lies inside, which it may not contain again. `content` says that its field
 * holds words or personal data; `shown` that the value is already the JSON form of another one, so `toJSON` is not asked again.
 */
function redactValue(value: unknown, depth: number, ancestors: Set<object>, content: boolean, shown = false): unknown {
  if (content && (typeof value === 'string' || value instanceof String || Array.isArray(value))) return '[redacted]';
  if (value instanceof Error) return value.message;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (value instanceof String) return value.valueOf();
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[circular]';
  if (depth > MAX_DEPTH) return '[too deep]';
  ancestors.add(value);
  try {
    // A value that says how it is written as JSON is written so, at its own level: a Telegram object as its fields without the
    // client state it carries, a date as its time, a big integer as its digits. One step per level, so that a toJSON returning
    // another value with a toJSON cannot loop.
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (!shown && typeof toJSON === 'function') {
      const json: unknown = toJSON.call(value);
      if (json !== value) return redactValue(json, depth, ancestors, content, true);
    }
    if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1, ancestors, false));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactValue(item, depth + 1, ancestors, CONTENT_KEY.test(key));
    }
    return out;
  } finally {
    // Only a cycle is refused: an object shared by two fields is shown at both.
    ancestors.delete(value);
  }
}

/** The fields of a line, redacted, as JSON. A value that cannot be read (a getter or `toJSON` that throws) costs the fields, never the line. */
function safeStringify(fields: Record<string, unknown>): string {
  try {
    return JSON.stringify(redactFields(fields), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return '{"log":"unserializable fields"}';
  }
}

export function createLogger(tag: string, options: LoggerOptions = {}): Logger {
  const level = options.level ?? parseLogLevel(process.env.TG_MCP_LOG_LEVEL);
  const write = options.write ?? ((line: string) => void process.stderr.write(line + '\n'));
  const now = options.now ?? (() => new Date());

  const emit = (lvl: Exclude<LogLevel, 'silent'>, message: string, fields?: Record<string, unknown>): void => {
    if (ORDER[lvl] < ORDER[level]) return;
    const suffix = fields && Object.keys(fields).length > 0 ? ' ' + safeStringify(fields) : '';
    write(`${now().toISOString()} ${lvl.toUpperCase()} [${tag}] ${message}${suffix}`);
  };

  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (sub: string) => createLogger(`${tag}:${sub}`, { level, write, now }),
  };
}

/**
 * Redirect `console.log/info/debug` to stderr. Invoke as the first entry-point
 * statement before importing teleproto, so third-party code cannot pollute stdout.
 */
export function redirectConsoleToStderr(): void {
  const toStderr = (...args: unknown[]): void => {
    process.stderr.write(args.map(a => (typeof a === 'string' ? a : safeInspect(a))).join(' ') + '\n');
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

function safeInspect(value: unknown): string {
  try {
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  } catch {
    return String(value);
  }
}
