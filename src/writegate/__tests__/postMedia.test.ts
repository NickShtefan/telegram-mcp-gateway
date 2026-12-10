import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { protectWindowsFixture } from '../../__tests__/helpers/windowsFiles.js';
import { join } from 'node:path';
import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import bigInt from 'big-integer';
import { toBotApiChatId } from '../../core/chatId.js';
import { GatewayError } from '../../core/errors.js';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage } from '../../__tests__/helpers/fakeTg.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { mp4, png } from '../../__tests__/helpers/mediaFiles.js';
import { createHash } from 'node:crypto';

const channel = rawChannel(500,{username:'fixture_channel'});
const link = 'https://t.me/fixture_channel/42', source = 'https://t.me/fixture_channel/44';
const photo = (id: number, ref = 'fresh', spoiler = false) => new Api.MessageMediaPhoto({spoiler,
  photo:new Api.Photo({id:bigInt(id),accessHash:bigInt(500),fileReference:Buffer.from(ref),date:1,dcId:1,sizes:[]})});
function document(id: number, name: string, size: number, video = false) {
  const attributes: Api.TypeDocumentAttribute[] = [new Api.DocumentAttributeFilename({fileName:name})];
  if (video) attributes.push(new Api.DocumentAttributeVideo({duration:8,w:10,h:10}));
  return new Api.MessageMediaDocument({video,document:new Api.Document({id:bigInt(id),accessHash:bigInt(11),fileReference:Buffer.from('doc'),
    date:1,dcId:1,size:bigInt(size),mimeType:video?'video/mp4':'application/octet-stream',attributes})});
}
let gw: TestGateway, client: TestClient, web: FakeWeb, clock: number;
let posts: Record<number,Record<string,unknown>>;
const draft = (args = {}) => client.call('tg_edit_post',{ response_format: 'structured', link,op:'replace_media',...args});
const confirm = (approval_id: unknown, action = 'approve') => client.call('tg_confirm',{approval_id,action});
async function preview(args = {}) {
  const r = await draft(args);
  expect(r.structured?.status,r.text).toBe('preview');
  return r.structured!.approval_id;
}
function apply(req: Api.messages.EditMessage) {
  const sent = new BinaryReader(req.getBytes()).tgReadObject() as Api.messages.EditMessage;
  expect(sent.message).toBeFalsy(); expect(sent.entities).toBeFalsy();
  const media=sent.media!;
  if (media.className === 'InputMediaPhoto' && media.id.className === 'InputPhoto') posts[42].media=photo(media.id.id.toJSNumber(),'received',media.spoiler);
  else if (media.className === 'InputMediaDocument' && media.id.className === 'InputDocument') {
    const current = Object.values(posts).map(p=>p.media as Api.TypeMessageMedia)
      .find(m=>m.className==='MessageMediaDocument' && m.document?.id.equals((media.id as Api.InputDocument).id));
    if (current?.className !== 'MessageMediaDocument') throw Error('Unknown fixture document');
    const cover=media.videoCover?.className === 'InputPhoto' ? photo(media.videoCover.id.toJSNumber()).photo : undefined;
    posts[42].media=new Api.MessageMediaDocument({...current,spoiler:media.spoiler,videoCover:cover,videoTimestamp:media.videoTimestamp});
  }
  return {};
}
beforeEach(async()=>{
  web=new FakeWeb(); clock=Date.now(); gw=makeTestGateway({openUrl:web.open,now:()=>clock}); client=await gw.client('user_a',['core','write']);
  posts=Object.fromEntries([42,43,44].map(id=>[id,rawMessage(500,id,{post:true,message:id===42?'Caption':'Other',
    entities:id===42?[new Api.MessageEntityBold({offset:0,length:7})]:[],media:photo(id)})]));
  gw.tg.on('contacts.ResolveUsername',()=>({peer:{channelId:500n},chats:[channel]}));
  gw.tg.on('channels.GetMessages',req=>({messages:req.id.map((i:Api.InputMessageID)=>posts[i.id]).filter(Boolean),chats:[channel]}));
  gw.tg.on('messages.GetHistory',()=>({messages:Object.values(posts),chats:[channel]}));
  gw.tg.on('channels.GetParticipant',()=>({participant:{className:'ChannelParticipantCreator'}}));
  gw.tg.on('messages.EditMessage',apply);
});
afterEach(async()=>{await client.close();gw.cleanup();});

