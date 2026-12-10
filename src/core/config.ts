/**
 * Gateway configuration. All state is in the gateway home directory
 * (`TG_MCP_HOME`, default `~/.tg-mcp`): database, session encryption key,
 * and `.env`. On the lab machine this is a separate macOS user's home
 * and is inaccessible to agents (decision 17).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { randomToken } from './crypto.js';
import { GatewayError } from './errors.js';

export interface GatewayConfig {
  home: string;
  dbPath: string;
  /** Export/image directory readable by agents. */
  filesDir: string;
  host: string;
  port: number;
  toolsets: string[];
  apiId: number | null;
  apiHash: string | null;
  /** Owner-configured daily write limits. Missing values use defaults. */
  writeLimits: WriteLimitsConfig;
  /** Seconds a schedule date must be ahead when a structured send is submitted. Default 30. */
  scheduleMinLeadSeconds?: number;
  /** Most parts of one request of several parts; 0 removes the limit. Default 10. */
  sendPartsMax?: number;
  /**
   * Owner limits for files staged by clients. Missing values use the defaults of the staging service. `sourceRoots` lists the
   * directories of the client's machine the upload helper may read files from; empty means the helper's working directory alone.
   */
  uploads?: { fileMaxBytes?: number; quotaBytes?: number; sourceRoots?: string[] };
  /** Whether tg_send and tg_edit_post may download a file the request names by an https URL. Off unless the owner turns it on. */
  urlFiles?: boolean;
  /**
   * Stars one account may spend on messages in a UTC day, whatever the requests say (TG_MCP_STARS_DAY_MAX). 0, the default, spends
   * none: a message that costs Stars is refused until the owner sets a limit.
   */
  starsDayMax?: number;
}

/** Per-account daily write limits; 0 removes a limit. */
export interface WriteLimitsConfig {
  repliesPerDay?: number;
  newDialogsPerDay?: number;
  joinsPerDay?: number;
  reactionsPerDay?: number;
}

const WRITE_LIMIT_ENV: Record<keyof WriteLimitsConfig, string> = {
  repliesPerDay: 'TG_MCP_LIMIT_REPLIES',
  newDialogsPerDay: 'TG_MCP_LIMIT_NEW_DIALOGS',
  joinsPerDay: 'TG_MCP_LIMIT_JOINS',
  reactionsPerDay: 'TG_MCP_LIMIT_REACTIONS',
};

export const DEFAULT_PORT = 7777;
export const DEFAULT_HOST = '127.0.0.1';
const KNOWN_TOOLSETS = ['core', 'discover', 'analytics', 'index', 'write'] as const;
/** Removed toolsets are skipped so old .env files do not crash startup. */
export const RETIRED_TOOLSETS: readonly string[] = ['automate'];

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(expandHome(env.TG_MCP_HOME?.trim() || '~/.tg-mcp'));
}

/** Load `<home>/.env` without overriding existing environment variables. */
function loadEnvFile(home: string, env: NodeJS.ProcessEnv = process.env): void {
  const path = join(home, '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[key] === undefined) env[key] = value;
  }
}

export function parseToolsets(raw: string | undefined): string[] {
  const requested = (raw ?? 'core')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
    .filter(s => !RETIRED_TOOLSETS.includes(s));
  const unknown = requested.filter(t => !(KNOWN_TOOLSETS as readonly string[]).includes(t));
  if (unknown.length > 0) {
    // A typo must not silently reduce the available toolsets.
    throw new GatewayError(
      'INVALID_ARGUMENT',
      `Unknown toolset(s): ${unknown.join(', ')}. Known: ${KNOWN_TOOLSETS.join(', ')}.`,
    );
  }
  return [...new Set(requested.length > 0 ? requested : ['core'])];
}

