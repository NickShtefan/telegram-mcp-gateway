/**
 * `tg-mcp upload`: the first-party client helper that stages local files in the gateway for
 * publishing. It runs as the agent's own OS user, reads only files the caller names, and streams
 * them in bounded chunks to the daemon's authenticated ingress. The endpoint and the token come
 * from the gateway registration of the named client or from the environment, never from an
 * argument. It never touches the gateway home, and the daemon never sees a client path.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DEFAULT_HOST, DEFAULT_PORT } from '../core/config.js';
import { GatewayError } from '../core/errors.js';
import { CLIENT_KINDS, type ClientKind } from '../setup/clientCatalog.js';
import { clientRelativePath, configuredGateway } from '../setup/clientConfig.js';
import type { CliIo } from './io.js';
import { DOC_FORMATS, docFormat, documentFiles, planDocument, type DocFormat } from './richManifest.js';

export interface UploadOptions {
  files: string[];
  /**
   * A rich message whose files are named by paths of this machine, relative to it: each is staged, and the document is printed with
   * each such path replaced by the asset ID of its file. Taken alone, without other files.
   */
  rich?: string;
  /** How the rich document is written: markdown, html or json; by default by its extension. */
  format?: string;
  /** The client whose gateway registration supplies the endpoint and the token. */
  client?: string;
  account?: string;
  json?: boolean;
  env: NodeJS.ProcessEnv;
  io: CliIo;
  cwd?: string;
  /** Home directory that holds the client profiles. */
  home?: string;
  fetch?: typeof fetch;
}

function refuse(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/**
 * Directories and file names that commonly hold credentials or private state. The list is a guard
 * against a mistaken path, not a classifier of secrets: a secret under an ordinary name passes.
 */
const PROTECTED_DIRECTORIES = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.terraform.d', 'Keychains', '.tg-mcp', '.tg-mcp-live']);
/** A directory and what lies directly in it: credential stores of tools, and the client profiles that hold the gateway token. */
const PROTECTED_PAIRS = [['.config', 'gcloud'], ['.config', 'gh'], ['.config', 'op'], ['.codex', 'config.toml'], ['.cursor', 'mcp.json'], ['.hermes', 'config.yaml'],
  ['.openclaw', 'openclaw.json'], ['opencode', 'opencode.json']];
const PROTECTED_FILES = [/^\.env(?:\..*)?$/i, /\.env$/i, /^\.envrc$/i, /^\.netrc$/i, /^\.npmrc$/i, /^\.pypirc$/i, /^\.pgpass$/i, /^\.htpasswd$/i, /^\.git-credentials$/i,
  /^\.claude\.json$/i, /^\.mcp\.json$/i, /^kubeconfig$/i, /^wallet\.dat$/i, /^session\.key$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?![^.]*\.pub$)/i, /^\.?(?:credentials?|secrets?|tokens?|passwords?)(?:\.[a-z0-9]+)?$/i,
  /^client_secret.*\.json$/i, /^service[-_]account.*\.json$/i, /^application_default_credentials\.json$/i,
  /\.(?:pem|key|p12|pfx|kdbx|keychain|keychain-db|sqlite|sqlite-wal|sqlite-shm|session)$/i];

/** The ingress base of the daemon. Plain HTTP is accepted for loopback only; credentials in the URL never. */
export function ingressBase(raw: string | undefined, env: NodeJS.ProcessEnv): string {
  const text = (raw ?? env.TG_MCP_URL?.trim() ?? '') || `http://${DEFAULT_HOST}:${env.TG_MCP_PORT?.trim() || DEFAULT_PORT}`;
  if (!URL.canParse(text)) refuse('The gateway URL is not valid.');
  const url = new URL(text);
  if (url.username || url.password) refuse('The gateway URL must not carry credentials. The token comes from TG_MCP_TOKEN.');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) refuse('A gateway that is not on this machine must be reached over https.');
  // The MCP endpoint and the upload ingress share one origin.
  return url.origin + url.pathname.replace(/\/mcp\/?$/, '').replace(/\/$/, '');
}

/**
 * Where to send the files and with which token. A named client means that client's own registration
 * and nothing else: no other profile is tried when it has no entry. Without a name the environment
 * of the process is used, as for `tg-mcp stdio`.
 */
