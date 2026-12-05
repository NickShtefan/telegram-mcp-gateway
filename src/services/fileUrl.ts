/**
 * Which URLs a request may name as a file: https, on a host of the public internet, without credentials. The download itself is
 * in urlFile.ts; this module needs no network, so the readers of a request can refuse a URL before anything is fetched.
 */
import { BlockList, isIP } from 'node:net';
import { GatewayError } from '../core/errors.js';

/** Longest URL a request may name as a file. */
export const FILE_URL_MAX_LENGTH = 2048;

const ASSET = /^as_[0-9a-f]{12}$/;

// Addresses that are not on the public internet: this machine, private and shared networks, link-local, documentation,
// benchmarking, multicast and reserved space. IPv6 is public only inside 2000::/3, without the special blocks there.
const V4 = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) V4.addSubnet(net, prefix, 'ipv4');
const V6 = new BlockList();
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) V6.addSubnet(net, prefix, 'ipv6');

/** The 16 bytes of an IPv6 address, or null. */
function v6Bytes(address: string): number[] | null {
  let text = address.split('%')[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const parts = tail[1]!.split('.').map(Number);
    if (parts.some(p => p > 255)) return null;
    text = text.slice(0, -tail[1]!.length) + ((parts[0]! << 8) | parts[1]!).toString(16) + ':' + ((parts[2]! << 8) | parts[3]!).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

/** Whether an address is on the public internet. An IPv4 address carried inside IPv6 is judged as IPv4. */
export function publicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !V4.check(address, 'ipv4');
  if (kind !== 6) return false;
  const b = v6Bytes(address);
  if (!b) return false;
  const v4 = (at: number) => `${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`;
  const zero = (from: number, to: number) => b.slice(from, to).every(x => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d) and the well-known NAT64 prefix (64:ff9b::/96) reach an IPv4 address.
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return publicAddress(v4(12));
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return publicAddress(v4(12));
  if ((b[0]! & 0xe0) !== 0x20) return false;
  return !V6.check(address, 'ipv6');
}

/** Whether a file of a request is named by an asset ID of a staged file. */
export function isAssetId(value: string): boolean {
  return ASSET.test(value);
}

/**
 * Why a string a request names as a file is neither the ID of a staged file nor a URL the gateway may download, or null. The
 * reason starts in lower case and has no final stop, to follow the name of the place it is about.
 */
export function fileRefProblem(value: string): string | null {
  if (ASSET.test(value)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return 'expected an asset ID such as as_1a2b3c4d5e6f, printed by tg-mcp upload, or an https URL of the file';
  if (value.length > FILE_URL_MAX_LENGTH) return `a file URL is at most ${FILE_URL_MAX_LENGTH} characters`;
  if (/\s/.test(value)) return 'a file URL has no spaces: write a space as %20';
  let url: URL;
  try { url = new URL(value); } catch { return 'this is not a valid URL'; }
  if (url.protocol !== 'https:') return 'the gateway downloads a file only over https; a file of this machine is staged with tg-mcp upload';
  if (url.username || url.password) return 'a file URL carries no user name or password: the gateway sends no credentials with a download';
  // A name may end in any number of dots and still name the same host.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (/(?:^|\.)(?:t\.me|telegram\.me|telegram\.dog)$/i.test(host)) {
    return 'a link to Telegram is not a file. To send a message of Telegram again, forward it: "kind":"forward" with "as":"copy" sends it as if new';
  }
  const local = isIP(host) ? !publicAddress(host) : !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home\.arpa)$/i.test(host);
  if (local) return 'the URL names a host that is not on the public internet';
  return null;
}

/** A file URL as a request may name it, checked; a refusal names the place it is about. */
export function checkFileUrl(value: string, what: string): URL {
  const problem = isAssetId(value) ? 'expected an https URL of the file' : fileRefProblem(value);
  if (problem) throw new GatewayError('INVALID_ARGUMENT', `${what}: ${problem}.`);
  const url = new URL(value);
  url.hash = '';
  return url;
}
