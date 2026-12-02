/**
 * When a message was last edited, as its chat shows it, or null. Telegram also edits messages itself, for example a
 * channel post a few seconds after it is published, when it opens the comments of the linked discussion group.
 * It marks such an edit hidden, and its clients show the message as not edited. A hidden edit is not counted by
 * itself: callers still compare everything the message shows.
 */
export function shownEditDate(message: { editDate?: number | null; editHide?: boolean | null }): number | null {
  return message.editHide === true || typeof message.editDate !== 'number' ? null : message.editDate;
}
