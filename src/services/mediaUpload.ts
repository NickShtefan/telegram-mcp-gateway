import { createHash, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { attestPrivateUpload } from '../core/windowsAcl.js';
import { join } from 'node:path';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { readBoundedFile } from '../core/safeFs.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import { assetOf, conflict, invalid, safeName, type MediaOptions, type MediaKind } from './mediaPayload.js';
import type { AssetService } from './assets.js';
import type { Sniffed } from './mediaSniff.js';

const maximum = 32 * 1024 * 1024;
/** The largest photo Telegram takes, as tg_send checks it. */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** The largest file an attachment is replaced with in place. */
export const MEDIA_EDIT_MAX_BYTES = maximum;
const partSize = 512 * 1024;
export interface UploadHandle { name: string; filename: string; kind: MediaKind; sha256: string; bytes: number; mime: string;
  width?: number; height?: number; duration?: number }

export async function openUpload(home: string, user: string, account: string, name: string, opt: MediaOptions) {
  if (!safeName(name) || ![user,account].every(id => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id))) invalid('Use a single filename in the account upload inbox.');
  const inbox = join(home, 'uploads');
  const profile = join(inbox,user);
  const dir = join(profile,account);
  const directories = [home,inbox,profile,dir];
  const checkDirectories = async () => {
    for (const path of directories) {
      const st = await lstat(path);
      if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && (st.uid !== process.getuid() ||
          (st.mode & (path === home ? 0o022 : 0o077)) !== 0))) invalid('The upload inbox is not private.');
    }
  };
  let bytes: Buffer;
  try {
    await checkDirectories();
    bytes = await readBoundedFile(join(dir,name), { maximum, owners: process.getuid ? [process.getuid()] : undefined, modeMask: 0o077,
      // The descriptor is open but unread; verify its path, private ACL and directory chain before reading bytes.
      attest: async path => {
        await checkDirectories();
        if (process.platform === 'win32' && await attestPrivateUpload([...directories,path])) invalid('The upload ACL is not private.');
      },
      fail: () => new GatewayError('INVALID_ARGUMENT','The upload must be a trusted regular file of at most 32 MiB.') });
  } catch (err) {
    if (isGatewayError(err)) throw err;
    return invalid('The account upload is missing or unreadable.');
  }
  return { handle: handleOf(name, name, bytes, opt), bytes };
}

/** What a staged asset is, by its bytes, when the request does not say: a JPEG or PNG a photo, an MP4 with a picture a video. */
function kindOf(sniffed: Sniffed | null): MediaKind {
  if (sniffed?.type === 'jpeg' || sniffed?.type === 'png') return 'photo';
  if (sniffed?.type === 'mp4' && sniffed.hasVideo) return 'video';
  return 'document';
}

/**
 * The bytes of a file staged with tg-mcp upload or downloaded by its URL, for an edit of an attachment: at most as large as a file
 * of the inbox, checked against the staged size and SHA-256 as they are read. The size and length of a video come from its bytes
 * where the request does not give them.
 */
export async function openAsset(assets: Pick<AssetService, 'resolve' | 'openForSend'>, user: string, account: string, id: string, opt: MediaOptions) {
  const record = assetFile(assets, user, account, id, opt);
  const file = await assets.openForSend(record);
  const parts: Buffer[] = [];
  let bytes: Buffer;
  try {
    // In order, each byte once, as the digest of the staged file is taken.
    for (let at = 0; at < record.bytes;) {
      const part = await file.read(at, Math.min(partSize * 8, record.bytes - at));
      if (!part.length) break;
      parts.push(part);
      at += part.length;
    }
    bytes = Buffer.concat(parts);
    file.verify();
  } finally {
    await file.close();
  }
  return { handle: handleOf(`${ASSET_HANDLE}${id}`, record.filename, bytes, { ...opt, ...record.options }), bytes };
}

/** The name of an upload handle that stands for a staged asset rather than a file of the inbox: an inbox name never holds ":". */
export const ASSET_HANDLE = 'asset:';

/**
 * A staged file as the new attachment, judged by what its bytes state before any is read, as tg_send judges a file: its kind, a photo
 * within the limits Telegram takes, and a video with its size and length. Values the file states are not overridden.
 */
