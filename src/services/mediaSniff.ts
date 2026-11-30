/**
 * Content inspection of a staged upload. The declared file name and type are untrusted, so the
 * media type comes from the bytes, and dimensions or duration come from bounded header parsing.
 * Nothing here decodes pixels or audio, follows references or reads more than a few boxes.
 */

export type SniffedType = 'jpeg' | 'png' | 'gif' | 'webp' | 'heic' | 'avif' | 'mp4' | 'mov' | 'webm' | 'mkv' | 'mp3' | 'ogg' | 'ogv' | 'm4a' | 'pdf' | 'gzip' | 'unknown';

export interface Sniffed {
  type: SniffedType;
  mime: string;
  width?: number;
  height?: number;
  /** Whole seconds, rounded up, when the container states it. */
  duration?: number;
  /** An MP4 or WebM container that carries a video track. */
  hasVideo?: boolean;
  hasAudio?: boolean;
  /** A GIF with more than one frame, or a WebP with an animation chunk. */
  animated?: boolean;
  /** An OGG stream whose first packet is an Opus header: what Telegram plays as a voice message. */
  opus?: boolean;
  /** Width and height are given as displayed: the file stores the frame turned by a quarter and says so. */
  rotated?: boolean;
}

/** Reads `length` bytes at `offset`; shorter at the end of the file. */
export type RandomRead = (offset: number, length: number) => Promise<Buffer>;

const MIME: Record<SniffedType, string> = {
  jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', ogv: 'video/ogg', m4a: 'audio/mp4', pdf: 'application/pdf', gzip: 'application/gzip', unknown: 'application/octet-stream',
};

/** Boxes inspected in one MP4, and bytes read for any header: bounds the work on hostile files. */
const MAX_BOXES = 512;
const MAX_HEADER = 64 * 1024;
/** Bytes of a GIF walked to find its second frame; the walk reads them through one window at a time. */
const MAX_GIF_SCAN = 8 * 1024 * 1024;

/** ISO BMFF brands of still images: the container is the one of MP4, the content is not a video. */
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
/** Brands that share the container and are neither: camera raw files. */
const OTHER_BRANDS = new Set(['crx ']);

/** What the first bytes say. An MPEG audio stream has no signature of its own and is recognized by `mpegAudio`. */
function detect(head: Buffer): SniffedType {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString('latin1', 0, 6))) return 'gif';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    if (HEIF_BRANDS.has(brand)) return 'heic';
    if (AVIF_BRANDS.has(brand)) return 'avif';
    if (OTHER_BRANDS.has(brand)) return 'unknown';
    if (brand === 'qt  ') return 'mov';
    return brand.startsWith('M4A') || brand.startsWith('M4B') ? 'm4a' : 'mp4';
  }
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) {
    // Matroska and WebM share the container; the DocType element (ID 0x4282) tells them apart.
    const at = head.indexOf(Buffer.from([0x42, 0x82]));
    const length = at >= 0 && at + 3 <= head.length ? head[at + 2]! & 0x7f : 0;
    return at >= 0 && head.toString('latin1', at + 3, at + 3 + length) === 'webm' ? 'webm' : 'mkv';
  }
  if (head.length >= 4 && head.toString('latin1', 0, 4) === 'OggS') return 'ogg';
  if (head.length >= 5 && head.toString('latin1', 0, 5) === '%PDF-') return 'pdf';
  if (head.length >= 3 && head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08) return 'gzip';
  return 'unknown';
}

// ---------- MPEG audio ----------

const MPEG_BITRATES: Record<string, number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MPEG_RATES: Record<number, number[]> = { 3: [44_100, 48_000, 32_000], 2: [22_050, 24_000, 16_000], 0: [11_025, 12_000, 8_000] };

interface MpegFrame { version: number; layer: number; bitrate: number; rate: number; length: number; samples: number; mono: boolean }

/** One MPEG audio frame header, or null when the four bytes are not one. */
function mpegFrame(bytes: Buffer, at: number): MpegFrame | null {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1]! >> 3) & 3;
  const layer = 4 - ((bytes[at + 1]! >> 1) & 3);
  const bitrateIndex = bytes[at + 2]! >> 4;
  const rateIndex = (bytes[at + 2]! >> 2) & 3;
  if (version === 1 || layer === 4 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const bitrate = MPEG_BITRATES[`${version === 3 ? 1 : 2}-${layer}`]![bitrateIndex]! * 1000;
  const rate = MPEG_RATES[version]![rateIndex]!;
  const padding = (bytes[at + 2]! >> 1) & 1;
  const samples = layer === 1 ? 384 : layer === 3 && version !== 3 ? 576 : 1152;
  const length = layer === 1 ? (Math.floor((12 * bitrate) / rate) + padding) * 4 : Math.floor((samples / 8 * bitrate) / rate) + padding;
  return { version, layer, bitrate, rate, length, samples, mono: bytes[at + 3]! >> 6 === 3 };
}

