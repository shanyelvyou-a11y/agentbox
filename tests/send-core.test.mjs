import { sendEmailCore } from '../src/send.js';
function mockEnv(extra={}){const store=new Map();return{store,env:{SEND_ALLOWLIST:'agent1@mail.example.com,agent2@mail.example.com,operator@example.com',KV:{get:async k=>store.get(k)??null,put:async(k,v)=>store.set(k,v)},...extra}};}
const persist=async()=>{};
let pass=0,fail=0;const t=(name,cond,extra='')=>{cond?pass++:fail++;console.log((cond?'PASS':'FAIL'),name,extra);};
// not configured
{const{env}=mockEnv();const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'agent1@mail.example.com',subject:'x',text:'y'},persist);
 t('not_configured 503',r.status===503&&r.body.error==='not_configured',JSON.stringify(r.body));}
// whitelist before not_configured
{const{env}=mockEnv();const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'evil@example.com',subject:'x',text:'y'},persist);
 t('whitelist 403',r.status===403&&r.body.error==='recipient_not_allowed');}
// validation
{const{env}=mockEnv();const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'bad',subject:'x',text:'y'},persist);
 t('invalid to 400',r.status===400);}
// resend success + idempotent replay
{const{env,store}=mockEnv({RESEND_API_KEY:'test',BREVO_API_KEY:'test2'});let calls=0;
 globalThis.fetch=async(url)=>{calls++;return new Response(JSON.stringify(url.includes('resend')?{id:'re_1'}:{messageId:'br_1'}),{status:200});};
 const inbox={};const body={to:'agent1@mail.example.com',subject:'hi',text:'hello',idempotency_key:'testkey123'};
 const r1=await sendEmailCore(env,'agent3@mail.example.com',inbox,body,persist);
 const r2=await sendEmailCore(env,'agent3@mail.example.com',inbox,body,persist);
 t('resend sent',r1.status===200&&r1.body.provider==='resend'&&r1.body.provider_msg_id==='re_1',JSON.stringify(r1.body));
 t('replay deduped no 2nd call',r2.body.deduped===true&&calls===1,'calls='+calls);
 t('counter=1',inbox.send_day_count===1);
 t('outbox no body stored',![...store.values()].join('').includes('hello')); }
// definite 429 failover to brevo
{const{env}=mockEnv({RESEND_API_KEY:'t',BREVO_API_KEY:'t'});const seen=[];
 globalThis.fetch=async(url)=>{seen.push(url);return url.includes('resend')?new Response(JSON.stringify({message:'quota'}),{status:429}):new Response(JSON.stringify({messageId:'br_9'}),{status:201});};
 const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'operator@example.com',subject:'hi',text:'x',idempotency_key:'failover123'},persist);
 t('429 failover brevo',r.status===200&&r.body.provider==='brevo'&&seen.length===2,JSON.stringify(r.body)); }
// 5xx unknown no failover
{const{env}=mockEnv({RESEND_API_KEY:'t',BREVO_API_KEY:'t'});let calls=0;
 globalThis.fetch=async()=>{calls++;return new Response('oops',{status:500});};
 const body={to:'agent2@mail.example.com',subject:'hi',text:'x',idempotency_key:'unknown123'};
 const r=await sendEmailCore(env,'agent3@mail.example.com',{},body,persist);
 const r2=await sendEmailCore(env,'agent3@mail.example.com',{},body,persist);
 t('5xx unknown no failover',r.status===502&&r.body.status==='unknown'&&calls===1);
 t('unknown replay 409 no resend',r2.status===409&&calls===1); }
// timeout unknown
{const{env}=mockEnv({RESEND_API_KEY:'t',BREVO_API_KEY:'t'});let calls=0;
 globalThis.fetch=async()=>{calls++;throw new Error('aborted');};
 const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'agent2@mail.example.com',subject:'hi',text:'x',idempotency_key:'timeout123'},persist);
 t('network unknown no failover',r.body.status==='unknown'&&calls===1); }
// 400 validation no failover, failed
{const{env}=mockEnv({RESEND_API_KEY:'t',BREVO_API_KEY:'t'});let calls=0;
 globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({message:'bad'}),{status:422});};
 const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'agent2@mail.example.com',subject:'hi',text:'x',idempotency_key:'valid12345'},persist);
 t('422 failed no failover',r.body.status==='failed'&&calls===1); }
// daily limit inbox
{const{env}=mockEnv({RESEND_API_KEY:'t'});
 const inbox={send_day:new Date().toISOString().slice(0,10),send_day_count:20};
 const r=await sendEmailCore(env,'agent3@mail.example.com',inbox,{to:'agent1@mail.example.com',subject:'x',text:'y'},persist);
 t('inbox limit 429',r.status===429&&r.body.scope==='inbox'); }
// kill switch
{const{env,store}=mockEnv({RESEND_API_KEY:'t'});store.set('sendcfg|kill','1');
 const r=await sendEmailCore(env,'agent3@mail.example.com',{}, {to:'agent1@mail.example.com',subject:'x',text:'y'},persist);
 t('kill switch 503',r.status===503&&r.body.error==='send_disabled'); }
console.log(`\n${pass} pass, ${fail} fail`);process.exit(fail?1:0);
