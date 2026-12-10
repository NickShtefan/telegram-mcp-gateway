/**
 * The settings of a post edit as tg_edit_post takes them in request_json, and the reference op=capabilities returns. A call of the
 * older form passes the same settings as arguments of their own, which the tool still takes but no longer advertises.
 */
import { z } from 'zod';
import { GatewayError } from '../../core/errors.js';
import { styles } from '../../services/postEntities.js';
import { cardPositions, cardSizes } from '../../services/webPreview.js';
import { specialOps } from '../../services/specialPayload.js';

const SPECIAL_OPS: ReadonlySet<string> = new Set(specialOps);

/** Every setting of every edit operation. Which belong to which operation is checked where the operation is prepared. */
export const EDIT_SETTINGS = {
  old_url: z.string().optional(),
  new_url: z.string().optional(),
  selector: z.string().optional(),
  find: z.string().optional(),
  occurrence: z.number().int().positive().max(2_147_483_647).optional(),
  replacement: z.string().optional(),
  style: z.enum(styles).optional(),
  entities_json: z.string().optional(),
  all: z.boolean().optional(),
  preview_mode: z.enum(['preserve', 'enable', 'disable', 'automatic']).optional(),
  preview_url: z.string().optional(),
  preview_size: z.enum(cardSizes).optional(),
  preview_position: z.enum(cardPositions).optional(),
  media_source: z.string().min(1).optional(),
  media_options_json: z.string().optional(),
  special_options_json: z.string().optional(),
};

export type EditSettings = { [K in keyof typeof EDIT_SETTINGS]?: z.infer<(typeof EDIT_SETTINGS)[K]> };

/** Settings whose value is JSON: in request_json they hold the value itself, or the same written as a string, under either name. */
const JSON_SETTINGS: Record<string, keyof EditSettings> = {
  entities: 'entities_json',
  entities_json: 'entities_json',
  media_options: 'media_options_json',
  media_options_json: 'media_options_json',
  special_options: 'special_options_json',
  special_options_json: 'special_options_json',
};

/**
 * Options written at the top of request_json, as tg_send writes its options: the op each belongs to, and the setting that gathers
 * them, under the name it has there.
 */
interface FlatKey { op: string; into: 'special_options_json' | 'media_options_json'; name: string }
const special = (op: string, ...keys: string[]) => keys.map(key => [key, { op, into: 'special_options_json', name: key }] as const);
const media = (...keys: string[]) => keys.map(key => [key, { op: 'replace_media', into: 'media_options_json', name: key }] as const);
const FLAT_KEYS: Record<string, FlatKey> = Object.fromEntries([
  ...special('edit_scheduled', 'schedule', 'repeat', 'schedule_date', 'schedule_repeat_period'),
  ...special('edit_keyboard', 'rows'),
  ...special('live_location', 'lat', 'lon', 'stop', 'accuracy', 'heading', 'proximity_radius', 'live_for'),
  ...media('spoiler', 'cover', 'timestamp', 'upload_as', 'filename', 'width', 'height', 'duration'),
  // tg_send names the presentation of a file "as".
  ['as', { op: 'replace_media', into: 'media_options_json', name: 'upload_as' }],
]);

/** Other names of settings, as tg_send names the same thing. */
const ALIASES: Record<string, keyof EditSettings> = { media: 'media_source' };

/** Arguments of the tool itself, which a model may put into request_json. */
const OWN_ARGUMENTS = new Set(['op', 'link', 'chat', 'id', 'content']);

/**
 * What op=edit_scheduled changes. A scheduled post shares its numbers with the published posts of the channel, so a model editing
 * one is never pointed to an op that edits a published post: with the same chat and id it would change another post.
 */
export const SCHEDULED_SCOPE = 'op=edit_scheduled changes the text ("content" beside op), date and repeat of a scheduled post';

/**
 * Where the words a model wrote as the older "text" go with its op. The older plain text replaces the whole text and removes its
 * formatting, so it is never the way pointed to.
 */
