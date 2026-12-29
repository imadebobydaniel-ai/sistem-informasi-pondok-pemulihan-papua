'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {spawn}=require('node:child_process'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const req=createRequire('D:/MASTER PROJECT/SIPAPUA/APLIKASI SIPAPUA/package.json');
const sdk=req('firebase/firestore');
const {initializeTestEnvironment}=req('@firebase/rules-unit-testing');
const memberFactory=require('../../sipapua-spark-member.js');
const root=path.resolve(__dirname,'../..'),projectId='demo-hotfix011-r1-admin';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let passed=0;
async function check(name,fn){await fn();passed++;console.log('PASS '+name);}
function compat(db){
    const wrapRef=ref=>({raw:ref,get:async()=>{const snap=await sdk.getDocFromServer(ref);return{exists:snap.exists(),data:()=>snap.data(),metadata:snap.metadata};},update:data=>sdk.updateDoc(ref,data)});
    return{collection:name=>({doc:id=>wrapRef(sdk.doc(db,name,id))})};
}
async function main(){
    const jar=path.join(os.homedir(),'.cache/firebase/emulators/cloud-firestore-emulator-v1.22.0.jar');
    assert.ok(fs.existsSync(jar),'Recovered local Firestore emulator JAR is required.');
    const server=net.createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;await new Promise(resolve=>server.close(resolve));
    const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'sipapua-hotfix011-r1-admin-'));
    const child=spawn('java',['-jar',jar,'--host','127.0.0.1','--port',String(port),'--webchannel_port','0','--websocket_port','0','--project_id',projectId,'--single_project_mode','--single_project_mode_error'],{cwd:temporary,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let log='',startupError,env;
    child.on('error',error=>startupError=error);
    for(const stream of [child.stdout,child.stderr])stream.on('data',bytes=>log=(log+bytes).slice(-16000));
    try{
        let ready=false;
        for(let attempt=0;attempt<60;attempt++){
            if(startupError)throw startupError;
            if(child.exitCode!==null)throw Error(log);
            try{const response=await fetch(`http://127.0.0.1:${port}/`,{signal:AbortSignal.timeout(500)});await response.body?.cancel();if([200,404].includes(response.status)){ready=true;break;}}catch{}
            await sleep(500);
        }
        assert.ok(ready,'Isolated emulator did not become ready: '+log);
        env=await initializeTestEnvironment({projectId,firestore:{host:'127.0.0.1',port,rules:fs.readFileSync(path.join(root,'firestore.rules'),'utf8')}});
        const seed=async(name,data)=>env.withSecurityRulesDisabled(context=>sdk.setDoc(sdk.doc(context.firestore(),name),data));
        await seed('admin_users/admin-writer',{role:'admin',status:'active'});
        await seed('admin_users/admin-viewer',{role:'viewer',status:'active'});
        await seed('users/synthetic-member',{uid:'synthetic-member',nij:'NIJ-SYNTHETIC-001',nij_number:1,wilayah:'Abepura',nama:'Synthetic Member',email:'member@example.test',email_normalized:'member@example.test',whatsapp:'6281234567890',whatsapp_normalized:'6281234567890',status_akun:'Aktif',sudah_spk:'Belum',spk_angkatan:'',sub_jabatan:'Koordinator Area',nama_ayah:'Synthetic Father',nama_ayah_uid:'synthetic-father',nama_ayah_nij:'NIJ-SYNTHETIC-FATHER',nama_ibu:'Synthetic Mother',nama_ibu_uid:'synthetic-mother',nama_ibu_nij:'NIJ-SYNTHETIC-MOTHER',nama_pasangan:'Synthetic Spouse'});
        const adminDb=env.authenticatedContext('admin-writer',{email:'admin@example.test'}).firestore();
        const adminAuth={currentUser:{uid:'admin-writer'}};
        const admin=memberFactory.create(compat(adminDb),adminAuth,sdk.serverTimestamp);
        let initial;
        await check('active Administrator reads existing SPK status and Angkatan',async()=>{
            const snap=await sdk.getDocFromServer(sdk.doc(adminDb,'users/synthetic-member'));assert.equal(snap.exists(),true);initial=snap.data();assert.equal(initial.sudah_spk,'Belum');assert.equal(initial.spk_angkatan,'');
        });
        await check('actual Spark profile update adapter saves SPK status and Angkatan',async()=>{
            await admin.updateProfile('synthetic-member',{sudah_spk:'Sudah',spk_angkatan:'7'});
        });
        await check('server reload confirms SPK persistence',async()=>{
            const reloaded=await sdk.getDocFromServer(sdk.doc(adminDb,'users/synthetic-member'));assert.equal(reloaded.data().sudah_spk,'Sudah');assert.equal(reloaded.data().spk_angkatan,'7');
        });
        await check('editing SPK retains Koordinator Area, NIJ and family references',async()=>{
            await admin.updateProfile('synthetic-member',{sudah_spk:'Belum',spk_angkatan:''});
            const saved=await sdk.getDocFromServer(sdk.doc(adminDb,'users/synthetic-member')),data=saved.data();
            assert.equal(data.sudah_spk,'Belum');assert.equal(data.spk_angkatan,'');assert.equal(data.sub_jabatan,'Koordinator Area');assert.equal(data.nij,'NIJ-SYNTHETIC-001');assert.equal(data.nama_ayah_uid,'synthetic-father');assert.equal(data.nama_ayah_nij,'NIJ-SYNTHETIC-FATHER');assert.equal(data.nama_ibu_uid,'synthetic-mother');assert.equal(data.nama_ibu_nij,'NIJ-SYNTHETIC-MOTHER');
        });
        await check('unauthorized and invalid SPK updates are rejected',async()=>{
            const viewerDb=env.authenticatedContext('admin-viewer',{email:'viewer@example.test'}).firestore();
            await assert.rejects(sdk.updateDoc(sdk.doc(viewerDb,'users/synthetic-member'),{sudah_spk:'Sudah',spk_angkatan:'8'}));
            await assert.rejects(admin.updateProfile('synthetic-member',{sudah_spk:'Sudah',spk_angkatan:''}));
            await assert.rejects(admin.updateProfile('synthetic-member',{sudah_spk:'Invalid',spk_angkatan:'8'}));
        });
        console.log(`RESULT ${passed}/5 Administrator integration cases PASS; actual candidate firestore.rules and Spark update adapter; synthetic emulator only.`);
    }finally{if(env)await env.cleanup();child.kill();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
