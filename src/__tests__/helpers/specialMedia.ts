import bigInt from 'big-integer';
import { Api } from 'teleproto';

/** A decoded reply carries false for a flag that is not set and null for a field that is absent, never undefined. */
const flag = (value: boolean | undefined): boolean => value === true;
const absent = <T>(value: T | undefined): T => (value ?? null) as T;

/**
 * What Telegram stores for the media of a poll, a checklist, a contact, a location or a dice, or null for media of
 * another kind. It builds its own objects: nothing of the request is passed through. `now` is Unix seconds.
 */
export function storedSpecial(media: any, now: number, rolled = 4): Api.TypeMessageMedia | null {
  if (media.className === 'InputMediaPoll') {
    const poll = media.poll as Api.Poll;
    const key: number[] = media.correctAnswers ?? [];
    return new Api.MessageMediaPoll({
      poll: new Api.Poll({ id: bigInt(7001), hash: bigInt(99), question: new Api.TextWithEntities({ text: poll.question.text, entities: [] }),
        // Telegram gives every answer its identifier.
        answers: poll.answers.map((answer, index) => new Api.PollAnswer({ text: new Api.TextWithEntities({ text: answer.text.text, entities: [] }), option: Buffer.from(String(index)) })),
        publicVoters: flag(poll.publicVoters), multipleChoice: flag(poll.multipleChoice), quiz: flag(poll.quiz), openAnswers: flag(poll.openAnswers), revotingDisabled: flag(poll.revotingDisabled),
        shuffleAnswers: flag(poll.shuffleAnswers), hideResultsUntilClose: flag(poll.hideResultsUntilClose), subscribersOnly: flag(poll.subscribersOnly), countriesIso2: absent(poll.countriesIso2),
        // Telegram answers a timer with both its length and its end, whichever of the two was sent.
        closePeriod: absent(poll.closePeriod ?? (poll.closeDate ? poll.closeDate - now : undefined)), closeDate: absent(poll.closeDate ?? (poll.closePeriod ? now + poll.closePeriod : undefined)),
        creator: true, closed: false }),
      // The author of a quiz sees its key and explanation.
      results: new Api.PollResults({ solution: absent(media.solution), solutionEntities: absent(media.solutionEntities),
        results: absent(poll.quiz ? poll.answers.map((_answer, index) => new Api.PollAnswerVoters({ option: Buffer.from(String(index)), correct: flag(key.includes(index)), voters: 0 })) : undefined) }),
    });
  }
  if (media.className === 'InputMediaTodo') {
    const todo = media.todo as Api.TodoList;
    // Telegram keeps the IDs the sender chose and the texts as they were sent.
    return new Api.MessageMediaToDo({ todo: new Api.TodoList({ title: new Api.TextWithEntities({ text: todo.title.text, entities: [] }),
      list: todo.list.map(item => new Api.TodoItem({ id: item.id, title: new Api.TextWithEntities({ text: item.title.text, entities: [] }) })),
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
