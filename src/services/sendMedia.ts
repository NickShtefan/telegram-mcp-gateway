/**
 * One attachment of a publishing plan: how a staged file may be presented, the upload of its bytes to
 * Telegram while a confirmed plan executes, the media object of the send request, and the comparison
 * of the delivered attachment with the plan. A presentation is never changed silently: a photo is not
 * turned into a document, and nothing is transcoded.
 */
import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { GatewayError } from '../core/errors.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { AssetRecord } from '../writegate/assetStore.js';
import type { RandomRead } from './mediaSniff.js';
import type { MediaOptions, MediaPresentation, MediaSpec } from './sendPayload.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Telegram accepts file parts of at most 512 KiB. */
export const PART_BYTES = 512 * 1024;
/** Files above 10 MiB use the big-file upload methods. */
const BIG_FILE_BYTES = 10 * 1024 * 1024;
/** Telegram's limit for a photo that is sent as a photo. */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

const EXTENSION_MIME: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html', xml: 'application/xml', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', svg: 'image/svg+xml',
  wav: 'audio/wav', flac: 'audio/flac', epub: 'application/epub+zip', rtf: 'application/rtf', log: 'text/plain', yaml: 'application/yaml', yml: 'application/yaml',
};
/** A Telegram animated sticker is gzip-compressed Lottie JSON of at most 64 KiB in a file named .tgs. Any other gzip is an archive. */
const TGS_MAX_BYTES = 64 * 1024;
/** Upload parts per minute the account queue gives a transfer: the limiter keeps the rest of the minute for agent calls. */
export const UPLOAD_PARTS_PER_MINUTE = 48;

/** Whole minutes the upload of one file, or of several files one after another, takes at the pace of the account queue. */
export function uploadMinutes(bytes: number | number[]): number {
  // Every file is cut into parts of its own, so the parts are counted per file.
  const parts = (Array.isArray(bytes) ? bytes : [bytes]).reduce((total, size) => total + Math.ceil(size / PART_BYTES), 0);
  return Math.ceil(parts / UPLOAD_PARTS_PER_MINUTE);
}

/** A presentation with its article, for a sentence: "a photo", "an animation". */
export function named(as: MediaPresentation): string {
  const word = as.replace('_', ' ');
  return `${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word}`;
}

/** The presentation a file gets when the request names none. Stated in the preview, never applied silently. */
function defaultPresentation(record: AssetRecord): MediaPresentation {
  const sniffed = record.sniffed;
  switch (sniffed?.type) {
    case 'jpeg': case 'png': return 'photo';
    case 'gif': return 'animation';
    case 'mp4': case 'mov': return sniffed.hasVideo ? 'video' : 'document';
    case 'mp3': case 'm4a': case 'ogg': return 'audio';
    default: return 'document';
  }
}

export interface MediaContext {
  /** A one-to-one chat with another person: the only place a self-destruct timer applies. */
  privateChat: boolean;
  /** The message has a caption. */
  caption: boolean;
}

/**
 * The approved description of one attachment. Refuses a presentation the file's content cannot
 * have and options that do not apply to it, so nothing is dropped or degraded later.
 */
