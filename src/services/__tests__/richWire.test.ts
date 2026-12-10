import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import { describe, expect, it } from 'vitest';
import { indexEntities, normalizeMessage } from '../messages.js';
import { quoteRichText, type Inline } from '../richMessage.js';
import { readQuotePieces } from '../richQuote.js';
import { locateQuote } from '../sendQuote.js';

/**
 * quote_rich on the wire, with the pinned SDK (layer 234):
 *   inputReplyToMessage#75c1ad70 ... quote_rich:flags.8?Vector<RichText>
 *   messageReplyHeader#ddb5ab75 ... quote_rich:flags.14?Vector<RichText>
 * A field the SDK does not know would stay a JS property of the object and be missing from its bytes: these tests read the bytes back.
 */
const INPUT_REPLY_TO_MESSAGE = 0x75c1ad70;
const MESSAGE_REPLY_HEADER = 0xddb5ab75;
const VECTOR = 0x1cb5c415;
const QUOTE_RICH_INPUT_FLAG = 1 << 8;
const QUOTE_TEXT_INPUT_FLAG = 1 << 2;
const QUOTE_RICH_HEADER_FLAG = 1 << 14;
const REPLY_TO_MSG_ID_HEADER_FLAG = 1 << 4;
const QUOTE_HEADER_FLAG = 1 << 9;
const QUOTE_OFFSET_HEADER_FLAG = 1 << 10;

const plain = (text: string) => new Api.TextPlain({ text });
const int = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeInt32LE(value); return bytes; };
const uint = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const decode = <T>(bytes: Buffer): T => new BinaryReader(bytes).tgReadObject() as T;

/** A quote of two texts of a rich message, with every formatting a quote of a rich message keeps. */
const PIECES: Inline[][] = [
  [
    { t: 'text', v: 'Prices ' }, { t: 'b', c: [{ t: 'text', v: 'fell' }] }, { t: 'text', v: ' by ' },
    { t: 'i', c: [{ t: 'u', c: [{ t: 'text', v: 'ten' }] }] }, { t: 'text', v: ' ' }, { t: 's', c: [{ t: 'text', v: 'percent' }] },
    { t: 'text', v: ', ' }, { t: 'spoiler', c: [{ t: 'text', v: 'maybe' }] }, { t: 'text', v: ', H' }, { t: 'sub', c: [{ t: 'text', v: '2' }] },
    { t: 'text', v: 'O and x' }, { t: 'sup', c: [{ t: 'text', v: '2' }] }, { t: 'text', v: ' on ' },
    { t: 'date', date: 1_790_000_000, flags: ['dayOfWeek'], c: [{ t: 'text', v: 'Monday' }] }, { t: 'text', v: ' ' },
    { t: 'emoji', id: '5368324170671202286', alt: '👍' }, { t: 'text', v: ' ' }, { t: 'math', src: 'E=mc^2' },
  ],
  [{ t: 'text', v: 'Second ' }, { t: 'b', c: [{ t: 'i', c: [{ t: 'text', v: 'line' }] }] }],
];

