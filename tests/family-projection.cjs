const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const project='demo-family', host='http://127.0.0.1:18765';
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
const ref=path=>({path,collection:name=>collection(path+'/'+name)});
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
const db={collection,async runTransaction(fn){
    const writes=[];
    const result=await fn({
        async get(r){
            const response=await fetch(url+'/'+r.path,{headers:{Authorization:'Bearer '+token('manager')}});
            if(response.status===404)return {exists:false,data:()=>undefined};
            assert.equal(response.status,200,await response.clone().text());
            const data=Object.fromEntries(Object.entries((await response.json()).fields).map(([k,v])=>[k,Object.values(v)[0]]));
            return {exists:true,data:()=>data};
        },
        set(r,data){
            const plain={...data},times=Object.keys(data).filter(k=>data[k]==='STAMP');
            times.forEach(k=>delete plain[k]);
            writes.push({...write(r.path,plain),updateTransforms:times.map(fieldPath=>({fieldPath,setToServerValue:'REQUEST_TIME'}))});
        },
        delete:r=>writes.push(remove(r.path))
    });
    if(writes.length)await commit(writes);
    return result;
}};
const service=require('../sipapua-spark-member.js').create(db,{currentUser:{uid:'manager'}},()=> 'STAMP');

async function ui(){
    let scan,next;
    class Element {
        constructor(tag){Object.assign(this,{tag,style:{},items:[],isConnected:true});}
        setAttribute(){}
        append(...items){this.items.push(...items);}
        replaceChildren(){this.items=[];}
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
                data:()=>({nama:document.fields.nama.stringValue,wilayah:document.fields.wilayah.stringValue}),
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
    for(const uid of [null,'target','view']) {
        await commit([write(card,{nama:'Maria Senja',wilayah:'Abepura'})],uid,403);
        await commit([write(grant,{profileId:'target'})],uid,403);
    }
    await call(url+'/users/target','GET',undefined,null,403);
    await call(url+'/users/target','GET',undefined,'stranger',403);
    await query(11,403);await query(undefined,403);await query(10,403,1);
    assert.equal(await service.reference('target','refresh'),false);
    await commit([write(card,{nama:'Maria Senja',wilayah:'Abepura'})],'manager',403);
    assert.equal(await service.reference('target','publish'),true);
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
        {...write(grant,{profileId:'target',actor,publicSpouseAndChildren:true}),
            updateTransforms:[{fieldPath:'at',setToServerValue:'REQUEST_TIME'}]},
        write(card,{nama:'Maria Senja',wilayah:'Abepura'}),write(image,{photo})];
    await commit(attempt('manager'),'manager',403);
    await commit([write('users/target',profile)],'owner');
    for(const actor of ['target','view'])await commit(attempt(actor),actor,403);
    await commit([write('nij_allocations/target',{uid:'target',nij:'wrong'})],'owner');
    await commit(attempt('manager'),'manager',403);
    await commit([write('nij_allocations/target',{uid:'target',nij})],'owner');
    await service.reference('target','publish');
    await commit([remove('users/target')],'owner');
    assert.deepEqual(await service.reconcileReferences(),{checked:1,failed:0});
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
    await service.reference('other','publish');
    const audit=write('registration_audit/profile-delete_target',{action:'profile-delete',actorUid:'manager',profileId:'target',targetUid:'target'});
    audit.updateTransforms=[{fieldPath:'createdAt',setToServerValue:'REQUEST_TIME'}];
    await commit([remove('users/target'),audit],'manager',403);
    await service.deleteProfiles(['target','other']);
    assert.ok(!(await query(10))[0].document);
    await call(url+'/'+image,'GET',undefined,null,404);
    console.log('Emulator checks passed');
}
main().catch(e=>{console.error(e);process.exitCode=1});
