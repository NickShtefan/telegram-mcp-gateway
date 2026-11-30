import { describe, expect, it } from 'vitest';
import { box, ebml, gif, gifOfTinyBlocks, isoImage, jpeg, mp3, mp4, opus, png, theora, vorbis } from '../../__tests__/helpers/mediaFiles.js';
import { sniffMedia, type RandomRead } from '../mediaSniff.js';

const reader = (data: Buffer): RandomRead => async (offset, length) => data.subarray(Math.max(0, offset), Math.max(0, offset) + length);
const sniff = (data: Buffer) => sniffMedia(reader(data), data.length);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

describe('media type from content', () => {
  it('reads image formats and their dimensions', async () => {
    expect(await sniff(png(640, 480))).toEqual({ type: 'png', mime: 'image/png', width: 640, height: 480 });
    expect(await sniff(jpeg(1920, 1080))).toEqual({ type: 'jpeg', mime: 'image/jpeg', width: 1920, height: 1080 });
    expect(await sniff(gif(1))).toEqual({ type: 'gif', mime: 'image/gif', width: 20, height: 10, animated: false });
    expect(await sniff(gif(3))).toMatchObject({ type: 'gif', animated: true });
    const webp = Buffer.concat([Buffer.from('RIFF'), u32(0), Buffer.from('WEBPVP8X'), u32(0), Buffer.from([0x02, 0, 0, 0]), Buffer.from([99, 0, 0]), Buffer.from([49, 0, 0])]);
    expect(await sniff(webp)).toEqual({ type: 'webp', mime: 'image/webp', animated: true, width: 100, height: 50 });
  });

  it('gives the size as shown when a phone stored the frame turned', async () => {
    // A camera writes the sensor frame and an orientation tag; viewers and Telegram show it upright.
    expect(await sniff(jpeg(4032, 3024, 6))).toEqual({ type: 'jpeg', mime: 'image/jpeg', width: 3024, height: 4032, rotated: true });
    expect(await sniff(jpeg(4032, 3024, 8))).toMatchObject({ width: 3024, height: 4032 });
    for (const upright of [1, 2, 3, 4]) expect(await sniff(jpeg(4032, 3024, upright))).toEqual({ type: 'jpeg', mime: 'image/jpeg', width: 4032, height: 3024 });
    expect(await sniff(mp4({ video: [1920, 1080], seconds: 5, quarterTurn: true }))).toMatchObject({ type: 'mp4', width: 1080, height: 1920, rotated: true });
    expect(await sniff(mp4({ video: [1920, 1080], seconds: 5 }))).toMatchObject({ width: 1920, height: 1080 });
    expect(await sniff(mp4({ video: [1920, 1080], seconds: 5 }))).not.toHaveProperty('rotated');
  });

  it('reads MP4 tracks, frame size and duration', async () => {
    expect(await sniff(mp4({ video: [1280, 720], audio: true, seconds: 61 }))).toEqual({ type: 'mp4', mime: 'video/mp4', duration: 61, hasVideo: true, hasAudio: true, width: 1280, height: 720 });
    expect(await sniff(mp4({ audio: true, seconds: 185 }))).toEqual({ type: 'm4a', mime: 'audio/mp4', duration: 185, hasVideo: false, hasAudio: true });
    expect(await sniff(mp4({ brand: 'M4A ', video: [16, 16], seconds: 2 }))).toMatchObject({ type: 'mp4', hasVideo: true });
    expect(await sniff(mp4({ brand: 'qt  ', video: [320, 240], seconds: 3 }))).toMatchObject({ type: 'mov', mime: 'video/quicktime', width: 320, height: 240 });
  });

  it('reads the length of Opus, Vorbis and MP3 audio', async () => {
    expect(await sniff(opus(7))).toEqual({ type: 'ogg', mime: 'audio/ogg', opus: true, duration: 7 });
    expect(await sniff(vorbis(12))).toEqual({ type: 'ogg', mime: 'audio/ogg', opus: false, duration: 12 });
    expect(await sniff(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(40)]))).toEqual({ type: 'ogg', mime: 'audio/ogg', opus: false });
    // 100 frames of 1152 samples at 44.1 kHz are 2.6 seconds.
    expect(await sniff(mp3(100))).toEqual({ type: 'mp3', mime: 'audio/mpeg', duration: 3 });
    expect(await sniff(mp3(100, { id3: 300 }))).toEqual({ type: 'mp3', mime: 'audio/mpeg', duration: 3 });
    // A variable-bitrate file states its frame count: 2000 frames are 52.2 seconds whatever the file size.
    expect(await sniff(mp3(100, { xingFrames: 2000 }))).toEqual({ type: 'mp3', mime: 'audio/mpeg', duration: 53 });
  });

  it('does not take other files for media because their first bytes look alike', async () => {
    // UTF-16 text starts with FF FE, which a loose check reads as an MPEG audio frame.
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('meeting notes, not music'.repeat(40), 'utf16le')]);
    expect(await sniff(utf16)).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
    expect(await sniff(Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0]))).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
    expect(await sniff(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200)]))).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
    // One frame header followed by something else is not an audio stream.
    expect(await sniff(Buffer.concat([mp3(1), Buffer.alloc(600, 0x41)]))).toMatchObject({ type: 'unknown' });
    // Any gzip archive, not only a sticker.
    expect(await sniff(Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.alloc(40)]))).toEqual({ type: 'gzip', mime: 'application/gzip' });
    // Still images and camera raw files in the MP4 container are not videos.
    expect(await sniff(isoImage('heic'))).toEqual({ type: 'heic', mime: 'image/heic' });
    expect(await sniff(isoImage('mif1'))).toMatchObject({ type: 'heic' });
    expect(await sniff(isoImage('avif'))).toEqual({ type: 'avif', mime: 'image/avif' });
    expect(await sniff(isoImage('crx '))).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
    // Matroska is not WebM, and an Ogg file with a Theora stream is a video.
    expect(await sniff(ebml('webm'))).toEqual({ type: 'webm', mime: 'video/webm' });
    expect(await sniff(ebml('matroska'))).toEqual({ type: 'mkv', mime: 'video/x-matroska' });
    expect(await sniff(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toMatchObject({ type: 'mkv' });
    expect(await sniff(theora())).toEqual({ type: 'ogv', mime: 'video/ogg', hasVideo: true });
    expect(await sniff(Buffer.from('%PDF-1.7\n'))).toMatchObject({ type: 'pdf', mime: 'application/pdf' });
    expect(await sniff(Buffer.from('plain text'))).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
    expect(await sniff(Buffer.alloc(0))).toEqual({ type: 'unknown', mime: 'application/octet-stream' });
  });

  it('survives truncated and hostile headers without long work', async () => {
    for (const sample of [png(1, 1).subarray(0, 12), jpeg(8, 8).subarray(0, 7), jpeg(8, 8, 6).subarray(0, 40), gif(2).subarray(0, 15), mp4({ video: [1, 1] }).subarray(0, 40),
      mp3(3).subarray(0, 300), vorbis(3).subarray(0, 30)]) {
      expect((await sniff(sample)).type).not.toBe(undefined);
    }
    // A box that claims to be larger than the file, a zero-length box loop and deep nesting all stop.
    const lying = Buffer.concat([box('ftyp', Buffer.from('isom'), Buffer.alloc(8)), u32(0xfffffff0), Buffer.from('moov'), Buffer.alloc(64)]);
    expect(await sniff(lying)).toMatchObject({ type: 'mp4', hasVideo: false });
    let nested = box('mdia', Buffer.alloc(0));
    for (let i = 0; i < 40; i++) nested = box('moov', nested);
    expect(await sniff(Buffer.concat([box('ftyp', Buffer.from('isom'), Buffer.alloc(8)), nested]))).toMatchObject({ type: 'mp4' });
    let reads = 0;
    const many = Buffer.concat([box('ftyp', Buffer.from('isom'), Buffer.alloc(8)), ...Array.from({ length: 5000 }, () => box('free'))]);
    await sniffMedia(async (offset, length) => { reads++; return many.subarray(offset, offset + length); }, many.length);
    expect(reads).toBeLessThan(600);
  });

  it('walks a GIF made of one-byte blocks through a few large reads, and stops after a fixed number of bytes', async () => {
    // Two million one-byte blocks cost a read each when they are fetched one by one.
    const tiny = gifOfTinyBlocks(4 * 1024 * 1024);
    let reads = 0;
    const found = await sniffMedia(async (offset, length) => { reads++; return tiny.subarray(offset, offset + length); }, tiny.length);
    expect(found).toMatchObject({ type: 'gif', width: 20, height: 10, animated: false });
    expect(reads).toBeLessThan(200);
    // The walk has an upper bound whatever the file size: a 64 MiB file costs no more than its first 8 MiB.
    let large = 0;
    const size = 64 * 1024 * 1024;
    const head = tiny.subarray(0, 64);
    await sniffMedia(async (offset, length) => {
      large++;
      const chunk = Buffer.alloc(Math.min(length, size - offset), 1);
      if (offset === 0) head.copy(chunk, 0, 0, Math.min(head.length, chunk.length));
      return chunk;
    }, size);
    expect(large).toBeLessThan(200);
  });
});
