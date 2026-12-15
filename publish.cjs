'use strict';
// Standalone publisher. Its only input is the same public news API as the reader.
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const DAY = 86_400_000;
const levels = new Set(['beginner','basic','advanced']);
const editionId = /^(?:mois|mods|korea)-\d{1,12}$/;
const dayOf = ms=>new Date(ms+9*3_600_000).toISOString().slice(0,10);
const dayKey = day=>typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10)===day;
const fields = (data,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(data,k)).map(k=>[k,data[k]]));
const pickKeys=['id','title','beginnerTitle','beginnerSummary','url','publishedAt','updatedAt','verifiedAt',
  'source','author','category','license','licenseUrl','levels','reason','selectionLabel','coverageCount','coverageCheckedAt','coverageMode','comicStatus','comicCover'];

async function publicRequest(params) {
  const url = new URL('https://newsdidim.com/api/news-day/');
  url.search=new URLSearchParams(params);
  for(let pass=0;pass<2;pass++){
    try{
      const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45_000)});
      if(!r.ok) throw Error('뉴스 API 응답 '+r.status);
      return await r.json();
    }catch(error){
      if(pass) throw error;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
  }
}
function publicPick(p,day) {
  if(!editionId.test(p.id)||!p.title||!p.reason||!p.source||!p.license||
     !/^https:\/\//.test(p.url)||!Number.isFinite(Date.parse(p.publishedAt))||dayOf(Date.parse(p.publishedAt))!==day||
     !Array.isArray(p.levels)||!p.levels.includes('beginner')||p.levels.some(l=>!levels.has(l))) {
    throw Error('기사 출처·발행일·난이도 검증 실패');
  }
  return {...fields(p,pickKeys),
    signals:(p.signals||[]).map(s=>fields(s,['label','text','url'])),
    related:(p.related||[]).map(r=>fields(r,['publisher','title','url','publishedAt']))};
}
function publicComic(detail,pick,level,date) {
  const c=detail.comic;
  if(detail.date!==date||detail.pick?.id!==pick.id||detail.pick?.url!==pick.url||detail.pick?.title!==pick.title||
     !c||c.qualityVersion!==2||c.mode!=='editorial'||c.level!==level||!Array.isArray(c.panels)||c.panels.length<10||c.panels.length>=20||
     c.panels.some(p=>!p.speaker || !p.dialogue || !(p.sourceSentence||p.evidence) ||
       !/^\/images\/daily\/[a-z0-9-]+\.webp$/.test(p.art||'') || !p.artAlt || !p.explanation || p.dialogue===p.sourceSentence ||
       (p.supportingEvidence!==undefined && (!Array.isArray(p.supportingEvidence) ||
         !p.supportingEvidence.every(s=>typeof s==='string'&&s.trim()))))) {
    throw Error('만화 검증 실패 '+pick.id+'/'+level);
  }
  return {...fields(c,['title','summary','level','mode','methodLabel','scene','artTheme','qualityVersion','illustrationNotice','reviewedAt']),
    panels:c.panels.map(p=>fields(p,['speaker','dialogue','explanation','sourceSentence','supportingEvidence','evidence','visual','scene','artTheme','art','artAlt','offscreen','bubbleTail'])),
    terms:(c.terms||[]).map(t=>fields(t,['term','meaning']))};
}

