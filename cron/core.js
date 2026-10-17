'use strict';
const crypto=require('node:crypto');
const {parseMetEvent,htmlToText}=require('./met');
const MET_URL='https://www.met.gov.my/data/IDM20024.html';
const hash=s=>crypto.createHash('sha256').update(String(s)).digest('hex');
function isValidSubscription(s){
  if(!s || typeof s.endpoint!=='string'||!s.keys || typeof s.keys.p256dh!=='string'||typeof s.keys.auth!=='string')return false;
  if(s.endpoint.length>4096 ||s.keys.p256dh.length>512||s.keys.auth.length>256)return false;
  try{
    const u=new URL(s.endpoint); const h=u.hostname.toLowerCase();
    return u.protocol==='https:'&&!u.username&&!u.password&&
      (h==='web.push.apple.com'||h.endsWith('.push.apple.com')||h==='fcm.googleapis.com'||h==='updates.push.services.mozilla.com');
  }catch{return false;}
}
function getEventKey(event){return hash([event.time,event.coordinate,event.location,event.magnitude,event.depth].join('|'));}
function parseOfficial(html){ const event=parseMetEvent(html);return {event,key:getEventKey(event)}; }
function issuedFromHtml(html){const t=htmlToText(html);const m=t.match(/\bIssued\s+at\s*[:：]?\s*([^\n]{0,90}?\d{1,2}\s+[A-Za-z]+\s+20\d{2})/i);return m?m[1].replace(/\s+/g,' ').trim():null;}
function shouldAlert(previous,key){return Boolean(previous?.key&&previous.key!==key&&!(previous.seen_keys||[]).includes(key));}
function freshWarning(s,clock=Date.now()){
  const t=Date.parse(s?.diagnostics?.last_success_at||'');
  if(!Number.isFinite(t)||clock-t>5*60*1000)return 'Tiada semakan MET Malaysia berjaya dalam 5 minit terakhir';
  return s?.last_error||s?.diagnostics?.last_cache_warning||null;
}
module.exports={MET_URL,hash,isValidSubscription,getEventKey,parseOfficial,issuedFromHtml,shouldAlert,freshWarning};