/**
 * MPEG audio (MP3) is accepted only on evidence: two consecutive frame headers that agree, after an
 * optional ID3v2 tag. A lone sync pattern also opens UTF-16 text and other data. The length comes
 * from the frame count of a Xing, Info or VBRI header, or from the constant bitrate of the first frame.
 */
async function mpegAudio(read: RandomRead, size: number, head: Buffer): Promise<Pick<Sniffed, 'duration'> | null> {
  let start = 0;
  if (head.length >= 10 && head.toString('latin1', 0, 3) === 'ID3') {
    if ((head[6]! | head[7]! | head[8]! | head[9]!) & 0x80) return null;
    start = 10 + ((head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!) + (head[5]! & 0x10 ? 10 : 0);
  } else if (!(head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)) {
    return null;
  }
  if (start + 4 > size) return null;
  const first = await read(start, 200);
  const frame = mpegFrame(first, 0);
  if (!frame || frame.length < 24 || start + frame.length + 4 > size) return null;
  const next = mpegFrame(await read(start + frame.length, 4), 0);
  if (!next || next.version !== frame.version || next.layer !== frame.layer || next.rate !== frame.rate) return null;
  const seconds = (frames: number): number => Math.min(Math.ceil((frames * frame.samples) / frame.rate), 0x7fffffff);
  if (frame.layer === 3) {
    const side = frame.version === 3 ? (frame.mono ? 17 : 32) : (frame.mono ? 9 : 17);
    const tag = first.toString('latin1', 4 + side, 8 + side);
    if ((tag === 'Xing' || tag === 'Info') && first.length >= 16 + side && first.readUInt32BE(8 + side) & 1) {
      return { duration: seconds(first.readUInt32BE(12 + side)) };
    }
    if (first.toString('latin1', 36, 40) === 'VBRI' && first.length >= 54) return { duration: seconds(first.readUInt32BE(50)) };
  }
  return { duration: Math.min(Math.ceil(((size - start) * 8) / frame.bitrate), 0x7fffffff) };
}

// ---------- images ----------

/** Orientation tag of an Exif block: values 5 to 8 mean the stored frame is shown turned by a quarter. */
function exifQuarterTurn(segment: Buffer): boolean {
  if (segment.length < 14 || segment.toString('latin1', 0, 6) !== 'Exif\0\0') return false;
  const tiff = segment.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  if (!little && tiff.toString('latin1', 0, 2) !== 'MM') return false;
  const u16 = (at: number): number => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number): number => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const directory = u32(4);
  if (directory + 2 > tiff.length) return false;
  const entries = Math.min(u16(directory), 64);
  for (let i = 0; i < entries; i++) {
    const at = directory + 2 + i * 12;
    if (at + 12 > tiff.length) return false;
    if (u16(at) === 0x0112) { const value = u16(at + 8); return value >= 5 && value <= 8; }
  }
  return false;
}

/** JPEG: the first start-of-frame segment holds the stored frame size; an Exif block before it may turn it. */
async function jpegSize(read: RandomRead, size: number): Promise<Pick<Sniffed, 'width' | 'height' | 'rotated'>> {
  let offset = 2;
  let turned = false;
  for (let segments = 0; segments < MAX_BOXES && offset + 9 < size; segments++) {
    const header = await read(offset, 9);
    if (header.length < 9 || header[0] !== 0xff) return {};
    const marker = header[1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = header.readUInt16BE(5);
      const width = header.readUInt16BE(7);
      return turned ? { width: height, height: width, rotated: true } : { width, height };
    }
    if (marker === 0xe1 && !turned) {
      const length = header.readUInt16BE(2);
      if (length > 2) turned = exifQuarterTurn(await read(offset + 4, Math.min(length - 2, MAX_HEADER)));
    }
    // Standalone markers carry no length.
    offset += marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 ? 2 : 2 + header.readUInt16BE(2);
  }
  return {};
}

