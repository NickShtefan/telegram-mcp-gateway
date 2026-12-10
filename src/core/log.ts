/**
 * Gateway logger: stderr ONLY. Any stdout line in stdio mode
 * breaks JSON-RPC. Gateway code never uses `console.log`.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Fields whose values must never be logged, at any depth. */
const SECRET_KEY = /token|hash|session|password|secret|authorization|api_?key|^key$|file_?reference/i;
/**
 * Fields that hold the words of a message inside an object logged whole, such as a Telegram request or reply. A field a caller
 * names at the top level keeps its value: there `message` is a message ID and `text` the argument the audit keeps.
 */
const CONTENT_KEY = /^(?:message|text|caption|content|quote(?:_?text)?)$/i;
/** How deep a logged object is followed; a value deeper than this is replaced, never printed. */
const MAX_DEPTH = 6;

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
 * Fields as they may be written: secrets replaced by name at every depth, bytes (file references, keys, file parts) by their count,
 * errors by their text, and nested objects and arrays followed to a bounded depth, without following a cycle, with the words of a
 * message replaced too.
 */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ancestors = new Set<object>([fields]);
  for (const [key, value] of Object.entries(fields)) out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactValue(value, 1, ancestors);
  return out;
}

/** One value of the fields at `depth`; `ancestors` are the objects it lies inside, which it may not contain again. */
function redactValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (value instanceof Error) return value.message;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[circular]';
  if (depth > MAX_DEPTH) return '[too deep]';
  // A value that says how it is written as JSON (a date, a big integer of a library) is written so; each such step counts as a level.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') {
    const shown: unknown = toJSON.call(value);
    if (shown !== value) return redactValue(shown, depth + 1, ancestors);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1, ancestors));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) || (CONTENT_KEY.test(key) && typeof item === 'string') ? '[redacted]' : redactValue(item, depth + 1, ancestors);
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
