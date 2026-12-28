(function(root){
  'use strict';
  // Load before any third-party resources so the invitation fragment is removed immediately.
  const match=/^#r6=([a-f0-9]{64})$/.exec(location.hash);
  if(!match)return;
  const token=match[1];
  history.replaceState(history.state,'',location.pathname+location.search);
  const session=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
  const endpoint='https://sipapua-registration-r6-5e3597aa.bobydaniel4.workers.dev';
  let claim,expires=0;
  const placeholder='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5ioAAAAASUVORK5CYII=';
  async function call(path,extra={}){
    const appCheck=await root.requireRegistrationAppCheck();
    if(!appCheck)throw Error('Referensi belum tersedia');
    const r=await fetch(endpoint+path,{method:'POST',headers:{'Content-Type':'application/json','X-Firebase-AppCheck':appCheck},body:JSON.stringify({token,session,...extra}),credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(12000)});
    if(!r.ok)throw Error('Referensi belum tersedia');
    return r.json();
  }
  async function search(query,purpose,current){
    if(query.length<2)return [];
    if(!claim)claim=call('/claim').then(r=>{if(r.ok!==true||!Number.isFinite(r.expires))throw Error();expires=r.expires;});
    await claim;
    if(!current())return [];
    if(Date.now()/1000>=expires)throw Error('Tautan kedaluwarsa');
    const {rows}=await call('/search',{query,purpose});
    if(!current()||!Array.isArray(rows))return [];
    // No private identifiers are inserted into the existing registration payload.
    return rows.filter(r=>typeof r.nama==='string'&&/^[a-f0-9]{64}$/.test(r.ref)).map(r=>({nama:r.nama,ref:r.ref,nij:'Tidak ditampilkan',wilayah:'Tidak ditampilkan',photo:placeholder}));
  }
  root.SIPAPUA_SECURE_REGISTRATION=Object.freeze({search});
})(window);