function webpInfo(head: Buffer): Pick<Sniffed, 'width' | 'height' | 'animated'> {
  if (head.length < 30) return {};
  const chunk = head.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    return { animated: (head[20]! & 0x02) !== 0, width: 1 + head.readUIntLE(24, 3), height: 1 + head.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8 ' && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
    return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && head[20] === 0x2f) {
    const bits = head.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  return {};
}

/**
 * Count GIF frames up to two: enough to tell an animation from a still. The blocks are walked through
 * a window of the file, so a file made of one-byte blocks costs one read per window, and the walk
 * stops after a fixed number of bytes: a second frame further in is then simply not reported.
 */
async function gifAnimated(read: RandomRead, size: number): Promise<boolean> {
  let window: Buffer = Buffer.alloc(0);
  let windowStart = 0;
  const end = Math.min(size, MAX_GIF_SCAN);
  /** Bytes at `at`, fewer at the end of the walk. */
  const bytes = async (at: number, length: number): Promise<Buffer> => {
    if (at < windowStart || at + length > windowStart + window.length) {
      window = await read(at, Math.min(MAX_HEADER, end - at));
      windowStart = at;
    }
    return window.subarray(at - windowStart, at - windowStart + length);
  };
  const head = await bytes(0, 13);
  if (head.length < 13) return false;
  let offset = 13 + ((head[10]! & 0x80) ? 3 * (1 << ((head[10]! & 0x07) + 1)) : 0);
  let frames = 0;
  while (offset < end) {
    const lead = await bytes(offset, 10);
    if (lead.length < 1 || lead[0] === 0x3b) break;
    if (lead[0] === 0x2c) {
      if (lead.length < 10) break;
      if (++frames > 1) return true;
      offset += 10 + ((lead[9]! & 0x80) ? 3 * (1 << ((lead[9]! & 0x07) + 1)) : 0) + 1;
    } else if (lead[0] === 0x21) {
      offset += 2;
    } else {
      break;
    }
    // Skip the data sub-blocks that follow.
    while (offset < end) {
      const length = (await bytes(offset, 1))[0];
      if (length === undefined) return false;
      offset += 1 + length;
      if (length === 0) break;
    }
  }
  return false;
}

interface Mp4Facts { duration?: number; width?: number; height?: number; rotated?: boolean; hasVideo: boolean; hasAudio: boolean }

/** Walk ISO BMFF boxes: movie duration from mvhd, track kind from hdlr, frame size from the video track's tkhd. */
async function mp4Facts(read: RandomRead, size: number): Promise<Mp4Facts> {
  const facts: Mp4Facts = { hasVideo: false, hasAudio: false };
  let budget = MAX_BOXES;
  interface Track { width?: number; height?: number; kind?: string; rotated?: boolean }
  const walk = async (start: number, end: number, depth: number, track?: Track): Promise<void> => {
    let offset = start;
    while (offset + 8 <= end && budget-- > 0) {
      const header = await read(offset, 16);
      if (header.length < 8) return;
      let length = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let body = offset + 8;
      if (length === 1) {
        if (header.length < 16) return;
        const large = header.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) return;
        length = Number(large);
        body = offset + 16;
      } else if (length === 0) {
        length = end - offset;
      }
      if (length < body - offset || offset + length > end) return;
      const next = offset + length;
      if (type === 'moov' || type === 'mdia') {
        if (depth < 6) await walk(body, next, depth + 1, track);
      } else if (type === 'trak') {
        const own: Track = {};
        if (depth < 6) await walk(body, next, depth + 1, own);
        if (own.kind === 'vide') {
          facts.hasVideo = true;
          if (facts.width === undefined && own.width && own.height) {
            // A phone records upright video as a landscape frame plus a quarter turn: players show it turned.
            facts.width = own.rotated ? own.height : own.width;
            facts.height = own.rotated ? own.width : own.height;
            if (own.rotated) facts.rotated = true;
          }
        } else if (own.kind === 'soun') {
          facts.hasAudio = true;
        }
      } else if (type === 'mvhd') {
        const data = await read(body, 32);
        if (data.length >= 20) {
          const version = data[0];
          const timescale = version === 1 && data.length >= 32 ? data.readUInt32BE(20) : data.readUInt32BE(12);
          const duration = version === 1 && data.length >= 32 ? Number(data.readBigUInt64BE(24)) : data.readUInt32BE(16);
          if (timescale > 0 && Number.isFinite(duration)) facts.duration = Math.min(Math.ceil(duration / timescale), 0x7fffffff);
        }
      } else if (type === 'tkhd' && track) {
        const data = await read(body, 104);
        const version = data[0];
        const at = version === 1 ? 88 : 76;
        if (data.length >= at + 8) {
          // 16.16 fixed point; the integer part is the presentation size.
          track.width = data.readUInt32BE(at) >>> 16;
          track.height = data.readUInt32BE(at + 4) >>> 16;
          // The matrix before the size is [a b u; c d v; x y w] in 16.16 fixed point: a quarter turn has a = d = 0.
          const matrix = at - 36;
          const unit = (value: number): boolean => Math.abs(value) === 0x10000;
          track.rotated = data.readInt32BE(matrix) === 0 && data.readInt32BE(matrix + 16) === 0
            && unit(data.readInt32BE(matrix + 4)) && unit(data.readInt32BE(matrix + 12));
        }
      } else if (type === 'hdlr' && track) {
        const data = await read(body, 12);
        if (data.length >= 12) track.kind = data.toString('latin1', 8, 12);
      }
      offset = next;
    }
  };
  await walk(0, size, 0);
  return facts;
}

