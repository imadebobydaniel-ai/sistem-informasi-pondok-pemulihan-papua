const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {execFileSync}=require('node:child_process');
const read=file=>fs.readFileSync(file,'utf8');
const source=read('registrasi.html');
const fragment=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'r1-browser-'));
const html=path.join(dir,'fixture.html');
const fixture=`<!doctype html><meta charset=utf-8>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<input id=nama_pasangan><input id=jumlah_anak value=3><div id=child_fields_container></div>
<section id=parents><input id=nama_ayah value=Ayah><input id=nama_ibu value=Ibu></section>
<output>WAIT</output><script>
const familyReferenceState={children:{}}, familySearchTimers={};
${fragment('function generateChildFields()', 'function handleStatusNikah')}
${fragment('function handleFamilyReferenceInput(', 'const parentVersions')}
function searchFamilyReference(){throw Error('duplicate child search')}
const metadata={fromCache:false,hasPendingWrites:false};
let reads=0, images=0, revoked=false;
const docs=Array.from({length:41},(_,id)=>({id:String(id),
 data:()=>({nama:id===40?'Maria Senja':'Ana '+id,wilayah:'Abepura'}),
 ref:{collection:()=>({doc:()=>({async get({source}){
   images++;return {metadata,exists:!revoked && source==='server',data:()=>({photo:'data:image/jpeg;base64,/9j/2Q=='})};
 }})})}}));
window.firebase={firestore:()=>({collection:()=>({orderBy(){return this},limit(n){this.n=n;return this},
 startAfter(doc){this.start=Number(doc.id)+1;return this},async get({source}){
 if(source!=='server'||this.n!==10) throw Error('query');
 const i=this.start||0, page=docs.slice(i,i+this.n); reads+=page.length; return {metadata,docs:page};
 }})})};
${read('sipapua-family-directory.js')}
${read('sipapua-family-reference-ui.js')}
const out=document.querySelector('output');
window.onerror=msg=>out.textContent=msg;
addEventListener('load',async()=>{
 try{
 const check=(ok,label)=>{if(!ok)throw Error(label)};
 const wait=()=>new Promise(resolve=>setTimeout(resolve,450));
 const type=(el,value)=>{el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}))};
 generateChildFields();await wait();
 const kids=[...document.querySelectorAll('.nama-anak-input')];
 check(kids.length===3,'count');
 const fields=[nama_pasangan,kids[0],kids[2]];
 fields.forEach(el=>type(el,'RIA s'));type(kids[1],'Manual');await wait();
 fields.forEach(el=>el.nextElementSibling.querySelector('button').click());await wait();
 check(fields.every(el=>el.value==='Maria Senja')&&kids[1].value==='Manual','selection');
 check(reads===41 && images===3,'budget '+reads+' '+images);
 check(!document.querySelector('#parents .family-reference-ui')&&nama_ayah.value==='Ayah'&&nama_ibu.value==='Ibu','parents');
 revoked=true;type(kids[0],'enj');type(nama_pasangan,'Manual');await wait();
 check(!kids[0].nextElementSibling.querySelector('button')&&images===4&&reads===41&&nama_pasangan.value==='Manual','withdrawal');
 if(out.textContent==='WAIT')out.textContent='PASS';
 }catch(e){out.textContent=e.message}
});
</script>`;
try {
 fs.writeFileSync(html,fixture);
 const dom=execFileSync(process.env.CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',
 ['--headless','--disable-gpu','--disable-dev-shm-usage','--disable-software-rasterizer','--disable-background-networking','--disable-sync','--no-first-run','--user-data-dir='+dir,
 '--virtual-time-budget=5000','--dump-dom',require('node:url').pathToFileURL(html).href],{encoding:'utf8',timeout:12000});
 const result=dom.match(/<output>(.*?)<\/output>/)?.[1];
 if(result!=='PASS')throw Error(result||'No browser result');
 console.log('PASS Chrome: selection, manual entry, dynamic children, parent isolation, 41 cards, revocation');
} finally {
 if(path.dirname(dir)===path.resolve(os.tmpdir())&&path.basename(dir).startsWith('r1-browser-'))
   fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
}