export function newWordsGo(op: string | undefined): string {
  switch (op) {
    case 'edit_scheduled': return 'the whole new text of a scheduled post goes in "content", beside op, in Markdown';
    case 'add_format': case 'remove_format': return 'the words to format go in request_json "find", with "style"';
    case 'replace_visible_url': case 'replace_link_url': return 'addresses go in request_json "old_url" and "new_url"';
    case 'edit_keyboard': return 'button labels go in request_json "rows", as {"rows":[[{"text":"Read","url":"https://a.example"}]]}';
    case 'close_poll': return 'op=close_poll takes no text';
    case 'live_location': return 'op=live_location takes no text: the new place goes in request_json, as {"lat":52.52,"lon":13.405}, or {"stop":true} ends it';
    default: return 'new words go in request_json "replacement", with op=replace_range for a fragment or op=replace_content for the whole text';
  }
}

/** Where the older "link_preview" goes with an op. */
export function cardGoes(op: string | undefined): string {
  switch (op) {
    case 'edit_scheduled': return `the link card of a scheduled post is not changed here; ${SCHEDULED_SCOPE}`;
    case 'set_link_preview': return 'request_json "preview_mode" turns the card on ("enable") or off ("disable")';
    default: return 'op=set_link_preview with request_json "preview_mode" changes the link card';
  }
}

/** Keys of the older form without op, or arguments of their own, that a model may put into request_json, with where they go. */
function misplacedKey(key: string, op: string | undefined): string | undefined {
  if (key === 'text') return `"text" is not a key of request_json: ${newWordsGo(op)}.`;
  if (key === 'link_preview') return `"link_preview" is not a key of request_json: ${cardGoes(op)}.`;
  if (key === 'account') return '"account" is not a key of request_json: it is an argument of its own; without it the default account is used.';
  if (OWN_ARGUMENTS.has(key)) return `${JSON.stringify(key)} is an argument of tg_edit_post of its own, not a key of request_json.`;
  return undefined;
}

const invalid = (message: string): GatewayError => new GatewayError('INVALID_ARGUMENT', message);

/** The settings in request_json, checked as the arguments of the older form are. A setting given both ways is refused. */
export function editSettings(json: string, given: EditSettings, op: string | undefined): EditSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw invalid('request_json is not valid JSON: write one object as a string, such as "{\\"find\\":\\"teh\\",\\"replacement\\":\\"the\\"}".');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('request_json must be a JSON object, such as {"find":"teh","replacement":"the"}.');
  const settings: Record<string, unknown> = {};
  const flat: Partial<Record<FlatKey['into'], Record<string, unknown>>> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const shown = JSON.stringify(key.slice(0, 40));
    const misplaced = misplacedKey(key, op);
    if (misplaced !== undefined) throw invalid(misplaced);
    if (Object.hasOwn(FLAT_KEYS, key)) {
      const owner = FLAT_KEYS[key]!;
      if (op !== owner.op) {
        // A published post is never edited later: a time moves an entry of the queue, which has numbers of its own.
        throw invalid(owner.op === 'edit_scheduled' && op !== undefined && !SPECIAL_OPS.has(op)
          ? `request_json key ${shown} moves an entry of the schedule queue; a published post is not edited at a later time. An entry is moved by op=edit_scheduled with chat and its own queue ID from tg_get_message view=scheduled.`
          : `request_json key ${shown} is an option of op=${owner.op}${owner.op === 'edit_scheduled' ? ', with chat and the id of the queue' : ''}.`);
      }
      const into = (flat[owner.into] ??= {});
      if (Object.hasOwn(into, owner.name)) throw invalid(`request_json gives ${owner.name} twice.`);
      into[owner.name] = value;
      continue;
    }
    const name = JSON_SETTINGS[key] ?? ALIASES[key] ?? key;
    if (!Object.hasOwn(EDIT_SETTINGS, name)) {
      throw invalid(`request_json has no key ${shown}. It takes ${Object.keys(EDIT_SETTINGS).join(', ')}; op=capabilities shows which belong to each op.`);
    }
    if (Object.hasOwn(settings, name)) throw invalid(`request_json gives ${name} twice.`);
    if (given[name as keyof EditSettings] !== undefined) throw invalid(`${name} is given both as an argument and in request_json: pass it once, in request_json.`);
    settings[name] = Object.hasOwn(JSON_SETTINGS, key) && typeof value !== 'string' ? JSON.stringify(value) : value;
  }
  for (const [into, options] of Object.entries(flat) as Array<[FlatKey['into'], Record<string, unknown>]>) {
    // Written at the top, as tg_send writes them: they join the options written in the setting that gathers them, each given once.
    if (given[into] !== undefined) throw invalid(`${into} is given as an argument, and its options in request_json: pass them once, in request_json.`);
    let nested: unknown = {};
    if (settings[into] !== undefined) {
      try { nested = JSON.parse(String(settings[into])); } catch { throw invalid(`request_json key "${into}" is not valid JSON.`); }
      if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) throw invalid(`request_json key "${into}" is an object, such as ${into === 'media_options_json' ? '{"spoiler":true}' : '{"lat":52.52,"lon":13.405}'}.`);
    }
    const twice = Object.keys(options).find(key => Object.hasOwn(nested as object, key));
    if (twice !== undefined) throw invalid(`request_json gives ${twice} twice, at the top and in ${into}.`);
    settings[into] = JSON.stringify({ ...(nested as object), ...options });
  }
  const checked = z.object(EDIT_SETTINGS).safeParse(settings);
  if (!checked.success) throw invalid(checked.error.issues.slice(0, 3).map(issue => `request_json key "${issue.path.join('.')}": ${issue.message}.`).join(' '));
  return checked.data;
}