interface OggFacts { opus: boolean; video: boolean; duration?: number }

/**
 * OGG: the first packet of every stream names its codec. A Theora stream makes the file a video.
 * For one audio stream the granule position of the last page gives the length: at 48 kHz for Opus,
 * at the stated rate for Vorbis.
 */
async function oggFacts(read: RandomRead, size: number): Promise<OggFacts> {
  let opus = false;
  let video = false;
  let rate = 0;
  let preSkip = 0;
  let streams = 0;
  let offset = 0;
  // Pages that begin a stream come first; a file has a handful of streams at most.
  for (let pages = 0; pages < 8 && offset + 27 < size; pages++) {
    const page = await read(offset, 27 + 255 + 64);
    if (page.length < 28 || page.toString('latin1', 0, 4) !== 'OggS' || !(page[5]! & 0x02)) break;
    const segments = page[26]!;
    const packet = page.subarray(27 + segments);
    streams++;
    if (packet.toString('latin1', 0, 8) === 'OpusHead') {
      opus = true;
      rate = 48_000;
      preSkip = packet.length >= 12 ? packet.readUInt16LE(10) : 0;
    } else if (packet.toString('latin1', 0, 7) === '\u0001vorbis' && packet.length >= 16) {
      rate = packet.readUInt32LE(12);
    } else if (packet.toString('latin1', 0, 7) === '\u0080theora') {
      video = true;
    }
    let body = 0;
    for (let i = 0; i < segments; i++) body += page[27 + i]!;
    offset += 27 + segments + body;
  }
  if (video || streams !== 1 || rate <= 0) return { opus: opus && streams === 1, video };
  const tailLength = Math.min(size, MAX_HEADER);
  const tail = await read(size - tailLength, tailLength);
  const last = tail.lastIndexOf('OggS', undefined, 'latin1');
  if (last < 0 || last + 14 > tail.length) return { opus, video };
  const granule = tail.readBigUInt64LE(last + 6);
  if (granule === 0xffffffffffffffffn) return { opus, video };
  const samples = Number(granule) - preSkip;
  return { opus, video, duration: samples > 0 ? Math.min(Math.ceil(samples / rate), 0x7fffffff) : 0 };
}

/**
 * Identify a file and read what its container states about size and length.
 * Returns `unknown` for anything unrecognized; callers treat that as a plain document.
 */
export async function sniffMedia(read: RandomRead, size: number): Promise<Sniffed> {
  const head = await read(0, Math.min(size, 64));
  const type = detect(head);
  const base: Sniffed = { type, mime: MIME[type] };
  try {
    if (type === 'unknown') {
      const audio = await mpegAudio(read, size, head);
      return audio ? { type: 'mp3', mime: MIME.mp3, ...audio } : base;
    }
    if (type === 'png') {
      return head.length >= 24 && head.toString('latin1', 12, 16) === 'IHDR' ? { ...base, width: head.readUInt32BE(16), height: head.readUInt32BE(20) } : base;
    }
    if (type === 'jpeg') return { ...base, ...await jpegSize(read, size) };
    if (type === 'gif' && head.length >= 10) {
      return { ...base, width: head.readUInt16LE(6), height: head.readUInt16LE(8), animated: await gifAnimated(read, size) };
    }
    if (type === 'webp') return { ...base, ...webpInfo(head) };
    if (type === 'mp4' || type === 'mov' || type === 'm4a') {
      const facts = await mp4Facts(read, size);
      // An audio-only MP4 is music whatever its brand says, and a video brand with video is video.
      const audioOnly = facts.hasAudio && !facts.hasVideo;
      const resolved: SniffedType = type === 'mov' ? 'mov' : audioOnly ? 'm4a' : type === 'm4a' && facts.hasVideo ? 'mp4' : type;
      return { type: resolved, mime: MIME[resolved], duration: facts.duration, hasVideo: facts.hasVideo, hasAudio: facts.hasAudio,
        ...(facts.hasVideo ? { width: facts.width, height: facts.height, ...(facts.rotated ? { rotated: true } : {}) } : {}) };
    }
    if (type === 'ogg') {
      const facts = await oggFacts(read, size);
      if (facts.video) return { type: 'ogv', mime: MIME.ogv, hasVideo: true };
      return { ...base, opus: facts.opus, ...(facts.duration !== undefined ? { duration: facts.duration } : {}) };
    }
  } catch {
    // A truncated or malformed header leaves only the detected type.
  }
  return base;
}
