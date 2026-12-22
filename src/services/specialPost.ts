import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { sha256Hex } from '../core/crypto.js';
import { peerKeyOfPeer, toInputPeer } from '../core/entities.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Tg } from '../core/tg.js';
import type { EntityRecord } from '../storage/port.js';
import type { WriteStore } from '../writegate/store.js';
import { prepareContent } from './contentEdit.js';
import { differences, entityFingerprints, isCaption, postEditState, semanticFields, unsupported, type PostEditState, type PostTarget, type PublishedPost } from './linkEdit.js';
import { coverageEntities, describeEntity, type Span } from './postEntities.js';
import { GEO_TOLERANCE_METERS, metersBetween } from './geo.js';
import { liveFor, repeatSeconds, SCHEDULE_HORIZON_SECONDS, scheduleMoment, utc } from './sendPayload.js';
import { closeMedia, invalid, keyboardRows, LIVE_FOREVER, liveMedia, liveOn, liveState, liveUntil, markupFor, pollOn, specialFields, specialRefusal, stale,
  type ButtonRows, type LiveTarget, type Options, type SpecialFields, type SpecialOp, richEditRefusal } from './specialPayload.js';
import { isBroadcast, lockScope, type WriteService } from './write.js';

// Telegram may send immediately inside 10 seconds. Leave time for the account deadline and transport.
const minimumLeadSeconds = 60;
type Evidence = 'unknown' | 'acknowledged' | 'not_modified' | 'already_matched';
type Patch = { value:string; spans:Span[] };
type Schedule = { date:number; repeat:number | null };
export type SpecialPlan = PostTarget & {
  version:1; actor:string; revision:string; expected:SpecialFields;
} & (
  { op:'edit_scheduled'; schedule:Schedule; patch?:Patch } |
  { op:'edit_keyboard'; rows:ButtonRows } |
  { op:'close_poll' } |
  { op:'live_location'; live:LiveTarget }
);
/** How far ahead a time written as "schedule" must be at preparation: the owner reads the preview and agrees before Telegram's lead runs out. */
const CONSENT_LEAD_SECONDS=5*60;
interface Request { op:SpecialOp; options:Options; replacement?:string; entities_json?:string }
interface Dependencies {
  write:WriteService; tg:Tg; store:WriteStore; now:()=>number;
  chat(user:string,target:Omit<PostTarget,'postId'>):EntityRecord;
  /** A queue entry is about to be moved or made to repeat: a record of the request that scheduled it is kept until `until`. */
  /** A queue entry was moved or made to repeat: `telegramUserId` is whose queue it is, null for a queue every admin shares. */
  queueEntryMoves(telegramUserId:string|null,chatKey:string,entry:number,until:number):void;
  /** Telegram moved the entry to `due`, or made it repeat (null); not `certain` when the outcome of the edit is unknown. */
  queueEntryMoved(telegramUserId:string|null,chatKey:string,entry:number,due:number|null,certain:boolean):void;
}

function snapshot(state:PostEditState, editedContent = false, fields = state.fields) {
  const source = editedContent ? {...fields,entities:entityFingerprints(coverageEntities(state.post.entities ?? []))} : fields;
  return specialFields(state.post,source);
}

function revision(state:PostEditState) {
  return sha256Hex(JSON.stringify([state.revision,state.post.date,snapshot(state)]));
}

function ordinary(post:PublishedPost, keyboardChange = false, scheduled = false) {
  if (post.richMessage) invalid(richEditRefusal(scheduled));
  if (post.factcheck || post.groupedId || post.replyTo?.replyMedia || post.suggestedPost ||
      post.viaBotId || post.ttlPeriod) invalid('This post contains fields outside the supported edit matrix.');
  if (!keyboardChange && post.replyMarkup) invalid(specialRefusal(post)!);
}

