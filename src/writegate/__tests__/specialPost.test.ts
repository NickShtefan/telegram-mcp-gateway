import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import { classifyError, GatewayError } from '../../core/errors.js';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage } from '../../__tests__/helpers/fakeTg.js';
import { markupFor } from '../../services/specialPayload.js';

const chat='@fixture_channel', link='https://t.me/fixture_channel/42', initial=1_800_000_000;
const channel=rawChannel(500,{username:'fixture_channel'});
const pollText=(text:string)=>new Api.TextWithEntities({text,entities:[]});
function poll(closed=false,quiz=false) {
  return new Api.MessageMediaPoll({poll:new Api.Poll({id:bigInt(54),creator:true,closed,quiz,hash:bigInt(10),question:pollText('Which?'),
    answers:['A','B'].map((text,i)=>new Api.PollAnswer({text:pollText(text),option:Buffer.from([i])}))}),
    results:new Api.PollResults({totalVoters:3,solution:quiz?'Explanation':undefined,solutionEntities:quiz?[]:undefined})});
}
function decoded<R extends Api.messages.EditMessage>(request:R) {
  return new BinaryReader(request.getBytes()).tgReadObject() as R;
}
let gateway:TestGateway, client:TestClient, published:Record<string,unknown>, scheduled:Record<string,unknown>[];
let bot:boolean, premium:boolean, now:number;
const draft=(op:string,args={},target:Record<string,unknown>={link})=>client.call('tg_edit_post',{ response_format: 'structured', op,...target,...args});
const schedule=(args={})=>draft('edit_scheduled',args,{chat,id:42});
const confirm=(approval_id:unknown,action='approve')=>client.call('tg_confirm',{approval_id,action});
const options=(o:Record<string,unknown>)=>({special_options_json:JSON.stringify(o)});
const queueRead=(id?:number)=>client.call('tg_get_message',{ response_format: 'structured', chat,view:'scheduled',...(id!==undefined?{id}:{})});
function applied(req:Api.messages.EditMessage) {
  const send=decoded(req);
  if (send.scheduleDate) {
    const post=scheduled.find(p=>p.id===send.id)!;
    post.date=send.scheduleDate;
    // As the test channel showed: an entry keeps its repeat when the edit leaves it out or sends 0.
    if (send.scheduleRepeatPeriod) post.scheduleRepeatPeriod=send.scheduleRepeatPeriod;
    if (send.message!==null && send.message!==undefined) post.message=send.message;
    if (send.entities) post.entities=send.entities;
  } else if (send.replyMarkup) {
    published.replyMarkup=send.replyMarkup;
  } else if (send.media?.className==='InputMediaGeoLive') {
    // Telegram as the test channel showed it: a heading and an alert radius that are not sent are kept, an accuracy is cleared,
    // and a stopped live location ends at the time of the edit.
    const was=published.media as Api.MessageMediaGeoLive, media=send.media as Api.InputMediaGeoLive;
    const point=media.geoPoint as Api.InputGeoPoint;
    published.editDate=now;
    published.media=new Api.MessageMediaGeoLive({geo:new Api.GeoPoint({lat:point.lat+0.000003,long:point.long-0.00002,accessHash:bigInt(1),accuracyRadius:point.accuracyRadius}),
      heading:media.stopped?was.heading:media.heading??was.heading,
      proximityNotificationRadius:media.stopped?was.proximityNotificationRadius:media.proximityNotificationRadius===0?undefined:media.proximityNotificationRadius??was.proximityNotificationRadius,
      period:media.stopped?now-(published.date as number):media.period??was.period});
  } else if (send.media?.className==='InputMediaPoll') {
    const original=published.media as Api.MessageMediaPoll;
    published.media=new Api.MessageMediaPoll({...original,poll:new Api.Poll({...original.poll,closed:true,hash:bigInt(88)})});
  } else {
    published.replyMarkup=undefined;
  }
  return {};
}

