/**
 * Minimal synthetic media files for tests: just enough valid structure for the gateway's header
 * parsers. None of them carries real picture or sound data.
 */
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

export function box(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  return Buffer.concat([u32(8 + payload.length), Buffer.from(type, 'latin1'), payload]);
}

export function png(width: number, height: number): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32(13), Buffer.from('IHDR'), u32(width), u32(height), Buffer.from([8, 6, 0, 0, 0]), Buffer.alloc(8)]);
}

/** `orientation` adds an Exif block with that orientation tag, as a phone camera writes it. */
export function jpeg(width: number, height: number, orientation?: number): Buffer {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0]), u16(16), Buffer.from('JFIF\0'), Buffer.alloc(9)]);
  const exif = orientation === undefined ? Buffer.alloc(0) : (() => {
    // Big-endian TIFF with one directory entry: tag 0x0112, type SHORT, count 1, the value.
    const tiff = Buffer.concat([Buffer.from('MM'), u16(42), u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), u32(0)]);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    return Buffer.concat([Buffer.from([0xff, 0xe1]), u16(body.length + 2), body]);
  })();
  const sof = Buffer.concat([Buffer.from([0xff, 0xc0]), u16(17), Buffer.from([8]), u16(height), u16(width), Buffer.alloc(10)]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, exif, sof, Buffer.from([0xff, 0xd9])]);
}

export function gif(frames: number): Buffer {
  const header = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([20, 0, 10, 0, 0x80, 0, 0]), Buffer.alloc(6)]);
  const frame = Buffer.concat([Buffer.from([0x2c, 0, 0, 0, 0, 20, 0, 10, 0, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0])]);
  return Buffer.concat([header, ...Array.from({ length: frames }, () => frame), Buffer.from([0x3b])]);
}

/** `quarterTurn` stores the frame lying on its side with a rotation matrix, as a phone records upright video. */
export function mp4(options: { brand?: string; video?: [number, number]; audio?: boolean; seconds?: number; quarterTurn?: boolean } = {}): Buffer {
  const matrix = options.quarterTurn
    ? [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000]
    : [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
  const track = (kind: string, size?: [number, number]) => box('trak',
    box('tkhd', Buffer.alloc(40), ...matrix.map(i32), u32((size?.[0] ?? 0) << 16), u32((size?.[1] ?? 0) << 16)),
    box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(kind, 'latin1'), Buffer.alloc(12))));
  const mvhd = box('mvhd', Buffer.alloc(12), u32(1000), u32((options.seconds ?? 0) * 1000), Buffer.alloc(80));
  const moov = box('moov', mvhd, ...(options.video ? [track('vide', options.video)] : []), ...(options.audio ? [track('soun')] : []));
  return Buffer.concat([box('ftyp', Buffer.from(options.brand ?? 'isom', 'latin1'), Buffer.alloc(8)), box('mdat', Buffer.alloc(32)), moov]);
}

function oggPage(granule: bigint, payload: Buffer, first = false): Buffer {
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'latin1');
  header[5] = first ? 0x02 : 0;
  header.writeBigUInt64LE(granule, 6);
  header[26] = 1;
  return Buffer.concat([header, Buffer.from([payload.length]), payload]);
}

export function opus(seconds: number): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  return Buffer.concat([oggPage(0n, head, true), oggPage(BigInt(seconds * 48_000 + 312), Buffer.alloc(10))]);
}

export function vorbis(seconds: number, rate = 44_100): Buffer {
  const head = Buffer.alloc(30);
  head[0] = 1;
  head.write('vorbis', 1, 'latin1');
  head[11] = 2;
  head.writeUInt32LE(rate, 12);
  return Buffer.concat([oggPage(0n, head, true), oggPage(BigInt(seconds * rate), Buffer.alloc(10))]);
}

/** An Ogg file whose first stream is Theora video. */
export function theora(): Buffer {
  const head = Buffer.alloc(42);
  head[0] = 0x80;
  head.write('theora', 1, 'latin1');
  return Buffer.concat([oggPage(0n, head, true), oggPage(100n, Buffer.alloc(10))]);
}

/** MPEG-1 Layer III at 128 kbit/s and 44.1 kHz: frames of 417 bytes. `xingFrames` adds a variable-bitrate header with that count. */
export function mp3(frames: number, options: { id3?: number; xingFrames?: number } = {}): Buffer {
  const frame = (): Buffer => { const b = Buffer.alloc(417); b.set([0xff, 0xfb, 0x90, 0x00]); return b; };
  const all = Array.from({ length: frames }, frame);
  if (options.xingFrames !== undefined) {
    all[0]!.write('Xing', 36, 'latin1');
    all[0]!.writeUInt32BE(1, 40);
    all[0]!.writeUInt32BE(options.xingFrames, 44);
  }
  const size = options.id3 ?? 0;
  const tag = options.id3 === undefined ? Buffer.alloc(0)
    : Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]), Buffer.alloc(size)]);
  return Buffer.concat([tag, ...all]);
}

/** A still image in the MP4 container: HEIC, AVIF and camera raw files use it. */
export function isoImage(brand: string): Buffer {
  return Buffer.concat([box('ftyp', Buffer.from(brand, 'latin1'), Buffer.alloc(8)), box('meta', Buffer.alloc(16)), box('mdat', Buffer.alloc(32))]);
}

/** The EBML header of a Matroska file with the given DocType: "webm" or "matroska". */
export function ebml(docType: string): Buffer {
  const type = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | docType.length]), Buffer.from(docType, 'latin1')]);
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | (type.length + 4)]), Buffer.from([0x42, 0x86, 0x81, 0x01]), type, Buffer.alloc(32)]);
}

/** A GIF made of one-byte data blocks: the cheapest way to make a parser do a great many steps. */
export function gifOfTinyBlocks(bytes: number): Buffer {
  const header = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([20, 0, 10, 0, 0, 0, 0])]);
  const frame = Buffer.from([0x2c, 0, 0, 0, 0, 20, 0, 10, 0, 0, 2]);
  const blocks = Buffer.alloc(bytes - header.length - frame.length, 1);
  return Buffer.concat([header, frame, blocks]);
}
