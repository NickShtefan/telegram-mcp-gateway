import bigInt from 'big-integer';
import { Api } from 'teleproto';

/** A decoded reply carries false for a flag that is not set and null for a field that is absent, never undefined. */
const flag = (value: boolean | undefined): boolean => value === true;
const absent = <T>(value: T | undefined): T => (value ?? null) as T;

/** Formatting Telegram keeps in a question and an answer of a poll (custom emoji only) and in a checklist, as the test channel showed. */
const POLL_KEEPS = ['MessageEntityCustomEmoji'];
const CHECKLIST_KEEPS = ['MessageEntityBold', 'MessageEntityItalic', 'MessageEntityUnderline', 'MessageEntityStrike', 'MessageEntitySpoiler', 'MessageEntityCustomEmoji', 'MessageEntityFormattedDate'];
const keeping = (text: Api.TextWithEntities, classes: string[]) => new Api.TextWithEntities({ text: text.text, entities: (text.entities ?? []).filter(entity => classes.includes(entity.className)) });

/** A place or a link attached to a poll as Telegram stores it; a file is left to the test that uploads it. */
function storedPlace(input: any): Api.TypeMessageMedia | undefined {
  if (!input) return undefined;
  if (input.className === 'InputMediaWebPage') return new Api.MessageMediaWebPage({ webpage: new Api.WebPage({ id: bigInt(77), url: input.url, displayUrl: input.url, hash: 0 }) });
  if (input.className === 'InputMediaGeoPoint' || input.className === 'InputMediaVenue') return storedSpecial(input, 0) ?? undefined;
  return undefined;
}

/**
 * What Telegram stores for the media of a poll, a checklist, a contact, a location or a dice, or null for media of
 * another kind. It builds its own objects: nothing of the request is passed through. `now` is Unix seconds.
 */
export function storedSpecial(media: any, now: number, rolled = 4): Api.TypeMessageMedia | null {
  if (media.className === 'InputMediaPoll') {
    const poll = media.poll as Api.Poll;
    const key: number[] = media.correctAnswers ?? [];
    return new Api.MessageMediaPoll({
      poll: new Api.Poll({ id: bigInt(7001), hash: bigInt(99), question: keeping(poll.question, POLL_KEEPS),
        // Telegram gives every answer its identifier.
        answers: poll.answers.map((answer, index) => new Api.PollAnswer({ text: keeping(answer.text, POLL_KEEPS), option: Buffer.from(String(index)),
          media: absent(storedPlace((answer as Api.InputPollAnswer).media)) })),
        publicVoters: flag(poll.publicVoters), multipleChoice: flag(poll.multipleChoice), quiz: flag(poll.quiz), openAnswers: flag(poll.openAnswers), revotingDisabled: flag(poll.revotingDisabled),
        shuffleAnswers: flag(poll.shuffleAnswers), hideResultsUntilClose: flag(poll.hideResultsUntilClose), subscribersOnly: flag(poll.subscribersOnly), countriesIso2: absent(poll.countriesIso2),
        // Telegram answers a timer with both its length and its end, whichever of the two was sent.
        closePeriod: absent(poll.closePeriod ?? (poll.closeDate ? poll.closeDate - now : undefined)), closeDate: absent(poll.closeDate ?? (poll.closePeriod ? now + poll.closePeriod : undefined)),
        creator: true, closed: false }),
      // The author of a quiz sees its key and explanation.
      attachedMedia: absent(storedPlace(media.attachedMedia)),
      results: new Api.PollResults({ solution: absent(media.solution), solutionEntities: absent(media.solutionEntities), solutionMedia: absent(storedPlace(media.solutionMedia)),
        results: absent(poll.quiz ? poll.answers.map((_answer, index) => new Api.PollAnswerVoters({ option: Buffer.from(String(index)), correct: flag(key.includes(index)), voters: 0 })) : undefined) }),
    });
  }
  if (media.className === 'InputMediaTodo') {
    const todo = media.todo as Api.TodoList;
    // Telegram keeps the IDs the sender chose and the texts as they were sent, with the styles a checklist keeps.
    return new Api.MessageMediaToDo({ todo: new Api.TodoList({ title: keeping(todo.title, CHECKLIST_KEEPS),
      list: todo.list.map(item => new Api.TodoItem({ id: item.id, title: keeping(item.title, CHECKLIST_KEEPS) })),
      othersCanAppend: flag(todo.othersCanAppend), othersCanComplete: flag(todo.othersCanComplete) }), completions: absent(undefined) });
  }
  if (media.className === 'InputMediaContact') {
    // Telegram keeps the digits of a phone number.
    return new Api.MessageMediaContact({ phoneNumber: String(media.phoneNumber).replace(/\D/g, ''), firstName: media.firstName, lastName: media.lastName, vcard: media.vcard, userId: bigInt(0) });
  }
  // Telegram keeps a point on a grid of its own: the test channel returned points up to 1.6 meters from where they were sent.
  const point = (geo: Api.InputGeoPoint) => new Api.GeoPoint({ lat: geo.lat + 0.000003, long: geo.long - 0.00002, accessHash: bigInt(1), accuracyRadius: absent(geo.accuracyRadius) });
  if (media.className === 'InputMediaGeoPoint') return new Api.MessageMediaGeo({ geo: point(media.geoPoint) });
  if (media.className === 'InputMediaVenue') return new Api.MessageMediaVenue({ geo: point(media.geoPoint), title: media.title, address: media.address, provider: '', venueId: '', venueType: '' });
  if (media.className === 'InputMediaGeoLive') {
    return new Api.MessageMediaGeoLive({ geo: point(media.geoPoint), period: media.period, heading: absent(media.heading), proximityNotificationRadius: absent(media.proximityNotificationRadius) });
  }
  if (media.className === 'InputMediaDice') return new Api.MessageMediaDice({ emoticon: media.emoticon, value: rolled });
  return null;
}