describe('quote_rich of an answer as it goes out', () => {
  it('is serialized by the pinned SDK into InputReplyToMessage and reads back from the bytes with its texts and formatting', () => {
    // As send.ts builds the reply: the pieces of the quote, each as Telegram takes a text, and the place of the quote.
    const quoteRich = PIECES.map(quoteRichText);
    const reply = new Api.InputReplyToMessage({ replyToMsgId: 7, quoteRich, quoteOffset: 14 });
    expect(reply.CONSTRUCTOR_ID).toBe(INPUT_REPLY_TO_MESSAGE);

    const bytes = reply.getBytes();
    expect(bytes.readUInt32LE(0)).toBe(INPUT_REPLY_TO_MESSAGE);
    const flags = bytes.readUInt32LE(4);
    expect(flags & QUOTE_RICH_INPUT_FLAG).toBe(QUOTE_RICH_INPUT_FLAG);
    expect(flags & QUOTE_TEXT_INPUT_FLAG).toBe(0);
    // The quote is in the bytes: the same reply without it is shorter by the whole vector of texts.
    const bare = new Api.InputReplyToMessage({ replyToMsgId: 7, quoteOffset: 14 }).getBytes();
    const vector = Buffer.concat([uint(VECTOR), int(quoteRich.length), ...quoteRich.map(text => text.getBytes())]);
    expect(bytes.length).toBe(bare.length + vector.length);
    expect(bytes.subarray(bytes.length - vector.length).equals(vector)).toBe(true);

    const read = decode<Api.InputReplyToMessage>(bytes);
    expect(read).toBeInstanceOf(Api.InputReplyToMessage);
    expect(read).toMatchObject({ replyToMsgId: 7, quoteOffset: 14 });
    expect(read.quoteText ?? null).toBeNull();
    expect(read.quoteRich).toHaveLength(2);
    expect(read.quoteRich!.map(text => text.getBytes().toString('hex'))).toEqual(quoteRich.map(text => text.getBytes().toString('hex')));
    // The gateway reads the decoded pieces as the ones it approved: every text and every formatting survived.
    expect(readQuotePieces(read.quoteRich)).toEqual(PIECES);
    const first = read.quoteRich![0] as Api.TextConcat;
    expect(first.texts.map(text => text.className)).toEqual(['TextPlain', 'TextBold', 'TextPlain', 'TextItalic', 'TextPlain', 'TextStrike', 'TextPlain', 'TextSpoiler',
      'TextPlain', 'TextSubscript', 'TextPlain', 'TextSuperscript', 'TextPlain', 'TextDate', 'TextPlain', 'TextCustomEmoji', 'TextPlain', 'TextMath']);
    expect(first.texts[13]).toMatchObject({ date: 1_790_000_000, dayOfWeek: true, text: { text: 'Monday' } });
    expect((first.texts[15] as Api.TextCustomEmoji).documentId.toString()).toBe('5368324170671202286');
    expect(first.texts[17]).toMatchObject({ source: 'E=mc^2' });
  });

  it('carries the pieces the gateway located in a rich message, as the plan of a reply holds them', () => {
    const richMessage = new Api.RichMessage({ photos: [], documents: [], blocks: [
      new Api.PageBlockHeading1({ text: plain('Release notes') }),
      new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [plain('Faster '), new Api.TextBold({ text: plain('sync') }), plain(' and '),
        new Api.TextItalic({ text: plain('fewer') }), plain(' crashes.')] }) }),
      new Api.PageBlockParagraph({ text: new Api.TextStrike({ text: plain('Old words') }) }),
    ] });
    const located = locateQuote({ message: '', richMessage }, 7, 'notes Faster sync and fewer crashes. Old words', undefined);
    const pieces = located.quote.rich!;
    expect(pieces).toHaveLength(3);
    const reply = new Api.InputReplyToMessage({ replyToMsgId: 7, quoteRich: pieces.map(quoteRichText), quoteOffset: located.quote.offset });
    const read = decode<Api.InputReplyToMessage>(reply.getBytes());
    expect(read.quoteOffset).toBe(located.quote.offset);
    expect(readQuotePieces(read.quoteRich)).toEqual(pieces);
    expect(pieces[1]).toEqual([{ t: 'text', v: 'Faster ' }, { t: 'b', c: [{ t: 'text', v: 'sync' }] }, { t: 'text', v: ' and ' }, { t: 'i', c: [{ t: 'text', v: 'fewer' }] },
      { t: 'text', v: ' crashes.' }]);
    expect(pieces[2]).toEqual([{ t: 's', c: [{ t: 'text', v: 'Old words' }] }]);
  });
});

describe('quote_rich of a reply Telegram returns', () => {
  it('is decoded from the bytes of MessageReplyHeader with its texts and formatting', () => {
    const quoteRich = PIECES.map(quoteRichText);
    // The header written by hand in the order of the schema: flags, reply_to_msg_id, quote_offset, then the vector of texts.
    const flags = REPLY_TO_MSG_ID_HEADER_FLAG | QUOTE_HEADER_FLAG | QUOTE_OFFSET_HEADER_FLAG | QUOTE_RICH_HEADER_FLAG;
    const wire = Buffer.concat([uint(MESSAGE_REPLY_HEADER), uint(flags), int(7), int(14), uint(VECTOR), int(quoteRich.length), ...quoteRich.map(text => text.getBytes())]);
    // The SDK writes the same bytes for the same header.
    const header = new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteOffset: 14, quoteRich });
    expect(header.CONSTRUCTOR_ID).toBe(MESSAGE_REPLY_HEADER);
    expect(header.getBytes().equals(wire)).toBe(true);

    const read = decode<Api.MessageReplyHeader>(wire);
    expect(read).toBeInstanceOf(Api.MessageReplyHeader);
    expect(read).toMatchObject({ replyToMsgId: 7, quote: true, quoteOffset: 14 });
    expect(read.quoteText ?? null).toBeNull();
    expect(read.quoteRich).toHaveLength(2);
    expect(readQuotePieces(read.quoteRich)).toEqual(PIECES);
    expect((read.quoteRich![1] as Api.TextConcat).texts[1]).toMatchObject({ className: 'TextBold', text: { className: 'TextItalic', text: { className: 'TextPlain', text: 'line' } } });
  });

  it('survives inside a whole Message read from its bytes, and a reading shows the quoted words', () => {
    const quoteRich = PIECES.map(quoteRichText);
    const message = new Api.Message({ id: 8, peerId: new Api.PeerChannel({ channelId: bigInt(600) }), date: 1_790_000_100, message: 'Agreed',
      replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteOffset: 14, quoteRich }) });
    const read = decode<Api.Message>(message.getBytes());
    const header = read.replyTo as Api.MessageReplyHeader;
    expect(header).toBeInstanceOf(Api.MessageReplyHeader);
    expect(readQuotePieces(header.quoteRich)).toEqual(PIECES);
    const shown = normalizeMessage(read, indexEntities({ chats: [], users: [] }))!;
    expect(shown.quote).toEqual({ text: 'Prices fell by ten percent, maybe, H2O and x2 on Monday 👍 E=mc^2\nSecond line', manual: true });
  });
});