async function registration(options: UploadOptions): Promise<{ base: string; token: string }> {
  const { env } = options;
  if (options.client === undefined) {
    const token = env.TG_MCP_TOKEN?.trim();
    if (!token) {
      refuse(`Name the client this session runs in, so its gateway registration is used: tg-mcp upload --client <${CLIENT_KINDS.join('|')}> <file>... `
        + 'Without --client the token is read from TG_MCP_TOKEN, which is not set.');
    }
    return { base: ingressBase(undefined, env), token };
  }
  if (!(CLIENT_KINDS as readonly string[]).includes(options.client)) refuse(`--client is one of: ${CLIENT_KINDS.join(', ')}.`);
  const client = options.client as ClientKind;
  const path = join(options.home ?? homedir(), ...clientRelativePath(client));
  const missing = (): never => refuse(`The ${client} profile has no Telegram gateway registration for this machine (${path}). `
    + 'Name the client this session really runs in, or ask the owner to connect it with tg-mcp-owner setup.');
  let text: string;
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await handle.stat();
      // The registration is the user's own regular file; anything else is not read.
      if (!st.isFile() || st.size > 1024 * 1024 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return missing();
      text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile());
    } finally { await handle.close(); }
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    return missing();
  }
  const found = configuredGateway(client, text);
  if (!found) return missing();
  // A registration written by the owner's setup always points at the gateway on this machine.
  return { base: `http://127.0.0.1:${found.port}`, token: found.token };
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Roots the owner allows uploads from: the directories the gateway names (its TG_MCP_UPLOAD_ROOTS), or the working directory alone.
 * They come from the daemon, never from this process's environment, so a client cannot widen them for itself.
 */
async function allowedRoots(listed: string[], cwd: string): Promise<string[]> {
  const roots: string[] = [];
  for (const root of listed.length ? listed : [cwd]) {
    const home = root.startsWith('~') ? accountHome() : null;
    // A root under a home that cannot be known allows nothing.
    if (root.startsWith('~') && home === null) continue;
    try { roots.push(await realpath(resolve(cwd, home === null ? root : home + root.slice(1)))); } catch { /* a root that does not exist allows nothing */ }
  }
  return roots;
}

/** The home directory of the account the helper runs as, from the system's user database: HOME of the environment does not move it. */
function accountHome(): string | null {
  try { return userInfo().homedir || null; } catch { return null; }
}

/** `~` alone or followed by a separator of this platform: the home of the account the helper runs as. */
const HOME_ROOT = process.platform === 'win32' ? /^~(?:$|[/\\])/ : /^~(?:$|\/)/;

/** The directories of the gateway's answer: each absolute or starting with ~, as the daemon checks them. */
function sourceRoots(reply: Record<string, unknown>): string[] {
  const listed = reply.source_roots;
  if (!Array.isArray(listed) || listed.some(root => typeof root !== 'string' || (!isAbsolute(root) && !HOME_ROOT.test(root)))) {
    refuse('The gateway answered with an unexpected list of upload directories.');
  }
  return listed as string[];
}

function protectedPath(parts: string[], gatewayHome: string | null, path: string): boolean {
  if (gatewayHome && within(gatewayHome, path)) return true;
  if (parts.some(part => PROTECTED_DIRECTORIES.has(part))) return true;
  if (PROTECTED_PAIRS.some(([parent, child]) => parts.some((part, i) => part === parent && parts[i + 1] === child))) return true;
  return PROTECTED_FILES.some(pattern => pattern.test(parts[parts.length - 1]!));
}

interface Source { path: string; name: string; size: number; dev: number; ino: number; mtimeMs: number }