function botAuthored(post: PublishedPost, actor: string) {
  // Broadcast posts can omit from_id. Telegram's account-relative outgoing flag
  // still identifies the sender. An explicit different sender blocks editing.
  const sender = post.fromId;
  return post.out === true && (sender == null || (sender.className === 'PeerUser' && String(sender.userId) === actor));
}

type Live = ReturnType<typeof liveState>;

/** A live location as the preview shows it: the place, its accuracy, heading and alert radius, and until when it is live. */
function liveShown(date:number, live:Pick<Live,'lat'|'lon'|'accuracy'|'heading'|'proximity'|'period'>, stopped=false) {
  return {place:live.lat===null||live.lon===null?null:`${live.lat.toFixed(6)},${live.lon.toFixed(6)}`,accuracy_m:live.accuracy,
    heading_degrees:live.heading,proximity_alert_m:live.proximity||null,
    live_until:stopped?'stopped now: it stays on the map where it is':live.period>=LIVE_FOREVER?'until stopped':`${utc(date+live.period)} UTC`};
}

/** The live location after the change. Unnamed settings keep their values; a new place without "accuracy" has none, as Telegram does. */
function liveTarget(media:Api.MessageMediaGeoLive, post:PublishedPost, o:Options, now:number): LiveTarget {
  if ((o.lat===undefined)!==(o.lon===undefined)) invalid('A new place needs both "lat" and "lon".');
  const moving=o.lat!==undefined;
  const changes=moving||o.accuracy!==undefined||o.heading!==undefined||o.proximity_radius!==undefined||o.live_for!==undefined;
  if (o.stop && changes) invalid('"stop" ends the live location where it stands: it takes no new place, heading, radius or time.');
  if (!o.stop && !changes) invalid('live_location takes "stop":true, or what changes: "lat" and "lon", "accuracy", "heading", "proximity_radius" (0 turns alerts off) or "live_for".');
  const was=liveState(media);
  // A stop sends no heading or radius: those it has stay as they are.
  if (o.stop) return {stop:true,lat:was.lat!,lon:was.lon!,accuracy:was.accuracy,heading:was.heading,proximity:was.proximity,period:null};
  let period=media.period;
  if (o.live_for!==undefined) {
    const delay=liveFor(o.live_for,'live_for');
    if (delay==='forever') period=LIVE_FOREVER;
    else {
      if (delay<60) invalid('live_for is at least "1m" from now, or "forever".');
      period=now+delay-post.date;
      if (period>=LIVE_FOREVER) invalid('live_for reaches beyond what Telegram counts. Use "forever" for a live location without an end.');
    }
  }
  const target={stop:false,lat:o.lat??was.lat!,lon:o.lon??was.lon!,accuracy:o.accuracy??(moving?null:was.accuracy),
    heading:o.heading??was.heading,proximity:o.proximity_radius??was.proximity,period};
  if (!liveDifferences(target,was,null,post).length) invalid('The live location is like that already: nothing would change.');
  return target;
}

/**
 * What differs between the approved live location and the message. Telegram keeps a point on a grid of its own, so a point within
 * 5 meters is the approved one. A stopped live location ends at the moment of the change: Telegram sets its period to the time
 * since the message was sent, which is the time of its last edit.
 */
function liveDifferences(target:LiveTarget, got:Live, media:Api.MessageMediaGeoLive|null, post:PublishedPost): string[] {
  const diff:string[]=[];
  if (got.lat===null || got.lon===null || metersBetween({lat:got.lat,lon:got.lon},{lat:target.lat,lon:target.lon})>GEO_TOLERANCE_METERS) diff.push('place');
  if (target.stop) {
    const end=post.editDate ?? post.date;
    if (!media || got.period>=LIVE_FOREVER || post.date+got.period>end) diff.push('stopped');
    return diff;
  }
  if (got.accuracy!==target.accuracy) diff.push('accuracy');
  if (got.heading!==target.heading) diff.push('heading');
  // Telegram reads a radius of 0 as no alerts and returns none.
  if ((got.proximity||null)!==(target.proximity||null)) diff.push('proximity_radius');
  if (target.period!==null && got.period!==target.period) diff.push('live_for');
  return diff;
}

