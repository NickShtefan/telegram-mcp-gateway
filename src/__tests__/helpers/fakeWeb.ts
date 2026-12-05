import { PassThrough, Readable } from 'node:stream';
import type { OpenUrl, UrlResponse } from '../../services/urlFile.js';

/** Fixed answers for the files a request names by URL. Nothing here reaches the network: an address without an answer is refused. */
export class FakeWeb {
  readonly pages = new Map<string, (signal: AbortSignal) => UrlResponse>();
  /** Every URL a download opened, in order, redirects included. */
  readonly opened: string[] = [];
  /** Bodies of held answers that are still open, by URL. */
  readonly bodies = new Map<string, PassThrough>();

  readonly open: OpenUrl = async (url, _lookup, signal) => {
    this.opened.push(url.href);
    const page = this.pages.get(url.href);
    if (!page) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return page(signal);
  };

  /** A file served with its length and the headers given. */
  file(url: string, data: Buffer, headers: Record<string, string> = {}): void {
    this.answer(url, 200, { 'content-length': String(data.length), ...headers }, data);
  }

  answer(url: string, status: number, headers: Record<string, string> = {}, data: Buffer = Buffer.alloc(0)): void {
    this.pages.set(url, () => ({ status, headers, body: Readable.from([data]) }));
  }

  /** A file whose bytes come only when the test calls `finish(url)`; the download stops when its signal does. */
  held(url: string, data: Buffer, headers: Record<string, string> = {}): void {
    this.pages.set(url, signal => {
      const body = new PassThrough();
      this.bodies.set(url, body);
      body.once('close', () => this.bodies.delete(url));
      signal.addEventListener('abort', () => body.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      (body as PassThrough & { data?: Buffer }).data = data;
      return { status: 200, headers: { 'content-length': String(data.length), ...headers }, body };
    });
  }

  /** Send the bytes of a held file. */
  finish(url: string): void {
    const body = this.bodies.get(url) as (PassThrough & { data?: Buffer }) | undefined;
    if (!body) throw new Error(`${url} is not being downloaded`);
    body.end(body.data);
  }
}
