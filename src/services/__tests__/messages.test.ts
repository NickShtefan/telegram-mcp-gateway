import { describe, expect, it } from 'vitest';
import { shownEditDate } from '../editDate.js';
import { extractHiddenLinks, indexEntities, normalizeMedia, normalizeMessage, normalizeMessages, totalCount } from '../messages.js';

const response = {
  count: 240,
  users: [
    { className: 'User', id: 42n, username: 'seller', firstName: 'Ivan', lastName: 'Petrov' },
    { className: 'User', id: 43n, firstName: 'Bot', bot: true, usernames: [{ username: 'menu_bot', active: true }] },
  ],
  chats: [
    { className: 'Channel', id: 500n, title: 'Fixture Channel', username: 'fixture_channel', broadcast: true },
    { className: 'Channel', id: 600n, title: 'Fixture Channel chat', megagroup: true },
  ],
  messages: [
    {
      className: 'Message',
      id: 10,
      peerId: { className: 'PeerChannel', channelId: 500n },
      post: true,
      date: 1_790_000_000,
      editDate: 1_790_000_100,
      message: 'New post https://example.com and link',
      entities: [
        { className: 'MessageEntityUrl', offset: 9, length: 19 },
        { className: 'MessageEntityTextUrl', offset: 33, length: 4, url: 'https://hidden.example/x' },
      ],
      views: 12_345,
      forwards: 7,
      replies: { replies: 14, comments: true },
      reactions: { results: [{ reaction: { emoticon: '👍' }, count: 12 }, { reaction: { emoticon: '🔥' }, count: 30 }] },
      media: { className: 'MessageMediaPhoto', photo: { className: 'Photo', sizes: [{ w: 320, h: 240 }, { w: 1280, h: 960 }] } },
      groupedId: 9001n,
      pinned: true,
    },
    {
      className: 'Message',
      id: 77,
      peerId: { className: 'PeerChannel', channelId: 600n },
      fromId: { className: 'PeerUser', userId: 42n },
      date: 1_790_000_500,
      message: 'Selling a bicycle',
      replyTo: { replyToMsgId: 70, replyToTopId: 5, forumTopic: true },
      fwdFrom: { fromId: { className: 'PeerChannel', channelId: 500n }, channelPost: 10 },
    },
    {
      className: 'Message',
      id: 78,
      peerId: { className: 'PeerChannel', channelId: 600n },
      fromId: { className: 'PeerChannel', channelId: 600n },
      date: 1_790_000_600,
      message: 'on behalf of the group',
      replyTo: { replyToMsgId: 77 },
    },
    { className: 'MessageService', id: 79, peerId: { className: 'PeerChannel', channelId: 600n }, date: 1, action: { className: 'MessageActionChatAddUser' } },
    { className: 'MessageEmpty', id: 80 },
  ],
};