/** The live location of the message as it reads now, against the approved one. */
function liveCheck(plan:{live:LiveTarget}, post:PublishedPost): string[] {
  const media=post.media?.className==='MessageMediaGeoLive' ? post.media : null;
  if (!media) return ['media'];
  return liveDifferences(plan.live,liveState(media),media,post);
}

function scheduledContentDenial(state:PostEditState) {
  if (!isCaption(state.post) && state.card.kind!=='off') return 'Scheduled text edits with link cards are unsupported.';
  if ((state.post.entities??[]).some(e=>e.className==='MessageEntityMentionName')) return 'Scheduled edits cannot safely preserve account-bound mentions.';
  return unsupported(state.post,true,state.card,state.fields.attachment,true);
}

export class SpecialPostService {
  constructor(private readonly deps:Dependencies) {}

  /** The chat of a queue: a channel, a group or a private chat. Every check of the current grants and scope runs again. */
  private chat(user:string,target:Omit<PostTarget,'postId'>) {
    return this.deps.chat(user,target);
  }

  private lead(date:number, now = Math.floor(this.deps.now()/1000)) {
    if (!Number.isSafeInteger(date) || date >= 2147483646 || date - now < minimumLeadSeconds) {
      stale('The queue time is too near, elapsed or unsupported. Both dates need at least 60 seconds of lead time.');
    }
  }

  private async queue(user:string,target:Omit<PostTarget,'postId'>,actor:string,id?:number) {
    const peer=toInputPeer(this.chat(user,target));
    const result=id === undefined
      ? await this.deps.tg.invoke(target.accountId,new Api.messages.GetScheduledHistory({peer,hash:bigInt.zero}),{expectedTelegramUserId:actor})
      : await this.deps.tg.invoke(target.accountId,new Api.messages.GetScheduledMessages({peer,id:[id]}),{expectedTelegramUserId:actor});
    this.chat(user,target);
    if (!('messages' in result)) throw new GatewayError('UNAVAILABLE','Telegram did not return the scheduling queue.');
    return result.messages.filter((m):m is Api.Message=>m.className==='Message' && peerKeyOfPeer(m.peerId)===target.chatKey &&
      (id===undefined || m.id===id) && !m.fromScheduled);
  }

  async list(user:string,target:Omit<PostTarget,'postId'>) {
    this.chat(user,target);
    const actor=(await this.deps.tg.whoami(target.accountId)).tgUserId;
    const posts=await this.queue(user,target,actor);
    // Telegram keeps at most 100 entries per chat: every one is listed, with a shorter preview in a long queue.
    const length=posts.length>20 ? 40 : 100;
    return {total:posts.length,items:posts.map(p=>({id:p.id,schedule_date:p.date,preview:p.message.slice(0,length)}))};
  }

  private async state(user:string,target:PostTarget,scheduled:boolean,actor?:string) {
    if (!scheduled) return this.deps.write.readPostEditState(user,target,actor);
    this.chat(user,target);
    const identity=actor ?? (await this.deps.tg.whoami(target.accountId)).tgUserId;
    const queue=await this.queue(user,target,identity,target.postId);
    if (queue.length !== 1) throw new GatewayError('MESSAGE_NOT_FOUND','The scheduled item is missing from this account and channel queue.');
    return postEditState(target,queue[0],identity);
  }

  private async self(state:PostEditState) {
    return this.deps.write.postEditAccount(state.target.accountId,state.telegramUserId);
  }