beforeEach(async()=>{
  now=initial;bot=false;premium=true;
  gateway=makeTestGateway({now:()=>now*1000});client=await gateway.client('user_a',['core','write']);
  published=rawMessage(500,42,{post:true,message:'Published',out:true,fromId:new Api.PeerUser({userId:bigInt(1001)})});
  scheduled=[rawMessage(500,42,{post:true,out:true,date:initial+3600,message:'Queued text',
    entities:[new Api.MessageEntityBold({offset:0,length:6})]})];
  gateway.tg.on('contacts.ResolveUsername',()=>({peer:{channelId:500n},chats:[channel]}));
  gateway.tg.on('channels.GetMessages',()=>({messages:[published],chats:[channel]}));
  gateway.tg.on('messages.GetScheduledHistory',()=>({messages:scheduled,chats:[channel]}));
  gateway.tg.on('messages.GetScheduledMessages',()=>({messages:scheduled,chats:[channel]}));
  gateway.tg.on('channels.GetParticipant',()=>({participant:{className:'ChannelParticipantCreator'}}));
  gateway.tg.on('users.GetUsers',()=>[new Api.User({id:bigInt(1001),bot,premium})]);
  gateway.tg.on('help.GetConfig',()=>({messageLengthMax:4096,captionLengthMax:1024}));
  gateway.tg.on('updates.GetState',()=>({date:now}));
  gateway.tg.on('messages.EditMessage',applied);
});
afterEach(async()=>{await client.close();gateway.cleanup();});