describe('conditional channel media edits',()=>{
  it('takes the source and the options as an object in request_json, as the older form takes them',async()=>{
    const flat=await draft({media_source:source,media_options_json:JSON.stringify({spoiler:true})});
    expect(flat.structured?.status,flat.text).toBe('preview');
    for (const key of ['media_options','media_options_json']) {
      const json=await draft({request_json:JSON.stringify({media_source:source,[key]:{spoiler:true}})});
      expect(json.structured?.status,json.text).toBe('preview');
      const {approval_id:_json,...shown}=json.structured!;
      const {approval_id:_flat,...flatShown}=flat.structured!;
      expect(shown).toEqual(flatShown);
    }
    const id=(await draft({request_json:JSON.stringify({media_source:source,media_options:{spoiler:true}})})).structured!.approval_id;
    expect((await confirm(id)).structured?.outcome).toBe('verified');
    // A media option the schema does not know is refused, from request_json as from the older string.
    expect((await draft({request_json:JSON.stringify({media_source:source,media_options:{blur:true}})})).text).toContain('Invalid media_options_json');
  });

  it('replaces one album item without resubmitting captions; verifies every item',async()=>{
    posts[42].groupedId=posts[43].groupedId=bigInt(99);
    const view=await client.call('tg_get_message',{ response_format: 'structured', link,view:'media'});
    expect(view.structured).toMatchObject({available:true,items:[42,43]});
    const id=await preview({media_source:source});
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    expect((await confirm(id)).structured).toMatchObject({state:'executed',outcome:'verified',differences:[],items:[{id:42,differences:[]},{id:43,differences:[]}]});
    await confirm(id);expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
    expect(posts[42].message).toBe('Caption');expect(posts[43].message).toBe('Other');
  });
  it.each(['target','sibling','source'])('refuses a stale %s before writing',async part=>{
    posts[42].groupedId=posts[43].groupedId=bigInt(5);
    const id=await preview({media_source:source});
    if(part==='source') posts[44].media=photo(999);
    else posts[part==='target'?42:43].message='Changed';
    expect((await confirm(id)).structured?.outcome).toBe('conflict');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('replaces an album item when Telegram opened the comments of the album after the preview, before or after the edit',async()=>{
    // A few seconds after a post of a channel with a discussion group is published, Telegram opens its comments in an edit it hides.
    const opening=()=>({editDate:9,editHide:true,replies:new Api.MessageReplies({comments:true,replies:0,repliesPts:1,channelId:bigInt(600)})});
    posts[42].groupedId=posts[43].groupedId=bigInt(13);
    const before=await preview({media_source:source});
    Object.assign(posts[42],opening());
    expect((await confirm(before)).structured).toMatchObject({outcome:'verified',differences:[],items:[{id:42,differences:[]},{id:43,differences:[]}]});
    const after=await preview({media_source:'https://t.me/fixture_channel/44',media_options_json:'{"spoiler":true}'});
    gw.tg.on('messages.EditMessage',req=>{apply(req);Object.assign(posts[43],opening());return {};});
    expect((await confirm(after)).structured).toMatchObject({outcome:'verified',differences:[],items:[{id:42,differences:[]},{id:43,differences:[]}]});
    // Or between the read of the post and the read of its album.
    for (const id of [42,43]) Object.assign(posts[id],{editDate:undefined,editHide:false,replies:undefined});
    const between=await preview({media_source:source,media_options_json:'{"spoiler":false}'});
    gw.tg.on('messages.EditMessage',apply);
    gw.tg.on('messages.GetHistory',()=>{Object.assign(posts[42],opening());return {messages:Object.values(posts),chats:[channel]};});
    expect((await confirm(between)).structured).toMatchObject({outcome:'verified',differences:[]});
  });
  it('reports a collateral caption change on a sibling',async()=>{
    posts[42].groupedId=posts[43].groupedId=bigInt(12);
    const id=await preview({media_source:source});
    gw.tg.on('messages.EditMessage',req=>{apply(req);posts[43].message='Changed';return {};});
    expect((await confirm(id)).structured).toMatchObject({outcome:'conflict',items:[{id:42,differences:[]},{id:43,differences:['revision']}]});
  });
  it.each(['FILE_REFERENCE_EXPIRED','FILE_REFERENCE_INVALID'])('refreshes the original attachment once on %s',async code=>{
    const id=await preview({media_options_json:'{"spoiler":true}'});
    const seen: string[]=[];
    gw.tg.on('messages.EditMessage',req=>{
      seen.push(req.media.id.fileReference.toString());
      if(seen.length===1){posts[42].media=photo(42,'renewed');throw new GatewayError('TELEGRAM_ERROR','expired',{telegramCode:code});}
      return apply(req);
    });
    expect((await confirm(id)).structured?.outcome).toBe('verified');
    expect(seen).toEqual(['fresh','renewed']);
  });
  it('will not use a changed source after an expired reference',async()=>{
    const id=await preview({media_source:source});
    gw.tg.on('messages.EditMessage',()=>{posts[44].media=photo(900);throw new GatewayError('TELEGRAM_ERROR','expired',{telegramCode:'FILE_REFERENCE_EXPIRED'});});
    expect((await confirm(id)).structured?.outcome).toBe('conflict');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
  it('reconciles a lost reply with a read, including after recovery',async()=>{
    const id=String(await preview({media_source:source}));
    gw.tg.on('messages.EditMessage',req=>{apply(req);throw new GatewayError('TIMEOUT','reply lost',{outcomeUnknown:true});});
    expect((await confirm(id)).structured).toMatchObject({outcome:'verified',rpc_evidence:'unknown'});
    gw.services.writeGate.store.updateApproval(id,{state:'executing',result:null});
    gw.services.writeGate.approvals.recover();
    expect((await confirm(id,'status')).structured?.outcome).toBe('verified');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });
  function stageDocument() {
    if (process.platform === 'win32') protectWindowsFixture(gw.home,false);
    const dir=join(gw.home,'uploads','user_a','agent');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const path=join(dir,'note.txt');
    writeFileSync(path,'original',{mode:0o600});
    return path;
  }
  it('binds upload bytes before consent and stops if the staged file changes',async()=>{
    const path=stageDocument();
    const id=await preview({media_source:'upload:note.txt'});
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
    writeFileSync(path,'modified');
    expect((await confirm(id)).structured?.outcome).toBe('conflict');
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
  }, 300_000);
  it('checks the server-assigned identity of the approved upload',async()=>{
    stageDocument();
    const id=await preview({media_source:'upload:note.txt',media_options_json:'{"filename":"new.txt"}'});
    gw.tg.on('upload.SaveFilePart',req=>{expect(req.bytes.toString()).toBe('original');return true;});
    gw.tg.on('messages.UploadMedia',()=>{posts[44].media=document(701,'new.txt',8);return posts[44].media;});
    expect((await confirm(id)).structured?.outcome).toBe('verified');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  }, 300_000);
  /** Stage a file as tg-mcp upload stages it. */
  async function stageAsset(data: Buffer, filename: string) {
    const assets=gw.services.writeGate.assets;
    const id=(await assets.begin('user_a','agent',{filename,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')})).record.id;
    for (let at=0;at<data.length;at+=assets.policy.chunkBytes) await assets.append('user_a',id,at,data.subarray(at,at+assets.policy.chunkBytes));
    await assets.finalize('user_a',id);
    return id;
  }
  /** Telegram takes the uploaded photo and the edit that puts it in the post. */
  function takePhoto() {
    const parts: Buffer[]=[];
    gw.tg.on('upload.SaveFilePart',req=>{parts.push(Buffer.from(req.bytes));return true;});
    let next=900;
    gw.tg.on('messages.UploadMedia',()=>photo(++next));
    return parts;
  }
  it('takes a file staged with tg-mcp upload as the new attachment, and sends exactly its bytes',async()=>{
    const image=png(40,30);
    const asset=await stageAsset(image,'chart.png');
    const parts=takePhoto();
    const reply=await draft({request_json:JSON.stringify({media:asset})});
    expect(reply.structured,reply.text).toMatchObject({status:'preview',after:{kind:'photo'}});
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
    expect((await confirm(reply.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(Buffer.concat(parts).equals(image)).toBe(true);
    expect((posts[42].media as Api.MessageMediaPhoto).photo?.id.toString()).toBe('901');
    // A staged document keeps its name; a file that is gone is refused.
    const pdf=await stageAsset(Buffer.from('%PDF-1.7\nbody'),'report.pdf');
    expect((await draft({media_source:pdf})).structured).toMatchObject({status:'preview',after:{kind:'document',filename:'report.pdf'}});
    expect((await draft({media_source:'as_000000000999'})).text).toContain('Asset "as_000000000999" not found');
  });
  it('holds the staged file while the approval waits, and keeps it a short while once the post has it',async()=>{
    const assets=gw.services.writeGate.assets;
    const asset=await stageAsset(png(40,30),'chart.png');
    takePhoto();
    // Staged almost a day ago: the approval keeps it past its lifetime, as a plan of tg_send keeps its files.
    clock+=24*3_600_000-10*60_000;
    const id=await preview({request_json:JSON.stringify({media:asset})});
    await expect(assets.abort('user_a',asset)).rejects.toThrow(`Decline the waiting ones first: tg_confirm approval_id ${id} action=reject`);
    clock+=15*60_000;
    expect(await assets.sweep()).toBe(0);
    expect((await confirm(id)).structured?.outcome).toBe('verified');
    // Delivered: a file staged just now is kept an hour for another request, then it lapses.
    const fresh=await stageAsset(png(30,40),'fresh.png');
    expect((await confirm(await preview({media_source:fresh}))).structured?.outcome).toBe('verified');
    expect(assets.status('user_a',fresh).record.expiresAt).toBe(clock+60*60_000);
    // A declined approval lets the file go.
    const other=await stageAsset(png(20,10),'other.png');
    const declined=await preview({media_source:other});
    await confirm(declined,'reject');
    await expect(assets.abort('user_a',other)).resolves.toBeDefined();
  });
  it('judges a staged file as tg_send does: a photo within the limits of Telegram, a video with its size and length',async()=>{
    for (const [data,name,text] of [
      [png(100,5000),'tall.png','Telegram does not take asset'],
      [Buffer.concat([png(400,300),Buffer.alloc(10*1024*1024)]),'big.png','A photo is at most 10485760 bytes'],
    ] as const) {
      const asset=await stageAsset(data,name);
      expect((await draft({media_source:asset})).text,name).toContain(text);
      // As a document it is taken.
      expect((await draft({request_json:JSON.stringify({media:asset,as:'document'})})).structured,name).toMatchObject({status:'preview',after:{kind:'document'}});
    }
    const clip=await stageAsset(mp4({video:[640,360],seconds:8}),'clip.mp4');
    expect((await draft({media_source:clip})).structured).toMatchObject({status:'preview',after:{kind:'video',width:640,height:360,duration:8}});
    expect((await draft({request_json:JSON.stringify({media:clip,width:100})})).text).toContain(`Asset ${clip} states its width as 640. Omit "width" in media_options_json`);
    const bare=await stageAsset(mp4({video:[640,360]}),'bare.mp4');
    expect((await draft({request_json:JSON.stringify({media:bare,as:'video'})})).text).toContain(`Asset ${bare} does not state its duration. Add "duration" to media_options_json, or "upload_as":"document".`);
    expect((await draft({request_json:JSON.stringify({media:bare,as:'video',duration:5})})).structured).toMatchObject({status:'preview',after:{kind:'video',duration:5}});
    // The options of the file stand at the top as tg_send writes them, or in media_options_json; one given in both is refused.
    const photo=await stageAsset(png(40,30),'p.png');
    expect((await draft({request_json:JSON.stringify({media:photo,spoiler:true})})).structured).toMatchObject({status:'preview',after:{spoiler:true}});
    expect((await draft({request_json:JSON.stringify({media:photo,spoiler:true,media_options:{spoiler:false}})})).text).toContain('request_json gives spoiler twice, at the top and in media_options_json.');
    // A file is no cover, and a name of a file of this machine is not a file the gateway can read.
    expect((await draft({request_json:JSON.stringify({cover:photo})})).text).toContain('cover is a link to a channel post with a photo');
    expect((await draft({media_source:'/tmp/chart.png'})).text).toContain('a file of this machine is staged with it first');
  });
  it('refuses a new attachment named by URL before any download, unless the owner turns downloads by URL on',async()=>{
    gw.config.urlFiles=false;
    web.file('https://files.example.com/chart.png',png(40,30),{'content-type':'image/png'});
    const refused=await draft({media_source:'https://files.example.com/chart.png'});
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('ACCESS_DENIED');
    expect(refused.text).toContain('The new attachment names a file by its URL (https://files.example.com/chart.png), and this gateway downloads no files by URL: the owner turns that on with TG_MCP_URL_FILES=on.');
    expect(web.opened).toHaveLength(0);
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
    // A post that cannot take the edit says so first: the switch is no reason to stage a file for it.
    posts[42].media=undefined;
    const noMedia=await draft({media_source:'https://files.example.com/chart.png'});
    expect(noMedia.isError).toBe(true);
    expect(noMedia.text).not.toContain('TG_MCP_URL_FILES');
    // The reference offers no URL while downloads are off.
    const reference=(await client.call('tg_edit_post',{op:'capabilities'})).text;
    expect(reference).toContain('- replace_media {"media":"as_1a2b3c4d5e6f","spoiler":true}: the new photo, video or document: an asset ID from tg-mcp upload');
    expect(reference).not.toContain('https://a.example/photo.jpg');
    gw.config.urlFiles=true;
    expect((await client.call('tg_edit_post',{op:'capabilities'})).text).toContain('- replace_media {"media":"https://a.example/photo.jpg","spoiler":true}: the new photo, video or document: an https URL, an asset ID');
  });
  it('judges the post before it downloads a file, and downloads no more than an attachment takes',async()=>{
    posts[42].media=undefined;
    web.file('https://files.example.com/chart.png',png(40,30),{'content-type':'image/png'});
    expect((await draft({media_source:'https://files.example.com/chart.png'})).isError).toBe(true);
    expect(web.opened).toHaveLength(0);
    posts[42].media=photo(42);
    web.file('https://files.example.com/huge.bin',Buffer.alloc(33*1024*1024));
    const huge=await draft({media_source:'https://files.example.com/huge.bin'});
    expect(huge.isError,huge.text).toBe(true);
    expect(gw.services.writeGate.assets.list('user_a').assets).toHaveLength(0);
  });
  it('downloads the new attachment by its https URL, says where it came from, and refuses other addresses',async()=>{
    const image=png(40,30);
    web.file('https://files.example.com/chart.png',image,{'content-type':'image/png'});
    const parts=takePhoto();
    const reply=await client.call('tg_edit_post',{link,op:'replace_media',request_json:JSON.stringify({media:'https://files.example.com/chart.png'})});
    expect(reply.text).toContain('The gateway downloaded the new attachment from https://files.example.com/chart.png: staged as asset as_');
    const id=/approval_id: (\S+)/.exec(reply.text)?.[1];
    const done=await confirm(id);
    expect(done.text).toContain('outcome: verified');
    expect(Buffer.concat(parts).equals(image)).toBe(true);
    for (const [media,text] of [
      ['http://files.example.com/chart.png','The new attachment: the gateway downloads a file only over https'],
      ['https://localhost/chart.png','The new attachment: the URL names a host that is not on the public internet'],
      ['https://files.example.com/missing.png','could not be downloaded'],
    ] as const) expect((await draft({media_source:media})).text,media).toContain(text);
    expect(web.opened).not.toContain('https://localhost/chart.png');
  });
  it.runIf(process.platform === 'win32')('refuses a file that gives Users read access inside a private inbox',async()=>{
    const path=stageDocument();
    execFileSync('C:\\Windows\\System32\\icacls.exe',[path,'/grant','*S-1-5-32-545:(R)'],{stdio:'ignore',timeout:30_000});
    expect((await draft({media_source:'upload:note.txt'})).text).toContain('upload ACL is not private');
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
  }, 300_000);
  it('supports video cover and timestamp, checks protected sources and document album rules',async()=>{
    posts[42].media=document(42,'clip.mp4',100,true);
    const id=await preview({media_options_json:JSON.stringify({cover:source,timestamp:3,spoiler:true})});
    expect((await confirm(id)).structured?.outcome).toBe('verified');
    expect((await client.call('tg_get_message',{ response_format: 'structured', link,view:'media'})).structured?.media).toMatchObject({cover:'44',timestamp:3,spoiler:true});
    expect((await confirm(await preview({media_options_json:'{"cover":"clear","timestamp":null,"spoiler":false}'}))).structured?.outcome).toBe('verified');
    posts[44].noforwards=true;
    expect((await draft({media_source:source})).isError).toBe(true);
    posts[44].noforwards=false;posts[44].media=document(44,'a.bin',5);
    posts[42].groupedId=posts[43].groupedId=bigInt(22);
    expect((await draft({media_source:source})).isError).toBe(true);
  });
  it('rejects mixed legacy fields, unsafe handles, and unsupported variants before approval',async()=>{
    for(const args of [{text:'replacement'},{old_url:source},{preview_mode:'enable'},{media_source:'upload:../token'},
      {media_options_json:'{"filename":"new"}'},{media_options_json:'{"unknown":true}'}]) expect((await draft(args)).isError).toBe(true);
    const v=document(44,'clip.mp4',8,true);
    posts[44].media=new Api.MessageMediaDocument({...v,altDocuments:[v.document!]});
    expect((await draft({media_source:source})).isError).toBe(true);
    expect(gw.services.writeGate.store.listApprovals('user_a',['pending'])).toHaveLength(0);
  });
});

describe('read-back and wire compatibility',()=>{
  const decoded = <T extends Api.TypeMessageMedia>(value:T) => new BinaryReader(value.getBytes()).tgReadObject() as T;
  it('accepts absent TL flags on real photo and document bytes and rejects expiring media',async()=>{
    posts[42].media=decoded(photo(42));
    posts[44].media=decoded(document(44,'file',8));
    expect((await confirm(await preview({media_source:source}))).structured?.outcome).toBe('verified');
    posts[44].media=decoded(new Api.MessageMediaPhoto({...photo(44),ttlSeconds:7}));
    expect((await draft({media_source:source})).isError).toBe(true);
  });
  it.skipIf(process.platform === 'win32')('refuses public inboxes, public files and hardlinked upload handles',async()=>{
    const folder=join(gw.home,'uploads','user_a','agent');
    mkdirSync(folder,{recursive:true,mode:0o700});
    const path=join(folder,'note.txt');
    writeFileSync(path,'private',{mode:0o644});chmodSync(path,0o644);
    const args={media_source:'upload:note.txt'};
    expect((await draft(args)).isError).toBe(true);
    chmodSync(path,0o600);chmodSync(folder,0o755);
    expect((await draft(args)).isError).toBe(true);
    chmodSync(folder,0o700);linkSync(path,join(folder,'other'));
    expect((await draft(args)).isError).toBe(true);
    expect(gw.tg.callsOf('upload.SaveFilePart')).toHaveLength(0);
  });
  it('keeps the actual video flag for an unchanged video document',async()=>{
    posts[42].media=decoded(new Api.MessageMediaDocument({...document(42,'clip.mp4',20,true),video:undefined}));
    expect((await confirm(await preview({media_options_json:'{"spoiler":false}'}))).structured?.outcome).toBe('no-op');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('uses the latest album membership even if the sibling disappears between the two verification reads',async()=>{
    posts[42].groupedId=posts[43].groupedId=bigInt(70);
    const id=await preview({media_source:source});
    gw.tg.on('messages.EditMessage',req=>{
      apply(req);
      gw.tg.on('messages.GetHistory',()=>{delete posts[43];return {messages:Object.values(posts),chats:[channel]};});
      return {};
    });
    expect((await confirm(id)).structured).toMatchObject({outcome:'conflict',differences:['item[43].missing']});
  });
  it('reports the selected item disappearing after Telegram acknowledged the edit',async()=>{
    const id=await preview({media_source:source});
    gw.tg.on('messages.EditMessage',()=>{delete posts[42];return {};});
    expect((await confirm(id)).structured).toMatchObject({outcome:'conflict',items:[{id:42,differences:['missing']}]});
  });
  it('recovers an interrupted preflight as a definite failure before an edit was issued',async()=>{
    const id=String(await preview({media_source:source}));
    const {store,approvals}=gw.services.writeGate;
    store.updateApproval(id,{state:'executing'});
    approvals.recover();
    expect((await confirm(id,'status')).structured).toMatchObject({outcome:'failed'});
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('rechecks channel copying protection after source resolution and before editing',async()=>{
    const id=await preview({media_source:source});
    let checks = 0;
    gw.tg.on('channels.GetParticipant',()=>{
      if (++checks === 2) {
        const copied=gw.storage.entities.get('agent',toBotApiChatId(500))!;
        gw.storage.entities.putMany([{...copied,meta:{...copied.meta,noforwards:true}}]);
      }
      return {participant:{className:'ChannelParticipantCreator'}};
    });
    const result=await confirm(id);
    expect(checks).toBe(2);
    expect(result.structured).toMatchObject({outcome:'failed', code:'INVALID_ARGUMENT',
      message:expect.stringContaining('source channel disallows copying')});
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
});
