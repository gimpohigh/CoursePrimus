import test from 'node:test';
import assert from 'node:assert/strict';
import {FreeChatQuota,LIMITS} from './quota.js';
import {reserveCost,preferences,courseAnswer} from './app.js';

function setup(){
  let now=Date.parse('2026-12-18T03:00:00Z'),chain=Promise.resolve(),seq=0;
  const store=new Map();
  const tx={get:async k=>structuredClone(store.get(k)),put:async(k,v)=>store.set(k,structuredClone(v))};
  const quota=new FreeChatQuota({storage:{transaction(fn){
    const next=chain.then(()=>fn(tx));chain=next.catch(()=>{});return next;
  }}},()=>now);
  const input=(i=1,opts={})=>({stage:'chat',uid:i.toString(16).padStart(64,'0'),kind:'chat',
    anonymous:false,day:new Date(now).toISOString().slice(0,10),ticket:(++seq).toString(16).padStart(64,'0'),cost:25000,...opts});
  const send=async x=>quota.fetch(new Request('https://quota.internal/reserve',{method:'POST',body:JSON.stringify(x)}));
  const status=async x=>(await send(x)).status;
  return {input,status,send,store,advance:n=>{now+=n}};
}

test('one NAT admits a whole school and rejects a repeated student within the minute',async()=>{
  const {status,input}=setup();
  const ip='a'.repeat(64);
  for(let n=0;n<1050;n++)assert.equal(await status({stage:'ingress',ip}),200);
  const responses=await Promise.all(Array.from({length:20},()=>status(input(1))));
  assert.equal(responses.filter(r=>r===200).length,LIMITS.userMinute);
  for(let i=2;i<=100;i++)assert.equal(await status(input(i)),200);
});

test('reserve before inference, settle only once, retain holds when usage is missing',async()=>{
  const {input,status,store,advance}=setup();
  const a=input(1,{cost:LIMITS.daily});
  assert.equal(await status(a),200);
  assert.equal(await status(input(2)),429);
  const refund={...a,stage:'settle',actual:3500};
  assert.equal(await status({...refund,uid:'f'.repeat(64)}),429);
  assert.equal(await status(refund),200);
  assert.equal(await status(refund),429);
  assert.equal(store.get('school128').spent,3500);
  assert.equal(await status(input(2)),200);
  assert.equal(store.get('school128').spent,28500);
  advance(86400000);
  assert.equal(await status(input(1)),200);
  assert.equal(store.get('school128').spent,25000);
  assert.equal(await status(refund),429);
});

test('untrusted costs, account fairness, rollover and model burst limits',async()=>{
  const {status,input,advance}=setup();
  assert.equal(await status(input(1,{cost:-5})),400);
  for(let i=0;i<3;++i){assert.equal(await status(input(1,{anonymous:true})),200);advance(61000)}
  assert.equal(await status(input(1,{anonymous:true})),429);
  for(let i=0;i<LIMITS.modelMinute;i++)assert.equal(await status(input(i+2,{kind:'recommend',cost:3000})),200);
  assert.equal(await status(input(700,{kind:'recommend'})),429);
  assert.equal(await status(input(701)),200);
  advance(61000);assert.equal(await status(input(700,{kind:'recommend'})),200);
});

test('cost reservations cover output tokens, and model preferences cannot unlock courses',()=>{
  const m=[{role:'user',content:'컴퓨터공학 진로에 맞는 과목'}];
  assert.ok(reserveCost(m,2048,false)>reserveCost(m,768,false));
  assert.ok(reserveCost(m,768,false)>reserveCost(m,144,true));
  const plan={site:2,courses:[{name:'경제',id:'a',sem:'2-1'},{name:'정보 과학',id:'b',sem:'3-1'},{name:'기하',id:'c',sem:'3-2'}]};
  const out=preferences('{"prefer":["경제","정보과학","가짜","기하"],"avoid":[]}',plan,{exclude:true,courses:['c']});
  assert.deepEqual(JSON.parse(out),{prefer:['정보 과학'],avoid:[]});
});

test('course advice uses only editable subjects and terms from the current curriculum',()=>{
  const input={messages:[{role:'user',content:'마케팅 분야의 과목을 추천해 줘'}]};
  const plan={site:2,courses:[{name:'경제',sem:'2-1'},{name:'미디어 영어',sem:'3-2'}]};
  const text=JSON.stringify({picks:[{name:'경제',why:'이미 이수'},{name:'가짜',why:'개설 안 됨'},{name:'미디어 영어',why:'광고 분석'}]});
  assert.equal(courseAnswer(text,plan,input),'미디어 영어 (3학년 2학기) — 광고 분석');
  assert.throws(()=>courseAnswer('{}',plan,input));
});

test('account for previously spent calls on upgrade and reset IP bursts next minute',async()=>{
  const {status,input,advance,store}=setup();
  const ip='a'.repeat(64),a=input();
  store.set('today',{day:a.day,total:5});
  assert.equal(await status({...a,cost:LIMITS.daily}),429);
  for(let i=0;i<LIMITS.ingressIpMinute;i++)assert.equal(await status({stage:'ingress',ip}),200);
  assert.equal(await status({stage:'ingress',ip}),429);
  assert.equal(await status({stage:'ingress',ip:'b'.repeat(64)}),200);
  advance(60000);
  assert.equal(await status({stage:'ingress',ip}),200);
});

test('only reservations awaiting settlement signal short queueing to the worker', async()=>{
  const {send,status,input}=setup();
  const request=input(1,{cost:LIMITS.daily});
  assert.equal(await status(request),200);
  const queued=input(2);
  const first=await send(queued);
  assert.equal(first.status,429);
  assert.equal(first.headers.get('X-Pending-Usage'),'1');
  assert.equal(await status({...request,stage:'settle',actual:LIMITS.daily}),200);
  const final=await send(queued);
  assert.equal(final.status,429);
  assert.equal(final.headers.get('X-Pending-Usage'),null);
});