  private async rights(user:string,state:PostEditState,writes:boolean,op:SpecialOp) {
    const {post}=state;
    if (op==='edit_scheduled' && (post as PublishedPost & {videoProcessingPending?:boolean}).videoProcessingPending) {
      invalid('This queue entry is processing video and has no confirmed publication time.');
    }
    const denial=await this.deps.write.postEditCapability(user,state,writes,'special');
    if (denial) throw new GatewayError(denial.code,denial.reason);
    ordinary(post,op==='edit_keyboard',op==='edit_scheduled');
    if (op==='edit_keyboard') {
      this.ordinaryMedia(state);
      const me=await this.self(state);
      if (!me.bot || !botAuthored(post, state.telegramUserId)) {
        throw new GatewayError('WRITE_FORBIDDEN','Only the bot that authored the post can set or clear this keyboard.');
      }
      if (keyboardRows(post.replyMarkup) === undefined) invalid('Only plain URL keyboards can be changed. This keyboard has other button types or styles.');
    } else if (op==='close_poll') {
      const poll=pollOn(post);
      if (!poll.creator && !post.out) throw new GatewayError('WRITE_FORBIDDEN','Close a poll or quiz that this account created.');
    } else if (op==='live_location') {
      const media=liveOn(post);
      if (!post.out) throw new GatewayError('WRITE_FORBIDDEN','Only the account that shares a live location moves or stops it, and this one was shared by someone else.');
      if (post.fwdFrom) throw new GatewayError('WRITE_FORBIDDEN','This live location was forwarded: Telegram moves or stops it only in the message where it was shared.');
      const until=liveUntil(post,media);
      if (until!==null && until<=Math.floor(this.deps.now()/1000)) {
        throw new GatewayError('WRITE_FORBIDDEN',`This live location ended at ${utc(until)} UTC: Telegram no longer lets it be moved or stopped.`);
      }
    } else this.ordinaryMedia(state);
    this.deps.write.requirePostWriteAccess(user,state.target);
  }

  private ordinaryMedia(state:PostEditState) {
    const post=state.post;
    const refusal=specialRefusal({...post,replyMarkup:undefined} as PublishedPost);
    if (refusal) invalid(refusal);
    if (state.card.kind==='unavailable' && !state.fields.attachment) invalid('This media cannot be safely verified after a special post edit.');
  }

  async inspect(user:string,target:PostTarget,writes:boolean,scheduled:boolean) {
    const state=await this.state(user,target,scheduled);
    const {post}=state;
    const op:SpecialOp=scheduled?'edit_scheduled':post.media?.className==='MessageMediaPoll'?'close_poll'
      :post.media?.className==='MessageMediaGeoLive'?'live_location':'edit_keyboard';
    let denied;
    try {
      await this.rights(user,state,writes,op);
      if (scheduled) this.lead(post.date);
    } catch(err) {
      if (!isGatewayError(err)) throw err;
      denied={code:err.code,reason:err.message};
    }
    const contentDenial=scheduled ? scheduledContentDenial(state) : undefined;
    const media=post.media?.className ?? 'MessageMediaEmpty';
    const poll=post.media?.className==='MessageMediaPoll'?post.media.poll:undefined;
    return {available:!denied,...denied,op,media,
      ...(scheduled?{schedule_date:post.date,schedule_repeat_period:post.scheduleRepeatPeriod??null,
        value:post.message, content_available:!denied&&!contentDenial,
        ...(contentDenial?{content_reason:contentDenial}:{entities:(post.entities??[]).map(describeEntity)})}:{}),
      ...(post.replyMarkup?{keyboard:keyboardRows(post.replyMarkup)??{kind:post.replyMarkup.className}}:{}),
      ...(poll?{poll:{id:String(poll.id),question:poll.question.text,closed:!!poll.closed,quiz:!!poll.quiz}}:{}),
      ...(post.media?.className==='MessageMediaGeoLive'?{live_location:liveShown(post.date,liveState(post.media))}:{})};
  }

