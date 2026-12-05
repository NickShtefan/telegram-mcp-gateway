import { Readable } from 'node:stream';
import type { OpenUrl, UrlResponse } from '../../services/urlFile.js';

/** Fixed answers for the files a request names by URL. Nothing here reaches the network: an address without an answer is refused. */
export class FakeWeb {
  readonly pages = new Map<string, () => UrlResponse>();
  /** Every URL a download opened, in order, redirects included. */
  readonly opened: string[] = [];

  readonly open: OpenUrl = async url => {
    this.opened.push(url.href);
    const page = this.pages.get(url.href);
    if (!page) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return page();
  };

  /** A file served with its length and the headers given. */
  file(url: string, data: Buffer, headers: Record<string, string> = {}): void {
    this.answer(url, 200, { 'content-length': String(data.length), ...headers }, data);
  }

  answer(url: string, status: number, headers: Record<string, string> = {}, data: Buffer = Buffer.alloc(0)): void {
    this.pages.set(url, () => ({ status, headers, body: Readable.from([data]) }));
  }
}
