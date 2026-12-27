const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const project='demo-family', host=process.argv.includes('--release')?'http://127.0.0.1:18769':'http://127.0.0.1:18765';
const base='projects/'+project+'/databases/(default)/documents';
const url=host+'/v1/'+base;
const read=p=>fs.readFileSync(p,'utf8');
function token(uid) {
    const enc=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
    return enc({alg:'none',typ:'JWT'})+'.'+enc({sub:uid,user_id:uid,aud:project,
        iss:'https://securetoken.google.com/'+project,iat:Math.floor(Date.now()/1000),
        exp:Math.floor(Date.now()/1000)+3600,firebase:{sign_in_provider:'password'}})+'.';
}
async function call(endpoint,method,body,uid,status=200) {
    const headers={'Content-Type':'application/json'};
    if(uid)headers.Authorization='Bearer '+(uid==='owner'?uid:token(uid));
    const r=await fetch(endpoint,{method,headers,body:JSON.stringify(body)});
    const data=await r.json();
    assert.equal(r.status,status,method+' '+endpoint+' '+JSON.stringify(data).slice(0,450));
    return data;
}
const fields=d=>Object.fromEntries(Object.entries(d).map(([k,v])=>[k,typeof v==='boolean'?{booleanValue:v}:{stringValue:v}]));
const write=(path,d)=>({update:{name:base+'/'+path,fields:fields(d)}});
const remove=path=>({delete:base+'/'+path});
const commit=(writes,uid='manager',status)=>call(url+':commit','POST',{writes},uid,status);
const query=(limit,status,offset=0)=>call(url+':runQuery','POST',{structuredQuery:{
    from:[{collectionId:'family_reference_directory'}],orderBy:[{field:{fieldPath:'nama'},direction:'ASCENDING'}],limit,offset}},null,status);
const nij='NIJ-PPP-ABE-001-2026', photo='data:image/jpeg;base64,/9j/2Q==';
const card='family_reference_directory/'+nij, image=card+'/images/original', grant='family_reference_grants/'+nij;
const profile={uid:'target',nij,nama_lengkap:'Maria Senja',wilayah:'Abepura',status_akun:'Aktif',foto_profil:photo,email:'private@example.invalid'};
const ref=path=>({path,async get(){const d=await call(url+"/"+path,"GET",undefined,actor.uid);return {exists:true,data:()=>Object.fromEntries(Object.entries(d.fields).map(([k,v])=>[k,Object.values(v)[0]]))}},collection:name=>collection(path+'/'+name)});
const collection=name=>({
    doc:id=>ref(name+'/'+id),
    orderBy(field){assert.equal(field,'at');return this},
    limit(n){assert.equal(n,10);return this},
    async get(){
        const result=await call(url+':runQuery','POST',{structuredQuery:{from:[{collectionId:name}],
            orderBy:[{field:{fieldPath:'at'},direction:'ASCENDING'}],limit:10}},'manager');
        return {docs:result.filter(r=>r.document).map(({document})=>({
            id:document.name.split('/').at(-1),data:()=>({profileId:document.fields.profileId.stringValue})
        }))};
    }
});
const actor={uid:"target"};
const db={collection,async runTransaction(fn){
    const writes=[];
    const result=await fn({
        async get(r){
            const response=await fetch(url+'/'+r.path,{headers:{Authorization:'Bearer '+token(actor.uid)}});
            if(response.status===404)return {exists:false,data:()=>undefined};
            assert.equal(response.status,200,await response.clone().text());
            const data=Object.fromEntries(Object.entries((await response.json()).fields).map(([k,v])=>[k,Object.values(v)[0]]));
            return {exists:true,data:()=>data};
        },
        update(r,data){writes.push({...write(r.path,data),updateMask:{fieldPaths:Object.keys(data)}})},
        set(r,data){
            const plain={...data},times=Object.keys(data).filter(k=>data[k]==='STAMP');
            times.forEach(k=>delete plain[k]);
            writes.push({...write(r.path,plain),updateTransforms:times.map(fieldPath=>({fieldPath,setToServerValue:'REQUEST_TIME'}))});
        },
        delete:r=>writes.push(remove(r.path))
    });
    if(writes.length)await commit(writes,actor.uid);
    return result;
}};
const service=require('../sipapua-spark-member.js').create(db,{currentUser:actor},()=> 'STAMP');