describe('normalizeMessages', () => {
  const messages = normalizeMessages(response);

  it('skips MessageEmpty and preserves order', () => {
    expect(messages.map(m => m.id)).toEqual([10, 77, 78, 79]);
    expect(totalCount(response)).toBe(240);
  });

  it('attributes channel posts to the channel and retains counters and albums', () => {
    expect(messages[0]).toMatchObject({
      chatKey: '-1000000000500',
      author: { kind: 'channel', peerKey: '-1000000000500', name: 'Fixture Channel', username: 'fixture_channel' },
      views: 12_345,
      forwards: 7,
      replies: 14,
      hasComments: true,
      groupedId: '9001',
      pinned: true,
      editDate: 1_790_000_100,
      media: { kind: 'photo', width: 1280, height: 960, downloadable: true },
      hiddenLinks: [{ text: 'link', url: 'https://hidden.example/x' }],
    });
    expect(messages[0]!.reactions[0]).toEqual({ reaction: '🔥', count: 30 });
  });

  it('normalizes forum authors, topics, replies, and forwards', () => {
    expect(messages[1]).toMatchObject({
      author: { kind: 'user', peerKey: '42', name: 'Ivan Petrov', username: 'seller', bot: false },
      topicId: 5,
      replyToId: 70,
      forwardedFrom: { name: 'Fixture Channel', peerKey: '-1000000000500', postId: 10 },
      views: null,
      replies: null,
      hasComments: false,
    });
  });

  it('links a forward to the post it copies, where the post has a link', () => {
    const forward = (fwdFrom: Record<string, unknown>) => normalizeMessage({ className: 'Message', id: 1, peerId: { className: 'PeerChannel', channelId: 600n }, date: 1, message: '', fwdFrom },
      indexEntities(response))!.forwardedFrom;
    expect(forward({ fromId: { className: 'PeerChannel', channelId: 500n }, channelPost: 10 })).toEqual({
      name: 'Fixture Channel', peerKey: '-1000000000500', username: 'fixture_channel', postId: 10, link: 'https://t.me/fixture_channel/10',
    });
    // A channel without a username has a link of its members only.
    expect(forward({ fromId: { className: 'PeerChannel', channelId: 600n }, channelPost: 3 })).toMatchObject({ username: null, link: 'https://t.me/c/600/3' });
    // A person's message, or a channel post Telegram names no ID of, has none.
    expect(forward({ fromId: { className: 'PeerUser', userId: 42n } })).toEqual({ name: 'Ivan Petrov', peerKey: '42', username: 'seller', postId: null, link: null });
    expect(forward({ fromId: { className: 'PeerChannel', channelId: 500n } })!.link).toBeNull();
    expect(forward({ fromName: 'Hidden Sender' })).toEqual({ name: 'Hidden Sender', peerKey: null, username: null, postId: null, link: null });
    // A signature alone names no source.
    expect(forward({ postAuthor: 'John Smith' })).toEqual({ name: null, peerKey: null, username: null, postId: null, link: null });
    // The signature of a post names its author, not the chat: a chat missing from the response is named by its ID alone.
    expect(forward({ fromId: { className: 'PeerChannel', channelId: 555n }, channelPost: 9, postAuthor: 'John Smith' })).toEqual({
      name: null, peerKey: '-1000000000555', username: null, postId: 9, link: 'https://t.me/c/555/9',
    });
  });

  it('keeps the words a reply quotes, of a text or of a rich message', () => {
    const reply = (replyTo: Record<string, unknown>) => normalizeMessage({ className: 'Message', id: 2, peerId: { className: 'PeerChannel', channelId: 600n }, date: 1, message: 'ok',
      replyTo: { className: 'MessageReplyHeader', replyToMsgId: 1, ...replyTo } }, indexEntities(response))!;
    expect(reply({ quote: true, quoteText: 'the price is final' }).quote).toEqual({ text: 'the price is final', manual: true });
    expect(reply({ quote: true, quoteRich: [{ className: 'TextBold', text: { className: 'TextPlain', text: 'first' } }, { className: 'TextPlain', text: 'second' }] }).quote)
      .toEqual({ text: 'first\nsecond', manual: true });
    // Words Telegram attached by itself, as to a reply to a message of another chat, are no quote the author chose.
    expect(reply({ quote: false, quoteText: 'Big news today', quoteRich: null }).quote).toEqual({ text: 'Big news today', manual: false });
    expect('quote' in reply({ quoteText: null, quoteRich: null })).toBe(false);
    // A reply about an answer of a poll, by its bytes as the answers of the poll carry them, or an item of a checklist, by its ID.
    expect(reply({ pollOption: Buffer.from([1]) }).replyToPart).toEqual({ answer: '01' });
    expect(reply({ todoItemId: 3 }).replyToPart).toEqual({ item: 3 });
    expect('replyToPart' in reply({ pollOption: null, todoItemId: null })).toBe(false);
  });

  it('handles anonymous administrators and service messages', () => {
    expect(messages[2]!.author).toMatchObject({ kind: 'channel', name: 'Fixture Channel chat' });
    expect(messages[2]!.topicId).toBeNull();
    expect(messages[3]).toMatchObject({ service: 'MessageActionChatAddUser', text: '' });
  });

  it('uses a fallback key for private chats without peerId', () => {
    const index = indexEntities(response);
    expect(normalizeMessage({ className: 'Message', id: 1, date: 5, message: 'hi' }, index, '42')?.chatKey).toBe('42');
    expect(normalizeMessage({ className: 'Message', id: 1, date: 5 }, index)).toBeNull();
    expect(normalizeMessages(null)).toEqual([]);
  });

  it('names the chat of a message replied to in another chat, and only then', () => {
    const index = indexEntities(response);
    const reply = (replyTo: Record<string, unknown>) => normalizeMessage({ className: 'Message', id: 81, peerId: { className: 'PeerChannel', channelId: 600n }, date: 5, message: 'x', replyTo }, index);
    expect(reply({ replyToMsgId: 10, replyToPeerId: { className: 'PeerChannel', channelId: 500n } })).toMatchObject({
      replyToId: 10, replyToChat: { kind: 'channel', peerKey: '-1000000000500', name: 'Fixture Channel', username: 'fixture_channel' } });
    expect(reply({ replyToMsgId: 77, replyToPeerId: { className: 'PeerChannel', channelId: 600n } })).not.toHaveProperty('replyToChat');
    expect(reply({ replyToMsgId: 77 })).not.toHaveProperty('replyToChat');
  });

  it('titles a rich message by its first words, not by its author line or related articles', () => {
    const index = indexEntities(response);
    const text = (words: string) => ({ className: 'TextPlain', text: words });
    const titled = (...blocks: unknown[]) => normalizeMessage({ className: 'Message', id: 4, peerId: { channelId: 500n }, post: true, date: 5, message: '',
      richMessage: { className: 'RichMessage', blocks, photos: [], documents: [] } }, index)?.rich?.title;
    expect(titled({ className: 'PageBlockAuthorDate', author: text('Ann'), publishedDate: 0 }, { className: 'PageBlockRelatedArticles', title: text('More'), articles: [] },
      { className: 'PageBlockParagraph', text: text('Hello') })).toBe('Hello');
    expect(titled({ className: 'PageBlockKicker', text: text('News') }, { className: 'PageBlockParagraph', text: text('Hello') })).toBe('News');
  });

  it('shows an edit Telegram hid as no edit', () => {
    const index = indexEntities(response);
    const read = (extra: Record<string, unknown>) => normalizeMessage({ className: 'Message', id: 3, peerId: { channelId: 500n }, post: true, date: 5, message: 'hi', ...extra }, index)?.editDate;
    expect(read({ editDate: 9, editHide: true })).toBeNull();
    expect(read({ editDate: 9, editHide: false })).toBe(9);
    expect(read({ editDate: 9 })).toBe(9);
    expect(read({})).toBeNull();
    expect(shownEditDate({ editDate: null, editHide: false })).toBeNull();
  });

  it('reads usernames from collectible username lists', () => {
    const index = indexEntities(response);
    const dto = normalizeMessage({ className: 'Message', id: 2, peerId: { userId: 43n }, fromId: { className: 'PeerUser', userId: 43n }, date: 1, message: '' }, index);
    expect(dto?.author).toMatchObject({ username: 'menu_bot', bot: true });
  });
});

