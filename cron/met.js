// Adapted from NEBUCAKNEZAR's lib/met.js; source values only, never fabricate.
const decodeEntities = s => s.replace(/&#(x[0-9a-f]+|\d+);?/gi,(m,c)=>{
  const n=c.toLowerCase().startsWith('x')?parseInt(c.slice(1),16):parseInt(c,10);
  return Number.isFinite(n)&&n>0&&n<=0x10ffff?String.fromCodePoint(n):m;
}).replace(/&(?:nbsp|amp|lt|gt|quot|apos|deg|ndash|mdash);/gi,m=>({
  '&nbsp;':' ','&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&deg;':'°','&ndash;':'–','&mdash;':'—'
})[m.toLowerCase()]||m);
function htmlToText(html){
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/g,' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ')
    .replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim();
}
function field(t,a,b){
  const m=t.match(new RegExp('\\b'+a+'\\b\\s*(?:\\|:)?\\s*:?\\s*([\\s\\S]*?)\\s+\\b'+b+'\\b','i'));
  return m?m[1].trim().replace(/^\s*[|:]\s*/,''):'';
}
function parseMetEvent(html){
  const t=htmlToText(html);
  const time=field(t,'Time','Coordinate');
  const coordinate=field(t,'Coordinate','Location');
  const location=field(t,'Location','Magnitude');
  const magnitude=(field(t,'Magnitude','Distance').match(/\d+(?:\.\d+)?/)||[])[0]||'';
  const distance=field(t,'Distance','Depth');
  const depthRaw=field(t,'Depth','Assessment');
  const depth=(depthRaw.match(/\d+(?:\.\d+)?/)||[])[0];
  const a=t.match(/\bAssessment\b\s*([\s\S]*?)(?:This is the final information|$)/i);
  const assessment=a?a[1].trim().replace(/^\s*[|:]\s*/,''):'';
  if(!time||!coordinate||!location||!magnitude){throw new Error('Format halaman MET Malaysia berubah; data tidak dapat diparsing.');}
  return {time,coordinate,location,magnitude,distance,depth:depth?depth+' km':depthRaw,assessment};
}

module.exports={parseMetEvent,htmlToText};