async function ui(){
    let scan,next;
    class Element {
        appendChild(el){this.append(el)}
        contains(el){return this.items.includes(el)}
        set innerHTML(v){this.items=[]}
        constructor(tag){this.dataset={};Object.assign(this,{tag,style:{},items:[],isConnected:true});}
        setAttribute(){}
        append(...items){this.items.push(...items);}
        replaceChildren(...items){this.items=items;}
        insertAdjacentElement(_,box){this.box=box;}
        addEventListener(type,fn){this[type]=fn;}
        dispatchEvent(event){this[event.type]();}
    }
    const spouse=new Element(), kids=[new Element()];
    const ids={nama_pasangan:spouse,child_fields_container:{querySelectorAll:()=>kids}};

    const metadata={fromCache:false,hasPendingWrites:false};
    const directory={
        orderBy(field){assert.equal(field,'nama');return this},
        limit(n){assert.equal(n,10);return this},
        async get(options){
            assert.equal(options.source,'server');
            const docs=(await query(10)).filter(r=>r.document).map(({document})=>({
                id:document.name.split('/').at(-1),
                data:()=>({nama:document.fields.nama.stringValue,wilayah:document.fields.wilayah.stringValue,scope:document.fields.scope?.stringValue}),
                ref:{collection(key){assert.equal(key,'images');return {doc(id){
                    assert.equal(id,'original');return {async get(){
                        const value=await call(url+'/'+image,'GET');
                        return {metadata,exists:true,data:()=>({photo:value.fields.photo.stringValue})};
                    }};
                }}}}
            }));
            return {docs,metadata};
        }
    };
    const ctx={
        Event, document:{getElementById:id=>ids[id],createElement:tag=>new Element(tag)},
        MutationObserver:class {constructor(fn){scan=fn;} observe(){}},
        setTimeout:fn=>next=fn,clearTimeout:()=>{next=null;},

        firebase:{firestore:()=>({collection(key){assert.equal(key,'family_reference_directory');return directory}})}
    };
    ctx.window=ctx;
    vm.runInNewContext(read("sipapua-family-directory.js"),ctx);
    vm.runInNewContext(read("sipapua-family-reference-ui.js"),ctx);
    const html=read('registrasi.html');
    Object.assign(ctx,{familyReferenceState:{},familySearchTimers:{}});
    vm.runInNewContext(html.slice(html.indexOf('    function escapeFamilyReferenceHtml'),html.indexOf('    function generateChildFields')),ctx);
    for(const type of ['ayah','ibu']){
        const input=ids['nama_'+type]=new Element();
        const results=ids[type+'_reference_results']=new Element();
        const selected=ids[type+'_reference_selected']=new Element();
        input.value='aRi';ctx.handleFamilyReferenceInput(type,input.value);await next();
        results.items.at(-1).click();
        assert.equal(input.value,'Maria Senja');
        assert.equal(selected.items[0].items[0].src,photo);
        input.value='Manual';ctx.handleFamilyReferenceInput(type,input.value);await next();
        assert.equal(ctx.familyReferenceState[type],null);
        assert.equal(input.value,'Manual');
    }
    console.log('Ayah and Ibu selection and manual entry passed');
    while(kids.length<30)kids.push(new Element());
    scan();
    for(const input of [spouse,...kids]){
        input.value="nJA"; input.input(); await next();
        const card=input.box.items[0];
        assert.equal(card.tag,"button");
        assert.equal(card.items[0].src,photo);
        assert.deepEqual(card.items[1].items.map(x=>x.textContent),
            ["Maria Senja","NIJ: NIJ-PPP-ABE-001-2026","Wilayah Ibadah: Abepura","✓ Anggota terdaftar"]);
        card.click();
        assert.equal(input.value,"Maria Senja");
        assert.equal(input.box.items[0].tag,"div");
    }

    spouse.value="Manual"; spouse.input(); await next();
    assert.equal(spouse.value,"Manual");
    assert.equal(spouse.box.items[0].tag,"small");

    console.log('Spouse, 30 child inputs, original photo, card and manual entry passed');
}
async function main(){
    await call(host+'/emulator/v1/projects/'+project+':securityRules','PUT',{rules:{files:[{name:'firestore.rules',content:read('firestore.rules')}]}},'owner');
    await call(host+'/emulator/v1/'+base,'DELETE',undefined,'owner');
    await commit([write('admin_users/manager',{status:'active',role:'master'}),write('admin_users/view',{status:'active',role:'viewer'}),
        write('users/target',profile),write('nij_allocations/target',{nij,uid:'target'})],'owner');
    if(process.argv.includes('--transition')) return transitionChecks();
    if(process.argv.includes('--release')) return releaseChecks();
    for(const uid of [null,'target','view']) {
        await commit([write(card,{nama:'Maria Senja',wilayah:'Abepura'})],uid,403);
        await commit([write(grant,{profileId:'target'})],uid,403);
    }
    await call(url+'/users/target','GET',undefined,null,403);
    await call(url+'/family_reference_directory_v2/'+nij+'/images/original','GET',undefined,null,403);
    await call(url+'/users','GET',undefined,null,403);
    await call(url+'/users/target','GET',undefined,'stranger',403);
    await query(11,403);await query(undefined,403);await query(10,403,1);
    assert.equal(await service.reference('target','refresh'),false);
    await commit([write(card,{nama:'Maria Senja',wilayah:'Abepura'})],'manager',403);
    assert.equal(await service.reference('target','publish'),true);
    await call(url+'/'+grant,'GET',undefined,'stranger',403);
    await ui();
    await call(url+'/'+grant,'GET',undefined,null,403);
    await call(url+'/'+card,'GET',undefined,null,403);
    assert.equal((await query(10))[0].document.fields.nama.stringValue,'Maria Senja');
    assert.equal((await call(url+'/'+image,'GET')).fields.photo.stringValue,photo);
    await commit([write(card,{nama:'Maria Senja',wilayah:'Abepura',email:'bad'})],'manager',403);
    await commit([write(image,{photo:'data:image/png;base64,AAAA'})],'manager',403);
    await commit([remove(grant)],'manager',403);
    await commit([remove(card)],'target',403);
    const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await commit([write('users/target',{...profile,nama_lengkap:'Maria Baru',foto_profil:png})],'owner');
    await service.reference('target','refresh');
    assert.equal((await query(10))[0].document.fields.nama.stringValue,'Maria Baru');
    assert.equal((await call(url+'/'+image,'GET')).fields.photo.stringValue,png);
    await service.reference('target','revoke');
    assert.ok(!(await query(10))[0].document);
    await call(url+'/'+image,'GET',undefined,null,404);
    await commit([write('users/target',{...profile,status_akun:'Pending'})],'owner');
    assert.equal(await service.reference('target','publish'),false);
    const attempt=actor=>[
        {...write(grant,{profileId:'target',actor,publicFamily:true}),
            updateTransforms:[{fieldPath:'at',setToServerValue:'REQUEST_TIME'}]},
        write(card,{nama:'Maria Senja',wilayah:'Abepura',scope:'family'}),write(image,{photo})];
    await commit(attempt('target'),'target',403);
    await commit([write('users/target',profile)],'owner');
    for(const actor of ['manager','view'])await commit(attempt(actor),actor,403);
    await commit([write('nij_allocations/target',{uid:'target',nij:'wrong'})],'owner');
    await commit(attempt('target'),'target',403);
    await commit([write('nij_allocations/target',{uid:'target',nij})],'owner');
    await service.reference('target','publish');
    await commit([remove('users/target')],'owner');
    actor.uid="manager";
    assert.deepEqual(await service.reconcileReferences(),{checked:1,failed:0});
    actor.uid="target";
    assert.ok(!(await query(10))[0].document);
    await call(url+'/'+image,'GET',undefined,null,404);
    await commit([write('users/target',profile)],'owner');
    await service.reference('target','publish');
    await commit([write('users/target',{...profile,status_akun:'Pending'})],'owner');
    assert.equal(await service.reference('target','refresh'),false);
    assert.ok(!(await query(10))[0].document);
    const second='NIJ-PPP-ABE-002-2026';
    await commit([write('users/target',profile),write('users/other',{...profile,uid:'other',nij:second}),
        write('nij_allocations/other',{uid:'other',nij:second})],'owner');
    await service.reference('target','publish');
    actor.uid='other';await service.reference('other','publish');actor.uid='manager';
    const audit=write('registration_audit/profile-delete_target',{action:'profile-delete',actorUid:'manager',profileId:'target',targetUid:'target'});
    audit.updateTransforms=[{fieldPath:'createdAt',setToServerValue:'REQUEST_TIME'}];
    await commit([remove('users/target'),audit],'manager',403);
    await service.deleteProfiles(['target','other']);
    assert.ok(!(await query(10))[0].document);
    await call(url+'/'+image,'GET',undefined,null,404);
    await cohort();
    console.log('Emulator checks passed');
}
main().catch(e=>{console.error(e);process.exitCode=1});
async function cohort(){
    const names=['Adrian','Berta','Clara','Daniel','Eka','Frida','Gabriel','Hana'];
    const people=Array.from({length:41},(_,i)=>({...profile,uid:'member'+i,
        nij:'NIJ-PPP-ABE-'+(100+i)+'-2026',status_akun:i===39?'Pending':'Aktif',
        nama_lengkap:i===40?'Yohanes Wenda':names[i%8]+' '+['Kogoya','Mandowen','Tabuni','Yikwa','Waromi'][Math.floor(i/8)]}));
    await commit(people.flatMap(p=>[write('users/'+p.uid,p),write('nij_allocations/'+p.uid,{uid:p.uid,nij:p.nij})]),'owner');
    for(const p of people.slice(0,38)){
        actor.uid=p.uid;
        assert.equal(await service.reference(p.uid,'publish'),true);
    }
    const metadata={fromCache:false,hasPendingWrites:false};
    const directory={orderBy(){return {
        limit(n){assert.equal(n,10);return this},
        startAfter(doc){this.after=doc;return this},
        async get(){
            const structuredQuery={from:[{collectionId:'family_reference_directory'}],
                orderBy:[{field:{fieldPath:'nama'},direction:'ASCENDING'},{field:{fieldPath:'__name__'},direction:'ASCENDING'}],limit:10};
            if(this.after)structuredQuery.startAt={before:false,values:[{stringValue:this.after.data().nama},{referenceValue:this.after.name}]};
            const rows=await call(url+':runQuery','POST',{structuredQuery});
            return {metadata,docs:rows.filter(r=>r.document).map(({document:d})=>({
                name:d.name,id:d.name.split('/').at(-1),data:()=>({nama:d.fields.nama.stringValue,wilayah:d.fields.wilayah.stringValue,scope:d.fields.scope?.stringValue}),
                ref:{collection:()=>({doc:()=>({async get(){
                    const img=await call(host+'/v1/'+d.name+'/images/original','GET');
                    return {metadata,exists:true,data:()=>({photo:img.fields.photo.stringValue})};
                }})})}
            }))};
        }
    }}};
    const window={firebase:{firestore:()=>({collection:()=>directory})}};
    vm.runInNewContext(read('sipapua-family-directory.js'),{window});
    const search=window.SIPAPUA_FAMILY_DIRECTORY.search;
    for(const i of [38,39,40]){
        actor.uid=people[i].uid;
        assert.equal(await service.reference(actor.uid,i===39?'publish':'refresh'),false);
        assert.equal((await search(people[i].nama_lengkap,'ayah')).length,0);
    }
    await service.reference(actor.uid,'publish');
    for(const role of ['ayah','ibu','pasangan','anak']){
        assert.equal((await search('OhAn',role))[0].nij,people[40].nij);
        assert.equal((await search('oGoY',role)).length,8);
    }
    await commit([write('users/'+actor.uid,{...people[40],nama_lengkap:'Other'})],actor.uid,403);
    await service.updateProfile(actor.uid,{nama_lengkap:'Yohan Baru'});
    assert.equal((await search('Han Ba','ibu'))[0].nama,'Yohan Baru');
    await service.reference(actor.uid,'revoke');
    assert.equal((await search('Han Ba','anak')).length,0);
    await service.reference(actor.uid,'publish');
    await service.updateProfile(actor.uid,{foto_profil:''});
    assert.equal((await search('Han Ba','ayah')).length,0);
    console.log('41-member cohort passed including pagination, new consent, exclusions, atomic edits, withdrawal and ineligible removal');
}