  async prepare(user:string,target:PostTarget,writes:boolean,request:Request) {
    const {op,replacement,entities_json}=request;
    const options=this.timing(op,request.options);
    const scheduled=op==='edit_scheduled';
    const state=await this.state(user,target,scheduled);
    await this.rights(user,state,writes,op);
    const common={...target,version:1 as const,actor:state.telegramUserId,revision:revision(state),expected:snapshot(state)};
    const {post}=state;
    let checked: { plan:SpecialPlan; before:unknown; after:unknown };
    if (op==='close_poll') {
      if (Object.keys(options).length || replacement!==undefined || entities_json!==undefined) invalid('close_poll only takes a published post target.');
      const poll=pollOn(post);
      const definition={id:String(poll.id),question:poll.question.text,quiz:!!poll.quiz};
      checked={plan:{...common,op,expected:{...common.expected,poll_closed:true}},
        before:{...definition,closed:!!poll.closed},after:{...definition,closed:true}};
    } else if (op==='live_location') {
      if (options.rows!==undefined || options.schedule_date!==undefined || options.schedule_repeat_period!==undefined ||
          replacement!==undefined || entities_json!==undefined) invalid('live_location takes request_json {"stop":true}, or a new place and settings of the live location, as {"lat":52.52,"lon":13.405}.');
      const media=liveOn(post);
      const live=liveTarget(media,post,options,Math.floor(this.deps.now()/1000));
      checked={plan:{...common,op,live},before:liveShown(post.date,liveState(media)),after:liveShown(post.date,{...live,period:live.period??media.period},live.stop)};
    } else if (op==='edit_keyboard') {
      if (!options.rows || options.schedule_date!==undefined || options.schedule_repeat_period!==undefined ||
          replacement!==undefined || entities_json!==undefined) invalid('Use rows alone to set a URL keyboard. Use [] to clear it.');
      const expected=specialFields(new Api.Message({...post,replyMarkup:markupFor(options.rows)}),state.fields);
      checked={plan:{...common,op,rows:options.rows,expected},before:keyboardRows(post.replyMarkup),after:options.rows};
    } else {
      if (options.rows!==undefined || (replacement===undefined)!==(entities_json===undefined) ||
          (replacement===undefined && options.schedule_date===undefined && options.schedule_repeat_period===undefined)) {
        invalid('op=edit_scheduled takes request_json "schedule" or "repeat", as {"schedule":"2h","repeat":"1w"}, or the whole new text in "content", beside op.');
      }
      const original={date:post.date,repeat:post.scheduleRepeatPeriod??null};
      // The test channel showed it: an edit that leaves the repeat out, or sends 0, is acknowledged and the entry repeats on.
      if (original.repeat!==null && options.schedule_repeat_period===null) {
        invalid(`Entry ${post.id} repeats every ${original.repeat} seconds, and Telegram keeps the repeat of a queue entry through an edit. `
          + 'To send it once, cancel the series (tg_send op=cancel_scheduled with chat and {"entries":[id]}), then schedule the post again without "repeat".');
      }
      const schedule={date:options.schedule_date??original.date,repeat:options.schedule_repeat_period===undefined?original.repeat:options.schedule_repeat_period};
      this.lead(original.date);
      this.lead(schedule.date);
      if (options.schedule_date!==undefined && options.schedule_date-Math.floor(this.deps.now()/1000)>SCHEDULE_HORIZON_SECONDS) {
        invalid(`schedule_date is more than ${Math.round(SCHEDULE_HORIZON_SECONDS/86_400)} days ahead; Telegram schedules up to that far.`);
      }
      if (schedule.repeat!==null && !(await this.self(state)).premium) invalid('Telegram Premium is required for a repeating schedule.');
      let patch:Patch|undefined;
      let expected={...common.expected,repeat:schedule.repeat,
        author:semanticFields(new Api.Message({...post,date:schedule.date})).author};
      if (replacement!==undefined) {
        const denial=scheduledContentDenial(state);
        if (denial) invalid(denial);
        const limits=await this.deps.write.contentLimits(target.accountId,state.telegramUserId,isCaption(post));
        const content=prepareContent(state, replacement==='' && entities_json?.trim()==='[]' && isCaption(post)
          ? {op:'clear_caption'} : {op:'replace_content',replacement,entities_json},limits.length);
        if (content.status!=='preview') invalid('The replacement could not be prepared.');
        patch={value:content.plan.value,spans:content.plan.spans};
        if (patch.spans.some(e=>e.type==='mention_name')) invalid('Scheduled edits cannot add account-bound mentions.');
        await this.deps.write.checkOutgoingEntities(content.plan,patch.value,patch.spans,limits);
        expected={...expected,text:content.plan.expected.text,entities:content.plan.expected.entities};
      }
      // A request that leaves the time, the repeat, the text and its formatting as they are would change nothing.
      const sameText=!patch || (patch.value===(post.message??'') &&
        JSON.stringify(patch.spans.map(span=>JSON.stringify(span)).sort())===JSON.stringify((post.entities??[]).map(entity=>JSON.stringify(describeEntity(entity))).sort()));
      if (schedule.date===original.date && schedule.repeat===original.repeat && sameText) invalid('The scheduled post is as it is: its time, repeat, text and formatting stay, so nothing changes.');
      checked={plan:{...common,op,schedule,patch,expected},
        before:{schedule_date:original.date,schedule_repeat_period:original.repeat,...(patch?{value:post.message,entities:(post.entities??[]).map(describeEntity)}:{})},
        after:{schedule_date:schedule.date,schedule_repeat_period:schedule.repeat,...(patch?{value:patch.value,entities:patch.spans}:{})}};
    }
    this.deps.write.requirePostWriteAccess(user,target);
    return checked;
  }

