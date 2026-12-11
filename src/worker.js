// MSWQ content API — Cloudflare Worker with isolated D1/R2 storage.
// Placeholders are replaced by the deployment build step; do not store secrets in this repository.
const ASSETS = __MSWQ_ASSETS__;
// MSWQ test adapter operating on shared DOCX D1/KV without modifying original service.
const DOCX_ADMIN_BACKEND = __MSWQ_DOCX_API__;
// Production admin is never accessible without a password and Google Authenticator TOTP.
const MSWQ_TEST_OPEN_ADMIN = false;
const HTML_VIEW_ORIGIN = 'https://mswq-html.mosen6266-ms007.workers.dev';
const encoder = new TextEncoder();
const enc = value => encoder.encode(value);
const CORS_SAME_ORIGIN_ONLY = true;
const CORE_TYPE_LABELS={personal:'个人流程',group:'群剧本',document:'DOCX 文档',page:'自定义页面',link:'外部工具',bookmarks:'网址收藏',profile:'个人名片'};
function allTypeIds(s){return [...Object.keys(CORE_TYPE_LABELS),...s.custom_types.map(x=>x.id)]}
function typeLabel(s,id){return s.custom_types.find(x=>x.id===id)?.name||s.type_labels[id]||CORE_TYPE_LABELS[id]||''}
function checkTypeName(s,id,raw){
 const name=String(raw??'').trim();
 if(!name||name.length>30||/[\u0000-\u001f\u007f<>]/.test(name))return '分类名称须为 1–30 个字符，不能有特殊控制字符';
 if(allTypeIds(s).some(k=>k!==id&&typeLabel(s,k).toLocaleLowerCase()===name.toLocaleLowerCase()))return '分类名称重复';
 return '';
}
function out(value,status=200,extra={}) {
  return new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff',...extra}});
}
function fail(message,status=400){return out({ok:false,error:message},status);}
function html(value,isLegacy=false){
  const csp=isLegacy
    ? "default-src 'self' data: blob:; script-src 'unsafe-inline' 'self' blob:; style-src 'unsafe-inline' 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'"
    : "default-src 'self' data: blob: https:; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self'; connect-src 'self'; frame-src 'self' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
  return new Response(value,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'strict-origin-when-cross-origin','content-security-policy':csp}});
}
// Only permit embedding standalone administrative tools in the same-origin MSWQ dashboard.
function adminEmbeddedHtml(value){
 const response=html(value,true),headers=new Headers(response.headers);
 headers.set('content-security-policy',(headers.get('content-security-policy')||'').replace("frame-ancestors 'none'","frame-ancestors 'self'"));
 return new Response(value,{status:200,headers});
}
// Static resources are immutable for a given content hash, but every browser
// revalidation still passes through the IP allowlist above. No shared caching.
async function serveStaticBrowserAsset(req,body,mime){
 const tag='"mswq-static-'+base64url((await digest(body)).slice(0,15))+'"';
 const headers={'content-type':mime,'cache-control':'private, no-cache',
  'etag':tag,'x-content-type-options':'nosniff'};
 const values=(req.headers.get('if-none-match')||'').split(',').map(x=>x.trim().replace(/^W\//i,''));
 if(values.includes(tag))return new Response(null,{status:304,headers});
 return new Response(body,{status:200,headers});
}
function base64url(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
function fromBase64url(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
async function digest(s){return new Uint8Array(await crypto.subtle.digest('SHA-256',enc(s)));}
async function sameSecret(a,b){const [x,y]=await Promise.all([digest(a),digest(b)]);return x.length===y.length&&x.every((v,i)=>v===y[i]);}
async function hmac(secret,text){
 const key=await crypto.subtle.importKey('raw',enc(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return new Uint8Array(await crypto.subtle.sign('HMAC',key,enc(text)));
}
// RFC 6238 / Google Authenticator, 6 digits, SHA-1, 30-second window.
// The shared base32 seed is a Cloudflare Worker secret, never exposed through the site.
async function googleTotpValid(base32,code){
 if(!/^\d{6}$/.test(String(code||'')))return false;
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
 const s=String(base32||'').toUpperCase().replace(/[\s=-]/g,'');
 let accumulator=0,bits=0,bytes=[];
 for(const char of s){
  const digit=alphabet.indexOf(char);
  if(digit<0)return false;
  accumulator=(accumulator<<5)|digit;bits+=5;
  if(bits>=8){
   bits-=8;
   bytes.push((accumulator>>>bits)&255);
   accumulator &= (1<<bits)-1;
  }
 }
 if(bytes.length<20)return false;
 const key=await crypto.subtle.importKey('raw',new Uint8Array(bytes),{name:'HMAC',hash:'SHA-1'},false,['sign']);
 const tick=Math.floor(Date.now()/30000);
 for(const offset of [-1,0,1]){
  const counter=new Uint8Array(8);
  new DataView(counter.buffer).setUint32(4,tick+offset,false);
  const signature=new Uint8Array(await crypto.subtle.sign('HMAC',key,counter));
  const p=signature[signature.length-1]&15;
  const value=(((signature[p]&127)<<24)|(signature[p+1]<<16)|(signature[p+2]<<8)|signature[p+3])%1000000;
  if(await sameSecret(String(code),String(value).padStart(6,'0')))return true;
 }
 return false;
}
async function sessionValid(req,env){
 if(!env.ADMIN_PASSWORD||!env.ADMIN_TOTP_SECRET)return false;
 const token=(req.headers.get('cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('mswq_session='));
 if(!token)return false;
 const pieces=token.slice(13).split('.');
 if(pieces.length!==2)return false;
 try{
  const payload=new TextDecoder().decode(fromBase64url(pieces[0]));
  const parsed=JSON.parse(payload);
  if(!parsed.exp || parsed.exp<Date.now() || parsed.exp>Date.now()+8*3600000)return false;
  const expected=await hmac(env.SESSION_SECRET||env.ADMIN_PASSWORD+':mswq-v1',pieces[0]);
  const received=fromBase64url(pieces[1]);
  return expected.length===received.length&&expected.every((v,i)=>v===received[i]);
 }catch{return false;}
}
async function newSession(env){
 const expires=Date.now()+8*3600000;
 const payload=base64url(enc(JSON.stringify({exp:expires,nonce:crypto.randomUUID()})));
 return payload+'.'+base64url(await hmac(env.SESSION_SECRET||env.ADMIN_PASSWORD+':mswq-v1',payload));
}
function cookie(token){return 'mswq_session='+token+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800';}
function checkOrigin(req){const origin=req.headers.get('origin');return !origin||origin===new URL(req.url).origin;}
async function parse(req,limit=550000){
 const raw=await req.text();if(raw.length>limit)throw new Error('数据量过大');
 return JSON.parse(raw||'{}');
}
function iso(){return new Date().toISOString();}
function cleanString(x,n=300){return String(x??'').trim().slice(0,n);}
function makeSlug(s){
 let value=cleanString(s,120).toLowerCase().normalize('NFKC').replace(/[^a-z0-9\u4e00-\u9fff_-]+/g,'-').replace(/^-+|-+$/g,'');
 return value || crypto.randomUUID().slice(0,8);
}
function allowedUrl(raw){try{const url=new URL(raw);return ['http:','https:'].includes(url.protocol)}catch{return false;}}
function normalizeItem(incoming,id){
 const kind=['personal','group','document','page','link','bookmarks','profile','html'].includes(incoming.kind)||/^custom_[a-f0-9]{32}$/.test(incoming.kind||'')?incoming.kind:'page';
 const status=incoming.status==='published'?'published':'draft';
 const content=incoming.content&&typeof incoming.content==='object'?incoming.content:{blocks:[]};
 const blocks=Array.isArray(content.blocks)?content.blocks.slice(0,600):[];
 const members=Array.isArray(content.members)?content.members.slice(0,150):[];
 const normalized={...content,blocks,members};
 normalized.subgroupId=/^[a-f0-9-]{36}$/i.test(String(content.subgroupId||''))?String(content.subgroupId):'';
 const safeId=value=>/^[a-f0-9-]{32,40}$/i.test(String(value||''))?String(value):crypto.randomUUID();
 const safeAsset=value=>/^[a-f0-9-]{32,40}$/i.test(String(value||''))?String(value):'';
 if(kind==='bookmarks'){
  normalized.entries=(Array.isArray(content.entries)?content.entries:[]).slice(0,200).map(entry=>({
   id:safeId(entry?.id),title:cleanString(entry?.title,140),url:cleanString(entry?.url,2048),
   note:cleanString(entry?.note,1200),assetId:safeAsset(entry?.assetId)
  }));
 }
 if(kind==='profile'){
  normalized.fields=(Array.isArray(content.fields)?content.fields:[]).slice(0,200).map(entry=>({
   id:safeId(entry?.id),type:['text','link','image','video'].includes(entry?.type)?entry.type:'text',
   label:cleanString(entry?.label,120),value:cleanString(entry?.value,3500),
   assetId:safeAsset(entry?.assetId)
  }));
 }
 return {
   id:id||crypto.randomUUID(),kind,status,
   title:cleanString(incoming.title,160)||'未命名内容',
   slug:makeSlug(incoming.slug||incoming.title),
   description:cleanString(incoming.description,600),
   category:cleanString(incoming.category,80),
   tags:JSON.stringify(Array.isArray(incoming.tags)?incoming.tags.slice(0,20).map(x=>cleanString(x,40)):[]),
   sort_order:Number.isFinite(+incoming.sort_order)?Math.round(+incoming.sort_order):1000,
   thumbnail:cleanString(incoming.thumbnail,240),
   content:JSON.stringify(normalized),
 };
}
function validateSpecialContent(incoming){
 const body=incoming&&typeof incoming==='object'?incoming:{};
 const content=body.content&&typeof body.content==='object'&&!Array.isArray(body.content)?body.content:{};
 if(body.kind==='bookmarks'){
  if(content.entries!==undefined&&!Array.isArray(content.entries))return '网址收藏数据格式错误';
  const entries=content.entries||[];
  if(entries.length>200)return '每个收藏夹最多 200 个网址';
  if(body.status==='published'&&!entries.length)return '请先添加至少一个网址再发布';
  for(const entry of entries){
   if(!entry||typeof entry!=='object')return '收藏网址格式错误';
   if(String(entry.title||'').length>140||String(entry.note||'').length>1200)return '网址名称或备注过长';
   const address=String(entry.url||'').trim();
   if(address&&!allowedUrl(address))return '收藏网址必须是 http:// 或 https:// 开头的完整地址';
   if(body.status==='published'&&(!entry.title?.trim()||!address))return '发布前请填写每个收藏网址的名称和完整链接';
  }
 }
 if(body.kind==='profile'){
  if(content.fields!==undefined&&!Array.isArray(content.fields))return '名片字段格式错误';
  const fields=content.fields||[];
  if(fields.length>200)return '个人名片最多 200 个自定义项目';
  for(const f of fields){
   if(!f||typeof f!=='object')return '名片项目格式错误';
   if(String(f.label||'').length>120||String(f.value||'').length>3500)return '名片项目标签或内容过长';
   if(f.type==='link'&&f.value&&!allowedUrl(String(f.value)))return '名片网址必须使用 http:// 或 https://';
   if(f.type&&!['text','link','image','video'].includes(f.type))return '名片项目类型不支持';
  }
 }
 return '';
}
function mswqReaderAddBackLink(html){
 const home='https://mswq.mosen6266-ms007.workers.dev/';
 if(typeof html!=='string'||!html.toLowerCase().startsWith('<!doctype html>'))throw Error('原版 HTML 内容格式不正确');
 const css='\n.mswq-home-link{display:inline-flex;align-items:center;justify-content:center;width:max-content;max-width:100%;box-sizing:border-box;padding:8px 12px;margin:0 0 8px;color:#f1f1ef;background:#303234;border:1px solid #676a69;border-radius:9px;text-decoration:none;font-size:12px;font-weight:800;line-height:1.35;white-space:nowrap;cursor:pointer}.mswq-home-link:hover{color:#fff;border-color:#94b8a3;background:#3d4841}.mswq-home-link:focus-visible{outline:2px solid #71ce9c;outline-offset:3px}.top>.mswq-home-link{flex-shrink:0;margin:0 6px 0 0}\n';
 // Prefer the exact preceding browser-history entry. For direct/deep links, use the
 // same-origin referrer if available; the site homepage is only the final fallback.
 const backCode='if(document.referrer){if(history.length>1){history.back();return false;}try{var r=new URL(document.referrer);if(r.origin===location.origin&&r.href!==location.href){location.assign(r.href);return false;}}catch(e){}}return true;';
 const link='<a data-mswq-home="true" class="mswq-home-link" href="'+home+'" aria-label="返回" onclick="'+backCode+'">返回</a>';
 if(html.includes('data-mswq-home="true"')){
  const buttonPattern=/<a\s+data-mswq-home="true"[^>]*>[\s\S]*?<\/a>/i;
  if(!buttonPattern.test(html))throw Error('旧版返回按钮无法识别，拒绝覆盖');
  return html.replace(buttonPattern,link);
 }
 if(!html.includes('</style></head>'))throw Error('原版 HTML 缺少样式结束位置');
 let output=html.replace('</style></head>',css+'</style></head>');
 const personal='<div class="reader-header-main">';
 const group='<div class="top">';
 if(output.includes(personal))output=output.replace(personal,personal+link);
 else if(output.includes(group))output=output.replace(group,group+link);
 else throw Error('原版 HTML 顶部导航结构不受支持');
 return output;
}
// Decorate only ONLINE personal-flow pages. Keep original R2 HTML and groups unchanged.
const PERSONAL_SWITCH_STYLE = [
 '#mswqPersonalSwitch{display:flex;align-items:center;gap:8px;max-width:100%;min-height:40px;overflow-x:auto;overflow-y:hidden;white-space:nowrap;padding:4px 0 7px;scrollbar-width:thin;scrollbar-color:#6a6b70 #242527}',
 '#mswqPersonalSwitch[hidden]{display:none!important}',
 '#mswqPersonalSwitch::-webkit-scrollbar{height:6px}#mswqPersonalSwitch::-webkit-scrollbar-thumb{background:#77787b;border-radius:8px}',
 '#mswqPersonalSwitch .mswq-personal-link{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;max-width:260px;min-height:36px;padding:9px 15px;border:1px solid #505155;border-radius:11px;background:#303133;color:#e0e0df;font:850 13px/1.4 Inter,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:background .12s,border-color .12s}',
 '#mswqPersonalSwitch .mswq-personal-link:hover{background:#454649;border-color:#9a9b9d}',
 '#mswqPersonalSwitch .mswq-personal-link[aria-current="page"]{background:#eeeeec;border-color:#eeeeec;color:#161719;cursor:default}',
 '#mswqPersonalSwitch .mswq-personal-link:focus-visible{outline:2px solid #79d9ab;outline-offset:2px}',
 '#flowTabs.mswq-personal-hide-local{display:none!important}',
 '@media(max-width:650px){#mswqPersonalSwitch .mswq-personal-link{max-width:185px;font-size:12px;padding:9px 11px}}'
].join('');
// Online-only download control; the original export remains unchanged.
function decorateReaderDownload(response){
 const link='<a class="mswq-home-link" data-mswq-download="true" href="?download=1" download style="margin:0 6px 8px 0;flex-shrink:0" aria-label="下载 HTML">下载 HTML</a>';
 return new HTMLRewriter().on('a[data-mswq-home="true"]',{element(element){element.after(link,{html:true})}}).transform(response);
}
function decoratePersonalFlowResponse(response,fast=false){
 const rewriter=new HTMLRewriter()
  .on('head',{element(element){
   element.append('<style id="mswq-personal-switch-style">'+PERSONAL_SWITCH_STYLE+'</style>',{html:true});
  }})
  .on('#flowTabs',{element(element){
   element.before('<nav id="mswqPersonalSwitch" aria-label="全部个人流程快速切换" hidden></nav>',{html:true});
  }})
  .on('body',{element(element){
   element.append('<script src="/assets/personal-switch.js" defer></script>',{html:true});
  }});
 // The legacy export includes a full, duplicated offline rendering of the
 // whole flow, then rebuilds it from the embedded pkg JSON on load. On quick
 // switching only, avoid downloading/parsing that duplicate several-MB HTML.
 // The original R2 bytes remain intact, and the normal URL keeps the offline
 // fallback for browsers without JavaScript.
 if(fast)rewriter.on('#flow',{element(element){
  element.setInnerContent('<div class="muted" style="padding:24px;text-align:center">正在打开个人流程…</div>',{html:true});
 }});
 return rewriter.transform(response);
}
function frontTabForItem(item){return ['document','html'].includes(item.kind)?(item.category||(item.kind==='html'?'page':'document')):item.kind;}
function htmlAssetLink(id){return /^[a-f0-9-]{36}$/i.test(String(id||''))?HTML_VIEW_ORIGIN+'/html/'+id+'/':'';}
async function verifyHtmlItem(env,item){
 if(item.kind!=='html')return '';
 const id=JSON.parse(item.content||'{}').htmlAssetId;
 if(!htmlAssetLink(id))return '请选择已上传的 HTML 文件';
 const row=await env.DB.prepare('SELECT mime FROM assets WHERE id=?').bind(id).first();
 return row?.mime==='text/html'?'':'关联的 HTML 文件不存在，请重新选择';
}
function record(r,includeContent=true){
 if(!r)return null;
 const z={id:r.id,kind:r.kind,status:r.status,title:r.title,slug:r.slug,description:r.description,category:r.category,tags:JSON.parse(r.tags||'[]'),sort_order:r.sort_order,thumbnail:r.thumbnail,created_at:r.created_at,updated_at:r.updated_at,version:r.version};
 const data=JSON.parse(r.content||'{}');
 z.subgroupId=/^[a-f0-9-]{36}$/i.test(String(data.subgroupId||''))?String(data.subgroupId):'';
 if(includeContent)z.content=data;
 // Already published, lightweight interactive pages: include their public data
 // in the homepage response to avoid another round trip before opening them.
 else if(['profile','bookmarks','document','link'].includes(r.kind))z.content=data;
 if(r.kind==='html')z.direct_url=htmlAssetLink(data.htmlAssetId);
 else if(!includeContent&&data.openStandalone===true&&typeof data.standaloneUrl==='string'&&allowedUrl(data.standaloneUrl))z.direct_url=data.standaloneUrl;
 return z;
}
async function config(env){
 const rows=await env.DB.prepare('SELECT key,value FROM settings').all();
 const out={brand:'MSWQ',headline:'内容与工具中心',description:'选择你需要查看的流程、剧本或文档',layout:'grid',footer:'',announcement:'',docx_url:'/docx',custom_types:[],hidden_types:[],type_labels:{},deleted_types:[],type_order:[],subgroups:[],item_subgroups:{}};
 for(const {key,value} of rows.results||[]){
  if(key==='custom_types'){
   try{
    const parsed=JSON.parse(value);
    if(Array.isArray(parsed))out.custom_types=parsed.filter(x=>x&&/^custom_[a-f0-9]{32}$/.test(x.id)&&typeof x.name==='string').slice(0,100);
   }catch{}
  }else if(key==='hidden_types'||key==='deleted_types'||key==='type_order'){
   try{
    const parsed=JSON.parse(value);
    if(Array.isArray(parsed))out[key]=[...new Set(parsed.filter(x=>typeof x==='string'&&(/^(?:personal|group|document|page|link|bookmarks|profile)$/.test(x)||/^custom_[a-f0-9]{32}$/.test(x))))].slice(0,150);
   }catch{}
  }else if(key==='subgroups'){
   try{
    const parsed=JSON.parse(value);
    if(Array.isArray(parsed))out.subgroups=parsed.slice(0,200).filter(x=>x&&/^[a-f0-9-]{36}$/i.test(x.id)&&typeof x.category==='string'&&typeof x.name==='string').map(x=>({id:x.id,category:x.category,name:cleanString(x.name,40)}));
   }catch{}
  }else if(key==='item_subgroups'){
   try{
    const parsed=JSON.parse(value);
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)){
     for(const [id,subgroup] of Object.entries(parsed).slice(0,3000)){
      if(/^[a-f0-9-]{36}$/i.test(id)&&(subgroup===''||/^[a-f0-9-]{36}$/i.test(String(subgroup))))out.item_subgroups[id]=String(subgroup);
     }
    }
   }catch{}
  }else if(key==='type_labels'){
   try{
    const parsed=JSON.parse(value);
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)){
     for(const id of Object.keys(CORE_TYPE_LABELS)){
      const name=String(parsed[id]||'').trim();
      if(name&&name.length<=30&&!/[\u0000-\u001f\u007f<>]/.test(name))out.type_labels[id]=name;
     }
    }
   }catch{}
  }else out[key]=value;
 }
 return out;
}
function resolvedItemSubgroup(item,settings){
 if(item&&Object.hasOwn(settings?.item_subgroups||{},item.id)){
  const assigned=settings.item_subgroups[item.id];
  item.subgroupId=assigned;
  if(item.content&&typeof item.content==='object')item.content.subgroupId=assigned;
 }
 return item;
}
async function fetchPublic(env){
 // Fetch independent homepage data in parallel instead of serial round-trips.
 const [items,settings]=await Promise.all([
  env.DB.prepare("SELECT * FROM items WHERE status='published' ORDER BY sort_order ASC, updated_at DESC").all(),
  config(env)
 ]);
 const publicSettings={...settings};delete publicSettings.item_subgroups;
 return {ok:true,settings:publicSettings,items:(items.results||[]).map(r=>resolvedItemSubgroup(record(r,false),settings))};
}
async function saveItem(env,item,old=null) {
 const now=iso();
 if(old) {
   await env.DB.prepare('INSERT INTO revisions(id,item_id,version,data,created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(),old.id,old.version,JSON.stringify(record(old)),now).run();
   await env.DB.prepare('UPDATE items SET kind=?, status=?, title=?, slug=?, description=?, category=?, tags=?, sort_order=?, thumbnail=?, content=?, updated_at=?, version=version+1 WHERE id=? AND version=?')
     .bind(item.kind,item.status,item.title,item.slug,item.description,item.category,item.tags,item.sort_order,item.thumbnail,item.content,now,item.id,old.version).run();
 } else {
   await env.DB.prepare('INSERT INTO items(id,kind,status,title,slug,description,category,tags,sort_order,thumbnail,content,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)')
     .bind(item.id,item.kind,item.status,item.title,item.slug,item.description,item.category,item.tags,item.sort_order,item.thumbnail,item.content,now,now).run();
 }
 return record(await env.DB.prepare('SELECT * FROM items WHERE id=?').bind(item.id).first());
}
async function importBundle(env,body){
 const payload=body?.payload||body;
 const isGroup=Array.isArray(payload.scripts);
 const isPersonal=Array.isArray(payload.flows);
 if(!isGroup&&!isPersonal)throw new Error('导入格式不正确，请从原编辑器导出 JSON 编辑备份');
 const inputs=isGroup?payload.scripts:payload.flows;
 if(inputs.length>100)throw new Error('每次最多导入100个流程');
 const done=[],warnings=[];
 for(const source of inputs){
  const blocks=[];
  for(const step of (source.steps||[]).slice(0,600)){
   const kind=String(step.type||'speech');
   const typemap={speech:'bilingual',note:'hint',wait:'wait',attachment:'file',link:'button',section:'section',text:'text'};
   let converted={id:crypto.randomUUID(),type:typemap[kind]||'text',title:step.title||'',zh:step.contentZh||step.zh||'',en:step.contentForeign||step.en||'',text:step.content||step.text||step.wait||'',seconds:Number(step.seconds)||(String(step.wait||'').includes('分钟')?60*Number.parseFloat(step.wait):Number.parseFloat(step.wait))||60,speakerId:step.memberId||step.speakerId||step.actorId||'',links:step.links||[],assetId:'',files:[]};
   if(step.files?.length){
    for(const file of step.files){
     const entry=payload.attachments?.[file.id];
     if(entry?.data && env.FILES){
      try{
       const raw=entry.data.split(',').pop();
       const bytes=Uint8Array.from(atob(raw),c=>c.charCodeAt(0));
       if(bytes.byteLength>12000000)throw new Error('file too large');
       const assetId=crypto.randomUUID(), key=assetId;
       const mime=/^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain|application\/vnd\.)/.test(file.type||'')?file.type:'application/octet-stream';
       await env.FILES.put(key,bytes,{httpMetadata:{contentType:mime}});
       await env.DB.prepare('INSERT INTO assets(id,name,mime,size,key,created_at) VALUES(?,?,?,?,?,?)').bind(assetId,cleanString(file.name,200),mime,bytes.byteLength,key,iso()).run();
       converted.files.push({id:assetId,name:file.name});
      }catch(e){warnings.push('附件未导入: '+file.name);}
     }else warnings.push('附件需要重新上传: '+file.name);
    }
   }
   blocks.push(converted);
  }
  const members=(source.members||[]).map(m=>({id:String(m.id||crypto.randomUUID()),name:m.name||m.no||'成员',label:m.no||'',role:m.role||'',gender:m.gender||''}));
  const item=normalizeItem({kind:isGroup?'group':'personal',title:source.name||'导入流程',description:source.description||source.note||'',category:source.category||'',tags:source.tags||[],content:{blocks,members,keywords:source.keywords||[],legacyMeta:{navOrder:source.navOrder||[],navDisabled:source.navDisabled||[],customNavGroups:source.customNavGroups||[],lang:source.lang||''},source:'legacy-import'},status:'draft'});
  item.slug+='-'+crypto.randomUUID().slice(0,5);
  done.push(await saveItem(env,item));
 }
 return {ok:true,count:done.length,items:done,warnings};
}

const HTML_PACKAGE_TYPES={
 html:'text/html',htm:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json',
 png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',svg:'image/svg+xml',gif:'image/gif',webp:'image/webp',
 ico:'image/x-icon',avif:'image/avif',bmp:'image/bmp',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',
 otf:'font/otf',eot:'application/vnd.ms-fontobject',wasm:'application/wasm',webmanifest:'application/manifest+json',
 xml:'application/xml',txt:'text/plain',map:'application/json',pdf:'application/pdf',mp3:'audio/mpeg',
 mp4:'video/mp4',webm:'video/webm',wav:'audio/wav',ogg:'audio/ogg'
};
const HTML_PACKAGE_UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function htmlPackagePath(raw){
 if(typeof raw!=='string'||!raw||raw.length>260||/[\u0000-\u001f\u007f?#]/.test(raw)||raw.startsWith('/')||raw.includes('\\')||/^[a-z]:/i.test(raw))return '';
 const bits=raw.split('/');
 if(bits.some(s=>!s||s==='.'||s==='..'||s.length>120))return '';
 return Object.hasOwn(HTML_PACKAGE_TYPES,(bits[bits.length-1].split('.').pop()||'').toLowerCase())?raw:'';
}
function htmlPackageMime(path){
 return HTML_PACKAGE_TYPES[path.split('.').pop().toLowerCase()]||'application/octet-stream';
}
function htmlPackageFileKey(id,version,path){return 'html-packages/'+id+'/'+version+'/'+path;}
function htmlPackageManifestKey(id){return 'html-packages/'+id+'/manifest.json';}
async function htmlPackageManifest(env,id){
 const obj=await env.FILES.get(htmlPackageManifestKey(id));
 if(!obj)return null;
 try{
  const manifest=JSON.parse(await obj.text());
  return manifest&&HTML_PACKAGE_UUID.test(manifest.version)&&manifest.files&&typeof manifest.files==='object'?manifest:null;
 }catch{return null}
}

function imageMime(type){return /^image\/(?:jpeg|png|gif|webp)$/i.test(type);}
function videoMime(type){return /^video\/(?:mp4|webm)$/i.test(type);}
async function serveAsset(env,id,request){
 const row=await env.DB.prepare('SELECT * FROM assets WHERE id=?').bind(id).first();
 if(!row)return fail('文件不存在',404);
 const url=new URL(request.url),download=url.searchParams.get('download')==='1';
 const mime=(imageMime(row.mime)||videoMime(row.mime))?row.mime:'application/octet-stream';
 const total=Number(row.size)||0;
 const canBrowserCache=imageMime(mime)&&!download;
 const tag=canBrowserCache?'"mswq-image-'+id+'-'+total+'-'+(row.created_at||'')+'"':'';
 const tags=(request.headers.get('if-none-match')||'').split(',').map(x=>x.trim().replace(/^W\//i,''));
 if(tag&&tags.includes(tag))return new Response(null,{status:304,headers:{
  'etag':tag,'cache-control':'private, no-cache','x-content-type-options':'nosniff'
 }});
 const rangeHeader=videoMime(mime)&&!download?request.headers.get('range'):null;
 let range=null;
 if(rangeHeader){
  const match=/^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if(!match||(!match[1]&&!match[2]))return new Response(null,{status:416,headers:{'content-range':'bytes */'+total}});
  const start=match[1]?Number(match[1]):Math.max(0,total-Number(match[2]));
  const end=match[2]&&match[1]?Number(match[2]):total-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||start>=total)return new Response(null,{status:416,headers:{'content-range':'bytes */'+total}});
  range={offset:start,length:Math.min(total-1,end)-start+1};
 }
 const obj=await env.FILES.get(row.key,range?{range}:undefined);
 if(!obj)return fail('文件不存在',404);
 const headers=new Headers({
  'content-type':mime,'x-content-type-options':'nosniff',
  'content-security-policy':"default-src 'none'; sandbox",
  'content-disposition':(download||(!imageMime(mime)&&!videoMime(mime))?'attachment':'inline')+"; filename*=UTF-8''"+encodeURIComponent(row.name),
  'cache-control':canBrowserCache?'private, no-cache':'private,no-store',
  'accept-ranges':videoMime(mime)?'bytes':'none'
 });
 if(tag)headers.set('etag',tag);
 if(range){
  headers.set('content-range','bytes '+range.offset+'-'+(range.offset+range.length-1)+'/'+total);
  headers.set('content-length',String(range.length));
 }else headers.set('content-length',String(total));
 return new Response(obj.body,{status:range?206:200,headers});
}
function publicDocxPage(value){
 const response=html(value,true),headers=new Headers(response.headers);
 headers.set('content-security-policy',"default-src 'self' data: blob:; script-src 'unsafe-inline' 'self' blob:; style-src 'unsafe-inline' 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'self'");
 return new Response(value,{status:200,headers});
}

/* Separate icon library and enforced public-site IP allowlist.
   Stored under dedicated keys in the existing R2 bucket, never in assets. */
const ICON_PREFIX='mswq-icons/v1/';
const THUMB_PREFIX='mswq-thumbnails/v1/';
const IP_ACCESS_KEY='mswq-private/ip-allowlist-v1.json';
const IP_UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function normalizedClientIP(value){
 const t=String(value||'').trim();
 if(t.includes(':')){
  if(!/^[0-9a-fA-F:.]+$/.test(t))return '';
  try{
   const host=new URL('http://['+t+']/').hostname;
   return host.startsWith('[')&&host.endsWith(']')?host.slice(1,-1).toLowerCase():'';
  }catch{return ''}
 }
 const parts=t.split('.');
 if(parts.length!==4||parts.some(x=>!/^(?:0|[1-9]\d{0,2})$/.test(x)||Number(x)>255))return '';
 return parts.map(Number).join('.');
}
async function siteIpList(env){
 const object=await env.FILES.get(IP_ACCESS_KEY);
 if(!object)return {ips:[],updatedAt:''};
 try{
  const data=JSON.parse(await object.text());
  if(!Array.isArray(data.ips))return {ips:[],updatedAt:''};
  return {ips:[...new Set(data.ips.map(normalizedClientIP).filter(Boolean))].slice(0,300),updatedAt:String(data.updatedAt||'')};
 }catch{return {ips:[],updatedAt:''}}
}
// Automatic bookmark covers. Fetch public metadata only, without visitor credentials.
function bookmarkPreviewURL(raw,base){
 try{
  const u=new URL(raw,base),h=u.hostname.toLowerCase().replace(/\.$/,'');
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||
   h.length>253||!h.includes('.')||!/[a-z]/.test(h)||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(h)||
   /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(h))return null;
  u.hash='';return u;
 }catch{return null}
}
function bookmarkPublicIP(ip){
 if(/^\d+\.\d+\.\d+\.\d+$/.test(ip)){
  const [a,b,c,d]=ip.split('.').map(Number);
  return [a,b,c,d].every(x=>x>=0&&x<=255)&&a>0&&a<224&&a!==10&&a!==127&&
   !(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&
   !(a===192&&[0,2,88,168].includes(b))&&!(a===198&&[18,19,51].includes(b))&&!(a===203&&b===0&&c===113);
 }
 return /^[23][0-9a-f]{3}:/i.test(ip)&&!/^2001:(?:0*:|db8:|0*2:|0*1[0-9a-f]:)|^2002:/i.test(ip);
}
async function bookmarkPublicDNS(host,signal){
 const lists=await Promise.all(['A','AAAA'].map(async type=>{
  const r=await fetch('https://cloudflare-dns.com/dns-query?name='+encodeURIComponent(host)+'&type='+type,{headers:{accept:'application/dns-json'},redirect:'manual',signal});
  if(!r.ok)throw Error('DNS failure');
  const data=await r.json();if(data.Status!==0)throw Error('DNS failure');
  return (data.Answer||[]).filter(x=>x.type===1||x.type===28).map(x=>String(x.data||''));
 }));
 const ips=lists.flat();return ips.length>0&&ips.every(bookmarkPublicIP);
}
async function bookmarkFetch(raw,signal,origin){
 let target=bookmarkPreviewURL(raw);
 for(let hops=0;hops<4&&target;hops++){
  if(target.origin===origin||!await bookmarkPublicDNS(target.hostname,signal))throw Error('Unsupported host');
  const response=await fetch(target.href,{redirect:'manual',signal,headers:{accept:'text/html,application/xhtml+xml,image/avif,image/webp,image/png,image/jpeg,image/gif,image/x-icon;q=0.9,*/*;q=0.1'}});
  if([301,302,303,307,308].includes(response.status)){
   const next=response.headers.get('location');await response.body?.cancel();
   if(!next)throw Error('Invalid redirect');target=bookmarkPreviewURL(next,target.href);continue;
  }
  if(!response.ok){await response.body?.cancel();throw Error('Preview unavailable')}
  return {response,url:target};
 }
 throw Error('Too many redirects');
}
async function bookmarkReadLimited(response,limit,partial=false){
 if(!partial&&Number(response.headers.get('content-length')||0)>limit){await response.body?.cancel();throw Error('Preview too large')}
 if(!response.body)throw Error('No body');
 const reader=response.body.getReader(),chunks=[];let size=0;
 try{
  for(;;){const {done,value}=await reader.read();if(done)break;
   if(size+value.length>limit){if(!partial)throw Error('Preview too large');chunks.push(value.slice(0,limit-size));size=limit;break}
   chunks.push(value);size+=value.length;if(partial&&size>=limit)break;
  }
 }finally{try{await reader.cancel()}catch{}}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}return bytes;
}
async function bookmarkPreviewCandidates(page,base){
 const og=[],twitter=[],icons=[];
 const rw=new HTMLRewriter().on('meta',{element(e){
  const k=(e.getAttribute('property')||e.getAttribute('name')||'').toLowerCase(),v=e.getAttribute('content');
  if(v&&['og:image','og:image:url','og:image:secure_url'].includes(k))og.push(v);
  if(v&&['twitter:image','twitter:image:src'].includes(k))twitter.push(v);
 }}).on('link',{element(e){
  const rel=(e.getAttribute('rel')||'').toLowerCase().split(/\s+/),href=e.getAttribute('href');
  if(href&&(rel.includes('icon')||rel.includes('apple-touch-icon')))icons.push(href);
 }});
 await rw.transform(new Response(page,{headers:{'content-type':'text/html; charset=utf-8'}})).arrayBuffer();
 return [...new Set([...og.slice(0,2),...twitter.slice(0,1),...icons.slice(0,2),'/favicon.ico'].map(x=>bookmarkPreviewURL(x,base)?.href).filter(Boolean))];
}
async function bookmarkPreview(req){
 const u=new URL(req.url),raw=u.searchParams.get('url')||'';
 if(raw.length>1800)return new Response(null,{status:400});
 const target=bookmarkPreviewURL(raw);if(!target||target.origin===u.origin)return new Response(null,{status:404});
 target.search='';
 const key=new Request(u.origin+'/api/public/bookmark-preview-cache/'+base64url(await digest('bookmark-v2:'+target.href)));
 const cache=caches.default;
 const privateResponse=r=>new Response(r.body,{status:r.status,headers:{'content-type':r.headers.get('content-type')||'image/png','cache-control':r.status===200?'private, max-age=86400':'private, max-age=900','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'"}});
 try{const saved=await cache.match(key);if(saved)return privateResponse(saved)}catch{}
 const signal=AbortSignal.timeout(9000),allowed=new Set(['image/png','image/jpeg','image/webp','image/gif','image/avif','image/x-icon','image/vnd.microsoft.icon']);
 const mime=r=>(r.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
 const asImage=async r=>{const type=mime(r);if(!allowed.has(type)){await r.body?.cancel();return null}const bytes=await bookmarkReadLimited(r,1800000);return bytes.length?new Response(bytes,{headers:{'content-type':type,'cache-control':'public, max-age=604800'}}):null};
 let image=null,candidates=[new URL('/favicon.ico',target).href];
 try{
  const page=await bookmarkFetch(target.href,signal,u.origin),type=mime(page.response);
  if(allowed.has(type))image=await asImage(page.response);
  else if(type==='text/html'||type==='application/xhtml+xml'){
   const bytes=await bookmarkReadLimited(page.response,160000,true);
   candidates=await bookmarkPreviewCandidates(new TextDecoder().decode(bytes),page.url.href);
  }else await page.response.body?.cancel();
 }catch{}
 for(const candidate of candidates){
  if(image||signal.aborted)break;
  try{image=await asImage((await bookmarkFetch(candidate,signal,u.origin)).response)}catch{}
 }
 if(!image)image=new Response(null,{status:404,headers:{'cache-control':'public, max-age=1800'}});
 try{await cache.put(key,image.clone())}catch{}
 return privateResponse(image);
}
function protectedPublicPath(path){
 return path==='/'||path.startsWith('/view/')||path==='/docx'||path==='/docx/'||
  path==='/api/public'||path.startsWith('/api/public/')||path.startsWith('/api/docx/')||
  path.startsWith('/api/asset/')||path.startsWith('/api/icon/');
}
function deniedForIp(ip){
 return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>访问受限</title><body style="font:16px system-ui,sans-serif;background:#141516;color:#f2f2f2;padding:clamp(30px,8vw,100px);text-align:center"><h1>403 · 当前 IP 未获授权</h1><p>此网站仅允许管理员加入白名单的 IP 访问。</p><p style="color:#aab0b2">当前访问 IP：'+ip.replace(/[<&"']/g,'')+'</p><p>请联系管理员添加后重新访问。</p></body></html>',{
  status:403,headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','vary':'CF-Connecting-IP'}
 });
}
function iconKey(id){return ICON_PREFIX+id;}
function iconRecord(obj){
 const id=String(obj.key||'').slice(ICON_PREFIX.length);
 return {id,name:String(obj.customMetadata?.name||'图片'),mime:String(obj.httpMetadata?.contentType||'image/png'),
  size:obj.size||0,created_at:obj.customMetadata?.createdAt||'',url:'/api/icon/'+id};
}
async function iconFile(env,id,req){
 if(!IP_UUID.test(id))return fail('图标不存在',404);
 const object=await env.FILES.get(iconKey(id));
 if(!object)return fail('图标不存在',404);
 const mime=object.httpMetadata?.contentType||'application/octet-stream';
 if(!imageMime(mime))return fail('不是可预览的图片',415);
 const download=new URL(req.url).searchParams.get('download')==='1';
 const tag='"mswq-icon-'+id+'-'+String(object.etag||'')+'"';
 const cache=download?'private,no-store':'private, no-cache';
 const tags=(req.headers.get('if-none-match')||'').split(',').map(x=>x.trim().replace(/^W\//i,''));
 if(!download&&tags.includes(tag))return new Response(null,{status:304,headers:{
  'etag':tag,'cache-control':cache,'x-content-type-options':'nosniff'
 }});
 return new Response(req.method==='HEAD'?null:object.body,{headers:{
  'content-type':mime,'x-content-type-options':'nosniff','cache-control':cache,'etag':tag,
  'content-disposition':download?'attachment; filename*=UTF-8\''+'\''+encodeURIComponent(object.customMetadata?.name||id+'.png'):'inline'
 }});
}

// Server-stored small previews. The original R2 objects are never modified.
// Admin-only route: thumbnails are not exposed through the public IP-gated API.
async function handleAdminThumbnail(env,req,kind,id){
 if(!IP_UUID.test(id)||!['assets','icons'].includes(kind))return fail('预览编号无效',400);
 const img=kind==='icons'?await env.FILES.head(iconKey(id)):
   await env.DB.prepare('SELECT mime FROM assets WHERE id=?').bind(id).first();
 if(!img||(kind==='assets'&&!imageMime(img.mime)))return fail('图片素材不存在',404);
 if(kind==='icons'&&!imageMime(img.httpMetadata?.contentType||''))return fail('图标不存在',404);
 const key=THUMB_PREFIX+kind+'/'+id+'.webp';
 if(req.method==='PUT'){
  if(req.headers.get('content-type')!=='image/webp')return fail('只接受 WebP 缩略图',415);
  if(Number(req.headers.get('content-length')||0)>300000)return fail('缩略图尺寸超限',413);
  const bytes=new Uint8Array(await req.arrayBuffer());
  const sig=new TextDecoder().decode(bytes.slice(0,12));
  if(bytes.length<32||bytes.length>300000||sig.slice(0,4)!=='RIFF'||sig.slice(8,12)!=='WEBP')return fail('缩略图文件无效',400);
  await env.FILES.put(key,bytes,{httpMetadata:{contentType:'image/webp'}});
  return out({ok:true,id,size:bytes.byteLength});
 }
 if(!['GET','HEAD'].includes(req.method))return fail('不支持的操作',405);
 const obj=await env.FILES.get(key);
 if(!obj)return fail('预览尚未生成',404);
 const etag='"mswq-thumb-'+id+'-'+String(obj.etag||'')+'"';
 const headers={'content-type':'image/webp','cache-control':'private, no-cache','etag':etag,'x-content-type-options':'nosniff'};
 if((req.headers.get('if-none-match')||'').split(',').map(x=>x.trim().replace(/^W\//i,'')).includes(etag))
  return new Response(null,{status:304,headers});
 return new Response(req.method==='HEAD'?null:obj.body,{status:200,headers});
}

async function handler(req,env){
 const url=new URL(req.url),p=url.pathname,method=req.method;
 if(p===TG_HOOK)return tgWebhook(req,env);
 if(p===HP_HOOK)return hpWebhook(req,env);
 if(p===MM_HOOK)return mmWebhook(req,env);
 if(p===IP_BOT_HOOK)return ipBotWebhook(req,env);
 if(p===MM_CB)return mmOAuthCallback(req,env);
 // Admin APIs remain reachable so administrators can safely change access IPs.
 if(protectedPublicPath(p)){
  const ip=normalizedClientIP(req.headers.get('cf-connecting-ip'));
  const policy=await siteIpList(env);
  if(!ip||!policy.ips.includes(ip))return deniedForIp(ip||'未知');
 }
 // Previously copied root template URLs now use the same MSWQ frame as new links.
 // Bare /docx (or /docx?embed=1) remains the underlying read-only workspace.
 if(method==='GET'&&p==='/'&&/^[a-f0-9-]{16,60}$/i.test(url.searchParams.get('template')||''))return html(ASSETS.html);
 // Render all published content within the MSWQ shell; the frontend selects the
 // full-width embedded DOCX view without redirecting or creating another tab.
 // Legacy flows use the exact exported HTML instead of being redrawn by the generic reader.
 if(method==='GET'&&p.startsWith('/view/')){
  const slug=decodeURIComponent(p.slice('/view/'.length));
  const item=await env.DB.prepare("SELECT id,kind,status,title,content,version FROM items WHERE slug=? AND status='published'").bind(slug).first();
  const downloadReader=url.searchParams.get('download')==='1';
  if(downloadReader&&(!item||!['personal','group'].includes(item.kind)))return fail('未找到已发布的个人流程或群剧本',404);
  if(item?.kind==='html'){
   const direct=htmlAssetLink(JSON.parse(item.content||'{}').htmlAssetId);
   return direct?Response.redirect(direct,302):fail('HTML 页面缺少有效文件',404);
  }
  if(item&&['personal','group'].includes(item.kind)){
   const exact=await env.FILES.get('published-readers/'+item.id+'.html');
   if(exact){
    const signature=base64url(await digest(item.title+'\0'+item.content));
    let validExport=exact.customMetadata?.signature===signature&&exact.customMetadata?.kind===item.kind;
    // Renaming a card or changing its subgroup must not invalidate an unchanged
    // original HTML export. Validate the historic signed version AND require the
    // exported content to match the current functional content exactly.
    if(!validExport&&exact.customMetadata?.kind===item.kind){
     const storedVersion=Number(exact.customMetadata.version);
     if(Number.isSafeInteger(storedVersion)&&storedVersion>0&&storedVersion<item.version){
      const previous=await env.DB.prepare(
       'SELECT data FROM revisions WHERE item_id=? AND version=? ORDER BY created_at DESC LIMIT 1'
      ).bind(item.id,storedVersion).first();
      if(previous?.data){
       try{
        const original=JSON.parse(previous.data);
        const currentContent=JSON.parse(item.content||'{}');
        const before={...(original.content||{})},after={...currentContent};
        // subgroupId is a card-display property; never part of the flow script.
        delete before.subgroupId;delete after.subgroupId;
        validExport=original.kind===item.kind&&
          JSON.stringify(before)===JSON.stringify(after)&&
          base64url(await digest(original.title+'\0'+JSON.stringify(original.content||{})))===exact.customMetadata.signature;
       }catch{validExport=false}
      }
     }
    }
    if(validExport){
     if(downloadReader){
      const filename=(String(item.title||'MSWQ').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g,'_').trim().slice(0,120)||'MSWQ')+'.html';
      return new Response(exact.body,{status:200,headers:{
       'content-type':'text/html; charset=utf-8',
       'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filename),
       'cache-control':'private, no-store','x-content-type-options':'nosniff',
       'referrer-policy':'no-referrer'
      }});
     }
     const fast=item.kind==='personal'&&url.searchParams.get('fast')==='1';
     const embedded=fast&&url.searchParams.get('embedded')==='1';
     // Only signed/versioned navigation URLs are cacheable. An updated item
     // receives a new versioned URL, so buttons immediately show new content.
     const stableVersion=fast&&url.searchParams.get('v')===String(item.version);
     // Browser-only caching with mandatory revalidation: this must never be
     // cached by a shared CDN, and the Worker IP access gate still runs first.
     const cachePolicy='private, no-cache';
     const etag='"mswq-'+item.id+'-'+String(exact.etag||'')+'-'+String(item.version)+'-'+(fast?'fast':'full')+'-download-ui1"';
     const headers={
      'content-type':'text/html; charset=utf-8','cache-control':cachePolicy,
      'etag':etag,'x-content-type-options':'nosniff',
      'referrer-policy':'strict-origin-when-cross-origin',
      'content-security-policy':item.kind==='personal'
       ?"default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline' 'self'; img-src 'self' data: blob: https:; media-src data: blob: https:; font-src 'self' data:; connect-src 'self' data: blob:; prefetch-src 'self'; frame-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
       :"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob: https:; media-src data: blob: https:; font-src 'self' data:; connect-src data: blob:; frame-src data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
     };
     if(req.headers.get('if-none-match')?.split(',').map(x=>x.trim().replace(/^W\//i,'')).includes(etag)){
      return new Response(null,{status:304,headers});
     }
     if(embedded)headers['content-security-policy']=headers['content-security-policy'].replace("frame-ancestors 'none'","frame-ancestors 'self'");
     const originalResponse=new Response(exact.body,{status:200,headers});
     const online=decorateReaderDownload(originalResponse);
     return item.kind==='personal'?decoratePersonalFlowResponse(online,fast):online;
    }
   }
  }
 }
 if(method==='GET'&&p.startsWith('/view/')&&url.searchParams.get('download')==='1')
  return fail('当前内容没有与最新发布版本一致的原版 HTML，请管理员在原编辑器重新发布一次后下载',409);
 if(method==='GET'&&(p==='/'||p==='/admin'||p==='/admin/'||p.startsWith('/view/')))return html(ASSETS.html);
 if(method==='GET'&&p==='/assets/app.js')return serveStaticBrowserAsset(req,ASSETS.js,'application/javascript; charset=utf-8');
 if(method==='GET'&&p==='/assets/package-upload.js')return serveStaticBrowserAsset(req,ASSETS.packageUpload,'application/javascript; charset=utf-8');
 if(method==='GET'&&p==='/assets/html-package-ui.js')return serveStaticBrowserAsset(req,ASSETS.packageUI,'application/javascript; charset=utf-8');
 if(method==='GET'&&p==='/assets/app.css')return serveStaticBrowserAsset(req,ASSETS.css,'text/css; charset=utf-8');
 if(method==='GET'&&p==='/assets/personal-switch.js')return serveStaticBrowserAsset(req,ASSETS.personalSwitch,'application/javascript; charset=utf-8');
 if(method==='GET'&&p==='/assets/legacy-bridge.js')return serveStaticBrowserAsset(req,ASSETS.bridge,'application/javascript; charset=utf-8');
 if(method==='GET'&&(p==='/docx'||p==='/docx/')){
  if(url.searchParams.get('embed')!=='1'&&/^[a-f0-9-]{16,60}$/i.test(url.searchParams.get('template')||''))return html(ASSETS.html);
  return publicDocxPage(ASSETS.docx);
 }
 if(method==='GET'&&p==='/api/docx/session')return out({admin:false});
 // Public DOCX templates are served locally from MSWQ's own D1/KV, not through MS_KHMB.
 if(p.startsWith('/api/docx/')){
  if(method!=='GET')return fail('公开文档服务不支持管理操作',405);
  if(!/^\/api\/docx\/templates(?:\/[a-f0-9-]{16,60}\/(?:docx|version))?$/.test(p))return fail('文档接口不存在',404);
  if(!env.DOCX_DB||!env.DOCX_KV)return fail('MSWQ DOCX 独立模板存储未连接',503);
  const localPath=p.replace('/api/docx/','/api/');
  const target=new URL(localPath+url.search,url.origin);
  return DOCX_ADMIN_BACKEND.fetch(new Request(target,{method:'GET'}),{DB:env.DOCX_DB,KHMB:env.DOCX_KV},{});
 }
 if(method==='GET'&&p==='/api/health')return out({ok:true,app:'MSWQ',version:'1.5.3',testMode:false,twoFactor:true});
 if(method==='GET'&&p==='/api/public/bookmark-preview')return bookmarkPreview(req);
 if(method==='GET'&&p==='/api/public')return out(await fetchPublic(env));
 if(method==='GET'&&p.startsWith('/api/public/item/')){
  const slug=decodeURIComponent(p.slice('/api/public/item/'.length));
  const [row,settings]=await Promise.all([
   env.DB.prepare("SELECT * FROM items WHERE slug=? AND status='published'").bind(slug).first(),
   config(env)
  ]);
  return row?out({ok:true,item:resolvedItemSubgroup(record(row),settings)}):fail('页面不存在或尚未发布',404);
 }
 const htmlCover=p.match(/^\/api\/asset\/html-icon\/([a-f0-9-]{36})$/i);
 if(htmlCover&&['GET','HEAD'].includes(method)&&HTML_PACKAGE_UUID.test(htmlCover[1])){
  const obj=await env.FILES.get('html-tool-icons/'+htmlCover[1]);
  const mime=obj?.httpMetadata?.contentType||'';
  if(!obj||!imageMime(mime))return fail('尚未设置 HTML 图标',404);
  return new Response(method==='HEAD'?null:obj.body,{headers:{'content-type':mime,'cache-control':'private, no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"}});
 }
 if(['GET','HEAD'].includes(method)&&p.startsWith('/api/asset/'))return serveAsset(env,p.split('/').pop(),req);
 if(['GET','HEAD'].includes(method)&&p.startsWith('/api/icon/'))return iconFile(env,p.split('/').pop(),req);
 if(method==='POST'&&p==='/api/admin/login'){
  if(MSWQ_TEST_OPEN_ADMIN)return out({ok:true,testMode:true});
  if(!checkOrigin(req))return fail('请求来源不合法',403);
  if(!env.ADMIN_PASSWORD||!env.ADMIN_TOTP_SECRET)return fail('管理员双重验证配置未就绪，请联系管理员',503);
  const ip=req.headers.get('cf-connecting-ip')||'unknown';
  const ipHash=base64url(await digest('mswq-'+ip));
  let row=await env.DB.prepare('SELECT * FROM login_attempts WHERE ip=?').bind(ipHash).first();
  if(row?.locked_until>Date.now())return fail('尝试次数过多，请稍后重试',429);
  const body=await parse(req,10000);
  const matched=await sameSecret(String(body.password||''),env.ADMIN_PASSWORD);
  const twoFactor=matched&&await googleTotpValid(env.ADMIN_TOTP_SECRET,body.code);
  if(!matched||!twoFactor){
   const failures=(row?.failures||0)+1, lock=failures>=8?Date.now()+15*60000:0;
   await env.DB.prepare('INSERT INTO login_attempts(ip,failures,locked_until) VALUES(?,?,?) ON CONFLICT(ip) DO UPDATE SET failures=excluded.failures,locked_until=excluded.locked_until').bind(ipHash,failures,lock).run();
   return fail('管理员密码或谷歌动态验证码错误',401);
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE ip=?').bind(ipHash).run();
  return out({ok:true},200, {'set-cookie':cookie(await newSession(env))});
 }
 if(p.startsWith('/api/admin/')||p==='/admin/legacy-editor'||p==='/admin/docx-editor'){
  if(!MSWQ_TEST_OPEN_ADMIN && !await sessionValid(req,env))return fail('请先登录管理后台',401);
  if(!['GET','HEAD'].includes(method)&&!checkOrigin(req))return fail('请求来源不合法',403);
 }
 if(method==='GET'&&p==='/admin/legacy-editor'){
  // IMPORTANT: the legacy editor contains literal </body> sequences inside
  // exported reader HTML template strings. Inject ONLY at the final real
  // closing body tag; replacing the first match corrupts the editor scripts.
  const injected=ASSETS.legacy.replace(/<\/body>\s*<\/html>\s*$/i,'<script src="/assets/legacy-bridge.js" defer></script></body></html>');
  return adminEmbeddedHtml(injected);
 }
 if(method==='GET'&&p==='/admin/docx-editor'){
  // Always show edit/upload tools on MSWQ, but preserve the public visitor edition.
  const docx=ASSETS.docx
   .replace(/<style id="mswq-docx-public-only">[\s\S]*?<\/style>/,'')
   .replaceAll('/api/docx/','/api/admin/docx/')
   .replace(/\/api\/(login|logout|password|order)(?=[^a-zA-Z]|$)/g,'/api/admin/docx/$1')
   .replace('state.isAdmin=false;','state.isAdmin=true;')
   .replace("state.adminToken=sessionStorage.getItem('ms_khmb_admin_token')||'';","state.adminToken='';")
   .replace('</head>','<style>#adminToggle,#adminPassword,#adminLogout{display:none!important}</style></head>');
  return adminEmbeddedHtml(docx);
 }
 if(p.startsWith('/api/admin/docx/')){
  const apiPath=p.replace('/api/admin/docx/','/api/');
  if(method==='GET'&&apiPath==='/api/session')return out({admin:true});
  if(['/api/login','/api/logout','/api/password'].includes(apiPath))return fail('MSWQ 测试后台无须此操作',404);
  const validTemplate=/^\/api\/templates(?:\/[a-f0-9-]{16,60}(?:\/(?:docx|version|rollback))?)?$/i.test(apiPath);
  if(!validTemplate&&apiPath!=='/api/order')return fail('DOCX 管理接口不存在',404);
  if(!['GET','POST','PUT','PATCH','DELETE'].includes(method))return fail('不支持的方法',405);
  if(!env.DOCX_DB||!env.DOCX_KV)return fail('MSWQ DOCX 独立模板存储未连接',503);
  const target=new URL(apiPath+url.search,url.origin);
  return DOCX_ADMIN_BACKEND.fetch(new Request(target,req),{DB:env.DOCX_DB,KHMB:env.DOCX_KV},{});
 }


 if(p===IP_BOT_API)return ipBotAdmin(req,env);
 if(method==='GET'&&p==='/api/admin/ip-access'){
  const policy=await siteIpList(env);
  return out({ok:true,...policy,currentIp:normalizedClientIP(req.headers.get('cf-connecting-ip'))||''});
 }
 if(method==='PUT'&&p==='/api/admin/ip-access'){
  const body=await parse(req,50000);
  if(!Array.isArray(body.ips)||body.ips.length>300)return fail('IP 白名单必须为数组，最多 300 个',400);
  const ips=[];
  for(const raw of body.ips){
   const ip=normalizedClientIP(raw);
   if(!ip)return fail('IP 格式无效：'+cleanString(raw,80),400);
   if(!ips.includes(ip))ips.push(ip);
  }
  const {obj,data}=await ipPolicyForWrite(env);
  if(typeof body.expectedUpdatedAt==='string'&&body.expectedUpdatedAt!==String(data.updatedAt||''))return fail('白名单已更新，请刷新后重试',409);
  const updatedAt=ipNextTime(data.updatedAt);
  const saved=await env.FILES.put(IP_ACCESS_KEY,JSON.stringify({...data,ips,updatedAt}),{httpMetadata:{contentType:'application/json'},onlyIf:ipConditional(obj)});
  if(!saved)return fail('白名单已更新，请刷新后重试',409);
  return out({ok:true,ips,updatedAt,currentIp:normalizedClientIP(req.headers.get('cf-connecting-ip'))||''});
 }
 if(method==='GET'&&p==='/api/admin/icons'){
  let cursor,icons=[];
  do{
   const x=await env.FILES.list({prefix:ICON_PREFIX,limit:500,cursor,include:['httpMetadata','customMetadata']});
   icons.push(...(x.objects||[]).filter(item=>IP_UUID.test(item.key.slice(ICON_PREFIX.length))).map(iconRecord));
   cursor=x.truncated?x.cursor:null;
  }while(cursor&&icons.length<1000);
  icons.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
  return out({ok:true,icons});
 }
 if(method==='POST'&&p==='/api/admin/icons'){
  const name=cleanString(decodeURIComponent(req.headers.get('x-file-name')||'图标.png'),200);
  const mime=cleanString(req.headers.get('content-type')||'',80);
  if(!imageMime(mime))return fail('仅支持 PNG、JPG、WEBP、GIF 图片',415);
  if(Number(req.headers.get('content-length')||0)>12000000)return fail('图片不能超过 12MB',413);
  const bytes=await req.arrayBuffer();
  if(!bytes.byteLength||bytes.byteLength>12000000)return fail('图片必须是非空文件，且不能超过 12MB',413);
  const id=crypto.randomUUID(),createdAt=iso();
  await env.FILES.put(iconKey(id),bytes,{httpMetadata:{contentType:mime},customMetadata:{name,createdAt}});
  return out({ok:true,icon:{id,name,mime,size:bytes.byteLength,created_at:createdAt,url:'/api/icon/'+id}},201);
 }
 if(method==='POST'&&p==='/api/admin/icons/import'){
  const body=await parse(req,2000),sourceId=String(body.assetId||'');
  if(!IP_UUID.test(sourceId))return fail('请选择有效的文件素材图片',400);
  const src=await env.DB.prepare('SELECT * FROM assets WHERE id=?').bind(sourceId).first();
  if(!src||!imageMime(src.mime))return fail('来源素材不存在或不是图片',404);
  if(Number(src.size)>12000000)return fail('图片不能超过 12MB',413);
  const object=await env.FILES.get(src.key);
  if(!object)return fail('来源素材缺失',404);
  const id=crypto.randomUUID(),createdAt=iso(),bytes=await object.arrayBuffer();
  await env.FILES.put(iconKey(id),bytes,{httpMetadata:{contentType:src.mime},customMetadata:{name:src.name,createdAt}});
  return out({ok:true,icon:{id,name:src.name,mime:src.mime,size:bytes.byteLength,created_at:createdAt,url:'/api/icon/'+id}},201);
 }
 const thumbnail=p.match(/^\/api\/admin\/thumb\/(assets|icons)\/([a-f0-9-]{36})$/i);
 if(thumbnail)return handleAdminThumbnail(env,req,thumbnail[1],thumbnail[2]);
 const iconAdminFile=p.match(/^\/api\/admin\/icons\/([a-f0-9-]{36})\/file$/i);
 if(iconAdminFile&&['GET','HEAD'].includes(method))return iconFile(env,iconAdminFile[1],req);
 const assetAdminFile=p.match(/^\/api\/admin\/assets\/([a-f0-9-]{36})\/file$/i);
 if(assetAdminFile&&['GET','HEAD'].includes(method))return serveAsset(env,assetAdminFile[1],req);
 const iconToDelete=p.match(/^\/api\/admin\/icons\/([a-f0-9-]{36})$/i);
 if(iconToDelete&&method==='DELETE'){
  const id=iconToDelete[1];
  if(!IP_UUID.test(id))return fail('图标不存在',404);
  const obj=await env.FILES.head(iconKey(id));
  if(!obj)return fail('图标不存在',404);
  const ref=await env.DB.prepare('SELECT id FROM items WHERE thumbnail LIKE ? LIMIT 1').bind('%/api/icon/'+id+'%').first();
  if(ref)return fail('此图标正在被前台卡片使用，请先更换该卡片封面',409);
  await Promise.all([env.FILES.delete(iconKey(id)),env.FILES.delete(THUMB_PREFIX+'icons/'+id+'.webp')]);
  return out({ok:true});
 }

 if(method==='GET'&&p==='/api/admin/backup/export')return mswqFullBackupResponse(env);
 if(method==='GET'&&p==='/api/admin/backup/inventory')return mswqBackupInventoryResponse(env);
 if(p===TG_IP_API)return tgIpAdmin(req,env);
 if(p==='/api/admin/telegram-calculator')return tgAdmin(req,env);
 if(p==='/api/admin/telegram-holiday')return hpAdmin(req,env);
 if(p===MM_API)return mmAdmin(req,env);
 if(method==='GET'&&p==='/api/admin/me')return out({ok:true,admin:true,twoFactor:true});
 if(method==='POST'&&p==='/api/admin/logout')return out({ok:true},200,{'set-cookie':'mswq_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'});
 if(method==='POST'&&p==='/api/admin/types'){
  const body=await parse(req,10000),settings=await config(env),bad=checkTypeName(settings,'',body?.name);
  if(bad)return fail(bad,400);
  if(settings.custom_types.length>=100)return fail('自定义分类最多100个',409);
  const type={id:'custom_'+crypto.randomUUID().replace(/-/g,''),name:String(body.name).trim()};
  const custom_types=[...settings.custom_types,type];
  const type_order=[...new Set([...settings.type_order,...allTypeIds(settings)])].filter(id=>!settings.deleted_types.includes(id)).concat(type.id);
  await env.DB.batch([
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('custom_types',JSON.stringify(custom_types)),
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('type_order',JSON.stringify(type_order))
  ]);
  return out({ok:true,type,custom_types,type_order},201);
 }
 if(method==='PUT'&&p==='/api/admin/types/name'){
  const body=await parse(req,10000),id=String(body?.id||''),settings=await config(env);
  if(!allTypeIds(settings).includes(id))return fail('分类不存在',404);
  const bad=checkTypeName(settings,id,body?.name);if(bad)return fail(bad,400);
  const name=String(body.name).trim();
  let custom_types=settings.custom_types,type_labels=settings.type_labels;
  if(Object.hasOwn(CORE_TYPE_LABELS,id)){
   type_labels={...settings.type_labels,[id]:name};
   await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('type_labels',JSON.stringify(type_labels)).run();
  }else{
   custom_types=settings.custom_types.map(x=>x.id===id?{...x,name}:x);
   await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('custom_types',JSON.stringify(custom_types)).run();
  }
  return out({ok:true,custom_types,type_labels});
 }
 if(method==='PUT'&&p==='/api/admin/types/order'){
  const body=await parse(req,12000),settings=await config(env),order=body?.order;
  const ids=allTypeIds(settings).filter(id=>!settings.deleted_types.includes(id));
  if(!Array.isArray(order)||order.length!==ids.length||new Set(order).size!==ids.length||!ids.every(id=>order.includes(id)))return fail('分类已变化，请刷新后重试',409);
  await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('type_order',JSON.stringify(order)).run();
  return out({ok:true,type_order:order});
 }
 if(method==='PUT'&&p==='/api/admin/types/restore'){
  const body=await parse(req,10000),id=String(body?.id||''),settings=await config(env);
  if(!allTypeIds(settings).includes(id)||!settings.deleted_types.includes(id))return fail('没有找到已删除分类',404);
  const deleted_types=settings.deleted_types.filter(x=>x!==id),hidden_types=settings.hidden_types.filter(x=>x!==id);
  const active=allTypeIds(settings).filter(x=>!settings.deleted_types.includes(x)&&x!==id);
  const type_order=[...new Set([...settings.type_order,...active])].filter(x=>active.includes(x)).concat(id);
  await env.DB.batch([
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('deleted_types',JSON.stringify(deleted_types)),
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('hidden_types',JSON.stringify(hidden_types)),
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('type_order',JSON.stringify(type_order))
  ]);
  return out({ok:true,deleted_types,hidden_types,type_order});
 }
 if(method==='PUT'&&p==='/api/admin/types/visibility'){
  const body=await parse(req,10000),id=String(body?.id||''),hidden=body?.hidden,settings=await config(env);
  if(typeof hidden!=='boolean')return fail('请选择显示或隐藏',400);
  if(!allTypeIds(settings).includes(id)||settings.deleted_types.includes(id))return fail('分类不存在',404);
  const hidden_types=[...new Set(hidden?[...settings.hidden_types,id]:settings.hidden_types.filter(x=>x!==id))];
  await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('hidden_types',JSON.stringify(hidden_types)).run();
  return out({ok:true,hidden_types});
 }
 const typeDelete=p.match(/^\/api\/admin\/types\/(personal|group|document|page|link|bookmarks|profile|custom_[a-f0-9]{32})$/);
 if(method==='DELETE'&&typeDelete){
  const id=typeDelete[1],settings=await config(env);
  if(!allTypeIds(settings).includes(id))return fail('分类不存在',404);
  if(settings.deleted_types.includes(id))return fail('分类已删除',409);
  const deleted_types=[...settings.deleted_types,id],type_order=settings.type_order.filter(x=>x!==id);
  await env.DB.batch([
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('deleted_types',JSON.stringify(deleted_types)),
   env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('type_order',JSON.stringify(type_order))
  ]);
  return out({ok:true,deleted_types,type_order});
 }
 if(method==='PUT'&&p==='/api/admin/items/order'){
  const body=await parse(req,180000);
  const category=String(body?.category||''),order=body?.order,versions=body?.versions;
  if(!/^(?:personal|group|document|page|link|bookmarks|profile|custom_[a-f0-9]{32})$/.test(category))return fail('分类编号不正确',400);
  if(!Array.isArray(order)||order.length<2||order.length>500||order.some(id=>!(/^[a-f0-9-]{36}$/i.test(String(id))))||new Set(order).size!==order.length)return fail('排序内容列表无效',400);
  if(!versions||typeof versions!=='object'||Array.isArray(versions))return fail('排序版本信息缺失，请刷新列表',400);
  const existing=await env.DB.prepare('SELECT id,kind,category,version,sort_order FROM items').all();
  const group=(existing.results||[]).filter(item=>frontTabForItem(item)===category);
  if(group.length!==order.length||!group.every(item=>order.includes(item.id)))return fail('分类中的内容已变化，请刷新内容列表后重试',409);
  if(group.some(item=>!Number.isInteger(versions[item.id])||versions[item.id]!==item.version))return fail('有内容已被其他操作修改，请刷新后重新排序',409);
  const byId=new Map(group.map(item=>[item.id,item]));
  const statements=order.map((id,i)=>env.DB.prepare('UPDATE items SET sort_order=?, version=version+1 WHERE id=? AND version=?')
   .bind((i+1)*10,id,byId.get(id).version));
  const results=await env.DB.batch(statements);
  if(results.some(result=>Number(result.meta?.changes??0)!==1))return fail('排序更新未完全成功，请刷新列表核对',409);
  return out({ok:true,category,order});
 }
 // Assign card to a child group without touching its content or version.
 // This preserves signed original reader HTML and unchanged shared links.
 if(method==='PUT'&&p==='/api/admin/items/subgroup'){
  const body=await parse(req,3000),id=String(body?.itemId||''),
   subgroupId=String(body?.subgroupId??''),expected=String(body?.expectedSubgroupId??'');
  if(!/^[a-f0-9-]{36}$/i.test(id)||subgroupId&&!/^[a-f0-9-]{36}$/i.test(subgroupId)||
      expected&&!/^[a-f0-9-]{36}$/i.test(expected))return fail('无效的工具或子分组编号',400);
  const row=await env.DB.prepare('SELECT id,kind,category,content FROM items WHERE id=?').bind(id).first();
  if(!row)return fail('找不到这个工具，请刷新列表',404);
  const settings=await config(env),category=frontTabForItem(row);
  if(subgroupId&&!settings.subgroups.some(g=>g.id===subgroupId&&g.category===category))return fail('目标子分组不属于当前主分类',400);
  const existing=resolvedItemSubgroup(record(row,false),settings).subgroupId;
  if(existing!==expected)return fail('该工具已被其他操作移动，请刷新后重试',409);
  if(existing===subgroupId)return out({ok:true,itemId:id,subgroupId});
  const updated={...settings.item_subgroups,[id]:subgroupId};
  await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .bind('item_subgroups',JSON.stringify(updated)).run();
  return out({ok:true,itemId:id,subgroupId});
 }
 // Cover-only update: no content, title or other private fields are read or rewritten.
 const coverMatch=p.match(/^\/api\/admin\/items\/([a-f0-9-]{32,40})\/cover$/i);
 if(method==='PUT'&&coverMatch){
  const id=coverMatch[1],body=await parse(req,4000);
  if(typeof body?.thumbnail!=='string'||!Number.isSafeInteger(body.version)||body.version<1)return fail('封面参数无效',400);
  const thumbnail=body.thumbnail.trim();
  if(thumbnail.length>240||thumbnail&&!/^\/api\/(?:icon|asset)\/[a-f0-9-]{36}$/i.test(thumbnail)&&!allowedUrl(thumbnail))return fail('图片地址无效',400);
  const old=await env.DB.prepare('SELECT thumbnail,version FROM items WHERE id=?').bind(id).first();
  if(!old)return fail('内容不存在',404);
  if(old.version!==body.version)return fail('版本已更新，请刷新后重试',409);
  if((old.thumbnail||'')===thumbnail)return out({ok:true,thumbnail,version:old.version});
  const result=await env.DB.prepare('UPDATE items SET thumbnail=?,version=version+1 WHERE id=? AND version=?').bind(thumbnail,id,old.version).run();
  if(Number(result.meta?.changes??0)!==1)return fail('版本已更新，请刷新后重试',409);
  return out({ok:true,thumbnail,version:old.version+1});
 }
 if(method==='GET'&&p==='/api/admin/items'){
  const [rows,settings]=await Promise.all([
   env.DB.prepare('SELECT * FROM items ORDER BY sort_order ASC,updated_at DESC').all(),config(env)
  ]);
  return out({ok:true,items:(rows.results||[]).map(r=>resolvedItemSubgroup(record(r),settings))});
 }
 if(method==='POST'&&p==='/api/admin/items'){
  const body=await parse(req);
  const invalid=validateSpecialContent(body);if(invalid)return fail(invalid,400);
  const item=normalizeItem(body);
  const availability=await config(env);
  if(['document','html'].includes(item.kind)){
   const displayCategory=item.category||(item.kind==='html'?'page':'document');
   if(!allTypeIds(availability).includes(displayCategory)||availability.deleted_types.includes(displayCategory))return fail('所选前台分类不存在或已删除，请重新选择',409);
   if(availability.hidden_types.includes(displayCategory))return fail('所选前台分类已隐藏，请先显示或更换分类',409);
  }else if((item.kind.startsWith('custom_')&&!availability.custom_types.some(t=>t.id===item.kind))||availability.deleted_types.includes(item.kind))return fail('分类已删除，请恢复后再创建',409);
  const htmlError=await verifyHtmlItem(env,item);if(htmlError)return fail(htmlError,400);
  try{return out({ok:true,item:await saveItem(env,item)},201)}catch(e){if(String(e).includes('UNIQUE'))return fail('访问路径重复，请更换 slug',409);throw e;}
 }
 const exactMatch=p.match(new RegExp('^/api/admin/items/([a-f0-9-]{32,40})/export-html$'));
 // Recover the exact editable group source stored inside the original HTML.
 // This endpoint is admin-only (same authorization gate as other /api/admin APIs).
 if(method==='GET'&&exactMatch){
  const row=await env.DB.prepare("SELECT id,kind FROM items WHERE id=?").bind(exactMatch[1]).first();
  if(!row||row.kind!=='group')return fail('找不到对应的群剧本',404);
  const file=await env.FILES.get('published-readers/'+row.id+'.html');
  if(!file)return fail('尚未找到保存的原版 HTML，可在原编辑器重新发布一次',404);
  return new Response(file.body,{status:200,headers:{
   'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'
  }});
 }
 if(method==='PUT'&&exactMatch){
  const id=exactMatch[1];
  const item=await env.DB.prepare('SELECT id,kind,version,title,content FROM items WHERE id=?').bind(id).first();
  if(!item)return fail('内容不存在',404);
  if(!['personal','group'].includes(item.kind))return fail('仅个人流程和群剧本支持原版 HTML 直发',400);
  if(req.headers.get('x-mswq-item-version')!==String(item.version))return fail('内容已更新，请重新发布以保证页面与最新数据一致',409);
  const declared=Number(req.headers.get('content-length')||0);
  if(declared>35_000_000)return fail('HTML 文件大于 35 MB，请减少附件后重试',413);
  const bytes=await req.arrayBuffer();
  if(bytes.byteLength<200||bytes.byteLength>35_000_000)return fail('HTML 导出内容为空或超过 35 MB',413);
  const head=new TextDecoder().decode(bytes.slice(0,250));
  const tail=new TextDecoder().decode(bytes.slice(-250));
  if(!head.trimStart().toLowerCase().startsWith('<!doctype html>')||!tail.trimEnd().toLowerCase().endsWith('</html>'))return fail('仅接受原编辑器生成的完整 HTML 文件',400);
  // Enforce the same return-home button as the shared original HTML export,
  // even if the publishing browser still has an older cached editor script.
  const incomingHtml=new TextDecoder().decode(bytes);
  let finalHtml;
  try{finalHtml=mswqReaderAddBackLink(incomingHtml)}
  catch(e){return fail('发布 HTML 缺少有效的导航结构，请刷新编辑器并重新发布：'+e.message,400)}
  const finalBytes=enc(finalHtml);
  if(finalBytes.byteLength>35_000_000)return fail('HTML 文件加上返回按钮后超过35MB',413);
  const signature=base64url(await digest(item.title+'\0'+item.content));
  await env.FILES.put('published-readers/'+id+'.html',finalBytes,{httpMetadata:{contentType:'text/html; charset=utf-8'},customMetadata:{signature,kind:item.kind,version:String(item.version),source:'original-editor-export'}});
  return out({ok:true,stored:true,bytes:finalBytes.byteLength,backButton:true,autoRepaired:finalBytes.byteLength!==bytes.byteLength,version:item.version});
 }
 const match=p.match(/^\/api\/admin\/items\/([a-f0-9-]{32,40})$/);
 if(match){
  const id=match[1],old=await env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first();
  if(!old)return fail('内容不存在',404);
  if(method==='GET')return out({ok:true,item:resolvedItemSubgroup(record(old),await config(env))});
  if(method==='PUT'){
   const body=await parse(req);
   if(body.version!==old.version)return fail('版本已更新，请刷新后重试，避免覆盖其他修改',409);
   const invalid=validateSpecialContent(body);if(invalid)return fail(invalid,400);
   const item=normalizeItem(body,id);
   const availability=await config(env);
    if(['document','html'].includes(item.kind)){
     const displayCategory=item.category||(item.kind==='html'?'page':'document');
     if(!allTypeIds(availability).includes(displayCategory)||availability.deleted_types.includes(displayCategory))return fail('所选前台分类不存在或已删除，请重新选择',409);
     if(availability.hidden_types.includes(displayCategory))return fail('所选前台分类已隐藏，请先显示或更换分类',409);
    }else if((item.kind.startsWith('custom_')&&!availability.custom_types.some(t=>t.id===item.kind))||(availability.deleted_types.includes(item.kind)&&old.kind!==item.kind))return fail('分类已删除，请先恢复',409);
    const htmlError=await verifyHtmlItem(env,item);if(htmlError)return fail(htmlError,400);
   try{
    const result=await saveItem(env,item,old);
    if(Object.hasOwn(availability.item_subgroups,id)){
     const subgroupId=String(body?.content?.subgroupId||'');
     if(subgroupId!==availability.item_subgroups[id]){
      const updated={...availability.item_subgroups,[id]:subgroupId};
      await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
       .bind('item_subgroups',JSON.stringify(updated)).run();
     }
    }
    return out({ok:true,item:result});
   }catch(e){if(String(e).includes('UNIQUE'))return fail('访问路径重复，请使用其他公开路径（slug）',409);throw e;}
  }
  if(method==='DELETE'){
   await env.DB.prepare('INSERT INTO revisions(id,item_id,version,data,created_at) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),id,old.version,JSON.stringify(record(old)),iso()).run();
   await env.DB.prepare('DELETE FROM items WHERE id=?').bind(id).run();
   if(['personal','group'].includes(old.kind))await env.FILES.delete('published-readers/'+id+'.html');
   // Remove stale subgroup assignments for deleted items, including old test IDs.
   // These are independent display preferences, not part of the signed reader content.
   const cfg=await config(env),overrides=cfg.item_subgroups||{};
   if(Object.keys(overrides).length){
    const active=await env.DB.prepare('SELECT id FROM items').all();
    const valid=new Set((active.results||[]).map(row=>row.id));
    const remaining=Object.fromEntries(Object.entries(overrides).filter(([key])=>valid.has(key)));
    if(Object.keys(remaining).length!==Object.keys(overrides).length)
     await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .bind('item_subgroups',JSON.stringify(remaining)).run();
   }
   return out({ok:true});
  }
 }
 if(method==='GET'&&p==='/api/admin/settings')return out({ok:true,settings:await config(env)});
 if(method==='PUT'&&p==='/api/admin/settings'){
  const body=await parse(req,80000);
  const keys=['brand','headline','description','layout','footer','announcement','docx_url'];
  for(const key of keys)if(body[key]!==undefined){
   const val=cleanString(body[key],key==='description'?1200:500);
   if(key==='docx_url'&&val&&!allowedUrl(val)&&!val.startsWith('/docx'))return fail('文档工具网址必须是 /docx 或 HTTPS/HTTP 地址');
   await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key,val).run();
  }
  if(body.subgroups!==undefined){
   if(!Array.isArray(body.subgroups)||body.subgroups.length>200)return fail('子分组数据无效或超过 200 个',400);
   const cfg=await config(env),valid=new Set([...Object.keys(CORE_TYPE_LABELS),'html',...(cfg.custom_types||[]).map(x=>x.id)]);
   const usedId=new Set(),usedName=new Set(),outGroups=[];
   for(const x of body.subgroups){
    const id=String(x?.id||''),category=String(x?.category||''),name=cleanString(x?.name||'',40).trim();
    if(!/^[a-f0-9-]{36}$/i.test(id)||!valid.has(category)||!name||/[<>\u0000-\u001f]/.test(name))return fail('子分组 ID、名称或父级分类无效',400);
    const code=category+'\0'+name.toLocaleLowerCase();
    if(usedId.has(id)||usedName.has(code))return fail('子分组不能重复',400);
    usedId.add(id);usedName.add(code);outGroups.push({id,category,name});
   }
   await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('subgroups',JSON.stringify(outGroups)).run();
  }
  return out({ok:true,settings:await config(env)});
 }
 if(method==='GET'&&p==='/api/admin/revisions'){
  const id=url.searchParams.get('id');
  if(!id)return fail('缺少 id');
  const rows=await env.DB.prepare('SELECT id,item_id,version,created_at FROM revisions WHERE item_id=? ORDER BY created_at DESC LIMIT 30').bind(id).all();
  return out({ok:true,revisions:rows.results||[]});
 }
 if(method==='POST'&&p==='/api/admin/restore'){
  const body=await parse(req,2000);
  const revision=await env.DB.prepare('SELECT * FROM revisions WHERE id=?').bind(String(body.id||'')).first();
  if(!revision)return fail('历史版本不存在',404);
  const old=await env.DB.prepare('SELECT * FROM items WHERE id=?').bind(revision.item_id).first();
  if(!old)return fail('内容已被删除，请从备份重新导入',404);
  const restore=JSON.parse(revision.data),normalized=normalizeItem(restore,old.id);
  return out({ok:true,item:await saveItem(env,normalized,old)});
 }
 if(method==='POST'&&p==='/api/admin/import')return out(await importBundle(env,await parse(req,10000000)));

 // Upload and activate complete HTML tool packages. Keep the same HTML asset ID
 // when replacing a package so front-end cards and direct links do not change.
 if(method==='POST'&&p==='/api/admin/html-packages/file'){
  const id=req.headers.get('x-package-id')||'',version=req.headers.get('x-package-version')||'';
  let path='';
  try{path=htmlPackagePath(decodeURIComponent(req.headers.get('x-package-path')||''))}catch{}
  if(!HTML_PACKAGE_UUID.test(id)||!HTML_PACKAGE_UUID.test(version)||!path)return fail('工具包文件名或上传标识不合法',400);
  const limit=/\.(?:mp4|webm)$/i.test(path)?50000000:35000000;
  if(Number(req.headers.get('content-length')||0)>limit)return fail('单个工具文件超过上传限制',413);
  const bytes=await req.arrayBuffer();
  if(bytes.byteLength>limit)return fail('单个工具文件超过 '+Math.round(limit/1000000)+'MB',413);
  const key=htmlPackageFileKey(id,version,path);
  await env.FILES.put(key,bytes,{httpMetadata:{contentType:htmlPackageMime(path)}});
  return out({ok:true,path,size:bytes.byteLength});
 }
 if(method==='POST'&&p==='/api/admin/html-packages/archive'){
  const id=req.headers.get('x-package-id')||'',version=req.headers.get('x-package-version')||'';
  if(!HTML_PACKAGE_UUID.test(id)||!HTML_PACKAGE_UUID.test(version))return fail('压缩包上传标识无效');
  if(Number(req.headers.get('content-length')||0)>70000000)return fail('ZIP 超过 70MB',413);
  const bytes=await req.arrayBuffer();
  if(!bytes.byteLength||bytes.byteLength>70000000)return fail('ZIP 超过限制',413);
  await env.FILES.put(htmlPackageFileKey(id,version,'__original.zip'),bytes,{httpMetadata:{contentType:'application/zip'}});
  return out({ok:true,size:bytes.byteLength});
 }
 if(method==='POST'&&p==='/api/admin/html-packages/publish'){
  const body=await parse(req,100000);
  const id=String(body.id||''),version=String(body.version||''),entry=htmlPackagePath(body.entry);
  const name=cleanString(body.name||'HTML 工具包',200).trim();
  if(!HTML_PACKAGE_UUID.test(id)||!HTML_PACKAGE_UUID.test(version)||!entry||!/.html?$/i.test(entry)||!name)return fail('工具包名称或入口页面不合法');
  if(!Array.isArray(body.files)||!body.files.length||body.files.length>300)return fail('工具包必须包含 1 至 300 个文件');
  const old=await env.DB.prepare('SELECT * FROM assets WHERE id=?').bind(id).first();
  if(old&&old.mime!=='text/html')return fail('只能覆盖原来的 HTML 类型文件',409);
  const manifestFiles={},used=new Set();let total=0;
  for(const f of body.files){
   const path=htmlPackagePath(f.path),size=Number(f.size);
   if(!path||used.has(path.toLowerCase())||!Number.isSafeInteger(size)||size<0||size>50000000)return fail('工具包中包含重复或非法文件路径',400);
   used.add(path.toLowerCase());
   const key=htmlPackageFileKey(id,version,path),obj=await env.FILES.head(key);
   if(!obj||obj.size!==size)return fail('文件缺失或上传不完整: '+path,409);
   total+=size;
   if(total>150000000)return fail('工具包总容量不能超过 150MB',413);
   manifestFiles[path]={key,size,mime:htmlPackageMime(path)};
  }
  if(!manifestFiles[entry])return fail('入口 HTML 不在所上传文件列表中',400);
  let archiveKey='';
  if(body.hasArchive===true){
   archiveKey=htmlPackageFileKey(id,version,'__original.zip');
   if(!await env.FILES.head(archiveKey))return fail('ZIP 压缩包未上传完整',409);
  }
  const oldManifest=await htmlPackageManifest(env,id);
  const manifest={version,entry,files:manifestFiles,archiveKey,name,updatedAt:iso(),previousVersion:oldManifest?.version||null};
  const entryKey=manifestFiles[entry].key,entrySize=manifestFiles[entry].size;
  if(old){
   await env.DB.prepare('UPDATE assets SET name=?,size=?,key=? WHERE id=?').bind(name,entrySize,entryKey,id).run();
  }else{
   await env.DB.prepare('INSERT INTO assets(id,name,mime,size,key,created_at) VALUES(?,?,?,?,?,?)')
    .bind(id,name,'text/html',entrySize,entryKey,iso()).run();
  }
  // Publish the version pointer last: old pages remain intact until all files are present.
  await env.FILES.put(htmlPackageManifestKey(id),JSON.stringify(manifest),{httpMetadata:{contentType:'application/json'}});
  return out({ok:true,id,entry,totalSize:total,count:body.files.length,url:htmlAssetLink(id),replaced:!!old});
 }


 // Replace one existing HTML entry or resource without creating another asset or card.
 const replaceHtml=p.match(/^\/api\/admin\/html-replace\/([a-f0-9-]{36})$/i);
 if(replaceHtml&&method==='POST'&&HTML_PACKAGE_UUID.test(replaceHtml[1])){
  const id=replaceHtml[1],kind=url.searchParams.get('kind')||'';
  if(!['html','resource','cover'].includes(kind))return fail('替换类型不合法',400);
  const row=await env.DB.prepare('SELECT id,name,mime,size,key FROM assets WHERE id=?').bind(id).first();
  if(row?.mime!=='text/html')return fail('HTML 文件不存在',404);
  const limit=kind==='html'?35000000:12000000;
  if(Number(req.headers.get('content-length')||0)>limit)return fail('文件超过大小限制',413);
  const bytes=await req.arrayBuffer();
  if(!bytes.byteLength||bytes.byteLength>limit)return fail('文件为空或超过大小限制',413);
  const mime=(req.headers.get('content-type')||'').split(';')[0].toLowerCase();
  if(kind==='html'){
   const start=new TextDecoder().decode(bytes.slice(0,8192)),end=new TextDecoder().decode(bytes.slice(-8192));
   if(mime!=='text/html'||!/<html[\s>]/i.test(start)||!/<\/html\s*>/i.test(end))return fail('请选择完整的 HTML 文件',400);
  }
  if(kind==='cover'){
   if(!imageMime(mime))return fail('卡片图标只支持 PNG、JPG、WEBP、GIF',415);
   // A per-tool cover does not overwrite an icon shared by unrelated cards.
   const coverUrl='/api/asset/html-icon/'+id;
   await env.FILES.put('html-tool-icons/'+id,bytes,{httpMetadata:{contentType:mime}});
   await env.DB.prepare("UPDATE items SET thumbnail=?,version=version+1 WHERE kind='html' AND json_valid(content) AND json_extract(content,'$.htmlAssetId')=? AND COALESCE(thumbnail,'')<>?").bind(coverUrl,id,coverUrl).run();
   return out({ok:true,id,coverUrl});
  }
  const manifestKey=htmlPackageManifestKey(id),manifestObject=await env.FILES.get(manifestKey);
  const expectedVersion=url.searchParams.get('version')||'';
  if(!manifestObject){
   if(kind!=='html')return fail('独立 HTML 没有可替换的外部图片资源',400);
   if(expectedVersion)return fail('工具已更新，请重新打开替换窗口',409);
   if(row.key!==id)return fail('该旧版文件使用特殊存储，请先使用完整工具包替换',409);
   const old=await env.FILES.head(id);
   if(!old)return fail('原 HTML 文件不存在',404);
   const saved=await env.FILES.put(id,bytes,{httpMetadata:{contentType:'text/html'},onlyIf:{etagMatches:old.etag}});
   if(!saved)return fail('文件已被其他操作更新，请重试',409);
   await env.DB.prepare('UPDATE assets SET size=? WHERE id=? AND key=?').bind(bytes.byteLength,id,id).run();
   return out({ok:true,id,size:bytes.byteLength});
  }
  let m;try{m=JSON.parse(await manifestObject.text())}catch{return fail('工具包清单损坏，未替换',409)}
  if(!m||!HTML_PACKAGE_UUID.test(m.version)||!m.files||!Object.hasOwn(m.files,m.entry)||expectedVersion!==m.version)return fail('工具包已更新，请重新打开替换窗口',409);
  const path=kind==='html'?m.entry:htmlPackagePath(url.searchParams.get('path')||'');
  if(!path||!Object.hasOwn(m.files,path))return fail('原文件不存在',404);
  const oldFile=m.files[path],fileMime=htmlPackageMime(path);
  if(kind==='resource'&&(!fileMime.startsWith('image/')||mime!==fileMime))return fail('请选择与原图标相同格式的图片',415);
  if(kind==='html'&&fileMime!=='text/html')return fail('工具包入口不是 HTML',409);
  const total=Object.values(m.files).reduce((sum,f)=>sum+Number(f.size||0),0)-Number(oldFile.size||0)+bytes.byteLength;
  if(total>150000000)return fail('工具包总容量不能超过 150MB',413);
  const version=crypto.randomUUID(),key=htmlPackageFileKey(id,version,path);
  await env.FILES.put(key,bytes,{httpMetadata:{contentType:fileMime}});
  const next={...m,version,previousVersion:m.version,updatedAt:iso(),archiveKey:'',
   files:{...m.files,[path]:{...oldFile,key,size:bytes.byteLength,mime:fileMime}}};
  // The manifest is the live pointer: unchanged paths keep their existing keys.
  const committed=await env.FILES.put(manifestKey,JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:manifestObject.etag}});
  if(!committed){await env.FILES.delete(key);return fail('工具包已被其他操作更新，请重试',409)}
  if(kind==='html'){
   try{
    const updated=await env.DB.prepare('UPDATE assets SET size=?,key=? WHERE id=? AND key=?').bind(bytes.byteLength,key,id,row.key).run();
    if(updated.meta?.changes!==1)throw Error('asset changed');
   }catch(e){
    // Restore the previous manifest only if no other update has occurred.
    await env.FILES.put(manifestKey,JSON.stringify(m),{httpMetadata:{contentType:'application/json'},onlyIf:{etagMatches:committed.etag}});
    throw e;
   }
  }
  return out({ok:true,id,version,size:kind==='html'?bytes.byteLength:row.size});
 }

 // Only manifest-listed files of the active version may be downloaded.
 const packageFile=p.match(/^\/api\/admin\/html-packages\/([a-f0-9-]{36})\/file$/i);
 if(packageFile&&method==='GET'&&HTML_PACKAGE_UUID.test(packageFile[1])){
  const id=packageFile[1],row=await env.DB.prepare('SELECT mime FROM assets WHERE id=?').bind(id).first();
  if(row?.mime!=='text/html')return fail('HTML 文件不存在',404);
  const m=await htmlPackageManifest(env,id);
  if(!m)return fail('该 HTML 没有关联资源文件',404);
  const filePath=htmlPackagePath(url.searchParams.get('path')||'');
  if(!filePath||!Object.hasOwn(m.files,filePath))return fail('文件不在工具包清单中',404);
  const f=m.files[filePath],obj=await env.FILES.get(f.key);
  if(!obj)return fail('源文件不存在',404);
  return new Response(obj.body,{headers:{
   'content-type':'application/octet-stream','x-content-type-options':'nosniff',
   'content-security-policy':"default-src 'none'; sandbox",
   'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filePath.split('/').pop()),
   'cache-control':'private,no-store','content-length':String(f.size)
  }});
 }
 const packageInfo=p.match(/^\/api\/admin\/html-packages\/([a-f0-9-]{36})(?:\/(download))?$/i);
 if(packageInfo&&HTML_PACKAGE_UUID.test(packageInfo[1])&&method==='GET'){
  const id=packageInfo[1],row=await env.DB.prepare('SELECT id,name,mime FROM assets WHERE id=?').bind(id).first();
  if(!row||row.mime!=='text/html')return fail('HTML 工具不存在',404);
  const m=await htmlPackageManifest(env,id);
  if(!m)return fail('这是独立 HTML 文件，不是多文件工具包',404);
  if(packageInfo[2]==='download'){
   if(!m.archiveKey)return fail('此工具包未保存 ZIP 下载副本',404);
   const obj=await env.FILES.get(m.archiveKey);
   if(!obj)return fail('ZIP 文件不存在',404);
   return new Response(obj.body,{headers:{'content-type':'application/zip','cache-control':'private,no-store',
    'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(row.name.replace(/\.zip$/i,'')+'.zip')}});
  }
  return out({ok:true,id,name:row.name,entry:m.entry,version:m.version,hasArchive:!!m.archiveKey,
   url:htmlAssetLink(id),files:Object.entries(m.files).map(([path,f])=>({path,size:f.size,mime:f.mime}))});
 }


 // Renaming preserves the original asset ID, package bytes and published links.
 const renameAsset=p.match(/^\/api\/admin\/assets\/([a-f0-9-]{36})$/i);
 if(renameAsset&&method==='PATCH'&&HTML_PACKAGE_UUID.test(renameAsset[1])){
  const id=renameAsset[1];
  const row=await env.DB.prepare('SELECT id,name,mime FROM assets WHERE id=?').bind(id).first();
  if(!row||row.mime!=='text/html')return fail('HTML 文件不存在',404);
  const body=await parse(req,2048);
  let name=cleanString(body.name||'',200).trim();
  if(!name)return fail('请填写文件名称',400);
  const m=await htmlPackageManifest(env,id);
  if(!m&&!/\.html?$/i.test(name))name+=/\.htm$/i.test(row.name)?'.htm':'.html';
  await env.DB.prepare('UPDATE assets SET name=? WHERE id=?').bind(name,id).run();
  return out({ok:true,id,name});
 }
 if(method==='GET'&&p==='/api/admin/assets'){
  const rows=await env.DB.prepare('SELECT * FROM assets ORDER BY created_at DESC LIMIT 500').all();
  return out({ok:true,assets:(rows.results||[]).map(x=>({id:x.id,name:x.name,mime:x.mime,size:x.size,created_at:x.created_at,url:'/api/asset/'+x.id}))});
 }
 if(method==='POST'&&p==='/api/admin/assets'){
  const name=cleanString(decodeURIComponent(req.headers.get('x-file-name')||'file'),200);
  const mime=cleanString(req.headers.get('content-type')||'application/octet-stream',100);
  const allowed=['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.openxmlformats-officedocument.presentationml.presentation','text/plain','application/zip','text/html'];
  if(!allowed.includes(mime))return fail('不支持的文件类型。支持图片、MP4/WebM 视频及常用文档');
  if(mime==='text/html'&&!/\.html?$/i.test(name))return fail('HTML 文件后缀必须是 .html 或 .htm');
  const sizeLimit=videoMime(mime)?50000000:mime==='text/html'?35000000:12000000;
  const stated=Number(req.headers.get('content-length')||0);
  if(stated>sizeLimit)return fail(mime==='text/html'?'HTML 不能超过 35MB':videoMime(mime)?'视频不能超过 50MB':'单个文件不能超过 12MB',413);
  const bytes=await req.arrayBuffer();
  if(bytes.byteLength>sizeLimit)return fail(mime==='text/html'?'HTML 不能超过 35MB':videoMime(mime)?'视频不能超过 50MB':'单个文件不能超过 12MB',413);
  if(!bytes.byteLength)return fail('空文件不能上传');
  if(mime==='text/html'){
   const start=new TextDecoder().decode(bytes.slice(0,8192)),end=new TextDecoder().decode(bytes.slice(-8192));
   if(!/<html[\s>]/i.test(start)||!/<\/html\s*>/i.test(end))return fail('请选择包含完整 HTML 页面结构的文件',400);
  }
  const id=crypto.randomUUID();
  await env.FILES.put(id,bytes,{httpMetadata:{contentType:mime}});
  try{await env.DB.prepare('INSERT INTO assets(id,name,mime,size,key,created_at) VALUES(?,?,?,?,?,?)').bind(id,name,mime,bytes.byteLength,id,iso()).run()}
  catch(e){await env.FILES.delete(id);throw e;}
  return out({ok:true,asset:{id,name,mime,size:bytes.byteLength,url:'/api/asset/'+id}},201);
 }
 if(method==='DELETE'&&p.startsWith('/api/admin/assets/')){
  const id=p.split('/').pop();
  const row=await env.DB.prepare('SELECT * FROM assets WHERE id=?').bind(id).first();
  if(!row)return fail('资源不存在',404);
  // Avoid deleting referenced assets: content holds opaque asset IDs.
  const ref=await env.DB.prepare('SELECT id FROM items WHERE content LIKE ? OR thumbnail LIKE ? LIMIT 1').bind('%'+id+'%','%/api/asset/'+id+'%').first();
  if(ref)return fail('有内容或卡片封面正在使用此文件，请先取消关联',409);
  const bundle=await htmlPackageManifest(env,id);
  if(bundle){
   let cursor;
   do{
    const listed=await env.FILES.list({prefix:'html-packages/'+id+'/',limit:500,cursor});
    if(listed.objects.length)await env.FILES.delete(listed.objects.map(x=>x.key));
    cursor=listed.truncated?listed.cursor:undefined;
   }while(cursor);
  }
  await Promise.all([env.FILES.delete(row.key),env.FILES.delete(THUMB_PREFIX+'assets/'+id+'.webp'),...(row.mime==='text/html'?[env.FILES.delete('html-tool-icons/'+id)]:[])]);
  // Older standalone HTML versions might still exist at the legacy UUID key.
  if(bundle&&row.key!==id)await env.FILES.delete(id);
  await env.DB.prepare('DELETE FROM assets WHERE id=?').bind(id).run();
  return out({ok:true});
 }
 if(method==='GET'&&p==='/api/admin/export'){
  const rows=await env.DB.prepare('SELECT * FROM items ORDER BY sort_order,created_at').all();
  return out({app:'MSWQ',version:1,exportedAt:iso(),settings:await config(env),items:(rows.results||[]).map(record=>({
   ...record,content:JSON.parse(record.content||'{}'),tags:JSON.parse(record.tags||'[]')
  }))});
 }
 return fail('接口不存在',404);
}
export default {async scheduled(controller,env){await hpScheduled(controller,env);await mmScheduled(controller,env)},async fetch(req,env){
 try{
  if(!env.DB||!env.FILES)return fail('MSWQ 存储绑定未配置',503);
  return await handler(req,env);
 }catch(err){
  console.error('MSWQ error',err);
  return fail('服务端处理失败，请稍后重试',500);
 }
}};



/* IP allowlist Telegram bot: private owner-only messages, separate encrypted config. */
const IP_BOT_HOOK='/api/ip-access-bot/webhook',IP_BOT_API='/api/admin/ip-access-bot',IP_BOT_KEY='mswq-private/ip-access-bot-v1';
const ipBotRandom=()=>crypto.randomUUID().replace(/-/g,'');
async function ipBotRead(env){
 const obj=await env.FILES.get(IP_BOT_KEY);
 return obj?{obj,config:await mmUnseal(env,await obj.text())}:{obj:null,config:null};
}
function ipConditional(obj){return obj?{etagMatches:obj.etag}:{etagDoesNotMatch:'*'}}
async function ipBotWrite(env,obj,config){
 return env.FILES.put(IP_BOT_KEY,await tgSeal(env,config),{onlyIf:ipConditional(obj),httpMetadata:{contentType:'text/plain'}});
}
async function ipPolicyForWrite(env){
 const obj=await env.FILES.get(IP_ACCESS_KEY);
 if(!obj)return {obj,data:{ips:[],updatedAt:''}};
 let data;try{data=JSON.parse(await obj.text())}catch{throw Error('IP 白名单数据异常，未修改')};
 if(!Array.isArray(data?.ips)||data.ips.length>300||data.ips.some(x=>typeof x!=='string'||!normalizedClientIP(x)))throw Error('IP 白名单数据异常，未修改');
 return {obj,data};
}
function ipNextTime(previous){return new Date(Math.max(Date.now(),(Date.parse(previous)||0)+1)).toISOString()}
function ipBotExtract(text){
 const result=new Set(),source=String(text||'');
 for(const match of source.matchAll(/[0-9a-fA-F:.]+/g)){
  let raw=match[0],start=match.index,end=start+raw.length;
  if(/[A-Za-z0-9_]/.test(source[end]||'')||source[end]==='%'||/^\/\d{1,3}(?!\d)/.test(source.slice(end)))continue;
  if(/[A-Za-z0-9_]/.test(source[start-1]||'')&&!raw.startsWith(':'))continue;
  raw=raw.replace(/\.+$/,'');
  let ip=normalizedClientIP(raw);
  if(!ip&&raw.startsWith(':'))ip=normalizedClientIP(raw.slice(1));
  if(!ip){
   const port=/^(\d+\.\d+\.\d+\.\d+):(\d{1,5})$/.exec(raw.replace(/^:/,''));
   if(port&&Number(port[2])<=65535)ip=normalizedClientIP(port[1]);
  }
  if(ip)result.add(ip);
 }
 return [...result];
}
async function ipBotAddMany(env,requested){
 for(let attempt=0;attempt<5;attempt++){
  const {obj,data}=await ipPolicyForWrite(env),ips=[...new Set(data.ips.map(normalizedClientIP))],added=[],duplicate=[],full=[];
  for(const ip of requested){
   if(ips.includes(ip))duplicate.push(ip);
   else if(ips.length>=300)full.push(ip);
   else{ips.push(ip);added.push(ip)}
  }
  if(!added.length)return {added,duplicate,full};
  const saved=await env.FILES.put(IP_ACCESS_KEY,JSON.stringify({...data,ips,updatedAt:ipNextTime(data.updatedAt)}),{httpMetadata:{contentType:'application/json'},onlyIf:ipConditional(obj)});
  if(saved)return {added,duplicate,full};
 }
 throw Error('白名单正在更新，请重试');
}
async function ipBotReport(send,result){
 const lines=[];
 for(const [key,title] of [['added','✅ 已添加至 IP 白名单：'],['duplicate','ℹ️ IP 已在白名单中：'],['full','❌ 白名单已满，未添加：']]){
  if(!result[key].length)continue;
  lines.push(title,...result[key]);
 }
 let part='';
 for(const line of lines){
  if(part.length+line.length+1>3500){await send(part);part=''}
  part+=(part?'\n':'')+line;
 }
 if(part)await send(part);
}
async function ipBotStatus(c){
 if(!c||c.disabled)return {ok:true,configured:false};
 let active=null;try{active=(await tgApi(c.token,'getWebhookInfo')).url===c.url}catch{}
 return {ok:true,configured:true,active,username:c.username,ownerBound:!!c.ownerId,pairCode:!c.ownerId&&c.expires>Date.now()?c.pairCode:'',pairExpires:c.expires||0};
}
async function ipBotAdmin(req,env){
 if(!await sessionValid(req,env))return fail('请先登录管理后台',401);
 try{
  const {obj,config:c}=await ipBotRead(env);
  if(req.method==='GET')return out(await ipBotStatus(c));
  if(req.method==='POST'){
   const b=await parse(req,3000);
   if(b.action==='pair'){
    if(!c||c.disabled)return fail('请先连接机器人',409);
    const next={...c,ownerId:'',pairCode:ipBotRandom(),expires:Date.now()+10*60000};
    if(!await ipBotWrite(env,obj,next))return fail('配置已更新，请刷新后重试',409);
    return out(await ipBotStatus(next));
   }
   if(b.action!=='connect')return fail('操作不支持',400);
   if(c&&!c.disabled)return fail('请先停用当前机器人',409);
   const token=String(b.token||'').trim();
   if(!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token))return fail('Token 格式不正确');
   const user=await tgApi(token,'getMe'),hook=await tgApi(token,'getWebhookInfo'),url=new URL(IP_BOT_HOOK,req.url).href;
   if(!user.is_bot||!user.username)return fail('机器人信息不合法');
   if(hook.url&&hook.url!==url)return fail('此机器人已用于其他服务，请使用独立的新机器人',409);
   const next={token,url,username:user.username,secret:ipBotRandom()+ipBotRandom(),ownerId:'',pairCode:ipBotRandom(),expires:Date.now()+10*60000};
   const saved=await ipBotWrite(env,obj,next);
   if(!saved)return fail('配置已更新，请刷新后重试',409);
   try{await tgApi(token,'setWebhook',{url,secret_token:next.secret,allowed_updates:['message'],max_connections:1,drop_pending_updates:!hook.url})}
   catch(e){await ipBotWrite(env,saved,{disabled:true});throw e}
   return out(await ipBotStatus(next));
  }
  if(req.method==='DELETE'){
   if(c&&!c.disabled){
    if(!await ipBotWrite(env,obj,{disabled:true}))return fail('配置已更新，请刷新后重试',409);
    try{const h=await tgApi(c.token,'getWebhookInfo');if(h.url===c.url)await tgApi(c.token,'deleteWebhook')}catch{}
   }
   return out({ok:true,configured:false});
  }
  return fail('方法不支持',405);
 }catch(e){return fail(String(e.message).startsWith('Telegram')?e.message:'IP 机器人配置失败，请检查配置',502)}
}
async function ipBotWebhook(req,env){
 if(req.method!=='POST')return new Response('Not found',{status:404});
 const secret=req.headers.get('X-Telegram-Bot-Api-Secret-Token');
 if(!secret||secret.length!==64)return new Response('Unauthorized',{status:401});
 try{
  const {obj,config:c}=await ipBotRead(env);
  if(!c||c.disabled||!await sameSecret(secret,c.secret))return new Response('Unauthorized',{status:401});
  const u=await parse(req,100000),m=u.message;
  if(!m||m.chat?.type!=='private'||m.from?.is_bot||!Number.isSafeInteger(m.from?.id)||m.from.id<=0||m.chat.id!==m.from.id||typeof m.text!=='string')return new Response('OK');
  const owner=String(m.from.id),msg=m.text.trim(),send=text=>tgApi(c.token,'sendMessage',{chat_id:m.chat.id,text});
  if(!c.ownerId){
   const pair=/^\/bind ([a-f0-9]{32})$/.exec(msg);
   if(!pair||c.expires<=Date.now()||!await sameSecret(pair[1],c.pairCode))return new Response('OK');
   const next={...c,ownerId:owner,pairCode:'',expires:0};
   if(!await ipBotWrite(env,obj,next))return new Response('Retry',{status:500});
   await send('✅ 管理员绑定成功。以后发送任意含 IPv4 或 IPv6 地址的文字即可自动识别并添加白名单。');
   return new Response('OK');
  }
  if(c.ownerId!==owner)return new Response('OK');
  const ips=ipBotExtract(msg);
  if(!ips.length){await send('未检测到有效的 IPv4 或 IPv6 地址。可以直接发送 IP，或发送包含 IP 的整段文字。');return new Response('OK')}
  const result=await ipBotAddMany(env,ips);
  await ipBotReport(send,result);
  return new Response('OK');
 }catch{return new Response('Retry',{status:500})}
}

/* MSWQ calculator bot; separate tables, authenticated configuration, private chats only. */

/* Calculator IP authorization: no extra bot token, owner bound to current bot identity. */
const TG_IP_API='/api/admin/telegram-calculator/ip-access',TG_IP_KEY='mswq-private/calculator-ip-owner-v1';
async function tgIpRead(env,c){
 const tag=base64url(await digest('calculator-ip-v1\0'+c.secret));
 const obj=await env.FILES.get(TG_IP_KEY);
 const data=obj?await mmUnseal(env,await obj.text()):null;
 return {obj,tag,data:data?.tag===tag?data:null};
}
async function tgIpWrite(env,state,data){
 return env.FILES.put(TG_IP_KEY,await tgSeal(env,{...data,tag:state.tag}),{onlyIf:ipConditional(state.obj),httpMetadata:{contentType:'text/plain'}});
}
function tgIpStatus(c,data){
 return {ok:true,configured:!!c,username:c?.username||'',ownerBound:!!data?.ownerId,pairCode:!data?.ownerId&&data?.expires>Date.now()?data.pairCode:'',pairExpires:data?.expires||0};
}
async function tgIpAdmin(req,env){
 if(!await sessionValid(req,env))return fail('请先登录管理后台',401);
 try{
  await tgTables(env);
  const c=await tgOpen(env);
  if(!c)return req.method==='GET'?out(tgIpStatus(null,null)):fail('请先启用 Telegram 计算助手',409);
  const state=await tgIpRead(env,c);
  if(req.method==='GET')return out(tgIpStatus(c,state.data));
  if(req.method==='POST'){
   const body=await parse(req,1000);
   if(body.action!=='pair')return fail('操作不支持');
   const next={ownerId:'',pairCode:ipBotRandom(),expires:Date.now()+600000};
   if(!await tgIpWrite(env,state,next))return fail('配置已更新，请刷新后重试',409);
   return out(tgIpStatus(c,next));
  }
  if(req.method==='DELETE'){
   if(!await tgIpWrite(env,state,{ownerId:'',pairCode:'',expires:0}))return fail('配置已更新，请刷新后重试',409);
   return out(tgIpStatus(c,null));
  }
  return fail('方法不支持',405);
 }catch{return fail('IP 功能配置失败，请稍后重试',502)}
}
async function tgIpHandle(env,c,m,s,save,send,t){
 const pair=/^\/ipbind(?:@\w+)?(?:\s|$)/i.test(t),button=t===TG_LABELS[5];
 if(!pair&&!button&&(s.mode!=='ip-access'||TG_LABELS.includes(t)))return false;
 if(m?.chat?.type!=='private'||m.from?.is_bot||!Number.isSafeInteger(m.from?.id)||m.from.id<=0||m.chat.id!==m.from.id)return true;
 const state=await tgIpRead(env,c),data=state.data,owner=String(m.from.id);
 if(pair){
  const code=/^\/ipbind(?:@\w+)? ([a-f0-9]{32})$/i.exec(t)?.[1];
  if(!code||!data||data.ownerId||data.expires<=Date.now()||!await sameSecret(code.toLowerCase(),data.pairCode)){
   await send('配对命令无效或已过期。请在 MSWQ 后台生成新配对命令。');return true;
  }
  if(!await tgIpWrite(env,state,{ownerId:owner,pairCode:'',expires:0}))throw Error('配置已更新，请重试');
  s.mode='ip-access';await save();await send('✅ IP 白名单管理员绑定成功。\n现在发送任意含 IP 的文字即可自动添加。');return true;
 }
 if(!data?.ownerId||data.ownerId!==owner){
  if(s.mode==='ip-access'){s.mode='';await save()}
  await send('🔒 IP 白名单仅限已绑定的管理员使用。请在 MSWQ 后台完成配对。');return true;
 }
 if(button){
  s.mode='ip-access';await save();await send('🛡 IP 白名单\n发送包含 IPv4 或 IPv6 的任意文字，即可自动识别并添加。支持多个 IP，重复地址自动忽略。\n点击其他功能按钮即可退出。');return true;
 }
 const ips=ipBotExtract(t);
 if(!ips.length){await send('未检测到有效 IP。请发送包含 IPv4 或 IPv6 的文字。');return true}
 await ipBotReport(send,await ipBotAddMany(env,ips));return true;
}


/* Private, on-demand bookmark export. Only the bound calculator owner may request it.
   Read the current bookmark entries at the owner's request; never fetch link targets. */
function tgBookmarkPages(rows){
 const blocks=[];
 for(const row of rows){
  let entries=JSON.parse(row.entries||'[]');
  if(!Array.isArray(entries))throw Error('收藏列表格式异常');
  const folder=String(row.title||'未命名收藏夹').replace(/[\r\n]+/g,' ').slice(0,160);
  for(const e of entries){
   const url=String(e?.url||'').trim();
   if(!url||!allowedUrl(url))continue;
   const title=String(e?.title||'未命名网址').replace(/[\r\n]+/g,' ').slice(0,140);
   blocks.push('【'+folder+'】\n'+(blocks.length+1)+'. '+title+'\n'+url);
  }
 }
 const head='🌐 网址收藏 · 共 '+blocks.length+' 个';
 if(!blocks.length)return {total:0,pages:[head+'\n\n暂无已保存的网址。'],fileText:''};
 const chunks=[];let part='';
 for(const block of blocks){
  if(part&&part.length+block.length+2>3400){chunks.push(part);part=''}
  part+=(part?'\n\n':'')+block;
 }
 if(part)chunks.push(part);
 return {total:blocks.length,pages:chunks.map((p,i)=>head+(chunks.length>1?'（'+(i+1)+'/'+chunks.length+'）':'')+'\n\n'+p),fileText:head+'\n\n'+blocks.join('\n\n')};
}
async function tgBookmarkSendFile(c,chatId,result){
 const form=new FormData();
 form.append('chat_id',String(chatId));
 form.append('caption','🌐 网址收藏 · 共 '+result.total+' 个，完整列表见附件。');
 form.append('document',new Blob([result.fileText],{type:'text/plain;charset=utf-8'}),'MSWQ-bookmarks.txt');
 form.append('reply_markup',JSON.stringify(TG_MENU));
 const response=await fetch('https://api.telegram.org/bot'+c.token+'/sendDocument',{method:'POST',body:form});
 const data=await response.json();
 if(!response.ok||!data.ok)throw Error('Telegram sendDocument 失败');
}
async function tgBookmarkHandle(env,c,m,s,save,send,t){
 if(t!==TG_LABELS[6])return false;
 if(m?.chat?.type!=='private'||m.from?.is_bot||!Number.isSafeInteger(m.from?.id)||m.from.id<=0||m.chat.id!==m.from.id)return true;
 const state=await tgIpRead(env,c);
 if(state.data?.ownerId!==String(m.from.id)){
  await send('🔒 网址收藏仅限已绑定的管理员使用。请在 MSWQ 后台完成管理员配对。');return true;
 }
 s.mode='';await save();
 try{
  const rows=(await env.DB.prepare("SELECT title,json_extract(content,'$.entries') AS entries FROM items WHERE kind='bookmarks' AND status IN ('draft','published') ORDER BY sort_order ASC,updated_at DESC,id ASC").all()).results||[];
  const result=tgBookmarkPages(rows);
  if(result.pages.length>8)await tgBookmarkSendFile(c,m.chat.id,result);
  else for(const text of result.pages)await tgApi(c.token,'sendMessage',{chat_id:m.chat.id,text,reply_markup:TG_MENU,link_preview_options:{is_disabled:true}});
 }catch{
  await send('⚠️ 网址收藏推送未完整完成，请稍后重新点击。');
 }
 return true;
}

const TG_LABELS=['💰 工资计算器','📊 百分比计算器','🇺🇸 美国工作日','🇩🇪 德国工作日','📅 节假日提醒','🛡 IP 白名单','🌐 网址收藏'];
const TG_MENU={keyboard:[[TG_LABELS[0],TG_LABELS[1]],[TG_LABELS[2],TG_LABELS[3]],[TG_LABELS[4],TG_LABELS[5]],[TG_LABELS[6]]],resize_keyboard:true,is_persistent:true,one_time_keyboard:false};
const TG_REG={ALL:'全国通用',BW:'巴登-符腾堡',BY:'巴伐利亚',BE:'柏林',BB:'勃兰登堡',HB:'不来梅',HH:'汉堡',HE:'黑森',MV:'梅克伦堡-前波美拉尼亚',NI:'下萨克森',NW:'北莱茵-威斯特法伦',RP:'莱茵兰-普法尔茨',SL:'萨尔',SN:'萨克森',ST:'萨克森-安哈尔特',SH:'石勒苏益格-荷尔斯泰因',TH:'图林根',BYM:'巴伐利亚（圣母升天节地区）',BYA:'奥格斯堡市',SNC:'萨克森（基督圣体节地区）',THC:'图林根（基督圣体节地区）'};
const TG_DAY=86400000,tgDate=(y,m,d)=>new Date(Date.UTC(y,m-1,d)),tgIso=d=>d.toISOString().slice(0,10),tgAdd=(d,n)=>new Date(+d+n*TG_DAY),tgWd=d=>d.getUTCDay();
const tgNth=(y,m,w,n)=>{let d=tgDate(y,m,1);return tgAdd(d,(w-tgWd(d)+7)%7+7*(n-1))};
const tgLast=(y,m,w)=>{let d=tgDate(y,m+1,0);return tgAdd(d,-((tgWd(d)-w+7)%7))};
const tgShow=s=>s+'（星期'+'日一二三四五六'[tgWd(new Date(s+'T00:00:00Z'))]+'）';
function tgEaster(y){let a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),q=h+l-7*m+114;return tgDate(y,Math.floor(q/31),q%31+1)}
function tgHolidays(c,y,r='ALL',flags=[]){let a=[];let put=(d,n,actual=d)=>a.push({date:tgIso(d),name:n,actual:tgIso(actual)}),fixed=(m,d,n)=>{let x=tgDate(y,m,d);put(c==='US'?tgAdd(x,tgWd(x)===6?-1:tgWd(x)===0?1:0):x,n,x)};
if(c==='US'){fixed(1,1,'元旦');put(tgNth(y,1,1,3),'马丁·路德·金纪念日');put(tgNth(y,2,1,3),'华盛顿诞辰（总统日）');put(tgLast(y,5,1),'阵亡将士纪念日');fixed(6,19,'六月节');fixed(7,4,'独立日');put(tgNth(y,9,1,1),'劳动节');put(tgNth(y,10,1,2),'哥伦布日');fixed(11,11,'退伍军人节');put(tgNth(y,11,4,4),'感恩节');fixed(12,25,'圣诞节');if(flags.includes('DC')&&y%4===1){let d=tgDate(y,1,20);put(tgWd(d)===0?tgAdd(d,1):d,'总统就职日（适用华盛顿地区联邦雇员）',d)}if(flags.includes('EO')&&y===2025){put(tgDate(y,1,9),'联邦行政机关临时休假');put(tgDate(y,12,24),'联邦行政机关临时休假');put(tgDate(y,12,26),'联邦行政机关临时休假')}}
else{let z=r==='ALL'?r:r.slice(0,2),e=tgEaster(y);fixed(1,1,'元旦');put(tgAdd(e,-2),'耶稣受难日');put(tgAdd(e,1),'复活节星期一');fixed(5,1,'劳动节');put(tgAdd(e,39),'耶稣升天节');put(tgAdd(e,50),'圣灵降临节星期一');fixed(10,3,'德国统一日');fixed(12,25,'圣诞节');fixed(12,26,'圣诞节第二日');if(['BW','BY','ST'].includes(z))fixed(1,6,'主显节');if(['BE','MV'].includes(z))fixed(3,8,'国际妇女节');if(z==='BB'){put(e,'复活节星期日');put(tgAdd(e,49),'圣灵降临节星期日')}if(['BW','BY','HE','NW','RP','SL'].includes(z)||['SNC','THC'].includes(r))put(tgAdd(e,60),'基督圣体节');if(z==='SL'||['BYM','BYA'].includes(r))fixed(8,15,'圣母升天节');if(r==='BYA')fixed(8,8,'奥格斯堡和平节');if(z==='TH')fixed(9,20,'世界儿童日');if(['BB','HB','HH','MV','NI','SN','ST','SH','TH'].includes(z))fixed(10,31,'宗教改革纪念日');if(['BW','BY','NW','RP','SL'].includes(z))fixed(11,1,'诸圣节');if(z==='SN'){let d=tgDate(y,11,22);put(tgAdd(d,-((tgWd(d)-3+7)%7||7)),'忏悔祈祷日')}if(z==='BE'&&y===2025)fixed(5,8,'二战结束80周年纪念日（一次性）')}
return a.sort((x,y)=>x.date.localeCompare(y.date))}
function tgToday(c){let p=new Intl.DateTimeFormat('en-CA',{timeZone:c==='US'?'America/New_York':'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),v=k=>+p.find(x=>x.type===k).value;return tgDate(v('year'),v('month'),v('day'))}
function tgParse(s,c){
 s=String(s).trim().replace(/．/g,'.').replace(/／/g,'/').replace(/－/g,'-');
 if(s==='今天')return tgToday(c);
 const full=/^(\d{4})\s*([./-])\s*(\d{1,2})\s*\2\s*(\d{1,2})$/.exec(s),short=/^(\d{1,2})\s*([./-])\s*(\d{1,2})$/.exec(s);
 if(!full&&!short)throw Error('请输入日期，例如 2026.11.6、11.6 或 今天。');
 const y=full?+full[1]:tgToday(c).getUTCFullYear(),m=full?+full[3]:+short[1],day=full?+full[4]:+short[3];
 const d=tgDate(y,m,day);
 if(y<2025||y>2099||m<1||m>12||day<1||d.getUTCFullYear()!==y||d.getUTCMonth()!==m-1||d.getUTCDate()!==day)throw Error('日期无效，请输入 2025–2099 年内的真实日期。');
 return d;
}
function tgWork(c,start,n,inc,r,flags=[]){if(!Number.isInteger(n)||n<1||n>3660)throw Error('工作日数须为 1–3660 的整数');let d=inc?start:tgAdd(start,1),count=0,w=0,skip=[],cache=new Map();for(;;d=tgAdd(d,1)){let y=d.getUTCFullYear();if(y>2099)throw Error('结果超出 2099 年');if(!cache.has(y))cache.set(y,[...tgHolidays(c,y-1,r,flags),...tgHolidays(c,y,r,flags),...tgHolidays(c,y+1,r,flags)]);let h=cache.get(y).filter(x=>x.date===tgIso(d));if([0,6].includes(tgWd(d)))w++;else if(h.length)skip.push(tgIso(d)+' '+[...new Set(h.map(x=>x.name))].join('、'));else if(++count===n)return {end:tgIso(d),w,skip,elapsed:(+d-+start)/TG_DAY}}}
function tgDecimal(s){if(!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s)||s.length>45)throw Error('请输入有效数字，例如 10,000 或 2,285,245.8224');let [a,b='']=s.replace(/,/g,'').split('.');return {v:BigInt(a+b),s:b.length}}
function tgFormat(v,s){let neg=v<0n?'-':'',a=(v<0n?-v:v).toString().padStart(s+1,'0'),b=s?a.slice(-s).replace(/0+$/,''):'';return neg+(s?a.slice(0,-s):a).replace(/\B(?=(\d{3})+(?!\d))/g,',')+(b?'.'+b:'')}
function tgSalary(s){let x=tgDecimal(s);return tgFormat(x.v*36n+1500n*10n**BigInt(x.s+3),x.s+3)}
function tgPercent(a,b){let x=tgDecimal(a),y=tgDecimal(b.replace(/[%％]$/,''));return tgFormat(x.v*y.v,x.s+y.s+2)}
function tgUpcoming(c,r){let d=tgToday(c),y=d.getUTCFullYear();return (c==='US'?'🇺🇸 美国联邦（纽约）':'🇩🇪 德国 · '+TG_REG[r]+'（柏林）')+'\n当地日期：'+tgShow(tgIso(d))+'\n'+[...tgHolidays(c,y-1,r),...tgHolidays(c,y,r),...tgHolidays(c,y+1,r)].filter(x=>x.date>=tgIso(d)).sort((a,b)=>a.date.localeCompare(b.date)).slice(0,3).map(h=>{let n=(+new Date(h.date+'T00:00:00Z')-+d)/TG_DAY;return '• '+h.name+'\n  '+tgShow(h.date)+' · '+(n===0?'今天':n+'天后')+(h.actual!==h.date?'（补休；法定日 '+h.actual+'）':'')}).join('\n')}
async function tgApi(token,method,body={}){let r,j;try{r=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});j=await r.json()}catch{throw Error('Telegram 网络请求失败')}if(!r.ok||!j.ok)throw Error('Telegram '+method+' 失败（'+r.status+'）');return j.result}
async function tgTables(env){await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_tg_config (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)'),env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_tg_sessions (chat_id TEXT PRIMARY KEY, data TEXT NOT NULL)')])}
async function tgKey(env){if(!env.ADMIN_PASSWORD||!env.ADMIN_TOTP_SECRET)throw Error('后台加密密钥未配置');return crypto.subtle.importKey('raw',await digest('MSWQ-TG-v1\0'+env.ADMIN_PASSWORD+'\0'+env.ADMIN_TOTP_SECRET),'AES-GCM',false,['encrypt','decrypt'])}
async function tgSeal(env,c){let iv=crypto.getRandomValues(new Uint8Array(12)),ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},await tgKey(env),enc(JSON.stringify(c)));return base64url(iv)+'.'+base64url(new Uint8Array(ct))}
async function tgOpen(env){let row=await env.DB.prepare('SELECT data FROM mswq_tg_config WHERE id=1').first();if(!row)return null;let [iv,ct]=row.data.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64url(iv)},await tgKey(env),fromBase64url(ct))))}
const TG_HOOK='/api/telegram-calculator/webhook';
async function tgAdmin(req,env){await tgTables(env);let c=await tgOpen(env);try{
if(req.method==='GET'){if(!c)return out({ok:true,active:false});let h=await tgApi(c.token,'getWebhookInfo');return out({ok:true,active:h.url===c.url,username:c.username,botName:c.botName,pending:h.pending_update_count||0,configured:true})}
if(req.method==='POST'){let b=await parse(req,2000),token=String(b.token||'').trim();if(!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token))return fail('Token 格式不正确');if(c&&c.token!==token)return fail('请先停用旧机器人，再绑定新 Token',409);
let user=await tgApi(token,'getMe'),hook=await tgApi(token,'getWebhookInfo'),url=new URL(TG_HOOK,req.url).href;if(hook.url&&hook.url!==url)return fail('该机器人已绑定其他 Webhook，请使用新机器人，避免影响原服务',409);
let next={token,url,secret:c?.secret||base64url(crypto.getRandomValues(new Uint8Array(32))),username:user.username,botName:user.first_name};let sealed=await tgSeal(env,next);await env.DB.prepare('INSERT INTO mswq_tg_config(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').bind(sealed).run();
try{await tgApi(token,'setWebhook',{url,secret_token:next.secret,allowed_updates:['message','callback_query'],max_connections:1})}catch(e){if(c)await env.DB.prepare('UPDATE mswq_tg_config SET data=? WHERE id=1').bind(await tgSeal(env,c)).run();else await env.DB.prepare('DELETE FROM mswq_tg_config WHERE id=1').run();throw e}
return out({ok:true,active:true,username:next.username,botName:next.botName,configured:true})}
if(req.method==='DELETE'){if(c){let h=await tgApi(c.token,'getWebhookInfo');if(h.url===c.url)await tgApi(c.token,'deleteWebhook');await env.DB.batch([env.DB.prepare('DELETE FROM mswq_tg_config WHERE id=1'),env.DB.prepare('DELETE FROM mswq_tg_sessions')])}return out({ok:true,active:false})}
return fail('方法不支持',405)
}catch(e){return fail(e.message.startsWith('Telegram')?e.message:'机器人配置失败，请检查服务器配置',502)}}
function tgPrompt(c,r='ALL'){return (c==='US'?'🇺🇸 美国联邦':'🇩🇪 德国 · '+(TG_REG[r]||TG_REG.ALL))+'工作日计算\n\n请先发送起始日期。\n例如：2026.11.6、2026.11.06、11.6、11.06\n也支持短横线、斜线及“今天”。\n省略年份时自动使用当地当前年份。'}
const TG_DE_PICK={inline_keyboard:[[{text:'⚙ 选择德国适用地区',callback_data:'de:choose'}]]};
function tgRegionMenu(){let a=Object.entries(TG_REG),rows=[];for(let j=0;j<a.length;j+=2)rows.push(a.slice(j,j+2).map(([k,v])=>({text:v,callback_data:'de:'+k})));return {inline_keyboard:rows}}
function tgWorkCount(t,c){let m=/^(\d+)\s*(?:个?\s*工作日|天)?(?:\s+(.*))?$/.exec(t.trim());if(!m)throw Error('请发送工作日数量，例如 10、30 或 30个工作日。');let flags=(m[2]||'').trim().split(/\s+/).filter(Boolean);if(flags.some(x=>!['计入','不计入',...(c==='US'?['DC','EO']:[])].includes(x))||flags.includes('计入')&&flags.includes('不计入'))throw Error('可选：计入 或 不计入'+(c==='US'?'；DC、EO。':'。'));let n=Number(m[1]);if(!Number.isInteger(n)||n<1||n>3660)throw Error('工作日数须为 1–3660 的整数');return {n,inc:flags.includes('计入'),flags}}
function tgWorkCountPrompt(s,c){return '✅ 起始日期：'+tgShow(s.workDate)+'\n\n请输入需要往后计算的工作日数量，例如 10 或 30。\n默认不计入起始当天。如需计入，可发送“30 计入”。'+(c==='US'?'\n可选：DC（适用就职日）、EO（已登记的临时联邦休假）。':'')}

const TG_PERCENT_BUTTONS={"inline_keyboard":[[{"text":"🔄 重新开始","callback_data":"pct:restart"},{"text":"⏹ 结束计算","callback_data":"pct:end"}]]};
function tgPctInput(s,t){
 const p=t.trim().split(/[\s×*]+/).filter(Boolean);
 if(s.mode==='percent2'&&s.base){
  if(p.length!==1)throw Error('当前基数已锁定，请只输入百分比；更换基数请点重新开始。');
  const result=tgPercent(s.base,p[0]);
  return {text:'📊 百分比计算结果\n基数：'+s.base+'\n百分比：'+p[0].replace(/[%％]$/,'')+'%\n\n✅ 计算结果：'+result+'\n\n直接输入新的百分比即可继续计算。',markup:TG_PERCENT_BUTTONS};
 }
 if(p.length!==1)throw Error('请先单独发送一个基数，例如 10,000。');
 const x=tgDecimal(p[0]),base=tgFormat(x.v,x.s);
 s.base=base;s.mode='percent2';
 return {text:'✅ 已锁定基数：'+base+'\n\n请输入百分比，例如 2、2% 或 0.5。\n后续可连续输入新的百分比。',markup:TG_PERCENT_BUTTONS};
}
async function tgUpdate(env,c,u){let m=u.message,q=u.callback_query,chat=m?.chat||q?.message?.chat;if(chat?.type!=='private')return;let id=String(chat.id),row=await env.DB.prepare('SELECT data FROM mswq_tg_sessions WHERE chat_id=?').bind(id).first(),s=row?JSON.parse(row.data):{mode:'',region:'ALL'};
let save=()=>env.DB.prepare('INSERT INTO mswq_tg_sessions(chat_id,data) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET data=excluded.data').bind(id,JSON.stringify(s)).run(),send=(text,markup=TG_MENU)=>tgApi(c.token,'sendMessage',{chat_id:id,text,reply_markup:markup});
if(q){await tgApi(c.token,'answerCallbackQuery',{callback_query_id:q.id});if(['pct:restart','pct:end'].includes(q.data)){if(!['percent','percent2'].includes(s.mode))return;delete s.base;s.mode=q.data==='pct:restart'?'percent':'';await save();return send(q.data==='pct:restart'?'🔄 已重新开始，请输入新的基数，例如 10,000。':'⏹ 已结束百分比计算。请选择下方功能。',q.data==='pct:restart'?TG_PERCENT_BUTTONS:TG_MENU)}let r=q.data?.slice(3);if(q.data==='de:choose'&&s.mode==='de'){return send('请选择德国适用地区：',tgRegionMenu())}if(q.data?.startsWith('de:')&&Object.hasOwn(TG_REG,r)&&s.mode==='de'){s.region=r;await save();return send('已选择：'+TG_REG[r]+'\n\n'+(s.workDate?tgWorkCountPrompt(s,'DE'):tgPrompt('DE',r)),s.workDate?TG_MENU:TG_DE_PICK)}return}
let t=(m?.text||'').trim();if(!t)return;if(/^\/(start|menu|cancel)(?:@\w+)?(?:\s|$)/.test(t)){s.mode='';if(/^\/cancel(?:@\w+)?(?:\s|$)/.test(t))delete s.base;await save();return send('👋 欢迎使用智能计算助手！\n请选择下方功能。日期按纽约或柏林当地时间计算。')}
if(await tgBookmarkHandle(env,c,m,s,save,send,t))return;
if(await tgIpHandle(env,c,m,s,save,send,t))return;
let i=TG_LABELS.indexOf(t);if(i>=0){s.mode=['salary','percent','us','de','holiday'][i];if(i===1)delete s.base;if(i===2||i===3)delete s.workDate;await save();if(i===0)return send('💰 工资计算器\n请输入金额，例如 10,000\n公式：金额 × 0.9 × 0.04 + 1,500');if(i===1)return send('📊 百分比计算器\n请先发送一条消息，输入需要计算的基数，例如 10,000。',TG_PERCENT_BUTTONS);if(i===2)return send(tgPrompt('US'));if(i===3)return send(tgPrompt('DE',s.region||'ALL'),TG_DE_PICK);return send('📅 最近节假日提醒\n\n'+tgUpcoming('US','ALL')+'\n\n'+tgUpcoming('DE',s.region||'ALL'))}
try{if(s.mode==='salary')return send('💰 工资计算结果\n计算结果：'+tgSalary(t)+'\n\n可继续输入金额。');
if(['percent','percent2'].includes(s.mode)){let r=tgPctInput(s,t);await save();return send(r.text,r.markup)}
if(['us','de'].includes(s.mode)){let country=s.mode.toUpperCase();if(!s.workDate){let d=tgParse(t,country);s.workDate=tgIso(d);await save();return send(tgWorkCountPrompt(s,country))}let {n,inc,flags}=tgWorkCount(t,country),d=tgParse(s.workDate,country),r=tgWork(country,d,n,inc,s.region||'ALL',flags);delete s.workDate;await save();return send((country==='US'?'🇺🇸 美国联邦':'🇩🇪 德国 · '+TG_REG[s.region||'ALL'])+'工作日\n起始日期：'+tgShow(tgIso(d))+'\n工作日数：'+n+'（'+(inc?'计入':'不计入')+'起始日）\n\n✅ 截止日期：'+tgShow(r.end)+'\n经过自然日：'+r.elapsed+'\n跳过周末：'+r.w+' 天\n额外跳过工作日假日：'+r.skip.length+' 天'+(r.skip.length?'\n'+r.skip.slice(0,15).join('\n'):'')+(r.skip.length>15?'\n…':'')+'\n\n如需继续计算，请发送新的起始日期。',country==='DE'?TG_DE_PICK:TG_MENU)}
return send('请先点击下方功能按钮。')}catch(e){return send('⚠️ '+(e.message.startsWith('Telegram')?'发送失败，请稍后再试':e.message),['percent','percent2'].includes(s.mode)?TG_PERCENT_BUTTONS:TG_MENU)}}
async function tgWebhook(req,env){if(req.method!=='POST')return new Response('Not found',{status:404});let secret=req.headers.get('X-Telegram-Bot-Api-Secret-Token');if(!secret||secret.length>256)return new Response('Unauthorized',{status:401});try{let c=await tgOpen(env);if(!c||!await sameSecret(secret,c.secret))return new Response('Unauthorized',{status:401});let u=await parse(req,100000);await tgUpdate(env,c,u);return new Response('OK')}catch{return new Response('Retry',{status:500})}}



/* Separate holiday push bot: one confirmed group, encrypted token, NY-local daily schedule. */
const HP_HOOK='/api/telegram-holiday/webhook',HP_CRON='0,5,10 13,14 * * *';
async function hpTables(env){await env.DB.batch([
env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_hp_config (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)'),
env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_hp_groups (chat_id TEXT PRIMARY KEY, title TEXT NOT NULL, active INTEGER NOT NULL, seen INTEGER NOT NULL)'),
env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_hp_delivery (day TEXT PRIMARY KEY, status TEXT NOT NULL, updated INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT \'\')'),env.DB.prepare('CREATE TABLE IF NOT EXISTS mswq_hp_site_delivery (day TEXT PRIMARY KEY, status TEXT NOT NULL, updated INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT \'\')')])}
async function hpOpen(env){let row=await env.DB.prepare('SELECT data FROM mswq_hp_config WHERE id=1').first();if(!row)return null;let [iv,ct]=row.data.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64url(iv)},await tgKey(env),fromBase64url(ct))))}
async function hpSave(env,c){await env.DB.prepare('INSERT INTO mswq_hp_config(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').bind(await tgSeal(env,c)).run()}
function hpNY(ms){let parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(ms)),p=k=>parts.find(x=>x.type===k).value;return {day:p('year')+'-'+p('month')+'-'+p('day'),hour:+p('hour'),minute:+p('minute')}}
function hpText(c){return '📅 每日节假日提醒\n\n'+tgUpcoming('US','ALL')+'\n\n'+tgUpcoming('DE',c.region||'ALL')+'\n\n⏰ 每日纽约时间 09:00 自动推送'}
async function hpStatus(env,c){if(!c)return {ok:true,configured:false};let groups=(await env.DB.prepare('SELECT chat_id,title,active FROM mswq_hp_groups ORDER BY seen DESC LIMIT 30').all()).results||[],last=await env.DB.prepare('SELECT day,status,updated,detail FROM mswq_hp_delivery ORDER BY day DESC LIMIT 1').first();let siteLast=await env.DB.prepare('SELECT day,status,updated,detail FROM mswq_hp_site_delivery ORDER BY day DESC LIMIT 1').first();let h=null;try{h=await tgApi(c.token,'getWebhookInfo')}catch{}return {ok:true,configured:true,username:c.username,active:h?.url===c.url,group:c.group||'',region:c.region||'ALL',groups,last,siteLast,regions:TG_REG}}
async function hpAdmin(req,env){await hpTables(env);let c=await hpOpen(env);try{
if(req.method==='GET')return out(await hpStatus(env,c));
if(req.method==='POST'){let b=await parse(req,4000);
if(b.action==='connect'){let token=String(b.token||'').trim();if(!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token))return fail('Token 格式不正确');if(c&&c.token!==token)return fail('请先停用当前推送机器人，再绑定新的 Token',409);let user=await tgApi(token,'getMe'),hook=await tgApi(token,'getWebhookInfo'),url=new URL(HP_HOOK,req.url).href;if(hook.url&&hook.url!==url)return fail('该机器人已绑定其他服务，请创建全新机器人',409);if(!user.can_join_groups)return fail('此机器人不允许加入群组，请在 BotFather 开启群组权限');
let next={token,url,secret:c?.secret||base64url(crypto.getRandomValues(new Uint8Array(32))),username:user.username,botId:String(user.id),group:c?.group||'',region:c?.region||'ALL'};await hpSave(env,next);try{await tgApi(token,'setWebhook',{url,secret_token:next.secret,allowed_updates:['my_chat_member','message'],max_connections:1})}catch(e){if(c)await hpSave(env,c);else await env.DB.prepare('DELETE FROM mswq_hp_config WHERE id=1').run();throw e}return out(await hpStatus(env,next))}
if(!c)return fail('请先绑定机器人',409);
if(b.action==='bind'){let id=String(b.group||''),g=await env.DB.prepare('SELECT * FROM mswq_hp_groups WHERE chat_id=? AND active=1').bind(id).first();if(!g)return fail('请先将机器人加入目标群，再刷新状态',409);let member=await tgApi(c.token,'getChatMember',{chat_id:id,user_id:Number(c.botId)});if(!['member','administrator','creator','restricted'].includes(member.status)||member.status==='restricted'&&(!member.is_member||!member.can_send_messages))return fail('机器人不在群内或没有发送权限',409);c.group=id;await hpSave(env,c);return out(await hpStatus(env,c))}
if(b.action==='region'){if(!Object.hasOwn(TG_REG,b.region))return fail('无效地区');c.region=b.region;await hpSave(env,c);return out(await hpStatus(env,c))}
if(b.action==='test'){if(!c.group)return fail('请先确认目标群');let g=await env.DB.prepare('SELECT active FROM mswq_hp_groups WHERE chat_id=?').bind(c.group).first();if(!g?.active)return fail('机器人已不在群内');await tgApi(c.token,'sendMessage',{chat_id:c.group,text:'🧪 测试推送\n\n'+hpText(c)});await hpSendReport(env,c,true);return out(await hpStatus(env,c))}
if(b.action==='unbind'){c.group='';await hpSave(env,c);return out(await hpStatus(env,c))}
return fail('无效操作')}
if(req.method==='DELETE'){if(c){let h=await tgApi(c.token,'getWebhookInfo');if(h.url===c.url)await tgApi(c.token,'deleteWebhook');await env.DB.batch([env.DB.prepare('DELETE FROM mswq_hp_config'),env.DB.prepare('DELETE FROM mswq_hp_groups'),env.DB.prepare('DELETE FROM mswq_hp_delivery'),env.DB.prepare('DELETE FROM mswq_hp_site_delivery')])}return out({ok:true,configured:false})}
return fail('方法不支持',405)
}catch(e){return fail(e.message.startsWith('Telegram')?e.message:'节假日机器人配置失败，请检查服务器配置',502)}}
async function hpSeen(env,chat,active){if(!chat||!['group','supergroup'].includes(chat.type))return;await env.DB.prepare('INSERT INTO mswq_hp_groups(chat_id,title,active,seen) VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title,active=excluded.active,seen=excluded.seen').bind(String(chat.id),String(chat.title||chat.id).slice(0,200),active?1:0,Date.now()).run()}
async function hpWebhook(req,env){if(req.method!=='POST')return new Response('Not found',{status:404});let secret=req.headers.get('X-Telegram-Bot-Api-Secret-Token');if(!secret||secret.length>256)return new Response('Unauthorized',{status:401});try{let c=await hpOpen(env);if(!c||!await sameSecret(secret,c.secret))return new Response('Unauthorized',{status:401});let u=await parse(req,100000),m=u.my_chat_member;if(m&&String(m.new_chat_member?.user?.id)===c.botId){let x=m.new_chat_member,active=['member','administrator','creator'].includes(x.status)||x.status==='restricted'&&x.is_member;await hpSeen(env,m.chat,active)}else{let m=u.message;if(m&&['group','supergroup'].includes(m.chat?.type)){if(m.migrate_to_chat_id){let old=String(m.chat.id),next=String(m.migrate_to_chat_id);await hpSeen(env,m.chat,false);await hpSeen(env,{id:next,title:m.chat.title,type:'supergroup'},true);if(c.group===old){c.group=next;await hpSave(env,c)}}else if(/^\/(?:register|start)(?:@\w+)?(?:\s|$)/.test(m.text||'')){await hpSeen(env,m.chat,true)}}}return new Response('OK')}catch{return new Response('Retry',{status:500})}}
async function hpScheduled(controller,env){if(controller.cron!==HP_CRON)return;let now=hpNY(controller.scheduledTime);if(now.hour!==9||![0,5,10].includes(now.minute))return;try{await hpTables(env);let c=await hpOpen(env);if(!c?.group)return;let g=await env.DB.prepare('SELECT active FROM mswq_hp_groups WHERE chat_id=?').bind(c.group).first();if(!g?.active)return;
await hpSiteScheduled(env,c,now.day);
let claim=await env.DB.prepare("INSERT INTO mswq_hp_delivery(day,status,updated,detail) VALUES(?,'sending',?,'') ON CONFLICT(day) DO UPDATE SET status='sending',updated=excluded.updated,detail='' WHERE mswq_hp_delivery.status='failed'").bind(now.day,Date.now()).run();if(!claim.meta?.changes)return;
try{await tgApi(c.token,'sendMessage',{chat_id:c.group,text:hpText(c)})}catch(e){await env.DB.prepare("UPDATE mswq_hp_delivery SET status='failed',updated=?,detail=? WHERE day=?").bind(Date.now(),String(e.message).slice(0,120),now.day).run();return}
await env.DB.prepare("UPDATE mswq_hp_delivery SET status='sent',updated=?,detail='' WHERE day=?").bind(Date.now(),now.day).run();await env.DB.prepare('DELETE FROM mswq_hp_delivery WHERE day<?').bind(tgIso(tgAdd(new Date(now.day+'T00:00:00Z'),-90))).run()
}catch{console.error('Holiday push task failed')}}


/* Website health report uses saved, published bookmark entries, with no external credentials. */
function hpCheckURL(raw){let u=new URL(raw),h=u.hostname.toLowerCase().replace(/\.$/,'');if(!['http:','https:'].includes(u.protocol)||u.username||u.password||!h.includes('.')||/^[\d.]+$/.test(h)||h.includes(':')||/\.(?:local|localhost|internal|lan|home|test|invalid|onion)$/.test(h)||h==='metadata.google.internal'||(u.port&&!['80','443'].includes(u.port)))throw Error('不支持非公开网址');u.hash='';return u}
async function hpBookmarks(env){let rows=(await env.DB.prepare("SELECT title,content FROM items WHERE kind='bookmarks' AND status='published' ORDER BY sort_order ASC,updated_at DESC").all()).results||[];return rows.flatMap(row=>{let entries=JSON.parse(row.content||'{}').entries||[];return entries.filter(x=>String(x.url||'').trim()).map(x=>({name:String(x.title||'未命名网址'),url:String(x.url).trim(),folder:row.title}))})}
async function hpProbe(raw){let u;try{u=hpCheckURL(raw)}catch{return {ok:false,reason:'网址格式无效或非公开网址'}}if(u.protocol==='https:'&&u.hostname==='eth.cryptocomdefaultnode3.com'&&u.pathname==='/'&&!u.search)return {ok:true,reason:'固定正常名单（免检测）'};let timer,ctrl=new AbortController();try{timer=setTimeout(()=>ctrl.abort(),10000);for(let n=0;n<=4;n++){let res=await fetch(u.href,{method:'GET',redirect:'manual',signal:ctrl.signal,headers:{'accept':'text/html,application/xhtml+xml,*/*;q=0.8','cache-control':'no-cache'}});let status=res.status,loc=res.headers.get('location');if(res.body)await res.body.cancel().catch(()=>{});if([301,302,303,307,308].includes(status)&&loc){if(n===4)return {ok:false,reason:'重定向次数过多'};try{u=hpCheckURL(new URL(loc,u).href)}catch{return {ok:false,reason:'重定向至不支持的网址'}}continue}if(status>=200&&status<300)return {ok:true,reason:'HTTP '+status};if([401,403,429].includes(status))return {ok:true,reason:'HTTP '+status+'（服务器有响应，按正常计）'};return {ok:false,reason:'HTTP '+status}}return {ok:false,reason:'重定向异常'}}catch{return {ok:false,reason:ctrl.signal.aborted?'连接超时':'网络、DNS 或 TLS 连接失败'}}finally{clearTimeout(timer)}}
async function hpScan(env){let entries=await hpBookmarks(env),out=[];for(let i=0;i<entries.length;i+=4){let chunk=entries.slice(i,i+4);out.push(...await Promise.all(chunk.map(async e=>({...e,...await hpProbe(e.url)}))))}return out}
const hpEscape=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
function hpReportPages(items,test=false){let good=items.filter(x=>x.ok).length,total=items.length,head=(test?'🧪 测试推送\n\n':'')+'🌐 每日网址访问检测\n共 '+total+' 个 · ✅ 正常 '+good+' · ❌ 异常 '+(total-good)+'\n检测来源：Cloudflare 云端 HTTP 请求（固定名单免检测）\n\n';if(!total)return [{text:head+'暂无已发布的收藏网址。',parse_mode:'HTML',link_preview_options:{is_disabled:true}}];let pages=[],lines=[],keys=[],len=0;function flush(){if(!lines.length)return;pages.push({text:head+lines.join('\n\n'),parse_mode:'HTML',link_preview_options:{is_disabled:true},...(keys.length?{reply_markup:{inline_keyboard:keys}}:{})});lines=[];keys=[];len=0}for(let i=0;i<items.length;i++){let e=items[i],name=String(e.name).replace(/[\r\n]+/g,' '),line=(e.ok?'✅':'❌')+' '+(i+1)+'. <b>'+hpEscape(name)+'</b> — '+(e.ok?'正常访问':'无法确认正常访问，请及时修复')+'\n<code>'+hpEscape(e.url)+'</code>\n'+hpEscape(e.reason);if(lines.length&&(len+line.length>3100||lines.length>=8))flush();lines.push(line);len+=line.length+2;if([...e.url].length<=256)keys.push([{text:'📋 复制 '+(i+1)+'. '+name.slice(0,40),copy_text:{text:e.url}}])}flush();return pages}
async function hpSendReport(env,c,test=false){let items=await hpScan(env),pages=hpReportPages(items,test);for(const page of pages)await tgApi(c.token,'sendMessage',{chat_id:c.group,...page});return {total:items.length,ok:items.filter(x=>x.ok).length}}
async function hpSiteScheduled(env,c,day){let claim=await env.DB.prepare("INSERT INTO mswq_hp_site_delivery(day,status,updated,detail) VALUES(?,'sending',?,'') ON CONFLICT(day) DO UPDATE SET status='sending',updated=excluded.updated,detail='' WHERE mswq_hp_site_delivery.status='failed'").bind(day,Date.now()).run();if(!claim.meta?.changes)return;try{let report=await hpSendReport(env,c);await env.DB.prepare("UPDATE mswq_hp_site_delivery SET status='sent',updated=?,detail=? WHERE day=?").bind(Date.now(),'正常 '+report.ok+' / '+report.total,day).run()}catch(e){await env.DB.prepare("UPDATE mswq_hp_site_delivery SET status='failed',updated=?,detail=? WHERE day=?").bind(Date.now(),String(e.message).slice(0,120),day).run()}}


/* Gmail arrival notifications. Separate tables; metadata-only OAuth; no message bodies,
   subjects, sender addresses, OTPs or attachments are read or forwarded. */
const MM_HOOK='/api/gmail-monitor/webhook',MM_CB='/api/gmail-monitor/oauth-callback',MM_CRON='* * * * *',MM_API='/api/admin/gmail-monitor';
const mmRun=(env,q,...args)=>env.DB.prepare(q).bind(...args).run();
const mmOne=(env,q,...args)=>env.DB.prepare(q).bind(...args).first();
const mmAll=async(env,q,...args)=>(await env.DB.prepare(q).bind(...args).all()).results||[];
async function mmTables(env){await env.DB.batch([
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_config (name TEXT PRIMARY KEY,sealed TEXT NOT NULL)"),
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_groups (chat_id TEXT PRIMARY KEY,title TEXT NOT NULL,active INTEGER NOT NULL,updated INTEGER NOT NULL)"),
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_accounts (id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,alias TEXT NOT NULL,sealed TEXT NOT NULL,cursor TEXT NOT NULL,page TEXT NOT NULL DEFAULT '',enabled INTEGER NOT NULL DEFAULT 1,checked INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT '待检测')"),
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_oauth_state (state TEXT PRIMARY KEY,sealed TEXT NOT NULL,expires INTEGER NOT NULL)"),
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_events (account_id TEXT NOT NULL,message_id TEXT NOT NULL,bot_id TEXT NOT NULL,chat_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created INTEGER NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(account_id,message_id))"),
 env.DB.prepare("CREATE INDEX IF NOT EXISTS mswq_mm_pending ON mswq_mm_events(account_id,status,created)"),
 env.DB.prepare("CREATE TABLE IF NOT EXISTS mswq_mm_lease (id INTEGER PRIMARY KEY CHECK(id=1),expires INTEGER NOT NULL)")
])}
async function mmUnseal(env,s){let [iv,ct]=s.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64url(iv)},await tgKey(env),fromBase64url(ct))))}
async function mmConfig(env,name){const r=await mmOne(env,'SELECT sealed FROM mswq_mm_config WHERE name=?',name);return r?mmUnseal(env,r.sealed):null}
async function mmSave(env,name,obj){await mmRun(env,'INSERT INTO mswq_mm_config(name,sealed) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET sealed=excluded.sealed',name,await tgSeal(env,obj))}
async function mmStatus(req,env){const bot=await mmConfig(env,'bot'),oauth=await mmConfig(env,'oauth');
 const accounts=await mmAll(env,'SELECT id,email,alias,enabled,checked,status FROM mswq_mm_accounts ORDER BY email');
 const groups=await mmAll(env,'SELECT chat_id,title,active FROM mswq_mm_groups ORDER BY updated DESC');
 const stats=await mmAll(env,'SELECT status,COUNT(*) n FROM mswq_mm_events GROUP BY status');
 let online=false;if(bot){try{online=(await tgApi(bot.token,'getWebhookInfo')).url===bot.url}catch{}}
 return {ok:true,configured:!!bot,username:bot?.username||'',online,group:bot?.group||'',groups,accounts,stats,oauth:!!oauth,redirect:new URL(MM_CB,req.url).href}
}
async function mmGoogleToken(form){const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(form)});let j=await r.json();if(!r.ok||!j.access_token)throw Error('Google 授权失败，请检查 OAuth 配置或重新授权');return j}
async function mmGmail(access,path){const r=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/'+path,{headers:{Authorization:'Bearer '+access}});if(r.status===404){const e=Error('Gmail 同步记录已过期或邮件不存在');e.code=404;throw e}if(!r.ok)throw Error('Gmail API 请求失败（'+r.status+'）');return r.json()}
async function mmSeen(env,chat,active){if(!chat||!['group','supergroup'].includes(chat.type))return;await mmRun(env,'INSERT INTO mswq_mm_groups(chat_id,title,active,updated) VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title,active=excluded.active,updated=excluded.updated',String(chat.id),String(chat.title||chat.id).slice(0,200),active?1:0,Date.now())}
async function mmMember(bot,id){let m=await tgApi(bot.token,'getChatMember',{chat_id:id,user_id:Number(bot.botId)});return ['member','administrator','creator'].includes(m.status)||m.status==='restricted'&&m.is_member&&m.can_send_messages}
async function mmWebhook(req,env){
 if(req.method!=='POST')return new Response('Not found',{status:404});
 const secret=req.headers.get('X-Telegram-Bot-Api-Secret-Token');if(!secret||secret.length>256)return new Response('Unauthorized',{status:401});
 try{const bot=await mmConfig(env,'bot');if(!bot||!await sameSecret(secret,bot.secret))return new Response('Unauthorized',{status:401});
 const u=await parse(req,100000),m=u.my_chat_member;
 if(m&&String(m.new_chat_member?.user?.id)===bot.botId){const n=m.new_chat_member;await mmSeen(env,m.chat,['member','administrator','creator'].includes(n.status)||n.status==='restricted'&&n.is_member&&n.can_send_messages)}
 else if(u.message&&['group','supergroup'].includes(u.message.chat?.type)){
 const msg=u.message;if(msg.migrate_to_chat_id){await mmSeen(env,msg.chat,false);await mmSeen(env,{id:msg.migrate_to_chat_id,type:'supergroup',title:msg.chat.title},true)}
 else if(/^\/register(?:@\w+)?(?:\s|$)/.test(msg.text||'')&&await mmMember(bot,String(msg.chat.id)))await mmSeen(env,msg.chat,true)
 }
 return new Response('OK')
 }catch{return new Response('Retry',{status:503})}
}
async function mmOAuthCallback(req,env){
 const url=new URL(req.url),state=url.searchParams.get('state')||'',code=url.searchParams.get('code')||'';
 const back=(ok)=>new Response(null,{status:303,headers:{Location:'/admin?tab=gmail-monitor&mail_result='+(ok?'ok':'error'),'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
 if(req.method!=='GET'||!state||!code||state.length>100||code.length>3000)return back(false);
 try{await mmTables(env);const row=await mmOne(env,'SELECT sealed,expires FROM mswq_mm_oauth_state WHERE state=?',state);
 if(!row||row.expires<Date.now())return back(false);
 const claim=await mmRun(env,'DELETE FROM mswq_mm_oauth_state WHERE state=?',state);if(!claim.meta?.changes)return back(false);
 const pending=await mmUnseal(env,row.sealed),oauth=await mmConfig(env,'oauth');if(!oauth||pending.client!==oauth.client||pending.redirect!==url.origin+MM_CB)return back(false);
 const t=await mmGoogleToken({client_id:oauth.client,client_secret:oauth.secret,grant_type:'authorization_code',code,redirect_uri:pending.redirect,code_verifier:pending.verifier});
 if(!t.refresh_token)return back(false);
 const profile=await mmGmail(t.access_token,'profile');if(!profile.emailAddress||!/^\d+$/.test(profile.historyId||''))return back(false);
 let old=await mmOne(env,'SELECT id,alias FROM mswq_mm_accounts WHERE email=?',profile.emailAddress);
 const id=old?.id||crypto.randomUUID(),alias=old?.alias||'邮箱 '+id.slice(0,6);
 await mmRun(env,"INSERT INTO mswq_mm_accounts(id,email,alias,sealed,cursor,page,enabled,checked,status) VALUES(?,?,?,?,?,'',1,0,'待检测') ON CONFLICT(email) DO UPDATE SET sealed=excluded.sealed,cursor=excluded.cursor,page='',enabled=1,checked=0,status='待检测'",id,profile.emailAddress,alias,await tgSeal(env,{refresh:t.refresh_token}),profile.historyId);
 return back(true)
 }catch{return back(false)}
}
async function mmAdmin(req,env){await mmTables(env);
 try{
 if(req.method==='GET')return out(await mmStatus(req,env));
 if(req.method!=='POST')return fail('方法不支持',405);
 const b=await parse(req,12000),action=String(b.action||'');let bot=await mmConfig(env,'bot');
 if(action==='connect'){
 const token=String(b.token||'').trim();if(!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token))return fail('Token 格式不正确');
 if(bot&&bot.token!==token)return fail('请先解除当前机器人绑定',409);
 const user=await tgApi(token,'getMe'),hook=await tgApi(token,'getWebhookInfo'),url=new URL(MM_HOOK,req.url).href;
 if(hook.url&&hook.url!==url)return fail('此机器人正在供其他服务使用，请使用独立机器人',409);
 if(!user.can_join_groups)return fail('请在 BotFather 允许机器人加入群组');
 const next={token,url,secret:bot?.secret||base64url(crypto.getRandomValues(new Uint8Array(32))),botId:String(user.id),username:user.username,group:bot?.group||''};
 await mmSave(env,'bot',next);
 try{await tgApi(token,'setWebhook',{url,secret_token:next.secret,allowed_updates:['my_chat_member','message'],max_connections:1})}catch(e){if(bot)await mmSave(env,'bot',bot);else await mmRun(env,"DELETE FROM mswq_mm_config WHERE name='bot'");throw e}
 }else if(action==='group'){
 if(!bot)return fail('请先绑定机器人',409);const id=String(b.group||'');
 const g=await mmOne(env,'SELECT active FROM mswq_mm_groups WHERE chat_id=?',id);
 if(!g?.active||!await mmMember(bot,id))return fail('机器人不在该群或无法发送消息',409);
 bot.group=id;await mmSave(env,'bot',bot);
 await mmRun(env,"UPDATE mswq_mm_events SET status='cancelled' WHERE status='pending' AND (chat_id<>? OR bot_id<>?)",id,bot.botId)
 }else if(action==='group-clear'){
 if(bot){bot.group='';await mmSave(env,'bot',bot)}await mmRun(env,"UPDATE mswq_mm_events SET status='cancelled' WHERE status='pending'")
 }else if(action==='test'){
 if(!bot?.group||!await mmMember(bot,bot.group))return fail('请先确认目标群',409);
 await tgApi(bot.token,'sendMessage',{chat_id:bot.group,text:'📩 Gmail 邮件监控 · 测试提醒\n监控通知连接正常。'})
 }else if(action==='disconnect'){
 if(bot){const h=await tgApi(bot.token,'getWebhookInfo');if(h.url===bot.url)await tgApi(bot.token,'deleteWebhook');await mmRun(env,"DELETE FROM mswq_mm_config WHERE name='bot'");await mmRun(env,'DELETE FROM mswq_mm_groups');await mmRun(env,"UPDATE mswq_mm_events SET status='cancelled' WHERE status='pending'")}
 }else if(action==='oauth'){
 const client=String(b.client||'').trim(),secret=String(b.secret||'').trim();
 if(!/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(client)||!secret||secret.length>300)return fail('请输入有效的 OAuth 客户端 ID 和密钥');
 if(await mmOne(env,'SELECT id FROM mswq_mm_accounts LIMIT 1'))return fail('已有绑定邮箱，修改 OAuth 凭据前需先解绑这些邮箱',409);
 await mmSave(env,'oauth',{client,secret})
 }else if(action==='authorize'){
 const oauth=await mmConfig(env,'oauth');if(!oauth)return fail('请先配置 Google OAuth',409);
 if(!bot?.group)return fail('请先确认目标群组',409);
 const state=base64url(crypto.getRandomValues(new Uint8Array(32))),verifier=base64url(crypto.getRandomValues(new Uint8Array(48))),challenge=base64url(await digest(verifier)),redirect=new URL(MM_CB,req.url).href;
 await mmRun(env,'DELETE FROM mswq_mm_oauth_state WHERE expires<?',Date.now());
 await mmRun(env,'INSERT INTO mswq_mm_oauth_state(state,sealed,expires) VALUES(?,?,?)',state,await tgSeal(env,{verifier,redirect,client:oauth.client}),Date.now()+600000);
 const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');u.search=new URLSearchParams({client_id:oauth.client,redirect_uri:redirect,response_type:'code',scope:'https://www.googleapis.com/auth/gmail.metadata',access_type:'offline',prompt:'consent select_account',state,code_challenge:challenge,code_challenge_method:'S256'}).toString();return out({ok:true,url:u.href})
 }else if(['alias','pause','resume','remove'].includes(action)){
 const id=String(b.id||'');const a=await mmOne(env,'SELECT id FROM mswq_mm_accounts WHERE id=?',id);if(!a)return fail('邮箱不存在',404);
 if(action==='alias'){const alias=String(b.alias||'').trim();if(!alias||alias.length>60||/[\r\n]/.test(alias))return fail('备注应为 1–60 个字符');await mmRun(env,'UPDATE mswq_mm_accounts SET alias=? WHERE id=?',alias,id)}
 if(action==='pause')await mmRun(env,"UPDATE mswq_mm_accounts SET enabled=0,status='已暂停' WHERE id=?",id);
 if(action==='resume')await mmRun(env,"UPDATE mswq_mm_accounts SET enabled=1,checked=0,status='待检测' WHERE id=?",id);
 if(action==='remove')await env.DB.batch([env.DB.prepare('DELETE FROM mswq_mm_events WHERE account_id=?').bind(id),env.DB.prepare('DELETE FROM mswq_mm_accounts WHERE id=?').bind(id)]);
 }else return fail('无效操作');
 return out(await mmStatus(req,env))
 }catch(e){return fail(/^Telegram |^Google /.test(e.message)?e.message:'邮件监控配置失败，请检查服务器及授权配置',502)}
}
function mmCategory(labels){const l=new Set(labels||[]);if(l.has('DRAFT')||l.has('SENT')&&!l.has('INBOX')&&!l.has('SPAM'))return '';if(l.has('SPAM'))return '垃圾邮件';if(l.has('CATEGORY_PROMOTIONS'))return '广告促销';if(l.has('CATEGORY_SOCIAL'))return '社交邮件';if(l.has('CATEGORY_UPDATES'))return '系统通知';if(l.has('CATEGORY_FORUMS'))return '论坛邮件';if(l.has('TRASH'))return '已移入垃圾箱';return l.has('INBOX')?'普通邮件':'其他新邮件（含自动归档）'}
async function mmSyncAccount(env,oauth,bot,a){
 let access;
 try{
 const sec=await mmUnseal(env,a.sealed),t=await mmGoogleToken({client_id:oauth.client,client_secret:oauth.secret,refresh_token:sec.refresh,grant_type:'refresh_token'});access=t.access_token;
 const params=new URLSearchParams({startHistoryId:a.cursor,historyTypes:'messageAdded',maxResults:'100'});if(a.page)params.set('pageToken',a.page);
 let h;try{h=await mmGmail(access,'history?'+params)}catch(e){if(e.code===404){await mmRun(env,"UPDATE mswq_mm_accounts SET enabled=0,status='同步游标已过期，请重新授权',checked=? WHERE id=?",Date.now(),a.id);return}throw e}
 const ids=[...new Set((h.history||[]).flatMap(x=>(x.messagesAdded||[]).map(y=>y.message?.id)).filter(x=>typeof x==='string'))];
 for(let i=0;i<ids.length;i+=70){await env.DB.batch(ids.slice(i,i+70).map(id=>env.DB.prepare("INSERT OR IGNORE INTO mswq_mm_events(account_id,message_id,bot_id,chat_id,status,created,updated) VALUES(?,?,?,?,'pending',?,?)").bind(a.id,id,bot.botId,bot.group,Date.now(),Date.now())))}
 await mmRun(env,'UPDATE mswq_mm_accounts SET cursor=?,page=?,checked=?,status=? WHERE id=? AND cursor=? AND page=?',h.nextPageToken?a.cursor:(h.historyId||a.cursor),h.nextPageToken||'',Date.now(),'正常',a.id,a.cursor,a.page);
 const pending=await mmAll(env,"SELECT message_id,bot_id,chat_id FROM mswq_mm_events WHERE account_id=? AND status='pending' ORDER BY created LIMIT 3",a.id);
 for(const ev of pending){
 const current=await mmConfig(env,'bot');if(!current?.group||current.group!==ev.chat_id||current.botId!==ev.bot_id){await mmRun(env,"UPDATE mswq_mm_events SET status='cancelled' WHERE account_id=? AND message_id=?",a.id,ev.message_id);continue}
 const active=await mmOne(env,'SELECT active FROM mswq_mm_groups WHERE chat_id=?',current.group);if(!active?.active)break;
 let m;try{m=await mmGmail(access,'messages/'+encodeURIComponent(ev.message_id)+'?format=minimal&fields=id,labelIds')}catch(e){if(e.code!==404)throw e}
 const category=m?mmCategory(m.labelIds):'新邮件（已不存在）';
 if(!category){await mmRun(env,"UPDATE mswq_mm_events SET status='skipped',updated=? WHERE account_id=? AND message_id=?",Date.now(),a.id,ev.message_id);continue}
 const claim=await mmRun(env,"UPDATE mswq_mm_events SET status='sending',updated=? WHERE account_id=? AND message_id=? AND status='pending' AND EXISTS(SELECT 1 FROM mswq_mm_accounts WHERE id=? AND enabled=1)",Date.now(),a.id,ev.message_id,a.id);if(!claim.meta?.changes)continue;
 let result='uncertain';
 try{const r=await fetch('https://api.telegram.org/bot'+current.token+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:current.group,text:'📩 收到新邮件\n邮箱备注：'+a.alias+'\n邮件类型：'+category+'\n检测时间：'+new Date().toLocaleString('zh-CN',{timeZone:'America/New_York'})+'（纽约时间）\n请在 Gmail 内查看。'})});const j=await r.json();if(j.ok)result='sent';else if(r.status===429||r.status===403||r.status===400)result='pending'}catch{}
 await mmRun(env,'UPDATE mswq_mm_events SET status=?,updated=? WHERE account_id=? AND message_id=?',result,Date.now(),a.id,ev.message_id);if(result!=='sent')break
 }
 }catch(e){await mmRun(env,'UPDATE mswq_mm_accounts SET checked=?,status=? WHERE id=?',Date.now(),String(e.message||'同步失败').slice(0,100),a.id)}
}
async function mmScheduled(controller,env){if(controller.cron!==MM_CRON)return;
 try{await mmTables(env);let bot=await mmConfig(env,'bot'),oauth=await mmConfig(env,'oauth');if(!bot?.group||!oauth)return;
 const now=Date.now(),lease=await mmRun(env,'INSERT INTO mswq_mm_lease(id,expires) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET expires=excluded.expires WHERE mswq_mm_lease.expires<?',now+55000,now);if(!lease.meta?.changes)return;
 let g=await mmOne(env,'SELECT active FROM mswq_mm_groups WHERE chat_id=?',bot.group);if(!g?.active)return;
 for(const a of await mmAll(env,'SELECT * FROM mswq_mm_accounts WHERE enabled=1 ORDER BY checked ASC LIMIT 2'))await mmSyncAccount(env,oauth,bot,a);
 await mmRun(env,"UPDATE mswq_mm_events SET status='uncertain' WHERE status='sending' AND updated<?",Date.now()-300000);
 await mmRun(env,"DELETE FROM mswq_mm_events WHERE status IN ('sent','skipped','cancelled') AND updated<?",Date.now()-90*86400000);
 }catch{console.error('Gmail notification task failed')}
}