describe('private chats without fromId', () => {
  const ME = { tgUserId: '1001', username: 'agent_acc', displayName: 'Test Account' };
  const peer = { className: 'PeerUser', userId: 42n };
  const dialog = {
    users: [{ className: 'User', id: 42n, username: 'seller', firstName: 'Ivan', lastName: 'Petrov' }],
    messages: [
      { className: 'Message', id: 6, peerId: peer, out: true, date: 1_790_000_100, message: 'Hello, is it still for sale?' },
      { className: 'Message', id: 5, peerId: peer, date: 1_790_000_000, message: 'Hello' },
    ],
  };

  it('attributes incoming messages to the contact and outgoing messages to the account', () => {
    const [mine, theirs] = normalizeMessages(dialog, '42', ME);
    expect(theirs).toMatchObject({ out: false, author: { kind: 'user', peerKey: '42', name: 'Ivan Petrov', username: 'seller' } });
    expect(mine).toMatchObject({ out: true, author: { kind: 'user', peerKey: '1001', name: 'Test Account', username: 'agent_acc' } });
  });

  it('prefers account identity from Telegram over stored identity', () => {
    const withSelf = { ...dialog, users: [...dialog.users, { className: 'User', id: 1001n, self: true, username: 'renamed_acc', firstName: 'Nick' }] };
    expect(normalizeMessages(withSelf, '42', ME)[0]!.author).toMatchObject({ peerKey: '1001', name: 'Nick', username: 'renamed_acc' });
  });

  it('keeps outgoing authors as unnamed people when account identity is missing', () => {
    expect(normalizeMessages(dialog, '42')[0]!.author).toEqual({ kind: 'user', peerKey: null, name: null, username: null, bot: false });
  });

  it('uses the same attribution for service messages and missing peerId', () => {
    const index = indexEntities(dialog);
    expect(normalizeMessage({ className: 'MessageService', id: 7, peerId: peer, date: 1, action: { className: 'MessageActionPhoneCall' } }, index)?.author.peerKey).toBe('42');
    expect(normalizeMessage({ className: 'Message', id: 8, date: 1, message: 'hi' }, index, '42')?.author.username).toBe('seller');
  });

  it('keeps group messages without fromId anonymous when sent as the group', () => {
    const dto = normalizeMessage({ className: 'Message', id: 9, peerId: { className: 'PeerChannel', channelId: 600n }, out: true, date: 1, message: 'x', postAuthor: 'Admin' }, indexEntities(response), undefined, ME);
    expect(dto?.author).toMatchObject({ kind: 'anonymous', peerKey: null, name: 'Admin' });
  });
});