async function releaseChecks(){
    // Drive the actual profile controls with a synthetic session and emulator transactions.
    const html=read('profil.html');
    const controls={};
    const bind=vm.runInNewContext('('+html.slice(html.indexOf('function familyConsent('),html.indexOf('const debug =',html.indexOf('function familyConsent('))).trim()+')',{
        document:{getElementById:id=>controls[id]??={}},db,auth:{currentUser:actor},
        window:{SIPAPUA_SPARK_MEMBER:{create:()=>service}}
    });
    bind({id:'target',data:()=>profile});
    for(let i=0;i<100 && !controls['family-status'].textContent;i++)await new Promise(r=>setTimeout(r,25));
    assert.equal(controls['family-stop'].disabled,true);
    assert.ok(!(await query(10))[0].document);
    await controls['family-allow'].onclick();
    assert.equal((await query(10))[0].document.fields.nama.stringValue,profile.nama_lengkap);
    assert.equal((await call(url+'/'+grant,'GET',undefined,'target')).fields.actor.stringValue,'target');
    await commit([write('users/target',{...profile,nama_lengkap:'Other'})],'target',403);
    await service.updateProfile('target',{nama_lengkap:'Yohan Baru'});
    assert.equal((await query(10))[0].document.fields.nama.stringValue,'Yohan Baru');
    for(let n=5;n<=30;n+=5){
        const update=write('users/target',{});
        update.update.fields={jumlah_anak:{integerValue:String(n)},anak:{arrayValue:{values:
            Array.from({length:n},(_,i)=>({mapValue:{fields:fields({nama:'Child '+i,uid:'',nij:''})}}))}}};
        update.updateMask={fieldPaths:['jumlah_anak','anak']};
        await commit([update],'target');
    }
    await controls['family-stop'].onclick();
    assert.ok(!(await query(10))[0].document);
    await controls['family-allow'].onclick();
    await service.updateProfile('target',{foto_profil:''});
    assert.ok(!(await query(10))[0].document);
    const ids=['target','newone','newtwo','newthree'];
    for(const [i,uid] of ids.entries()){
        const id='NIJ-PPP-ABE-00'+(i+1)+'-2026';
        await commit([write('users/'+uid,{...profile,uid,nij:id}),write('nij_allocations/'+uid,{uid,nij:id})],'owner');
        actor.uid=uid;
        assert.equal(await service.reference(uid,'refresh'),false);
        assert.equal(await service.reference(uid,'publish'),true);
        await service.updateProfile(uid,{nama_lengkap:['Ari','Ben','Cici','Dani'][i]});
    }
    assert.deepEqual((await query(10)).map(r=>r.document.fields.nama.stringValue),['Ari','Ben','Cici','Dani']);
    actor.uid='manager';
    const audit=write('registration_audit/profile-delete_target',{action:'profile-delete',actorUid:'manager',profileId:'target',targetUid:'target'});
    audit.updateTransforms=[{fieldPath:'createdAt',setToServerValue:'REQUEST_TIME'}];
    await commit([remove('users/target'),audit],'manager',403);
    assert.match(read('database-jemaat.html'),/ids\.slice\(start, start \+ 2\)/);
    for(let i=0;i<ids.length;i+=2)await service.deleteProfiles(ids.slice(i,i+2));
    assert.ok(!(await query(10))[0].document);
    console.log('PASS member controls, synchronized edits, stale writes denied, four audited deletions');
}