export function assetFile(assets: Pick<AssetService, 'resolve'>, user: string, account: string, id: string, opt: MediaOptions) {
  const [record] = assets.resolve(user, account, [id]);
  const { bytes, sniffed } = record!;
  if (bytes > maximum) invalid(`Asset ${id} is ${bytes} bytes; an attachment replaced in place is at most 32 MiB.`);
  const kind = opt.upload_as ?? kindOf(sniffed);
  // A length of 0 is a length the file does not state.
  const stated = { width: sniffed?.width || undefined, height: sniffed?.height || undefined, duration: sniffed?.duration || undefined };
  let probed: Pick<MediaOptions, 'width' | 'height' | 'duration'> = {};
  if (kind === 'video') {
    const value = (name: 'width' | 'height' | 'duration') => {
      if (opt[name] !== undefined && stated[name] !== undefined && opt[name] !== stated[name]) {
        invalid(`Asset ${id} states its ${name} as ${stated[name]}. Omit "${name}" in media_options_json: it is set only for a file that does not state it.`);
      }
      return opt[name] ?? stated[name];
    };
    probed = { width: value('width'), height: value('height'), duration: value('duration') };
    const missing = (['width', 'height', 'duration'] as const).filter(name => !probed[name]);
    if (missing.length) invalid(`Asset ${id} does not state its ${missing.join(', ')}. Add ${missing.map(name => `"${name}"`).join(', ')} to media_options_json, or "upload_as":"document".`);
  }
  if (kind === 'photo') {
    const { width, height } = stated;
    if (!width || !height) invalid(`Asset ${id} does not state a valid image size, so it cannot be a photo. Add "upload_as":"document" to media_options_json.`);
    if (bytes > PHOTO_MAX_BYTES) invalid(`A photo is at most ${PHOTO_MAX_BYTES} bytes; asset ${id} has ${bytes}. Add "upload_as":"document" to media_options_json to keep the original.`);
    if (width + height > 10_000 || Math.max(width, height) / Math.min(width, height) > 20) {
      invalid(`Telegram does not take asset ${id} as a photo (sides sum above 10000 or ratio above 20). Add "upload_as":"document" to media_options_json.`);
    }
  }
  return { ...record!, options: { upload_as: kind, ...probed } };
}

/** The handle of the bytes of an upload: its kind, checked against its bytes, and what Telegram is told of it. */
function handleOf(name: string, filename: string, bytes: Buffer, opt: MediaOptions): UploadHandle {
  if (!bytes.length) invalid('The upload is empty.');
  const kind = opt.upload_as ?? 'document';
  const jpeg = bytes.subarray(0,3).equals(Buffer.from([255,216,255]));
  const png = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (kind === 'photo' && !jpeg && !png) invalid('Photo uploads require JPEG or PNG content.');
  if (kind === 'video' && (bytes.toString('ascii',4,8) !== 'ftyp' || !opt.width || !opt.height || !opt.duration)) invalid('Video uploads require MP4 content, width, height and duration.');
  if (kind !== 'video' && [opt.width,opt.height,opt.duration].some(x => x !== undefined)) invalid('Only a video upload accepts dimensions and duration.');
  const handle: UploadHandle = { name, filename: opt.filename ?? filename, kind, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    mime: kind === 'video' ? 'video/mp4' : kind === 'photo' ? (jpeg ? 'image/jpeg' : 'image/png') : 'application/octet-stream',
    ...(kind === 'video' ? { width:opt.width, height:opt.height, duration:opt.duration } : {}) };
  if (kind === 'photo' && opt.filename !== undefined) invalid('Telegram photos do not retain a filename. Use a document to keep it.');
  return handle;
}

export async function uploadAsset(tg: Tg, account: string, peer: Api.TypeInputPeer, handle: UploadHandle, data: Buffer, options: TgCallOptions) {
  const fileId = bigInt(randomBytes(8).readBigInt64LE().toString());
  const big = data.length > 10 * 1024 * 1024;
  const parts = Math.ceil(data.length / partSize);
  for (let part = 0; part < parts; part++) {
    const args = { fileId, filePart: part, bytes: data.subarray(part*partSize,(part+1)*partSize) };
    const ok = await tg.invoke(account, big ? new Api.upload.SaveBigFilePart({ ...args, fileTotalParts: parts }) : new Api.upload.SaveFilePart(args), options);
    if (!ok) throw new GatewayError('UNAVAILABLE','Telegram did not accept the upload part.');
  }
  const args = { id:fileId, parts, name:handle.filename };
  const file = big ? new Api.InputFileBig(args) : new Api.InputFile({ ...args, md5Checksum:createHash('md5').update(data).digest('hex') });
  const attrs: Api.TypeDocumentAttribute[] = [new Api.DocumentAttributeFilename({fileName:handle.filename})];
  if (handle.kind === 'video') attrs.push(new Api.DocumentAttributeVideo({ w:handle.width!, h:handle.height!, duration:handle.duration! }));
  const media = handle.kind === 'photo' ? new Api.InputMediaUploadedPhoto({file}) : new Api.InputMediaUploadedDocument({
    file, mimeType:handle.mime, attributes:attrs, forceFile:handle.kind === 'document' || undefined });
  const asset = assetOf(await tg.invoke(account, new Api.messages.UploadMedia({peer,media}), options));
  if (asset.info.kind !== handle.kind || (handle.kind !== 'photo' && (asset.info.filename !== handle.filename ||
      asset.info.bytes !== String(handle.bytes) || asset.info.mime !== handle.mime))) conflict('Telegram returned different uploaded media.');
  if (handle.kind === 'video' && asset.object.className === 'Document') {
    const v = asset.object.attributes.find(a => a.className === 'DocumentAttributeVideo');
    if (!v || v.w !== handle.width || v.h !== handle.height || v.duration !== handle.duration) conflict('Telegram returned different video attributes.');
  }
  return asset;
}