describe('normalizeMedia', () => {
  const doc = (attributes: unknown[], extra: Record<string, unknown> = {}) => ({
    className: 'MessageMediaDocument',
    document: { className: 'Document', mimeType: 'video/mp4', size: 1_500_000n, attributes, ...extra },
  });

  it('distinguishes video, GIF, voice, sticker, and file media', () => {
    expect(normalizeMedia(doc([{ className: 'DocumentAttributeVideo', duration: 42, w: 720, h: 1280 }]))).toMatchObject({
      kind: 'video',
      durationSec: 42,
      width: 720,
      sizeBytes: 1_500_000,
      downloadable: true,
    });
    expect(normalizeMedia(doc([{ className: 'DocumentAttributeVideo' }, { className: 'DocumentAttributeAnimated' }]))?.kind).toBe('gif');
    expect(normalizeMedia(doc([{ className: 'DocumentAttributeAudio', voice: true, duration: 7 }]))).toMatchObject({ kind: 'voice', durationSec: 7 });
    expect(normalizeMedia(doc([{ className: 'DocumentAttributeSticker' }]))?.kind).toBe('sticker');
    expect(normalizeMedia(doc([{ className: 'DocumentAttributeFilename', fileName: 'price.pdf' }]))).toMatchObject({ kind: 'document', fileName: 'price.pdf' });
  });

  it('handles link previews, polls, and empty media', () => {
    expect(normalizeMedia({ className: 'MessageMediaWebPage', webpage: { className: 'WebPage', url: 'https://x.io', title: 'X' } })).toEqual({
      kind: 'webpage',
      url: 'https://x.io',
      title: 'X',
      downloadable: false,
    });
    expect(normalizeMedia({ className: 'MessageMediaWebPage', webpage: { className: 'WebPageEmpty' } })).toBeNull();
    expect(normalizeMedia({ className: 'MessageMediaPhoto', photo: { className: 'PhotoEmpty' } })).toEqual({ kind: 'photo', downloadable: false });
    expect(normalizeMedia(null)).toBeNull();
    expect(normalizeMedia({ className: 'MessageMediaEmpty' })).toBeNull();
  });

  const poll = (extra: Record<string, unknown> = {}, results: Record<string, unknown> | null = null) => ({
    className: 'MessageMediaPoll',
    poll: { className: 'Poll', question: { text: 'Which day?' }, answers: ['Mon', 'Tue', 'Wed'].map((text, index) => ({ text: { text }, option: Buffer.from([index]) })), ...extra },
    results: results ?? {},
  });

  it('reads a poll with the votes Telegram returned, matched to answers by their option bytes', () => {
    // Telegram may list the results in another order than the answers.
    const read = normalizeMedia(poll({ quiz: true, closed: true }, {
      totalVoters: 12, solution: 'Tuesday it is',
      results: [{ option: Buffer.from([1]), voters: 7, chosen: true, correct: true }, { option: Buffer.from([0]), voters: 5 }],
    }));
    expect(read).toEqual({ kind: 'poll', downloadable: false, poll: {
      question: 'Which day?',
      answers: [{ text: 'Mon', voters: 5, chosen: false, correct: false, option: '00' }, { text: 'Tue', voters: 7, chosen: true, correct: true, option: '01' },
        { text: 'Wed', voters: 0, chosen: false, correct: false, option: '02' }],
      quiz: true, multiple: false, publicVoters: false, closed: true, closeDate: null, openAnswers: false, hiddenUntilClose: false, revoteDisabled: false,
      voters: 12, results: true, ownVoteKnown: true, solution: 'Tuesday it is', attachments: [],
    } });
  });

  it('knows no votes per answer before Telegram returns them, and names what is attached', () => {
    const read = normalizeMedia({ ...poll({ multipleChoice: true, publicVoters: true, openAnswers: true, revotingDisabled: true, hideResultsUntilClose: true, closeDate: 1_790_086_400,
      answers: [{ text: { text: 'Mon' }, option: Buffer.from([0]) }, { text: { text: 'Tue' }, option: Buffer.from([1]), media: { className: 'MessageMediaGeo' } }] },
    { totalVoters: 3, solutionMedia: { className: 'MessageMediaDocument' } }), attachedMedia: { className: 'MessageMediaPhoto' } })!.poll!;
    expect(read.answers).toEqual([{ text: 'Mon', voters: null, chosen: false, correct: false, option: '00' }, { text: 'Tue', voters: null, chosen: false, correct: false, option: '01' }]);
    expect(read).toMatchObject({ multiple: true, publicVoters: true, openAnswers: true, revoteDisabled: true, hiddenUntilClose: true, closeDate: 1_790_086_400, voters: 3, results: false, solution: null });
    expect(read.attachments).toEqual(['a photo on the poll', 'a file on its explanation', 'a location on answer 2']);
    // A closed poll closes no more.
    expect(normalizeMedia(poll({ closed: true, closeDate: 1_790_086_400 }))!.poll!.closeDate).toBeNull();
    // A poll Telegram sent without its parts reads as an empty one, not as an error.
    expect(normalizeMedia({ className: 'MessageMediaPoll' })).toMatchObject({ kind: 'poll', poll: { question: '', answers: [], voters: null, results: false } });
  });

  it('keeps an entry without a number apart from a count of zero, and says when the own vote is not known', () => {
    // A poll that hides its results: Telegram names this account's choice and the number of voters, not the votes of each answer.
    // Absent fields arrive as null from the wire.
    const hidden = normalizeMedia(poll({ hideResultsUntilClose: true }, { totalVoters: 4, results: [{ option: Buffer.from([1]), voters: null, chosen: true }] }))!.poll!;
    expect(hidden.results).toBe(false);
    expect(hidden.answers.map(answer => [answer.voters, answer.chosen])).toEqual([[null, false], [null, true], [null, false]]);
    const min = normalizeMedia(poll({}, { min: true, totalVoters: 2, results: [{ option: Buffer.from([0]), voters: 2 }] }))!.poll!;
    expect(min).toMatchObject({ results: true, ownVoteKnown: false });
  });

  it('reads locations, venues and live locations, and a point Telegram did not send', () => {
    const geo = { className: 'GeoPoint', lat: 52.52, long: 13.405, accuracyRadius: 20 };
    expect(normalizeMedia({ className: 'MessageMediaGeo', geo })).toEqual({ kind: 'geo', downloadable: false, place: { lat: 52.52, long: 13.405, accuracy: 20 } });
    expect(normalizeMedia({ className: 'MessageMediaVenue', geo, title: 'Office', address: '1 Main Street' })!.place).toEqual({ lat: 52.52, long: 13.405, accuracy: 20, title: 'Office', address: '1 Main Street' });
    // A live location counts its period from when the message was sent.
    expect(normalizeMedia({ className: 'MessageMediaGeoLive', geo, period: 900 }, undefined, 1_790_000_000)!.place!.live).toEqual({ period: 900, until: 1_790_000_900 });
    expect(normalizeMedia({ className: 'MessageMediaGeoLive', geo, period: 0x7fffffff }, undefined, 1_790_000_000)!.place!.live).toEqual({ period: 0x7fffffff, until: null });
    expect(normalizeMedia({ className: 'MessageMediaGeoLive', geo, period: 900 })!.place!.live).toEqual({ period: 900, until: null });
    expect(normalizeMedia({ className: 'MessageMediaGeo', geo: { className: 'GeoPointEmpty' } })!.place).toEqual({ lat: null, long: null, accuracy: null });
  });

  it('reads a contact with the Telegram user it is, if any, and a dice with its value', () => {
    expect(normalizeMedia({ className: 'MessageMediaContact', phoneNumber: '15550100', firstName: 'Ann', lastName: 'Lee', vcard: '', userId: 42n })).toEqual({
      kind: 'contact', downloadable: false, contact: { firstName: 'Ann', lastName: 'Lee', phone: '15550100', vcard: '', userKey: '42' },
    });
    // A contact who is not on Telegram has user ID 0.
    expect(normalizeMedia({ className: 'MessageMediaContact', phoneNumber: '1', firstName: 'A', lastName: '', vcard: '', userId: 0n })!.contact!.userKey).toBeNull();
    expect(normalizeMedia({ className: 'MessageMediaDice', emoticon: '🎯', value: 6 })).toEqual({ kind: 'dice', downloadable: false, dice: { emoticon: '🎯', value: 6 } });
  });

  it('extractHiddenLinks returns only hidden destinations with labels and no duplicates', () => {
    const entities = [
      { className: 'MessageEntityUrl', offset: 2, length: 12 },
      { className: 'MessageEntityTextUrl', offset: 17, length: 3, url: 'https://x.io' },
      { className: 'MessageEntityTextUrl', offset: 21, length: 5, url: 'https://x.io' },
      { className: 'MessageEntityTextUrl', url: 'https://y.io' },
    ];
    expect(extractHiddenLinks('a https://x.io b one there', entities)).toEqual([
      { text: 'one', url: 'https://x.io' },
      { text: '', url: 'https://y.io' },
    ]);
    expect(extractHiddenLinks('text', undefined)).toEqual([]);
  });
});