export function mediaSpec(record: AssetRecord, request: MediaOptions, context: MediaContext): { spec: MediaSpec; notes: string[] } {
  const sniffed = record.sniffed ?? { type: 'unknown' as const, mime: 'application/octet-stream' };
  const as = request.as ?? defaultPresentation(record);
  const type = sniffed.type;
  const tgs = type === 'gzip' && /\.tgs$/i.test(record.filename) && record.bytes <= TGS_MAX_BYTES;
  const fits: Record<MediaPresentation, boolean> = {
    photo: type === 'jpeg' || type === 'png',
    video: (type === 'mp4' || type === 'mov') && sniffed.hasVideo === true,
    animation: type === 'gif' || (type === 'mp4' && sniffed.hasVideo === true),
    audio: type === 'mp3' || type === 'm4a' || type === 'ogg',
    voice: type === 'ogg' && sniffed.opus === true,
    video_note: type === 'mp4' && sniffed.hasVideo === true,
    sticker: (type === 'webp' && sniffed.animated !== true) || tgs || type === 'webm',
    document: true,
  };
  if (!fits[as]) {
    const needs: Record<MediaPresentation, string> = { photo: 'a JPEG or PNG image', video: 'an MP4 or MOV file with a video track', animation: 'a GIF or an MP4 with a video track',
      audio: 'an MP3, M4A or OGG audio file', voice: 'an OGG file with Opus audio', video_note: 'an MP4 with a video track',
      sticker: `a static WebP, a .tgs file of up to ${TGS_MAX_BYTES} bytes or a WebM file`, document: 'any file' };
    invalid(`"as":"${as}" needs ${needs[as]}; asset ${record.id} is ${type === 'unknown' ? 'of an unrecognized type' : type.toUpperCase()}. Use "as":"document" to send the file as it is.`);
  }
  const visual = as === 'photo' || as === 'video' || as === 'animation';
  const timed = as === 'video' || as === 'animation' || as === 'video_note' || as === 'audio' || as === 'voice';
  const sized = as === 'video' || as === 'animation' || as === 'video_note';
  const named = as === 'document' || as === 'audio' || as === 'video' || as === 'animation';
  if (request.spoiler === true && !visual) invalid('spoiler applies to a photo, video or animation.');
  if (request.caption_above === true && !(visual && context.caption)) invalid('caption_above applies to a photo, video or animation that has a caption.');
  if (request.ttl_seconds !== undefined && !((as === 'photo' || as === 'video') && context.privateChat)) {
    invalid('ttl_seconds applies to a photo or video in a private chat with another person.');
  }
  if (request.filename !== undefined && !named) invalid(`A ${as.replace('_', ' ')} keeps no file name. Use "as":"document" to keep one.`);
  if (request.mime !== undefined && as !== 'document' && as !== 'audio') invalid('mime applies to "as":"document" or "audio"; other presentations take their type from the file.');
  if ((request.title !== undefined || request.performer !== undefined) && as !== 'audio') invalid('title and performer apply to "as":"audio".');
  if ((request.width !== undefined || request.height !== undefined) && !sized) invalid('width and height apply to a video, animation or video note.');
  if (request.duration !== undefined && !timed) invalid('duration applies to video and audio presentations.');
  if (type === 'gif' && (request.width !== undefined || request.height !== undefined || request.duration !== undefined)) {
    invalid('A GIF takes its size and length from the file. Omit width, height and duration.');
  }
  if (as === 'animation' && type !== 'gif' && sniffed.hasAudio === true) invalid('An animation has no sound, and this file has an audio track. Use "as":"video".');

  // What the file states wins: a value in the request only fills what the container leaves out.
  const stated = { width: sniffed.width || null, height: sniffed.height || null, duration: sniffed.duration ?? null };
  const value = (name: 'width' | 'height' | 'duration'): number | null => {
    const asked = request[name];
    if (asked === undefined) return stated[name];
    if (stated[name] !== null && stated[name] !== asked) invalid(`The file states its ${name} as ${stated[name]}. Omit "${name}": it is set only for a file that does not state it.`);
    return asked;
  };
  const still = as === 'photo' || as === 'sticker' || type === 'gif';
  const width = sized && type !== 'gif' ? value('width') : still ? stated.width : null;
  const height = sized && type !== 'gif' ? value('height') : still ? stated.height : null;
  const duration = timed && type !== 'gif' ? value('duration') : null;
  const notes: string[] = [];
  if (sized && type !== 'gif') {
    const missing = [!width ? 'width' : '', !height ? 'height' : '', duration === null ? 'duration' : ''].filter(Boolean);
    if (missing.length) invalid(`The file does not state its ${missing.join(', ')}. Add ${missing.map(name => `"${name}"`).join(', ')} to request_json.`);
  }
  if ((as === 'audio' || as === 'voice') && duration === null) notes.push('The file does not state its length, so players show 0:00. Add "duration" in seconds to set it.');
  if (as === 'photo') {
    if (!width || !height) invalid('The image does not state a valid size, so it cannot be sent as a photo. Use "as":"document".');
    if (record.bytes > PHOTO_MAX_BYTES) invalid(`A photo is at most ${PHOTO_MAX_BYTES} bytes; this file has ${record.bytes}. Use "as":"document" to send the original.`);
    if (width + height > 10_000 || Math.max(width, height) / Math.min(width, height) > 20) {
      invalid('Telegram does not accept this image size as a photo (sides sum above 10000 or ratio above 20). Use "as":"document".');
    }
  }
  if (as === 'video_note') {
    if (width !== height) invalid('A video note is square: width and height must be equal.');
    if ((duration ?? 0) > 60) invalid('A video note lasts at most 60 seconds.');
  }
  if (as === 'sticker' && type === 'webp' && ((width ?? 0) > 512 || (height ?? 0) > 512)) invalid('A static sticker is at most 512 pixels on each side.');

  const filename = request.filename ?? record.filename;
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toLowerCase() ?? '';
  const mime = request.mime ?? (as === 'sticker' && tgs ? 'application/x-tgsticker' : as === 'voice' ? 'audio/ogg'
    : type === 'unknown' ? EXTENSION_MIME[extension] ?? sniffed.mime : sniffed.mime);
  return { notes, spec: {
    asset: record.id, sha256: record.sha256, bytes: record.bytes, filename, as, mime, width, height, duration,
    spoiler: request.spoiler === true, title: request.title ?? null, performer: request.performer ?? null, ttl_seconds: request.ttl_seconds ?? null,
  } };
}