function parseWriteLimits(env: NodeJS.ProcessEnv = process.env): WriteLimitsConfig {
  const limits: WriteLimitsConfig = {};
  for (const [key, name] of Object.entries(WRITE_LIMIT_ENV) as Array<[keyof WriteLimitsConfig, string]>) {
    const raw = (env[name] ?? '').trim();
    if (raw === '') continue;
    // Invalid numbers must not silently restore defaults or disable limits.
    if (!/^\d{1,6}$/.test(raw)) {
      throw new GatewayError('INVALID_ARGUMENT', `${name} must be a whole number of actions per day (0 turns the limit off), got "${raw}".`);
    }
    limits[key] = Number(raw);
  }
  return limits;
}

/**
 * Telegram publishes at once when a schedule date is under 10 seconds away, and a request admitted to the
 * account queue may take the 20-second call deadline to arrive. The guard must cover both.
 */
export const DEFAULT_SCHEDULE_LEAD_SECONDS = 30;
const MIN_SCHEDULE_LEAD_SECONDS = 30;

function parseScheduleLead(env: NodeJS.ProcessEnv): number {
  const raw = (env.TG_MCP_SCHEDULE_MIN_LEAD ?? '').trim();
  if (raw === '') return DEFAULT_SCHEDULE_LEAD_SECONDS;
  if (!/^\d{1,5}$/.test(raw) || Number(raw) < MIN_SCHEDULE_LEAD_SECONDS) {
    throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_SCHEDULE_MIN_LEAD must be a whole number of seconds, at least ${MIN_SCHEDULE_LEAD_SECONDS}, got "${raw}".`);
  }
  return Number(raw);
}

/** Parts one approval may cover when the owner sets nothing. */
export const DEFAULT_PARTS_MAX = 10;

function parsePartsMax(env: NodeJS.ProcessEnv): number {
  const raw = (env.TG_MCP_LIMIT_PARTS ?? '').trim();
  if (raw === '') return DEFAULT_PARTS_MAX;
  // A request of several parts has at least two, so 1 would allow none of them: it is a mistake, not a limit.
  if (!/^\d{1,3}$/.test(raw) || Number(raw) === 1) {
    throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_LIMIT_PARTS must be a whole number of parts, at least 2 (0 turns the limit off), got "${raw}".`);
  }
  return Number(raw);
}

/** The most an owner may allow per account and day: far above any real spending, low enough to stay an exact number. */
export const STARS_DAY_LIMIT = 1_000_000;