/** A regular single-link file inside an allowed root, reached without following a link at its last step. `label` names it in a refusal. */
async function inspect(file: string, roots: string[], cwd: string, gatewayHome: string | null, label = file): Promise<Source> {
  const requested = resolve(cwd, file);
  let st;
  try { st = await lstat(requested); } catch { return refuse(`${label}: no such file.`); }
  if (st.isSymbolicLink()) refuse(`${label}: symbolic links are not uploaded. Name the file itself.`);
  if (!st.isFile()) refuse(`${label}: not a regular file.`);
  if (st.nlink !== 1) refuse(`${label}: the file has several hard links and is not uploaded.`);
  if (st.size <= 0) refuse(`${label}: the file is empty.`);
  // Resolve links in the directories, so a link cannot lead out of an allowed root.
  let path: string;
  try { path = join(await realpath(dirname(requested)), basename(requested)); } catch { return refuse(`${label}: no such file.`); }
  if (!roots.some(root => within(root, path))) {
    refuse(`${label}: outside the directories uploads may come from (${roots.join(', ') || 'none'}). The owner lists them in TG_MCP_UPLOAD_ROOTS of the gateway configuration.`);
  }
  if (protectedPath(path.split(sep), gatewayHome, path)) refuse(`${label}: this looks like credentials, keys or gateway state, which are never uploaded.`);
  return { path, name: basename(path), size: st.size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
}

function describe(asset: Record<string, unknown>): string {
  const size = Number(asset.bytes);
  const human = size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
  const shape = [asset.type, asset.width !== undefined ? `${asset.width}x${asset.height}` : '', asset.duration !== undefined ? `${asset.duration}s` : ''].filter(Boolean).join(' ');
  return `${asset.asset_id}  ${shape}  ${human}  ${asset.filename}  sha256 ${String(asset.sha256).slice(0, 12)}`;
}

/** The largest rich document the helper reads: well above the 131,072 characters the gateway takes, which it checks itself. */
const RICH_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Stage every named file, or the files a rich document names. Prints one line per staged asset, or the document with its files named
 * by their asset IDs; stops at the first refusal.
 */
export async function runUpload(options: UploadOptions): Promise<number> {
  const { io, env } = options;
  const doFetch = options.fetch ?? fetch;
  const cwd = options.cwd ?? process.cwd();
  try {
    const usage = `Usage: tg-mcp upload --client <${CLIENT_KINDS.join('|')}> [--account <id>] [--json] <file>... or --rich <document>`;
    if (options.rich === undefined && options.files.length === 0) refuse(usage);
    if (options.rich !== undefined && options.files.length > 0) refuse(`--rich takes the document alone: its files are the ones it names. ${usage}`);
    if (options.rich === undefined && options.format !== undefined) refuse(`--format says how the document of --rich is written. ${usage}`);
    if (options.format !== undefined && !(DOC_FORMATS as readonly string[]).includes(options.format)) refuse(`--format is one of: ${DOC_FORMATS.join(', ')}.`);
    const { base, token } = await registration(options);
    const gatewayHome = env.TG_MCP_HOME?.trim() ? await realpath(resolve(cwd, env.TG_MCP_HOME.trim())).catch(() => null) : null;

    const request = async (method: string, path: string, body?: Buffer | string): Promise<Record<string, unknown>> => {
      let response: Response;
      try {
        response = await doFetch(base + path, {
          method, body, redirect: 'error', signal: AbortSignal.timeout(120_000),
          headers: { Authorization: `Bearer ${token}`, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : body ? { 'Content-Type': 'application/octet-stream' } : {}) },
        });
      } catch (err) {
        throw new GatewayError('UNAVAILABLE', `The gateway did not answer at ${base}: ${(err as Error).message}`);
      }
      const reply = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } } & Record<string, unknown>;
      if (!response.ok) {
        // A gateway older than this helper names no directories: the working directory alone is read, which widens nothing.
        if (response.status === 405 && method === 'GET' && path === '/upload') return { source_roots: [], older: true };
        const reason = reply.error?.message ?? (response.status === 401 ? 'the gateway rejected the token' : response.status === 404 ? 'this gateway has no upload ingress; it needs an update' : `HTTP ${response.status}`);
        throw new GatewayError('UNAVAILABLE', reason);
      }
      return reply;
    };

    // The variable of this shell is no list of the owner's: a client could set it for itself.
    if (env.TG_MCP_UPLOAD_ROOTS?.trim()) io.err('note: TG_MCP_UPLOAD_ROOTS of this shell is ignored. The owner lists upload directories in the gateway configuration.');
    const answer = await request('GET', '/upload');
    if (answer.older === true) io.err('note: this gateway is older than this helper and names no upload directories: only the working directory is read.');
    const roots = await allowedRoots(sourceRoots(answer), cwd);

    /** Stage one file, named `label` in a refusal; the asset the gateway answered. */
    const stage = async (file: string, label = file): Promise<Record<string, unknown>> => {
      const source = await inspect(file, roots, cwd, gatewayHome, label);
      const handle = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let assetId: string | undefined;
      try {
        const opened = await handle.stat();
        // The file that was inspected is the file that is open.
        if (!opened.isFile() || opened.dev !== source.dev || opened.ino !== source.ino || opened.size !== source.size) refuse(`${label}: the file changed while it was opened.`);
        const digest = async (onChunk?: (chunk: Buffer, offset: number) => Promise<void>, size = 1024 * 1024): Promise<string> => {
          const hash = createHash('sha256');
          const buffer = Buffer.alloc(size);
          let offset = 0;
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, size, offset);
            if (bytesRead === 0) break;
            const chunk = buffer.subarray(0, bytesRead);
            hash.update(chunk);
            if (onChunk) await onChunk(Buffer.from(chunk), offset);
            offset += bytesRead;
          }
          if (offset !== source.size) refuse(`${label}: the file changed while it was read.`);
          return hash.digest('hex');
        };
        const sha256 = await digest();
        const begun = await request('POST', '/upload', JSON.stringify({ filename: source.name, bytes: source.size, sha256, ...(options.account ? { account: options.account } : {}) }));
        const id = String(begun.asset_id);
        if (!/^as_[0-9a-f]{12}$/.test(id)) refuse('The gateway answered with an unexpected upload declaration.');
        let asset = begun;
        // Exactly these bytes under this name are already staged: nothing is transferred again.
        if (begun.reused !== true) {
          assetId = id;
          const chunkBytes = Number(begun.chunk_bytes);
          if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1024) refuse('The gateway answered with an unexpected upload declaration.');
          // Second pass: the bytes sent are hashed again, so a file edited between the passes is noticed here.
          const sent = await digest(async (chunk, offset) => { await request('PUT', `/upload/${id}?offset=${offset}`, chunk); }, chunkBytes);
          const after = await handle.stat();
          if (sent !== sha256 || after.mtimeMs !== opened.mtimeMs || after.size !== source.size) refuse(`${label}: the file changed while it was read.`);
          asset = await request('POST', `/upload/${id}/finalize`);
        }
        assetId = undefined;
        return asset;
      } finally {
        await handle.close();
        // A staging slot of a failed upload is released; the source file is never touched.
        if (assetId) {
          const released = await request('DELETE', `/upload/${assetId}`).then(() => true, () => false);
          if (!released) io.err(`note: staging slot ${assetId} could not be released; tg_send op=upload_abort removes it.`);
        }
      }
    };

    if (options.rich !== undefined) {
      // The document is read under the rules of the files it names: inside the owner's directories, never credentials, and as the
      // file that was checked.
      const document = await inspect(options.rich, roots, cwd, gatewayHome);
      if (document.size > RICH_DOCUMENT_MAX_BYTES) refuse(`${options.rich}: a rich document is read up to ${RICH_DOCUMENT_MAX_BYTES / 1024 / 1024} MiB; a rich message fits in 131,072 characters.`);
      let bytes: Buffer;
      const handle = await open(document.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== document.dev || opened.ino !== document.ino || opened.size !== document.size) refuse(`${options.rich}: the file changed while it was opened.`);
        bytes = Buffer.alloc(document.size + 1);
        let read = 0;
        for (let got = -1; got !== 0 && read < bytes.length;) { got = (await handle.read(bytes, read, bytes.length - read, read)).bytesRead; read += got; }
        if (read !== document.size) refuse(`${options.rich}: the file changed while it was read.`);
        bytes = bytes.subarray(0, read);
      } finally { await handle.close(); }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return refuse(`${options.rich}: the document is not text in UTF-8.`); }
      const format = (options.format ?? docFormat(document.path)) as DocFormat;
      const plan = planDocument(text, format);
      // Every file is checked before any is sent, so a refusal leaves nothing staged. Paths are relative to the document, and one file
      // named in several places, or by several spellings, is staged once.
      const sources = new Map<string, { path: string; ref: string }>();
      const keyOf = new Map<string, string>();
      for (const ref of plan.refs) {
        const path = resolve(dirname(document.path), ref);
        const checked = await inspect(path, roots, cwd, gatewayHome, ref);
        const key = `${checked.dev}:${checked.ino}`;
        if (!sources.has(key)) sources.set(key, { path, ref });
        keyOf.set(ref, key);
      }
      const staged = new Map<string, Record<string, unknown>>();
      for (const [key, source] of sources) staged.set(key, await stage(source.path, source.ref));
      const files: Array<Record<string, unknown> & { path: string }> = plan.refs.map(ref => ({ ...staged.get(keyOf.get(ref)!)!, path: ref }));
      const ids = new Map(files.map(file => [file.path, String(file.asset_id)]));
      const content = plan.render(ref => ids.get(ref)!);
      // The document printed compiles, and every file it named by a path is one staged here.
      const held = new Set(documentFiles(content, format));
      if ([...ids.values()].some(id => !held.has(id))) refuse(`${options.rich}: the document did not hold its files where they were found. Nothing is printed.`);
      if (options.json) {
        io.out(JSON.stringify({ format, content, files }));
      } else {
        for (const file of files) io.err(`${String(file.path)} -> ${describe(file)}`);
        if (files.length === 0) io.err('note: the document names no file of this machine; it is printed as it is.');
        io.out(content);
      }
      return 0;
    }

    for (const file of options.files) {
      const asset = await stage(file);
      io.out(options.json ? JSON.stringify(asset) : describe(asset));
    }
    return 0;
  } catch (err) {
    io.err(`error: ${(err as Error).message}`);
    return 1;
  }
}