async function buildIssue(date,{request=publicRequest,now=Date.now,previous}={}) {
  const listing=await request({date,edition:'bundle'});
  if(listing.date!==date||listing.stale||!Array.isArray(listing.picks)||listing.picks.length>16) throw Error('유효한 최신 기사 목록을 확인할 수 없음');
  if(listing.qualityPolicy!==2)throw Error('그림·대사 품질 검사를 거치지 않은 발행본은 공개하지 않음');
  if(!listing.picks.length) return null;
  const picks=listing.picks.map(p=>publicPick(p,date));
  if(new Set(picks.map(p=>p.id)).size!==picks.length) throw Error('중복 기사 ID');
  if(previous && listing.partial && previous.picks.length>picks.length) throw Error('일부 출처 조회 장애로 기존 발행본 유지');
  const stories={...previous?.stories};
  if(!listing.stories) throw Error('같은 회차의 만화 묶음을 확인할 수 없음');
  for(const pick of picks){
    const story=listing.stories[pick.id];
    if(story?.qualityStatus==='preparing'){
      stories[pick.id]={pick,comics:{},qualityStatus:'preparing'};continue;
    }
    stories[pick.id]={pick,comics:{}};
    for(const level of pick.levels) {
      const detail={date:listing.date,pick:story?.pick,comic:story?.comics?.[level]};
      stories[pick.id].comics[level]=publicComic(detail,pick,level,date);
    }
  }
  const time=now(),today=dayOf(time),kstMinutes=Math.floor(((time+9*3_600_000)%DAY)/60_000);
  const readyCount=picks.filter(p=>stories[p.id].qualityStatus!=='preparing').length;
  return {version:1,qualityPolicy:2,readyCount,date,publishedAt:new Date(time).toISOString(),checkedAt:listing.checkedAt||null,partial:Boolean(listing.partial),
    final:readyCount===picks.length&&(date<today||(kstMinutes>=18*60+17&&!listing.partial)),picks,stories};
}
async function readIndex(root) {
  try{
    const index=JSON.parse(await fs.readFile(path.join(root,'index.json'),'utf8'));
    if(index.version!==1||!Array.isArray(index.days)) throw Error('기존 보관 목록 형식 오류');
    return index;
  }catch(error){if(error.code==='ENOENT')return {version:1,days:[]};throw error;}
}
async function saveIssue(root,issue,index) {
  const data=JSON.stringify(issue)+'\n',sha256=createHash('sha256').update(data).digest('hex');
  if(Buffer.byteLength(data)>7_500_000) throw Error('발행 파일 크기 초과');
  const directory=path.join(root,'editions',issue.date);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,sha256+'.json'),data);
  const ref={date:issue.date,sha256,count:issue.picks.length,publishedAt:issue.publishedAt,final:issue.final};
  const next={version:1,days:[...index.days.filter(r=>r.date!==ref.date),ref].sort((a,b)=>b.date.localeCompare(a.date))};
  const file=path.join(root,'index.json');
  await fs.writeFile(file+'.tmp',JSON.stringify(next,null,2)+'\n');
  await fs.rename(file+'.tmp',file);
  return next;
}
async function publish({root=__dirname,explicit='',now=Date.now,request=publicRequest,log=console.log}={}) {
  let index=await readIndex(root);
  const today=dayOf(now());
  if(explicit&&(!dayKey(explicit)||explicit>today)) throw Error('한국시간 오늘 또는 이전 발행일을 입력해 주세요.');
  const dates=explicit?[explicit]:Array.from({length:7},(_,i)=>new Date(Date.parse(today)-i*DAY).toISOString().slice(0,10));
  const errors=[];
  for(const date of dates) {
    const old=index.days.find(r=>r.date===date);
    if(old?.final){log(date+' 이미 발행');continue;}
    try{
      const oldPath=old&&path.join(root,'editions',date,old.sha256+'.json');
      const previous=oldPath?JSON.parse(await fs.readFile(oldPath,'utf8')):null;
      const issue=await buildIssue(date,{request,now,previous});
      if(!issue){log(date+' 발행할 기사 없음');continue;}
      index=await saveIssue(root,issue,index);
      log(date+' '+issue.picks.length+'편 발행');
    }catch(error){log(date+' '+error.message);errors.push(date);}
  }
  if(errors.length) throw Error('재확인 필요 '+errors.join(', '));
  return index;
}
module.exports={buildIssue,saveIssue,readIndex,publish};
if(require.main===module)publish({explicit:process.env.PUBLICATION_DATE||''}).catch(e=>{console.error(e.message);process.exitCode=1;});