/** Presentations that take no caption. */
export function allowsCaption(as: MediaPresentation): boolean {
  return as !== 'video_note' && as !== 'sticker';
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A GIF sent as an animation: Telegram stores it as a silent MP4 with another size, type and name. */
function convertedGif(spec: Pick<MediaSpec, 'as' | 'mime'>): boolean {
  return spec.as === 'animation' && spec.mime === 'image/gif';
}

/** One preview line: what is attached and how, with the digest that identifies the exact bytes. */
export function describeMedia(spec: MediaSpec): string {
  const facts = [
    spec.as.replace('_', ' '), JSON.stringify(spec.filename), size(spec.bytes), spec.mime,
    ...(spec.width && spec.height ? [`${spec.width}x${spec.height}`] : []), ...(spec.duration !== null ? [`${spec.duration} s`] : []),
    ...(spec.as === 'document' ? ['original file, not recompressed'] : spec.as === 'photo' ? ['Telegram recompresses photos']
      : convertedGif(spec) ? ['Telegram converts a GIF to a silent MP4'] : []),
    ...(spec.spoiler ? ['hidden behind a spoiler'] : []), ...(spec.ttl_seconds !== null ? [`self-destructs ${spec.ttl_seconds} s after opening`] : []),
    ...(spec.title ? [`title ${JSON.stringify(spec.title)}`] : []), ...(spec.performer ? [`performer ${JSON.stringify(spec.performer)}`] : []),
    `SHA-256 ${spec.sha256.slice(0, 16)}`, `asset ${spec.asset}`,
  ];
  return facts.join(', ');
}

export interface UploadProgress { uploaded: number; parts: number }

/**
 * Send the staged bytes to Telegram in parts through the account lane. Parts are read from disk one
 * at a time, so memory use does not depend on the file size. Uploaded parts are not a message:
 * nothing is visible in Telegram until the send request that follows.
 */
export async function uploadParts(tg: Tg, accountId: string, read: RandomRead, spec: Pick<MediaSpec, 'bytes' | 'filename'>, options: TgCallOptions,
  onProgress: (progress: UploadProgress) => void): Promise<Api.TypeInputFile> {
  const fileId = bigInt(randomBytes(8).readBigInt64LE().toString());
  const parts = Math.ceil(spec.bytes / PART_BYTES);
  const big = spec.bytes > BIG_FILE_BYTES;
  const md5 = createHash('md5');
  for (let part = 0; part < parts; part++) {
    const bytes = await read(part * PART_BYTES, PART_BYTES);
    const expected = Math.min(PART_BYTES, spec.bytes - part * PART_BYTES);
    if (bytes.length !== expected) throw new GatewayError('EDIT_CONFLICT', 'The staged file changed while it was uploaded. Nothing was sent.');
    if (!big) md5.update(bytes);
    const accepted = await tg.invoke(accountId, big
      ? new Api.upload.SaveBigFilePart({ fileId, filePart: part, fileTotalParts: parts, bytes })
      : new Api.upload.SaveFilePart({ fileId, filePart: part, bytes }), options);
    if (!accepted) throw new GatewayError('UNAVAILABLE', 'Telegram did not accept an upload part. Nothing was sent.');
    onProgress({ uploaded: part + 1, parts });
  }
  return big ? new Api.InputFileBig({ id: fileId, parts, name: spec.filename })
    : new Api.InputFile({ id: fileId, parts, name: spec.filename, md5Checksum: md5.digest('hex') });
}

/** The media object of the send request for an uploaded file. */
export function uploadedMedia(spec: MediaSpec, file: Api.TypeInputFile): Api.TypeInputMedia {
  const ttlSeconds = spec.ttl_seconds ?? undefined;
  const spoiler = spec.spoiler || undefined;
  if (spec.as === 'photo') return new Api.InputMediaUploadedPhoto({ file, spoiler, ttlSeconds });
  const attributes: Api.TypeDocumentAttribute[] = [new Api.DocumentAttributeFilename({ fileName: spec.filename })];
  const motion = spec.as === 'video' || spec.as === 'video_note' || (spec.as === 'animation' && spec.mime !== 'image/gif');
  if (motion) {
    attributes.push(new Api.DocumentAttributeVideo({ w: spec.width!, h: spec.height!, duration: spec.duration!, roundMessage: spec.as === 'video_note' || undefined,
      supportsStreaming: spec.as === 'video' || undefined, nosound: spec.as === 'animation' || undefined }));
  }
  if (spec.as === 'animation') attributes.push(new Api.DocumentAttributeAnimated());
  if (spec.as === 'audio') attributes.push(new Api.DocumentAttributeAudio({ duration: spec.duration ?? 0, title: spec.title ?? undefined, performer: spec.performer ?? undefined }));
  if (spec.as === 'voice') attributes.push(new Api.DocumentAttributeAudio({ voice: true, duration: spec.duration ?? 0 }));
  if (spec.as === 'sticker') {
    attributes.push(new Api.DocumentAttributeSticker({ alt: '', stickerset: new Api.InputStickerSetEmpty() }));
    if (spec.width && spec.height) attributes.push(new Api.DocumentAttributeImageSize({ w: spec.width, h: spec.height }));
  }
  return new Api.InputMediaUploadedDocument({ file, mimeType: spec.mime, attributes, spoiler, ttlSeconds,
    // forceFile keeps an image or a video a plain file. nosoundVideo keeps a video without an audio track a video:
    // without it Telegram shows such a file as a GIF animation, which is what an MP4 animation asks for by leaving the flag out.
    forceFile: spec.as === 'document' || undefined, nosoundVideo: spec.as === 'video' || undefined });
}

type Attribute = Api.TypeDocumentAttribute;
const find = <T extends Attribute['className']>(attributes: Attribute[], name: T) => attributes.find(a => a.className === name) as Extract<Attribute, { className: T }> | undefined;

/**
 * The media of an album item or of a place in a poll: what Telegram stored for an uploaded file, named again by its ID.
 * Neither an album nor a poll takes an upload directly, and storing a file sends no message. `where` names the item or the place.
 */
export function heldMedia(spec: MediaSpec, stored: Api.TypeMessageMedia, where: string): Api.TypeInputMedia {
  const spoiler = spec.spoiler || undefined;
  // Telegram decides what an upload becomes. The message is sent only when that is what the owner approved for the file.
  const refuse = (kept: string): never => {
    throw new GatewayError('TELEGRAM_ERROR', `${where}: Telegram stored this file as ${kept}, not as the approved ${spec.as.replace('_', ' ')}. Nothing was sent. `
      // An answer of a poll takes pictures and a sticker only: what Telegram keeps as a file has no place there.
      + (where.startsWith('Item') ? 'Give the item another "as", or send the file on its own.' : /answer \d+$/.test(where) ? 'Use another file for this answer.' : 'Give the file another "as".'));
  };
  if (stored.className === 'MessageMediaPhoto' && stored.photo?.className === 'Photo') {
    if (spec.as !== 'photo') refuse('a photo');
    const { id, accessHash, fileReference } = stored.photo;
    return new Api.InputMediaPhoto({ id: new Api.InputPhoto({ id, accessHash, fileReference }), spoiler });
  }
  if (stored.className === 'MessageMediaDocument' && stored.document?.className === 'Document') {
    if (spec.as === 'photo') refuse('a file');
    // A video that Telegram turned into a GIF animation cannot be an album item.
    if (spec.as === 'video' && find(stored.document.attributes, 'DocumentAttributeAnimated')) refuse('a GIF animation');
    const { id, accessHash, fileReference } = stored.document;
    return new Api.InputMediaDocument({ id: new Api.InputDocument({ id, accessHash, fileReference }), spoiler });
  }
  throw new GatewayError('UNAVAILABLE', `${where}: Telegram did not return the file it stored. Nothing was sent.`);
}


/**
 * Names of attachment properties in which the delivered message differs from the plan. Telegram
 * recompresses a photo and converts a GIF animation, so for those only the presence, the
 * proportions and the flags are compared; every other presentation keeps its bytes, so its size,
 * type and name are compared exactly.
 */
export function mediaDifferences(spec: MediaSpec, media: Api.TypeMessageMedia | undefined): string[] {
  const diff: string[] = [];
  if (spec.as === 'photo') {
    if (media?.className !== 'MessageMediaPhoto' || media.photo?.className !== 'Photo') return ['media'];
    if ((media.spoiler === true) !== spec.spoiler) diff.push('spoiler');
    if ((media.ttlSeconds ?? null) !== spec.ttl_seconds) diff.push('ttl_seconds');
    const sizes = media.photo.sizes.flatMap(s => ('w' in s && 'h' in s ? [{ w: s.w, h: s.h }] : []));
    const largest = sizes.sort((a, b) => b.w * b.h - a.w * a.h)[0];
    // Telegram scales a photo down but keeps its proportions.
    if (largest && spec.width && spec.height && Math.abs(largest.w / largest.h - spec.width / spec.height) > 0.03) diff.push('proportions');
    return diff;
  }
  if (media?.className !== 'MessageMediaDocument' || media.document?.className !== 'Document') return ['media'];
  const document = media.document;
  const attributes = document.attributes;
  const video = find(attributes, 'DocumentAttributeVideo');
  const audio = find(attributes, 'DocumentAttributeAudio');
  const sticker = find(attributes, 'DocumentAttributeSticker');
  const animated = find(attributes, 'DocumentAttributeAnimated');
  const presented: MediaPresentation = sticker ? 'sticker' : video?.roundMessage ? 'video_note' : animated ? 'animation' : video ? 'video'
    : audio?.voice ? 'voice' : audio ? 'audio' : 'document';
  if (presented !== spec.as) diff.push('presentation');
  if (convertedGif(spec)) {
    if (video && spec.width && spec.height && video.h > 0 && Math.abs(video.w / video.h - spec.width / spec.height) > 0.03) diff.push('proportions');
  } else {
    if (document.size.toString() !== String(spec.bytes)) diff.push('size');
    if (document.mimeType !== spec.mime) diff.push('mime');
    if (spec.as !== 'voice' && spec.as !== 'video_note' && spec.as !== 'sticker' && find(attributes, 'DocumentAttributeFilename')?.fileName !== spec.filename) diff.push('filename');
    if (video && spec.as !== 'sticker' && (video.w !== spec.width || video.h !== spec.height || Math.round(video.duration) !== spec.duration)) diff.push('video_attributes');
  }
  if (audio && (audio.duration !== (spec.duration ?? 0) || (spec.as === 'audio' && ((audio.title ?? null) !== spec.title || (audio.performer ?? null) !== spec.performer)))) diff.push('audio_attributes');
  if ((media.spoiler === true) !== spec.spoiler) diff.push('spoiler');
  if ((media.ttlSeconds ?? null) !== spec.ttl_seconds) diff.push('ttl_seconds');
  return diff;
}