/** Stars an account may spend per UTC day. An invalid value must not silently allow or forbid spending. */
function parseStarsDayMax(env: NodeJS.ProcessEnv): number {
  const raw = (env.TG_MCP_STARS_DAY_MAX ?? '').trim();
  if (raw === '') return 0;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) > STARS_DAY_LIMIT) {
    throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_STARS_DAY_MAX is a whole number of Stars per account and UTC day, 0 to ${STARS_DAY_LIMIT} (0 spends none), got "${raw}".`);
  }
  return Number(raw);
}

const MIB = 1024 * 1024;

/** Staging limits in MiB. An invalid number must not silently lift or restore a limit. */
function parseUploadLimits(env: NodeJS.ProcessEnv): NonNullable<GatewayConfig['uploads']> {
  const read = (name: string): number | undefined => {
    const raw = (env[name] ?? '').trim();
    if (raw === '') return undefined;
    if (!/^[1-9]\d{0,6}$/.test(raw)) throw new GatewayError('INVALID_ARGUMENT', `${name} must be a whole number of mebibytes, at least 1, got "${raw}".`);
    return Number(raw) * MIB;
  };
  return { fileMaxBytes: read('TG_MCP_UPLOAD_MAX_FILE_MB'), quotaBytes: read('TG_MCP_UPLOAD_QUOTA_MB'), sourceRoots: parseUploadRoots(env) };
}

/** Directories the owner lists for the upload helper. */
export const UPLOAD_ROOTS_MAX = 32;

/**
 * `TG_MCP_UPLOAD_ROOTS` of the daemon: directories of the client's machine, separated as PATH is, each absolute or starting with
 * `~` for the home of the user the helper runs as. A relative one would depend on where the helper is started, so it is refused.
 */
function parseUploadRoots(env: NodeJS.ProcessEnv): string[] {
  const listed = [...new Set((env.TG_MCP_UPLOAD_ROOTS ?? '').split(delimiter).map(s => s.trim()).filter(Boolean))];
  const home = process.platform === 'win32' ? /^~(?:$|[/\\])/ : /^~(?:$|\/)/;
  const bad = listed.find(root => !isAbsolute(root) && !home.test(root));
  if (bad !== undefined) throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_UPLOAD_ROOTS lists directories, each absolute or starting with ~/, separated by "${delimiter}"; got "${bad}".`);
  if (listed.length > UPLOAD_ROOTS_MAX) throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_UPLOAD_ROOTS lists ${listed.length} directories; at most ${UPLOAD_ROOTS_MAX}.`);
  return listed;
}

/** `TG_MCP_URL_FILES`: "on" lets a request name a file by an https URL for the daemon to download. Unset or "off" refuses it. */
function parseUrlFiles(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.TG_MCP_URL_FILES ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new GatewayError('INVALID_ARGUMENT', `TG_MCP_URL_FILES is "on" or "off", got "${raw}".`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const home = resolveHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  loadEnvFile(home, env);

  const apiIdRaw = (env.TG_API_ID ?? env.API_ID ?? '').trim();
  const apiId = /^\d+$/.test(apiIdRaw) ? Number(apiIdRaw) : null;
  const apiHash = (env.TG_API_HASH ?? env.API_HASH ?? '').trim() || null;

  const portRaw = (env.TG_MCP_PORT ?? '').trim();
  const port = /^\d+$/.test(portRaw) && Number(portRaw) > 0 && Number(portRaw) < 65536 ? Number(portRaw) : DEFAULT_PORT;

  return {
    home,
    dbPath: resolve(expandHome(env.TG_MCP_DB?.trim() || join(home, 'gateway.sqlite'))),
    filesDir: resolve(expandHome(env.TG_MCP_FILES_DIR?.trim() || join(home, 'files'))),
    host: env.TG_MCP_HOST?.trim() || DEFAULT_HOST,
    port,
    toolsets: parseToolsets(env.TG_MCP_TOOLSETS),
    apiId,
    apiHash,
    writeLimits: parseWriteLimits(env),
    scheduleMinLeadSeconds: parseScheduleLead(env),
    sendPartsMax: parsePartsMax(env),
    uploads: parseUploadLimits(env),
    urlFiles: parseUrlFiles(env),
    starsDayMax: parseStarsDayMax(env),
  };
}

export function requireApiCredentials(config: GatewayConfig): { apiId: number; apiHash: string } {
  if (config.apiId === null || config.apiHash === null) {
    throw new GatewayError(
      'INVALID_ARGUMENT',
      `Telegram API credentials are missing. Put TG_API_ID and TG_API_HASH (from my.telegram.org) into ${join(config.home, '.env')}.`,
    );
  }
  return { apiId: config.apiId, apiHash: config.apiHash };
}

/**
 * Session encryption secret from `TG_MCP_SESSION_KEY`, otherwise
 * `<home>/session.key`; create it with mode 0600 on first use.
 */
export function loadSessionSecret(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.TG_MCP_SESSION_KEY?.trim();
  if (fromEnv) return fromEnv;

  const path = join(home, 'session.key');
  if (existsSync(path)) {
    const value = readFileSync(path, 'utf8').trim();
    if (!value) throw new GatewayError('INVALID_ARGUMENT', `Session key file ${path} is empty.`);
    return value;
  }
  const secret = randomToken(32);
  try {
    // wx: use a key created concurrently by another process; never overwrite it.
    writeFileSync(path, secret + '\n', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return readFileSync(path, 'utf8').trim();
  }
  chmodSync(path, 0o600);
  return secret;
}
