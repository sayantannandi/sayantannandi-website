import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {tests} from '../assets/lead-magnet-data.mjs';
import {formJob,verifiedRazorpay,paymentJob,enqueue,processJob,escapeHTML,mailerClient} from '../netlify/functions/_shared/funnel.mjs';
class Store {
  data=new Map(); n=0;
  async setJSON(key,value,condition={}) {const old=this.data.get(key); if(condition.onlyIfNew && old || condition.onlyIfMatch && old?.etag!==condition.onlyIfMatch)return {modified:false};const etag=String(++this.n);this.data.set(key,{data:structuredClone(value),etag});return {modified:true,etag};}
  async get(key){return this.data.get(key)?.data || null;}
  async getWithMetadata(key){return this.data.get(key) || null;}
  async delete(key){this.data.delete(key);}
  async list({prefix}){return {blobs:[...this.data.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key}))};}
}
function apiFixture(status='active'){
  let person=null; const calls=[];
  const api=async(path,method='GET',body)=>{
    calls.push({path,method,body});
    if(method==='GET')return person;
    if(path==='subscribers'){person ||= {id:'sub1',status,fields:{},groups:[]};Object.assign(person.fields,body.fields);return structuredClone(person);}
    if(path.includes('/groups/'))person.groups.push({id:path.split('/').at(-1)});
    if(method==='PUT')Object.assign(person.fields,body.fields);
    return person;
  };return {api,calls,person:()=>person};
}
const ids=Object.fromEntries(['letter','judgment','visibility','customer','course','cohort','downloads','oc_check'].map(x=>[x,x]));
const env={SN_FUNNEL_MODE:'live',SN_DELIVERY_RELEASED:'false',SN_GROUP_IDS:JSON.stringify(ids),SN_COURSE_ACCESS_URL:'https://example.com/access'};
function form(source='judgment',consent='no') {return {'form-name':'sn-'+source,name:'Asha',email:'asha@example.com','newsletter-consent':consent,consent:'yes','test-id':source,'test-version':tests[source]?.version,answers:JSON.stringify(tests[source]?.questions.map(q=>q.options[0].id))};}
test('server rejects forged test data and ignores client scores',()=>{
  const d=form();d['dimension-scores']='{"recommendation":999}';assert.equal(formJob(d).source,'judgment');
  assert.throws(()=>formJob({...d,answers:'["forged"]'}));assert.throws(()=>formJob({...d,'test-version':'old'}));
  assert.equal(formJob({...d,'form-name':'old-test'}),null);assert.equal(formJob({...d,'bot-field':'spam'}),null);
});
test('report-only gets a private report but never joins the letter',async()=>{
  const s=new Store(), a=apiFixture(), j=formJob(form());await enqueue(s,j);await processJob(s,j,env,a.api);
  assert.deepEqual(a.person().groups,[{id:'judgment'}]);assert.match(a.person().fields.sn_judgment_url,/\?t=[a-f0-9]{48}$/);
  assert.equal(await s.get('pending/'+j.id),null);assert(!a.calls.some(c=>c.body?.status));
});
test('two tests and newsletter consent keep one profile and distinct report links',async()=>{
  const s=new Store(), a=apiFixture();for(const source of ['judgment','visibility','letter'])await processJob(s,formJob(form(source,'yes')),env,a.api);
  assert.equal(a.person().groups.filter(x=>x.id==='letter').length,1);
  assert(a.person().fields.sn_visibility_url!==a.person().fields.sn_judgment_url);
  assert(a.person().fields.sn_consent_at);
});
test('same-email concurrent jobs are serialized and retry safely',async()=>{
  const s=new Store(), a=apiFixture();const jobs=[formJob(form('judgment','yes')),formJob(form('visibility','yes'))];
  const results=await Promise.all(jobs.map(j=>processJob(s,j,env,a.api)));assert(results.includes('busy'));
  for(const j of jobs)await processJob(s,j,env,a.api);
  assert.equal(a.person().groups.filter(x=>x.id==='letter').length,1);
});
test('an API failure retains the queued job; retry and repeated events do not resend',async()=>{
  const s=new Store(), a=apiFixture(),j=formJob(form());await enqueue(s,j);
  await assert.rejects(processJob(s,j,env,async()=>{throw new Error('mailerlite_500');}));assert(await s.get('pending/'+j.id));
  await processJob(s,j,env,a.api);await processJob(s,j,env,a.api);await enqueue(s,j);assert.equal(await s.get('pending/'+j.id),null);
  assert.equal(a.person().groups.length,1);
});
test('suppressed subscribers stay suppressed and create a service attention record',async()=>{
  const s=new Store(),a=apiFixture('unsubscribed');await a.api('subscribers','POST',{fields:{}});
  const j=formJob(form('judgment','yes'));assert.equal(await processJob(s,j,env,a.api),'suppressed');
  assert.equal(a.person().groups.length,0);assert(await s.get('attention/'+j.id));
});
test('purchase suppresses sales before onboarding and waits for missing access',async()=>{
  const s=new Store(),a=apiFixture(),j={kind:'purchase',id:'p1',email:'asha@example.com',product:'course',purchaseId:'pay_1'};
  await enqueue(s,j);await assert.rejects(processJob(s,j,{...env,SN_COURSE_ACCESS_URL:''},a.api),/missing_access/);
  assert.deepEqual(a.person().groups,[{id:'customer'}]);assert(await s.get('pending/p1'));
  await processJob(s,j,env,a.api);assert.deepEqual(a.person().groups,[{id:'customer'},{id:'course'}]);
  assert.equal(a.person().fields.sn_course_access,'https://example.com/access');
});
test('QA and off modes cannot start emails for other people',async()=>{
  const s=new Store(),a=apiFixture();for(const mode of ['off','qa'])assert.equal(await processJob(s,formJob(form()),{...env,SN_FUNNEL_MODE:mode},a.api),'paused');assert.equal(a.calls.length,0);
});
test('capture mode saves the profile without starting emails, then live routing completes',async()=>{
  const s=new Store(),a=apiFixture(),j=formJob(form('judgment','yes'));await enqueue(s,j);
  assert.equal(await processJob(s,j,{...env,SN_FUNNEL_MODE:'capture'},a.api),'paused');
  assert(a.person().fields.sn_judgment_url);assert.equal(a.person().groups.length,0);assert(await s.get('pending/'+j.id));
  await processJob(s,j,env,a.api);assert.equal(a.person().groups.length,2);
});
test('Razorpay authentication rejects missing secrets and changed payloads',()=>{
  const raw='{"event":"payment.captured"}',secret='a-long-test-secret-with-more-than-24-characters';
  const sig=createHmac('sha256',secret).update(raw).digest('hex');assert(verifiedRazorpay(raw,sig,secret));
  assert(!verifiedRazorpay(raw+' ',sig,secret));assert(!verifiedRazorpay(raw,sig,''));assert(!verifiedRazorpay(raw,'bad',secret));
});
test('payments require an exact configured identifier and fully captured payment',()=>{
  const p={event:'payment.captured',payload:{payment:{entity:{id:'pay_1',status:'captured',email:'asha@example.com',amount:199900,order_id:'order_1'}}}};
  assert.throws(()=>paymentJob(p,{}),/unmapped/);assert.equal(paymentJob(p,{order_1:'cohort'}).product,'cohort');
  p.payload.payment.entity.status='authorized';assert.throws(()=>paymentJob(p,{order_1:'cohort'}),/not_captured/);
});
test('report HTML escapes submitted content and API errors never leak provider bodies',async()=>{
  assert.equal(escapeHTML('<img src=x onerror="bad">'),'&lt;img src=x onerror=&quot;bad&quot;&gt;');
  const api=mailerClient('test',async()=>new Response('sensitive response',{status:401}));await assert.rejects(api('subscribers'),/^Error: mailerlite_401$/);
});
test('guide requests join the one downloads group, with newsletters only on explicit opt-in',async()=>{
 const d={'form-name':'sn-guide-the-update-your-vp-can-act-on','guide-id':'the-update-your-vp-can-act-on',name:'Asha',email:'asha@example.com','newsletter-consent':'no'};
 for(const consent of ['no','yes']){
  const job=formJob({...d,'newsletter-consent':consent});
  assert.equal(job.consent,consent==='yes');
  const s=new Store(),a=apiFixture();await enqueue(s,job);
  assert.equal(await processJob(s,job,env,a.api),'complete');
  assert.equal(a.person().groups.some(g=>g.id==='letter'),consent==='yes');
  assert(a.person().groups.some(g=>g.id==='downloads'));
  assert.equal(a.person().groups.length,consent==='yes'?2:1);
 }
 assert.throws(()=>formJob({...d,'guide-id':'forged'}),/invalid_guide/);
});