describe('scheduled channel entries',()=>{
  it('takes the options as an object in request_json, under either name, as the older string takes them',async()=>{
    const flat=await schedule({replacement:'Edited text',entities_json:'[]',...options({schedule_date:initial+7200})});
    for (const key of ['special_options','special_options_json']) {
      const json=await schedule({request_json:JSON.stringify({replacement:'Edited text',entities_json:[],[key]:{schedule_date:initial+7200}})});
      expect(json.structured?.status,json.text).toBe('preview');
      const {approval_id:_json,...shown}=json.structured!;
      const {approval_id:_flat,...flatShown}=flat.structured!;
      expect(shown).toEqual(flatShown);
    }
    // The alias given beside the same setting as an argument of its own is refused, not merged.
    expect((await schedule({...options({schedule_date:initial+7200}),request_json:JSON.stringify({special_options:{schedule_date:initial+9000}})})).text)
      .toContain('special_options_json is given both as an argument and in request_json');
    expect((await schedule({request_json:JSON.stringify({special_options:null})})).isError).toBe(true);
  });

  it('takes the time and repeat as tg_send writes them, fixed at preparation, and each one way only',async()=>{
    const json=(o:Record<string,unknown>)=>schedule({request_json:JSON.stringify(o)});
    const plan=(reply:{structured?:Record<string,unknown>})=>gateway.services.writeGate.store.getApproval(String(reply.structured?.approval_id))!.payload as {schedule:{date:number;repeat:number|null}};
    for (const [o,date,repeat] of [
      [{schedule:'2h'},initial+7200,null],
      [{schedule:'2 hours'},initial+7200,null],
      [{schedule:{in:'90m'},repeat:'1w'},initial+5400,604800],
      [{schedule:{at:'2027-01-15T10:30:00Z',repeat:'weekly'}},Date.parse('2027-01-15T10:30:00Z')/1000,604800],
      [{schedule:'2027-01-15 10:30'},Date.parse('2027-01-15T10:30:00Z')/1000,null],
      [{special_options:{schedule:initial+7200}},initial+7200,null],
    ] as const) {
      const reply=await json(o);
      expect(reply.structured?.status,`${JSON.stringify(o)}: ${reply.text}`).toBe('preview');
      expect(plan(reply).schedule,JSON.stringify(o)).toEqual({date,repeat});
    }
    // The delay counts from the preparation: a later confirmation keeps the approved time.
    const later=await json({schedule:'2h'});
    now+=600;
    await confirm(later.structured?.approval_id);
    expect(decoded(gateway.tg.last('messages.EditMessage').request).scheduleDate).toBe(initial+7200);
    for (const [o,text] of [
      [{schedule:'2h',schedule_date:initial+7200},'"schedule" and "schedule_date" both give the time: pass one.'],
      [{repeat:'1w',schedule_repeat_period:604800},'"repeat" and "schedule_repeat_period" both give the repeat: pass one.'],
      [{schedule:{in:'2h',repeat:'1w'},repeat:'1w'},'"repeat" is given twice, next to "schedule" and in it.'],
      [{schedule:'when online'},'schedule: an entry of the queue moves to a time'],
      [{repeat:'5d'},'repeat is a period Telegram repeats by'],
      [{schedule:{in:'2h',repeat:'5d'}},'schedule.repeat is a period Telegram repeats by'],
      [{schedule:'1m'},'schedule is 60 seconds from now: a queue entry moves to at least 5 minutes ahead'],
      [{schedule:'100w'},'schedule is more than 367 days ahead'],
      [{schedule_date:initial+400*86_400},'schedule_date is more than 367 days ahead'],
      [{schedule:'90s'},'schedule "90s": a delay takes the units m, h, d and w'],
      [{schedule:'2H'},'schedule "2H": a delay takes the units m, h, d and w'],
      [{schedule:''},'request_json: "schedule"'],
      [{schedule:'2h',special_options:{schedule:'3h'}},'request_json gives schedule twice, at the top and in special_options_json.'],
    ] as const) {
      const reply=await json(o);
      expect(reply.isError,JSON.stringify(o)).toBe(true);
      expect(reply.text,JSON.stringify(o)).toContain(text);
    }
    expect((await draft('live_location',{request_json:JSON.stringify({special_options:{schedule:'2h'}})})).text).toContain('"schedule" and "repeat" move an entry of the queue: op=edit_scheduled');
  });

  it('takes a null repeat, beside "schedule" or inside it, and refuses it for an entry that repeats, which Telegram keeps repeating',async()=>{
    const plan=(reply:{structured?:Record<string,unknown>})=>gateway.services.writeGate.store.getApproval(String(reply.structured?.approval_id))!.payload as {schedule:{date:number;repeat:number|null}};
    const forms=[{schedule:{in:'2h',repeat:null}},{schedule:'2h',repeat:null},{schedule:{at:initial+7200,repeat:null}}];
    for (const o of forms) {
      const reply=await schedule({request_json:JSON.stringify(o)});
      expect(reply.structured?.status,`${JSON.stringify(o)}: ${reply.text}`).toBe('preview');
      expect(plan(reply).schedule.repeat,JSON.stringify(o)).toBeNull();
    }
    scheduled[0]!.scheduleRepeatPeriod=604800;
    for (const o of [...forms,{repeat:null},{schedule_repeat_period:null}]) {
      expect((await schedule({request_json:JSON.stringify(o)})).text,JSON.stringify(o))
        .toContain('Entry 42 repeats every 604800 seconds, and Telegram keeps the repeat of a queue entry through an edit. To send it once, cancel the series');
    }
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    // A move that leaves the repeat as it is keeps it.
    const moved=await schedule({request_json:JSON.stringify({schedule:'2h'})});
    expect(plan(moved).schedule.repeat).toBe(604800);
  });


  it('takes the whole new text of a scheduled post in Markdown, with the formatting it writes',async()=>{
    const p=await client.call('tg_edit_post',{chat,id:42,op:'edit_scheduled',content:'**Edited** text',request_json:JSON.stringify({special_options:{schedule_date:initial+7200}})});
    expect(p.isError,p.text).toBe(false);
    expect(p.structured).toBeUndefined();
    expect(p.text).toContain('Scheduled entry 42 of chat');
    // The date is shown in UTC, the text with the formatting it gets.
    expect(p.text).toMatch(/schedule_date: \d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)? UTC \(\d+\)/);
    expect(p.text).toContain('text, formatting as HTML tags: <b>Queued</b> text');
    expect(p.text).toContain('text, formatting as HTML tags: <b>Edited</b> text');
    const plan=gateway.services.writeGate.store.getApproval(/approval_id: (ap_[0-9a-f]+)/.exec(p.text)![1]!)!.payload as {patch?:unknown};
    expect(plan.patch).toEqual({value:'Edited text',spans:[{type:'bold',offset:0,length:6}]});
    expect((await client.call('tg_edit_post',{chat,id:42,op:'edit_scheduled',content:'x',request_json:JSON.stringify({replacement:'y'})})).text)
      .toContain('"content" is the whole new text, and takes no "replacement".');
  });

  it('uses the queue for discovery, approval and read-back despite a colliding published ID',async()=>{
    expect((await queueRead()).structured).toMatchObject({view:'scheduled',total:1,items:[{id:42,preview:'Queued text'}]});
    const old=await queueRead(42);
    expect(old.structured).toMatchObject({namespace:'scheduled',available:true,schedule_date:initial+3600});
    const p=await schedule({replacement:'Edited text',entities_json:'[{"type":"bold","offset":0,"length":6}]',
      ...options({schedule_date:initial+7200,schedule_repeat_period:86400})});
    expect(p.structured,p.text).toMatchObject({op:'edit_scheduled',namespace:'scheduled',before:{value:'Queued text'},after:{value:'Edited text'}});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    // The request that scheduled this entry: its record has to outlast the series it becomes, for as long as anybody can cancel it.
    const {sendStore}=gateway.services.writeGate;
    sendStore.create({id:'in_0123456789ab',userId:'user_a',accountId:'agent',telegramUserId:'1001',chatKey:'-1000000000500',kind:'text',contract:1,digest:'d',requestDigest:'r',
      idemKey:'k',idemAuto:false,expiresAt:0,plan:{},preview:[],randomIds:[['1']]});
    sendStore.updateStep('in_0123456789ab',0,0,{state:'verified',messageId:42,namespace:'scheduled'});
    let before:number|null|undefined;
    gateway.tg.on('messages.EditMessage',(req:Api.messages.EditMessage)=>{before=sendStore.get('in_0123456789ab')!.keepUntil;return applied(req);});
    const result=await confirm(p.structured?.approval_id);
    expect(result.structured,result.text).toMatchObject({outcome:'verified',namespace:'scheduled',differences:[]});
    // It is kept before the edit leaves, so that nothing can come between.
    expect(before).toBe(2_147_483_647_000);
    const req=decoded(gateway.tg.last('messages.EditMessage').request);
    expect(req.scheduleDate).toBe(initial+7200);
    expect(req.scheduleRepeatPeriod).toBe(86400);
    expect(req.entities?.[0]?.className).toBe('MessageEntityBold');
    expect(published.message).toBe('Published');
    expect(gateway.tg.callsOf('channels.GetMessages')).toHaveLength(0);
  });
  it('preserves caption and repeat on a date-only edit and does not resubmit text',async()=>{
    scheduled[0].scheduleRepeatPeriod=86400;
    const p=await schedule(options({schedule_date:initial+8000}));
    const r=await confirm(p.structured?.approval_id);
    expect(r.structured,r.text).toMatchObject({outcome:'verified'});
    const req=decoded(gateway.tg.last('messages.EditMessage').request);
    expect(req.message).toBeFalsy();
    expect(req.entities).toBeFalsy();
    expect(req.scheduleRepeatPeriod).toBe(86400);
    expect(scheduled[0].message).toBe('Queued text');
  });

  it('refuses a video-processing queue entry',async()=>{
    scheduled[0].videoProcessingPending=true;
    expect((await schedule(options({schedule_date:initial+7200}))).text).toContain('processing video');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it.each(['source','new-date','queue','rights','premium'])('refuses stale %s without a write or published fallback',async change=>{
    const p=await schedule(options({schedule_date:initial+(change==='new-date'?600:7200),schedule_repeat_period:86400}));
    expect(p.structured?.status).toBe('preview');
    if(change==='source')now=initial+3570;
    if(change==='new-date')now=initial+590;
    if(change==='queue')scheduled=[];
    if(change==='rights')gateway.tg.on('channels.GetParticipant',()=>({participant:{className:'ChannelParticipant'}}));
    if(change==='premium')premium=false;
    const r=await confirm(p.structured?.approval_id);
    expect(r.isError).toBe(true);
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    expect(gateway.tg.callsOf('channels.GetMessages')).toHaveLength(0);
  });
  it('rechecks the lead time inside the write lane',async()=>{
    const p=await schedule(options({schedule_date:initial+7200}));
    const real=gateway.tg.invoke.bind(gateway.tg);
    gateway.tg.invoke=async(account,request,opts)=>{
      if(request.className==='messages.EditMessage')now=initial+3590;
      return real(account,request,opts);
    };
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'conflict'});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('rejects a schedule too near Telegram time even when the local clock lags',async()=>{
    const p=await schedule(options({schedule_date:initial+7200}));
    gateway.tg.on('updates.GetState',()=>({date:initial+3580}));
    expect((await confirm(p.structured?.approval_id)).structured?.outcome).toBe('conflict');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('scopes discovery and rejects malformed addresses and immediate dates',async()=>{
    expect((await draft('edit_scheduled',options({schedule_date:initial+3600}))).isError).toBe(true);
    expect((await schedule(options({schedule_date:initial+8}))).isError).toBe(true);
    expect((await schedule(options({schedule_repeat_period:0}))).isError).toBe(true);
    scheduled.push(rawMessage(501,43,{post:true,date:initial+3600,message:'Other channel'}));
    expect((await queueRead()).structured?.total).toBe(1);
  });
  it('reconciles a lost response with a queue read and never repeats the mutation',async()=>{
    const p=await schedule(options({schedule_date:initial+7200}));
    let readsAllowed=true;
    gateway.tg.on('messages.GetScheduledMessages',()=>{
      if (!readsAllowed)throw new GatewayError('TIMEOUT','read failed');
      return {messages:scheduled};
    });
    gateway.tg.on('messages.EditMessage',req=>{
      applied(req);readsAllowed=false;
      throw new GatewayError('TIMEOUT','Reply lost',{outcomeUnknown:true});
    });
    const id=p.structured?.approval_id;
    expect((await confirm(id)).structured).toMatchObject({outcome:'outcome_unknown'});
    readsAllowed=true;
    expect((await confirm(id,'status')).structured).toMatchObject({outcome:'verified',namespace:'scheduled'});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
});

describe('keyboards and special messages',()=>{
  const rows=[[{text:'Read',url:'https://example.org'}]];
  it('edits an outgoing broadcast post when Telegram omits its sender and refuses an incoming one',async()=>{
    bot=true;
    published.fromId=null;
    published.out=false;
    expect((await draft('edit_keyboard',options({rows}))).isError).toBe(true);
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    published.out=true;
    const p=await draft('edit_keyboard',options({rows}));
    expect(p.structured,p.text).toMatchObject({status:'preview',after:rows});
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'verified',differences:[]});
  });
  it('sets a keyboard on a post whose comments Telegram opened after the preview, and stops when they move',async()=>{
    bot=true;
    // A few seconds after a post of a channel with a discussion group is published, Telegram opens its comments in an edit it hides.
    const thread=(group:number)=>({editDate:initial+3,editHide:true,replies:new Api.MessageReplies({comments:true,replies:0,repliesPts:1,channelId:bigInt(group)})});
    const p=await draft('edit_keyboard',options({rows}));
    Object.assign(published,thread(600));
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'verified',differences:[]});
    const moved=await draft('edit_keyboard',options({rows:[[{text:'More',url:'https://example.org/more'}]]}));
    Object.assign(published,thread(601));
    expect((await confirm(moved.structured?.approval_id)).structured).toMatchObject({outcome:'conflict'});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
  it('rechecks outgoing ownership on the last keyboard read before writing',async()=>{
    bot=true;
    published.fromId=null;
    gateway.tg.on('channels.GetMessages',()=>({messages:[{...published}],chats:[channel]}));
    const p=await draft('edit_keyboard',options({rows}));
    gateway.tg.on('channels.GetParticipant',()=>{
      published.out=false;
      return {participant:{className:'ChannelParticipantCreator'}};
    });
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'conflict'});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('checks account type and authorship, then sets and clears only URL markup on the wire',async()=>{
    expect((await draft('edit_keyboard',options({rows}))).text).toContain('bot that authored');
    bot=true;
    published.fromId=new Api.PeerUser({userId:bigInt(999)});
    expect((await draft('edit_keyboard',options({rows}))).isError).toBe(true);
    published.fromId=new Api.PeerUser({userId:bigInt(1001)});
    // The rows at the top of request_json, as tg_send writes its settings, prepare what the older form prepares.
    const top=await draft('edit_keyboard',{request_json:JSON.stringify({rows})});
    const nested=await draft('edit_keyboard',options({rows}));
    const {approval_id:_t,...shownTop}=top.structured!;
    const {approval_id:_n,...shownNested}=nested.structured!;
    expect(shownTop,top.text).toEqual(shownNested);
    for(const desired of [rows,[]]){
      const p=await draft('edit_keyboard',options({rows:desired}));
      expect(p.structured,p.text).toMatchObject({status:'preview',after:desired});
      expect((await confirm(p.structured?.approval_id)).structured?.outcome).toBe('verified');
      const req=decoded(gateway.tg.last('messages.EditMessage').request);
      if (desired.length) expect(req.replyMarkup?.className).toBe('ReplyInlineMarkup');
      else expect(req.replyMarkup).toBeFalsy();
      expect(req.message).toBeFalsy();
      expect(req.entities).toBeFalsy();
      expect(req.media).toBeFalsy();
    }
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(2);
  });
  it('distinguishes an explicit keyboard change and preserving markup during a content edit',async()=>{
    published.replyMarkup=markupFor(rows);
    expect((await draft('replace_content',{replacement:'Changed',entities_json:'[]'})).text).toContain('cannot preserve the existing keyboard');
    bot=true;
    const p=await draft('edit_keyboard',options({rows:[]}));
    published.replyMarkup=markupFor([[{text:'Other',url:'https://example.org'}]]);
    expect((await confirm(p.structured?.approval_id)).structured?.outcome).toBe('conflict');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it.each([false,true])('closes a supported poll or quiz with minimal TL and preserves its definition (quiz=%s)',async quiz=>{
    published.media=poll(false,quiz);
    const p=await draft('close_poll');
    expect(p.structured,p.text).toMatchObject({status:'preview',before:{question:'Which?',closed:false,quiz}});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    const result=await confirm(p.structured?.approval_id);
    expect(result.structured,result.text).toMatchObject({outcome:'verified',differences:[]});
    const wire=decoded(gateway.tg.last('messages.EditMessage').request);
    expect(wire.media).toMatchObject({className:'InputMediaPoll',poll:{closed:true,answers:[],question:{text:''}}});
    const again=await draft('close_poll');
    expect((await confirm(again.structured?.approval_id)).structured?.outcome).toBe('no-op');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
  it('rejects paid, checklist and special polling operations with a distinct reason',async()=>{
    published.media=new Api.MessageMediaPaidMedia({starsAmount:bigInt(1),extendedMedia:[]});
    expect((await draft('close_poll')).isError).toBe(true);
    expect((await client.call('tg_get_message',{ response_format: 'structured', link,view:'special'})).structured?.reason).toMatch(/A paid post is not edited by the gateway/);
    published.media=poll();
    expect((await draft('replace_range',{find:'Published',replacement:'Changed'})).text).toContain('Use close_poll');
    expect((await draft('close_poll',{text:'old'})).isError).toBe(true);
  });
  it('flags a changed quiz solution and ignores votes arriving during closure',async()=>{
    published.media=poll(false,true);
    const good=await draft('close_poll');
    gateway.tg.on('messages.EditMessage',req=>{
      applied(req);
      const m=published.media as Api.MessageMediaPoll;
      published.media=new Api.MessageMediaPoll({...m,results:new Api.PollResults({...m.results,totalVoters:4})});
      return {};
    });
    expect((await confirm(good.structured?.approval_id)).structured?.outcome).toBe('verified');
    published.media=poll(false,true);
    const bad=await draft('close_poll');
    gateway.tg.on('messages.EditMessage',req=>{
      applied(req);
      const m=published.media as Api.MessageMediaPoll;
      published.media=new Api.MessageMediaPoll({...m,results:new Api.PollResults({solution:'Changed',solutionEntities:[]})});
      return {};
    });
    expect((await confirm(bad.structured?.approval_id)).structured).toMatchObject({outcome:'conflict',differences:['poll_solution']});
  });
  it('returns the exact server refusal and avoids retrying',async()=>{
    published.media=poll();
    const p=await draft('close_poll');
    gateway.tg.on('messages.EditMessage',()=>{throw classifyError({errorMessage:'MESSAGE_AUTHOR_REQUIRED'},{write:true});});
    const id=p.structured?.approval_id;
    expect((await confirm(id)).structured).toMatchObject({outcome:'failed',telegram_code:'MESSAGE_AUTHOR_REQUIRED',code:'WRITE_FORBIDDEN'});
    await confirm(id);
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
});

describe('a live location',()=>{
  const live=(o:{accuracy?:number;heading?:number;proximity?:number;period?:number}={})=>new Api.MessageMediaGeoLive({
    geo:new Api.GeoPoint({lat:52.52,long:13.405,accessHash:bigInt(1),accuracyRadius:o.accuracy}),heading:o.heading,proximityNotificationRadius:o.proximity,period:o.period??3600});
  const wire=()=>decoded(gateway.tg.last('messages.EditMessage').request).media as Api.InputMediaGeoLive;
  beforeEach(()=>{published.date=initial-600;published.message='';published.media=live({accuracy:20,heading:90,proximity:100});});

  it('moves it, keeps the settings it does not name, clears the accuracy of the old place, and reads it back on the grid of Telegram',async()=>{
    expect((await client.call('tg_get_message',{ response_format: 'structured', link,view:'special'})).structured).toMatchObject({op:'live_location',
      live_location:{place:'52.520000,13.405000',accuracy_m:20,heading_degrees:90,proximity_alert_m:100,live_until:'2027-01-15 08:50 UTC'}});
    const p=await draft('live_location',options({lat:52.53,lon:13.41}));
    expect(p.structured,p.text).toMatchObject({status:'preview',before:{place:'52.520000,13.405000',accuracy_m:20},
      after:{place:'52.530000,13.410000',accuracy_m:null,heading_degrees:90,proximity_alert_m:100,live_until:'2027-01-15 08:50 UTC'}});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'verified',differences:[]});
    expect(wire()).toMatchObject({className:'InputMediaGeoLive',geoPoint:{lat:52.53,long:13.41},heading:90,proximityNotificationRadius:100,period:3600});
    expect(wire().stopped).toBeFalsy();
    expect((wire().geoPoint as Api.InputGeoPoint).accuracyRadius).toBeFalsy();
  });

  it('takes the options at the top of request_json, as tg_send writes its options',async()=>{
    const top=await draft('live_location',{request_json:JSON.stringify({lat:52.53,lon:13.41})});
    const nested=await draft('live_location',options({lat:52.53,lon:13.41}));
    const {approval_id:_a,...shownTop}=top.structured!;
    const {approval_id:_b,...shownNested}=nested.structured!;
    expect(shownTop).toEqual(shownNested);
    expect((await draft('live_location',{request_json:JSON.stringify({lat:52.53,special_options:{lon:13.41}})})).structured?.status).toBe('preview');
    expect((await draft('live_location',{request_json:JSON.stringify({stop:true})})).structured?.status).toBe('preview');
    expect((await draft('live_location',{...options({lon:13.41}),request_json:JSON.stringify({lat:52.53})})).text)
      .toContain('special_options_json is given as an argument, and its options in request_json: pass them once, in request_json.');
  });

  it('extends it from now, makes it last until stopped, and turns alerts off with a radius of 0',async()=>{
    const longer=await draft('live_location',options({live_for:'2h',proximity_radius:0}));
    expect(longer.structured,longer.text).toMatchObject({after:{proximity_alert_m:null,live_until:'2027-01-15 10:00 UTC'}});
    expect((await confirm(longer.structured?.approval_id)).structured).toMatchObject({outcome:'verified'});
    expect(wire()).toMatchObject({period:600+7200,proximityNotificationRadius:0,heading:90});
    const forever=await draft('live_location',options({live_for:'forever'}));
    expect(forever.structured).toMatchObject({after:{live_until:'until stopped'}});
    expect((await confirm(forever.structured?.approval_id)).structured).toMatchObject({outcome:'verified'});
    expect(wire().period).toBe(0x7fffffff);
  });

  it('stops it where it stands, and then refuses to move it',async()=>{
    const p=await draft('live_location',options({stop:true}));
    // A stop sends no heading or radius: the preview does not claim it removes them.
    expect(p.structured,p.text).toMatchObject({after:{place:'52.520000,13.405000',heading_degrees:90,proximity_alert_m:100,live_until:'stopped now: it stays on the map where it is'}});
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'verified',differences:[]});
    expect(wire()).toMatchObject({stopped:true,geoPoint:{lat:52.52,long:13.405,accuracyRadius:20}});
    now+=60;
    expect((await draft('live_location',options({lat:1,lon:2}))).text).toContain('This live location ended at 2027-01-15 08:00 UTC: Telegram no longer lets it be moved or stopped.');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });

  it('refuses one of someone else, a request that changes nothing or half a place, and options of other ops',async()=>{
    for (const [o,text] of [
      [{lat:1},'A new place needs both "lat" and "lon".'],
      [{stop:true,heading:5},'"stop" ends the live location where it stands'],
      [{heading:90},'The live location is like that already'],
      [{},'live_location takes "stop":true, or what changes'],
      [{live_for:'30s'},'live_for is "forever" or a delay in lowercase units'],
      [{live_for:'0m'},'live_for is at least "1m" from now, or "forever".'],
      [{rows:[]},'live_location takes request_json {"stop":true}'],
      [{headng:5},'no key "headng"'],
      [{lat:91,lon:0},'"lat"'],
    ] as const) expect((await draft('live_location',options(o))).text,JSON.stringify(o)).toContain(text);
    expect((await draft('live_location',{replacement:'x',...options({stop:true})})).isError).toBe(true);
    published.out=false;
    expect((await draft('live_location',options({stop:true}))).text).toContain('Only the account that shares a live location moves or stops it');
    published.out=true;
    published.fwdFrom=new Api.MessageFwdHeader({date:initial-900});
    expect((await draft('live_location',options({stop:true}))).text).toContain('This live location was forwarded: Telegram moves or stops it only in the message where it was shared.');
    published.fwdFrom=undefined;
    published.media=poll();
    expect((await draft('live_location',options({stop:true}))).text).toContain('Choose a message with a live location.');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('changes nothing when it is confirmed after the end live_for asked for',async()=>{
    const p=await draft('live_location',options({live_for:'1m'}));
    expect(p.structured,p.text).toMatchObject({after:{live_until:'2027-01-15 08:01 UTC'}});
    now+=120;
    const late=await confirm(p.structured?.approval_id);
    expect(JSON.stringify(late.structured)).toContain('The approved end of this live location, 2027-01-15 08:01 UTC, has passed. Nothing was changed.');
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('names what did not read back as approved, and changes nothing when the live location moved after the preview',async()=>{
    const p=await draft('live_location',options({lat:52.53,lon:13.41}));
    gateway.tg.on('messages.EditMessage',()=>({}));
    expect((await confirm(p.structured?.approval_id)).structured).toMatchObject({outcome:'conflict',differences:['place','accuracy']});
    const q=await draft('live_location',options({stop:true}));
    // The phone of the owner moved it meanwhile: the approval was for the live location as it was shown.
    published.media=live({accuracy:20,heading:180,proximity:100});
    expect((await confirm(q.structured?.approval_id)).structured).toMatchObject({outcome:'conflict'});
    expect(gateway.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
});