  /**
   * The time and repeat written as tg_send writes them, as Unix seconds and a period in seconds, fixed now, at preparation: a delay
   * counts from now. Each is given one way only.
   */
  private timing(op:SpecialOp,options:Options):Options {
    const {schedule,repeat,...rest}=options;
    if (schedule===undefined && repeat===undefined) return options;
    if (op!=='edit_scheduled') invalid('"schedule" and "repeat" move an entry of the queue: op=edit_scheduled, with chat and the id of the queue.');
    const inner=typeof schedule==='object' ? schedule.repeat : undefined;
    if (inner!==undefined && repeat!==undefined) invalid('"repeat" is given twice, next to "schedule" and in it.');
    // A null repeat inside "schedule" is a value, as one beside it is, not an absent key.
    const period=inner!==undefined ? inner : repeat;
    if (schedule!==undefined && rest.schedule_date!==undefined) invalid('"schedule" and "schedule_date" both give the time: pass one.');
    if (period!==undefined && rest.schedule_repeat_period!==undefined) invalid('"repeat" and "schedule_repeat_period" both give the repeat: pass one.');
    const moment=typeof schedule==='object' ? {...(schedule.at!==undefined?{at:schedule.at}:{}),...(schedule.in!==undefined?{in:schedule.in}:{})} : schedule;
    let date:number|undefined;
    if (moment!==undefined) {
      const now=Math.floor(this.deps.now()/1000);
      date=scheduleMoment(moment,this.deps.now(),'schedule');
      // The approval waits for the owner: a time that close would pass the lead Telegram needs before anyone could agree.
      if (date-now<CONSENT_LEAD_SECONDS) invalid(`schedule is ${Math.max(0,date-now)} seconds from now: a queue entry moves to at least ${CONSENT_LEAD_SECONDS/60} minutes ahead, so that the owner can agree before it is due.`);
      if (date-now>SCHEDULE_HORIZON_SECONDS) invalid(`schedule is more than ${Math.round(SCHEDULE_HORIZON_SECONDS/86_400)} days ahead; Telegram schedules up to that far.`);
    }
    return {...rest,
      ...(date!==undefined?{schedule_date:date}:{}),
      ...(period!==undefined?{schedule_repeat_period:period===null?null:repeatSeconds(period,inner!==undefined?'schedule.repeat':'repeat')}:{})};
  }

