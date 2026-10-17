'use strict';
// Runs on a hosted GitHub Actions runner (NOT on the user's PC).
const admin = require('firebase-admin');
const push = require('web-push');
const crypto = require('node:crypto');
const {parseOfficial, getEventKey, issuedFromHtml, isValidSubscription, MET_URL} = require('./core');

function need(name){const s=process.env[name];if(!s)throw Error('Missing GitHub secret: '+name);return s;}
function truncate(s,n=190){return String(s||'').slice(0,n);}
async function main(){
 const raw=need('FIREBASE_SERVICE_ACCOUNT');
 let account;try{account=JSON.parse(raw);}catch{account=JSON.parse(Buffer.from(raw,'base64').toString('utf8'));}
 admin.initializeApp({credential:admin.credential.cert(account)});
 const db=admin.firestore();
 const stateRef=db.doc('metoc_state/current');
 const previousSnap=await stateRef.get();
 const previous=previousSnap.exists?previousSnap.data():{};
 const attemptAt=new Date().toISOString();
 const testOnly=process.env.METOC_TEST_ONLY==='true';
 const vapidPub=need('VAPID_PUBLIC_KEY');
 push.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com',vapidPub,need('VAPID_PRIVATE_KEY'));
 async function deliver(payload){
  const devices=await db.collection('metoc_devices').limit(200).get();let sent=0,failed=0;
  for(const doc of devices.docs){
   const subscription=doc.data().subscription;
   if(!isValidSubscription(subscription)){failed++;continue;}
   try{await push.sendNotification(subscription,JSON.stringify(payload),{TTL:3600});sent++;}
   catch(e){failed++;if([404,410].includes(Number(e.statusCode)))await doc.ref.delete();console.log('Device push rejected:',e.statusCode||e.message,'APPLE_REASON:',String(e.body||e.message||'').slice(0,500));}
  }
  console.log('Push sent:',sent,'failed:',failed,'registered:',devices.size);
  return {sent,failed,registered:devices.size};
 }
 if(testOnly){const stats=await deliver({title:'METOC • UJIAN NOTIFIKASI',body:'Ini ujian cloud percuma, bukan gempa sebenar.',type:'test',key:'',tag:'metoc-free-test-'+Date.now()});await stateRef.set({diagnostics:{...(previous.diagnostics||{}),last_push_result:'Ujian: '+stats.sent+' dihantar; '+stats.failed+' gagal',last_push_attempt_at:attemptAt}},{merge:true});return;}
 try{
  const bust='?metoc_free_ts='+Date.now()+'_'+crypto.randomBytes(4).toString('hex');
  const r=await fetch(MET_URL+bust,{signal:AbortSignal.timeout(20000),headers:{'cache-control':'no-cache','pragma':'no-cache','user-agent':'METOC-Free-Monitor/1.0'}});
  if(!r.ok)throw Error('MET HTTP '+r.status);
  const html=await r.text();
  const {event,key}=parseOfficial(html);
  const issued=issuedFromHtml(html);
  const seen=Array.isArray(previous.seen_keys)?previous.seen_keys:[];
  const changed=Boolean(previous.key&&previous.key!==key&&!seen.includes(key));
  const updated={
   event,key,checked_at:attemptAt,seen_keys:[...new Set([...seen,key])].slice(-150),
   diagnostics:{...(previous.diagnostics||{}),last_attempt_at:attemptAt,last_success_at:attemptAt,last_source_issued_text:issued||'',last_result:changed?'Laporan baharu ditemui':'Semakan berjaya; tiada laporan baharu',last_http_status:r.status},
   last_error:null
  };
  if(changed){
   const stats=await deliver({title:'GEMPA BUMI WOI!!!',body:`M${event.magnitude} • ${truncate(event.location,100)} • ${event.time}`,type:'earthquake',key,tag:'metoc-gempa-'+key.slice(0,18)});
   updated.diagnostics.last_push_attempt_at=attemptAt;
   updated.diagnostics.last_push_result=`Dihantar ${stats.sent}, gagal ${stats.failed}`;
   updated.diagnostics.last_event_detected_at=attemptAt;
   if(stats.sent>0)updated.diagnostics.last_push_service_accepted_at=attemptAt;
   await db.doc('metoc_events/'+key).set({event,key,detected_at:attemptAt});
  }
  await stateRef.set(updated,{merge:true});
  console.log(JSON.stringify({status:previous.key?'checked':'baseline',changed,location:event.location,magnitude:event.magnitude,at:attemptAt}));
 }catch(e){
  console.error('Semakan gagal:',e.stack||e.message);
  await stateRef.set({last_error:truncate(e.message),diagnostics:{...(previous.diagnostics||{}),last_attempt_at:attemptAt,last_result:'Semakan gagal: '+truncate(e.message)}},{merge:true});
  process.exitCode=1;
 }
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1;});
