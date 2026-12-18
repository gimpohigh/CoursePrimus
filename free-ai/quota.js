// Charge only provider inference. Local answers never call this object.
// All values below use millineurons, including a 500-neuron safety margin.
export const LIMITS = Object.freeze({
  daily:9_500_000, modelMinute:290, memberDaily:10, anonymousDaily:3, userMinute:2,
  ingressGlobal:60_000, ingressIpDaily:40_000, ingressIpMinute:3000
});

const hash = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
const allowed = value => Response.json({allowed:value===true},{
  status:value===true?200:429,headers:value==='pending'?{'X-Pending-Usage':'1'}:{}
});
const blank = day => ({day,spent:0,ingress:0,total:0,chat:[],recommend:[]});

// Keep a small global record. Never rewrite every student's counters on every
// request. Daily hash buckets allow old counters to be replaced in place.
function actorKey(kind,digest){return kind+':'+digest.slice(0,3);}
async function actor(tx,key,day){
  const bucket=await tx.get(key);
  return bucket?.day===day?bucket:{day,items:{}};
}
function tick(prior,now){
  return {number:(prior?.number||0)+1,times:[...(prior?.times||[]).filter(t=>t>now-60000),now]};
}
export class FreeChatQuota {
  constructor(ctx,clock=Date.now){this.ctx=ctx;this.clock=clock;}
  async fetch(request){
    const x=await request.json();
    if(!x||!['ingress','chat','settle'].includes(x.stage)||
       (x.stage==='ingress'?!hash(x.ip):!hash(x.uid))||
       (x.stage!=='ingress'&&(!hash(x.ticket)||!/^\d{4}-\d{2}-\d{2}$/.test(x.day)))||
       (x.stage==='chat'&&(!['chat','recommend'].includes(x.kind)||typeof x.anonymous!=='boolean'||!Number.isSafeInteger(x.cost)||x.cost<=0))||
       (x.stage==='settle'&&(!Number.isSafeInteger(x.actual)||x.actual<=0)))
      return Response.json({allowed:false},{status:400});
    const ok=await this.ctx.storage.transaction(async tx=>{
      const now=this.clock(), day=new Date(now).toISOString().slice(0,10);
      let budget=await tx.get('school128');
      if(!budget||budget.day!==day){
        budget=blank(day);
        // Keep a conservative allowance for any calls before today's upgrade.
        const old=await tx.get('today');
        if(old?.day===day)budget.spent=Math.min(LIMITS.daily,(old.total||0)*190000);
      }
      if(x.stage==='ingress'){
        const key=actorKey('net',x.ip), bucket=await actor(tx,key,day);
        const prior=bucket.items[x.ip],minute=Math.floor(now/60000);
        const entry={minute,hits:(prior?.minute===minute?prior.hits:0)+1,number:(prior?.number||0)+1};
        if(budget.ingress>=LIMITS.ingressGlobal||entry.hits>LIMITS.ingressIpMinute||entry.number>LIMITS.ingressIpDaily)return false;
        bucket.items[x.ip]=entry;
        budget.ingress++;
        await tx.put(key,bucket);
      }else{
        if(x.day!==day)return false;
        const key=actorKey('student',x.uid),bucket=await actor(tx,key,day),old=bucket.items[x.uid];
        if(x.stage==='settle'){
          // Only the Worker can settle its own successful call, exactly once.
          const amount=old?.holds?.[x.ticket];
          if(!amount)return false;
          delete old.holds[x.ticket];
          budget.spent+=x.actual-amount;
          budget.pending=Math.max(0,(budget.pending||0)-amount);
        }else{
          const recent=budget[x.kind].filter(t=>t>now-60000);
          const entry=tick(old,now);
          if(recent.length>=LIMITS.modelMinute||
             entry.number>(x.anonymous?LIMITS.anonymousDaily:LIMITS.memberDaily)||
             entry.times.length>LIMITS.userMinute||old?.holds?.[x.ticket])return false;
          if(budget.spent+x.cost>LIMITS.daily){
            // A short queue is useful only while a live estimate could be released.
            return budget.pending>0&&now-budget.lastHold<30000&&budget.spent-budget.pending+x.cost<=LIMITS.daily?'pending':false;
          }
          budget.pending=(budget.pending||0)+x.cost;budget.lastHold=now;
          recent.push(now);budget[x.kind]=recent;
          budget.total++;budget.spent+=x.cost;
          bucket.items[x.uid]={...entry,holds:{...old?.holds,[x.ticket]:x.cost}};
        }
        await tx.put(key,bucket);
      }
      await tx.put('school128',budget);
      return true;
    });
    return allowed(ok);
  }
}