// Focused compatibility gate. The old data fixture uses owner bypass to
// reproduce existing R1 data, not to grant consent in production.
async function transitionChecks(){
    const legacyGrant={profileId:'target',actor:'manager',publicSpouseAndChildren:true};
    const stamp={fieldPath:'at',setToServerValue:'REQUEST_TIME'};
    const legacyWrites=[{...write(grant,legacyGrant),updateTransforms:[stamp]},
        write(card,{nama:profile.nama_lengkap,wilayah:profile.wilayah}),write(image,{photo})];
    await commit(legacyWrites,'owner');
    const metadata={fromCache:false,hasPendingWrites:false};
    const directory={orderBy(){return this},limit(){return this},async get(){
        const rows=await query(10);
        return {metadata,docs:rows.filter(r=>r.document).map(({document:d})=>({
            id:d.name.split('/').at(-1),data:()=>({nama:d.fields.nama.stringValue,
                wilayah:d.fields.wilayah.stringValue,scope:d.fields.scope?.stringValue}),
            ref:{collection:()=>({doc:()=>({async get(){
                const x=await call(host+'/v1/'+d.name+'/images/original','GET');
                return {metadata,exists:true,data:()=>({photo:x.fields.photo.stringValue})};
            }})})}
        }))};
    }};
    const window={firebase:{firestore:()=>({collection:name=>{
        assert.equal(name,'family_reference_directory');return directory;
    }})}};
    vm.runInNewContext(read('sipapua-family-directory.js'),{window});
    const search=window.SIPAPUA_FAMILY_DIRECTORY.search;
    const scoped=async name=>{
        for(const purpose of ['pasangan','anak'])assert.equal((await search(name,purpose)).length,1);
        for(const purpose of ['ayah','ibu'])assert.equal((await search(name,purpose)).length,0);
    };
    await scoped('aria');
    assert.equal(await service.reference('target','refresh'),'legacy');
    await scoped('aria');
    await commit([write(card,{nama:profile.nama_lengkap,wilayah:profile.wilayah,scope:'family'})],'target',403);
    await commit([write(card,{nama:profile.nama_lengkap,wilayah:profile.wilayah,scope:'family'})],'manager',403);
    await commit([{...write(grant,{profileId:'target',actor:'target',publicFamily:true}),updateTransforms:[stamp]},
        write(card,{nama:profile.nama_lengkap,wilayah:profile.wilayah,scope:'family'})],'manager',403);
    await service.updateProfile('target',{nama_lengkap:'Maria Baru'});
    await scoped('Baru');
    await service.reference('target','revoke');
    assert.equal((await search('Baru','anak')).length,0);
    await call(url+'/'+image,'GET',undefined,null,404);
    await commit([write('users/target',profile),...legacyWrites],'owner');
    assert.equal(await service.reference('target','publish'),true);
    for(const purpose of ['ayah','ibu','pasangan','anak'])
        assert.equal((await search('aria',purpose)).length,1);
    const updated=await call(url+'/'+grant,'GET',undefined,'target');
    assert.equal(updated.fields.publicFamily.booleanValue,true);
    assert.equal(updated.fields.publicSpouseAndChildren,undefined);
    await commit([remove(grant)],'target',403);
    await service.reference('target','revoke');
    assert.equal((await search('aria','ayah')).length,0);
    await commit([write('users/target',profile),...legacyWrites],'owner');
    actor.uid='manager';
    await service.deleteProfiles(['target']);
    assert.equal((await search('aria','anak')).length,0);
    await call(url+'/'+image,'GET',undefined,null,404);
    console.log('PASS: legacy scope, no implicit upgrade, owner opt-in, refresh, edits, revocation and delete');
}