test('the Optional Career Check stores scores and box, and rejects bad numbers',async()=>{
 const d={'form-name':'sn-oc-check',name:'Asha',email:'asha@example.com','newsletter-consent':'no',ep:'28',habits:'7',months:'5'};
 const job=formJob(d);
 const s=new Store(),a=apiFixture();await enqueue(s,job);
 assert.equal(await processJob(s,job,env,a.api),'complete');
 const f=a.person().fields;
 assert.equal(f.sn_oc_box,'Trapped Earner');assert.equal(f.sn_oc_ep,'28 of 36');assert.equal(f.sn_oc_xp,'8 of 24');
 assert(a.person().groups.some(g=>g.id==='oc_check'));
 assert(!a.person().groups.some(g=>g.id==='letter'));
 assert.equal(formJob({...d,months:''}).scores.months,null);
 for(const bad of [{ep:'37'},{ep:'2.5'},{habits:'19'},{months:'-1'},{months:'abc'}]) assert.throws(()=>formJob({...d,...bad}));
});

test('every current quiz form computes the matching server report without newsletter enrollment',async()=>{
 const {reviewTests,reviewReport,evaluateReview}=await import('../assets/lib/site-demo-quiz.mjs');
 for(const source of Object.keys(reviewTests)) {
  const t=reviewTests[source],answers=t.questions.map(q=>q.options[0].id);
  const d={'form-name':'sn-review-quiz-'+source,name:'Asha',email:'asha@example.com','newsletter-consent':'no','test-id':source,'test-version':t.version,answers:JSON.stringify(answers)};
  const job=formJob(d);assert.equal(job.variant,'current');
  const s=new Store(),a=apiFixture();await enqueue(s,job);await processJob(s,job,env,a.api);
  assert(!a.person().groups.some(g=>g.id==='letter'));
  const token=a.person().fields['sn_'+source+'_url'].split('?t=')[1];
  assert.equal((await s.get('reports/'+token)).text,reviewReport(source,evaluateReview(source,answers)).replaceAll('https://sayantannandi.com/review/start-here-blue','https://sayantannandi.com/'));
  assert.throws(()=>formJob({...d,answers:'["invented"]'}));
 }
});
test('book, coaching, call and intake requests do not imply newsletter or customer status',async()=>{
 for(const form of ['sn-review-book-interest','sn-book-interest','sn-review-coaching','sn-review-call','sn-cohort-intake']) {
  const j=formJob({'form-name':form,name:'Asha',email:'asha@example.com','newsletter-consent':'no'});
  const s=new Store(),a=apiFixture();await enqueue(s,j);await processJob(s,j,env,a.api);
  assert.equal(a.person().groups.length,1);assert(!a.person().groups.some(g=>['letter','customer','course','cohort'].includes(g.id)));
  assert(!Object.keys(a.person().fields).some(k=>k.includes('problem')));
 }
});
test('released requests complete and repeated events do not restart delivery',async()=>{
 const j=formJob({'form-name':'sn-guide-be-more-strategic','guide-id':'be-more-strategic',name:'Asha',email:'asha@example.com','newsletter-consent':'no'});
 const s=new Store(),a=apiFixture();await enqueue(s,j);
 assert.equal(await processJob(s,j,{...env,SN_DELIVERY_RELEASED:'true'},a.api),'complete');
 assert.equal(await s.get('pending/'+j.id),null);
 const count=a.person().groups.length;
 assert.equal(await processJob(s,j,{...env,SN_DELIVERY_RELEASED:'true'},a.api),'duplicate');
 assert.equal(a.person().groups.length,count);assert(!a.person().groups.some(g=>g.id==='letter'));
});
test('verified Netlify payloads route without the stripped form-name transport field',async()=>{
 const {reviewTests}=await import('../assets/lib/site-demo-quiz.mjs');
 for(const source of Object.keys(reviewTests)) {
  const t=reviewTests[source];const j=formJob({'sn-form':'sn-review-quiz-'+source,name:'Asha',email:'asha@example.com','test-id':source,'test-version':t.version,answers:JSON.stringify(t.questions.map(q=>q.options[0].id))});
  assert.equal(j.variant,'current');assert.equal(j.source,source);
 }
 const g=formJob({'sn-form':'sn-guide-be-more-strategic','guide-id':'be-more-strategic',name:'Asha',email:'asha@example.com'});assert.equal(g.source,'free_guide');
});