  async execute(user:string,plan:SpecialPlan,approvalId:string) {
    if (plan.version!==1 || !plan.actor) stale('Prepare a fresh special post preview.');
    const scheduled=plan.op==='edit_scheduled';
    const scope=lockScope(plan.actor ?? plan.accountId,plan.chatKey);
    return this.deps.write.withPostLocks(scheduled?scope+'/scheduled':scope,[plan.postId],async()=>{
      let state=await this.state(user,plan,scheduled,plan.actor);
      await this.rights(user,state,true,plan.op);
      if (plan.op==='edit_scheduled') {
        if (plan.schedule.repeat!==null && !(await this.self(state)).premium) stale('This account no longer supports the approved repeat interval.');
        if (plan.patch) {
          const limits=await this.deps.write.contentLimits(plan.accountId,plan.actor,isCaption(state.post));
          if ([...plan.patch.value].length>limits.length) invalid('The replacement exceeds the current account limit.');
          await this.deps.write.checkOutgoingEntities({ ...plan,telegramUserId:plan.actor },plan.patch.value,plan.patch.spans,limits);
        }
      }
      let telegramTime: { server:number; elapsed:number } | undefined;
      if (scheduled) {
        const start=performance.now();
        const clock=await this.deps.tg.invoke(plan.accountId,new Api.updates.GetState(),{expectedTelegramUserId:plan.actor});
        if (!Number.isSafeInteger(clock.date) || clock.date<=0) throw new GatewayError('UNAVAILABLE','Cannot verify Telegram time for the queue edit.');
        telegramTime={server:clock.date,elapsed:start};
      }
      state=await this.state(user,plan,scheduled,plan.actor);
      // A preview read before Telegram opened the comments of the post matches the post as it was then.
      if (plan.revision!==revision(state) && !(state.unopened && plan.revision===revision({...state,...state.unopened}))) stale('The post or queue entry changed after preview.');
      if (plan.op === 'edit_keyboard' && !botAuthored(state.post, plan.actor)) stale('Telegram no longer identifies this post as outgoing from the approved bot.');
      const access=()=>{
        if (plan.op==='edit_scheduled' && telegramTime) {
          const now=Math.max(Math.floor(this.deps.now()/1000),telegramTime.server+Math.ceil((performance.now()-telegramTime.elapsed)/1000));
          this.lead(state.post.date,now);
          this.lead(plan.schedule.date,now);
        }
        return this.deps.write.requirePostWriteAccess(user,plan);
      };
      const peer=toInputPeer(access());
      const original=state.post;
      if (plan.op==='live_location' && !plan.live.stop && plan.live.period!==null && plan.live.period<LIVE_FOREVER && original.date+plan.live.period<=Math.floor(this.deps.now()/1000)) {
        stale(`The approved end of this live location, ${utc(original.date+plan.live.period)} UTC, has passed. Nothing was changed. Prepare the change again with a new live_for.`);
      }
      const change=plan.op==='edit_scheduled'
        ? {scheduleDate:plan.schedule.date,scheduleRepeatPeriod:plan.schedule.repeat??undefined,
          ...(plan.patch ? {message:plan.patch.value,entities:this.deps.write.contentEntities(user,{...plan,spans:plan.patch.spans},state),
            noWebpage:isCaption(original)?undefined:true,invertMedia:original.invertMedia||undefined}:{})}
        : plan.op==='edit_keyboard' ? {
          // For a bot's markup-only EditMessage, Telegram clears existing markup
          // when the field is absent. It rejects an empty ReplyInlineMarkup.
          replyMarkup:plan.rows.length ? markupFor(plan.rows) : undefined,
          invertMedia:original.invertMedia || undefined,
        } : plan.op==='live_location' ? {media:liveMedia(plan.live)} : {media:closeMedia(pollOn(original))};
      const actual=snapshot(state,plan.op==='edit_scheduled' && !!plan.patch);
      let evidence:Evidence='already_matched';
      // The bound live location is the one before the change: whether it still has to change is read from the approved target.
      const pending=plan.op==='live_location' ? liveCheck(plan,original).length>0 : differences(plan.expected,actual,true).length>0 ||
        plan.expected.markup_bytes!==actual.markup_bytes || plan.expected.poll_closed!==actual.poll_closed;
      if (pending) {
        this.deps.store.updateApproval(approvalId,{result:{rpc_evidence:'unknown'}});
        // Kept longer than needed when the edit fails, which costs nothing; nothing says when a repeating entry ends.
        const queueOf=plan.op==='edit_scheduled'&&!isBroadcast(this.chat(user,plan))?plan.actor:null;
        if (plan.op==='edit_scheduled') this.deps.queueEntryMoves(queueOf,plan.chatKey,plan.postId,plan.schedule.repeat!==null?2_147_483_647_000:plan.schedule.date*1000);
        try {
          await this.deps.tg.invoke(plan.accountId,new Api.messages.EditMessage({peer,id:plan.postId,...change}),
            {expectedTelegramUserId:plan.actor,beforeInvoke:access,write:true,singleAttempt:true});
          evidence='acknowledged';
        } catch(err) {
          if (isGatewayError(err) && err.telegramCode==='MESSAGE_NOT_MODIFIED') evidence='not_modified';
          else if (isGatewayError(err) && err.outcomeUnknown) evidence='unknown';
          else { this.deps.store.updateApproval(approvalId,{result:null});throw err; }
        }
        if (plan.op==='edit_scheduled') this.deps.queueEntryMoved(queueOf,plan.chatKey,plan.postId,plan.schedule.repeat!==null?null:plan.schedule.date*1000,evidence!=='unknown');
      }
      this.deps.store.updateApproval(approvalId,{result:{rpc_evidence:evidence}});
      const observed=await this.observe(user,plan,evidence);
      if(observed.data.outcome==='verified')this.deps.write.recordPostEdit(user,plan);
      return observed;
    });
  }