/** What op=capabilities returns: each operation with an example of its request_json. */
/** The edit reference of a gateway, with or without downloads by URL (owner setting TG_MCP_URL_FILES). */
export function editCapabilities(urlFiles: boolean): string {
  return urlFiles ? EDIT_CAPABILITIES : EDIT_CAPABILITIES.replace('replace_media {"media":"https://a.example/photo.jpg","spoiler":true}: the new photo, video or document: an https URL, an asset ID',
    'replace_media {"media":"as_1a2b3c4d5e6f","spoiler":true}: the new photo, video or document: an asset ID');
}

export const EDIT_CAPABILITIES = [
  'tg_edit_post changes in place a channel post or an own message (group, comment, topic, private chat): pass link (or chat and id), op, and request_json, a JSON object written as a string. It returns a preview; nothing changes until tg_confirm, called after the owner agrees. Formatting and links outside the change stay.',
  'A whole new text: "content" in Markdown, without op; unchanged words keep their formatting.',
  'To see a post as these edits do: tg_get_message with link and view=content (text, entities and the operations it allows), view=edit (hidden links), view=preview (link card), view=media or view=special (keyboard or poll); view=scheduled with chat lists the queue.',
  '',
  'op and its request_json:',
  '- replace_range {"find":"teh","replacement":"the"}: an exact fragment; "" deletes it.',
  '- add_format, remove_format {"find":"word","style":"bold"}: style is bold, italic, underline, strike, spoiler, code, pre or blockquote.',
  '- replace_content {"replacement":"All new text","entities_json":[{"type":"bold","offset":0,"length":3}]}: exact text and formatting, offsets in UTF-16 units as view=content shows; [] leaves none.',
  '- clear_caption {}: empties the caption of a photo or document.',
  '- replace_visible_url {"old_url":"https://a.example","new_url":"https://b.example"}: an address written in the text; "all":true replaces every match in one preview.',
  '- replace_link_url {"old_url":"https://a.example","new_url":"https://b.example"}: the address of a link hidden under words.',
  '- set_link_preview {"preview_mode":"enable","preview_url":"https://a.example","preview_size":"large","preview_position":"top"}: preview_mode is preserve, enable, disable or automatic; preview_size small, large or auto.',
  '- replace_media {"media":"https://a.example/photo.jpg","spoiler":true}: the new photo, video or document: an https URL, an asset ID from tg-mcp upload, a channel post link, or "upload:<file name>" from the inbox of the account. Also cover (a post link or "clear"), timestamp, and for a new file as (photo, video or document), width, height, duration and filename. Without media only those change.',
  '- edit_scheduled, with chat and the id of the queue {"schedule":"2h","repeat":"1w"}: schedule and repeat as tg_send takes them ("2h", "2030-01-15T09:00:00Z", {"at":...,"repeat":"daily"}; 5 minutes to 367 days ahead; a repeat stays until cancelled); "content" beside op is its whole new text.',
  '- edit_keyboard {"rows":[[{"text":"Read","url":"https://a.example"}]]}: link buttons, bot accounts only; {"rows":[]} removes them.',
  '- close_poll {}: ends the voting.',
  '- live_location {"lat":52.52,"lon":13.405}: moves an own live location while it is live; also accuracy, heading, proximity_radius (0 = off), live_for ("2h" or "forever"). {"stop":true} ends it.',
  'A fragment or address found more than once returns candidates and no preview: repeat with a "selector", or "occurrence" in the text (1 is the first).',
].join('\n');