test('source fields are cleaned, kept out of the job id, and sent only when MailerLite is ready',async()=>{
  const plain=formJob(form('judgment','yes'));
  const tagged=formJob({...form('judgment','yes'),utm_source:'linkedin',utm_medium:'post',utm_campaign:'nov04-safe<script>',landing_page:'/tests/senior-level-judgment',referrer:''});
  assert.equal(tagged.id,plain.id);
  assert.deepEqual(tagged.attribution,{utm_source:'linkedin',utm_medium:'post',utm_campaign:'nov04-safescript',landing_page:'/tests/senior-level-judgment'});
  const off=apiFixture();await processJob(new Store(),tagged,env,off.api);assert.equal(off.person().fields.sn_utm_source,undefined);
  const on=apiFixture();await processJob(new Store(),tagged,{...env,SN_UTM_FIELDS_READY:'true'},on.api);
  assert.equal(on.person().fields.sn_utm_source,'linkedin');assert.equal(on.person().fields.sn_utm_campaign,'nov04-safescript');
});

test('workshop inquiries route separately, preserve newsletter choice and keep the brief private',async()=>{
  for(const consent of ['no','yes']) {
    const j=formJob({'sn-form':'sn-b2b-inquiry',name:'Asha',email:'asha@example.com','newsletter-consent':consent,'consent-version':'workshop-inquiry-2026-11-04',organization:'Example',challenge:'Confidential business brief'});
    assert.equal(j.source,'b2b');assert.equal(j.consent,consent==='yes');
    assert(!JSON.stringify(j).includes('Confidential'));
    const s=new Store(),a=apiFixture();
    await processJob(s,j,{...env,SN_GROUP_IDS:JSON.stringify({...ids,b2b:'b2b'})},a.api);
    assert.deepEqual(a.person().groups,consent==='yes'?[{id:'letter'},{id:'b2b'}]:[{id:'b2b'}]);
    assert(!a.calls.some(c=>JSON.stringify(c.body || {}).includes('Confidential')));
  }
});

test('next bootcamp email-only signup joins only its manual dates group in live and capture modes',async()=>{
  for(const mode of ['live','capture']) {
    const s=new Store(), a=apiFixture();
    const job=formJob({'sn-form':'step-up-next-bootcamp',email:'waitlist@example.com','newsletter-consent':'yes'});
    assert.equal(job.consent,false);
    const settings={...env,SN_FUNNEL_MODE:mode};
    await enqueue(s,job);
    assert.equal(await processJob(s,job,settings,a.api),'complete');
    assert.deepEqual(a.person().groups,[{id:'205629625347343926'}]);
    assert.equal(await processJob(s,job,settings,a.api),'duplicate');
    assert.equal(a.person().fields.name,undefined);
  }
});