  async observe(user:string,plan:SpecialPlan,recorded:unknown) {
    const evidence=recorded==='already_matched'||recorded==='not_modified'||recorded==='acknowledged'?recorded:'unknown';
    const scheduled=plan.op==='edit_scheduled';
    const data={op:plan.op,chat:plan.chatKey,message_id:plan.postId,namespace:scheduled?'scheduled':'published',rpc_evidence:evidence};
    // "post" in a broadcast channel, "message" elsewhere; a chat that can no longer be read is named neutrally.
    let word='message';
    try { if (isBroadcast(this.chat(user,plan))) word='post'; } catch { /* the read-back below reports the error */ }
    try {
      if (plan.version!==1 || !plan.actor) stale('The approved format is unavailable.');
      const state=await this.state(user,plan,scheduled,plan.actor);
      const actual=snapshot(state,plan.op==='edit_scheduled' && !!plan.patch);
      const diff=differences(plan.expected,actual,true);
      if (plan.op==='edit_scheduled' && state.post.date!==plan.schedule.date) diff.push('schedule_date');
      if (plan.op==='live_location') diff.splice(0,diff.length,...diff.filter(key=>key!=='live'),...liveCheck(plan,state.post));
      const outcome=diff.length ? evidence==='unknown'?'outcome_unknown':'conflict' :
        evidence==='not_modified'||evidence==='already_matched'?'no-op':'verified';
      return {summary:'Observed '+data.namespace+' '+word+': '+outcome,data:{...data,outcome,differences:diff}};
    } catch(err) {
      return {summary:'Unable to verify the approved '+data.namespace+' '+word+'.',data:{...data,outcome:'outcome_unknown',
        read_error:isGatewayError(err)?err.code:'UNAVAILABLE',...(isGatewayError(err)&&err.retryAfter?{retry_after:err.retryAfter}:{})}};
    }
  }
}
