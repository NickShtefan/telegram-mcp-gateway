/**
 * When a message was last edited, as its chat shows it, or null. Telegram also edits messages itself, for example a
 * channel post a few seconds after it is published, when it opens the comments of the linked discussion group.
 * It marks such an edit hidden, and its clients show the message as not edited: nothing the message shows has
 * changed, so the gateway treats it as no edit at all.
 */
export function shownEditDate(message: { editDate?: number | null; editHide?: boolean | null }): number | null {
  return message.editHide === true || typeof message.editDate !== 'number' ? null : message.editDate;
}
