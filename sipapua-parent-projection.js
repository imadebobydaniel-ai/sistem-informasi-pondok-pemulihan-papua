(function(root){
    'use strict';
    function create({db,matcher,auth,now=Date.now}){
        function current(user){
            return auth.currentUser===user&&user?.uid&&!user.isAnonymous&&user.emailVerified===true;
        }
        async function read(user){
            if(!current(user))return [];
            const snapshot=await db.collection('registration_parent_projections').doc(user.uid).get({source:'server'});
            if(!current(user)||!snapshot.exists||snapshot.metadata?.fromCache!==false||snapshot.metadata.hasPendingWrites!==false)return [];
            const data=snapshot.data();
            if(!data?.expiresAt||typeof data.expiresAt.toMillis!=='function'||!(data.expiresAt.toMillis()>now())||
                !Array.isArray(data.entries)||data.entries.length>4)return [];
            return data.entries.filter(row=>typeof row?.key==='string'&&
                /^[a-f0-9-]{36}$/i.test(row.key)&&typeof row.name==='string'&&row.name.trim()&&row.name.length<=150);
        }
        async function search(payload,user){
            const query=matcher.normalizeName(payload.query);
            if(query.length<2||query.length>100)return {scope:'consent',results:[]};
            const entries=(await read(user)).map(row=>({uid:row.key,nama:row.name,rank:matcher.matchRank(query,row.name)}));
            entries.sort((a,b)=>a.rank-b.rank||a.nama.localeCompare(b.nama,'id'));
            return {scope:'consent',results:entries.filter(x=>Number.isFinite(x.rank)).map(({uid,nama})=>({uid,nama}))};
        }
        async function confirm(row,user){
            return (await read(user)).some(entry=>entry.key===row.uid&&entry.name===row.nama);
        }
        return {search,confirm};
    }
    const api={create};
    if(typeof module==='object'&&module.exports)module.exports=api;
    else root.SIPAPUA_PARENT_PROJECTION=api;
})(typeof window==='object'?window:globalThis);
