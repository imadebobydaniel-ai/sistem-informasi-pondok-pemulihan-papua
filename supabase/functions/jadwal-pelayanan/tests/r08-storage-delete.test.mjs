import test from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../router.ts";
import { createSupabasePosterStorage } from "../poster-storage.ts";

const scheduleId = "30000000-0000-4000-8000-000000000001";
const approved = async request => {
  const token = request.headers.get("authorization")?.slice(7);
  if (!token) throw Object.assign(new Error("authentication_required"), { status: 401 });
  return { uid: token, idToken: token, emailVerified: true };
};
const image = Uint8Array.from([0xff,0xd8,0xff,0xe0,0,16,74,70,73,70,0,1]);

test("poster Storage REST adapter keeps credentials server-side and constrains object paths", async () => {
  const calls=[];
  const storage=createSupabasePosterStorage({projectUrl:"https://synthetic-project.supabase.co",serviceRoleKey:"synthetic-server-only-secret",fetcher:async(url,init)=>{calls.push({url,init});if(String(url).includes("/object/sign/")){const match=new URL(url).pathname.match(/\/storage\/v1\/object\/sign\/(.*)$/);return Response.json({signedURL:`/object/sign/${match[1]}?token=synthetic`})}return new Response("{}",{status:200})}});
  const uploaded=await storage.upload(scheduleId,image,"image/jpeg");
  assert.match(uploaded.path,new RegExp(`^${scheduleId}/[0-9a-f-]{36}\\.jpg$`));
  assert.match(uploaded.url,/\/storage\/v1\/object\/sign\/jadwal-posters\//);
  assert.equal(calls[0].init.method,"POST");
  assert.equal(calls[0].init.headers.authorization,"Bearer synthetic-server-only-secret");
  assert.equal(calls[1].init.method,"POST");
  assert.deepEqual(JSON.parse(calls[1].init.body),{expiresIn:3600});
  assert.equal(await storage.signedUrl(uploaded.path),uploaded.url,"signed URL is cached for repeat dashboard/member refreshes");
  assert.equal(calls.length,2);
  await storage.remove(uploaded.path);
  assert.equal(calls[2].init.method,"DELETE");
  await assert.rejects(storage.signedUrl("../private"),/poster_path_denied/);
});

test("admin delete uses authorized RPC and removes only the returned schedule poster", async () => {
  const calls=[];let removed=[];
  const handler=createHandler({verifyRequest:approved,identityReader:{admin:async uid=>({found:true,role:uid==="admin"?"super_admin":"viewer",status:"active"}),member:async()=>null,readActivationAudit:async()=>null},masterUid:"reserved",corsOrigins:[],posterStorage:{signedUrl:async path=>`https://synthetic-project.supabase.co/storage/v1/object/sign/jadwal-posters/${path}?token=synthetic`,upload:async()=>null,remove:async path=>removed.push(path)},repository:{execute:async()=>[],writerRequest:async(name,payload,actor,action)=>{calls.push({name,payload,actor,action});return{id:scheduleId,revision:2,status:"deleted",posterPath:`${scheduleId}/40000000-0000-4000-8000-000000000001.jpg`}}}});
  const request=token=>handler(new Request("https://edge.invalid/api/admin/delete",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({scheduleId,expectedRevision:1,operationId:"50000000-0000-4000-8000-000000000001"})}));
  assert.equal((await request("viewer")).status,403);
  assert.equal(calls.length,0);
  const response=await request("admin");
  assert.equal(response.status,200);
  assert.equal(calls[0].name,"api_delete");
  assert.equal(calls[0].action,"delete");
  assert.deepEqual(removed,[`${scheduleId}/40000000-0000-4000-8000-000000000001.jpg`]);
  assert.equal(JSON.parse(await response.text()).data.posterCleanup,"removed");
});

test("poster upload requires existing administrator authorization and validates bytes", async () => {
  const uploads=[];
  const handler=createHandler({verifyRequest:approved,identityReader:{admin:async uid=>({found:true,role:uid==="admin"?"super_admin":"viewer",status:"active"}),member:async()=>null,readActivationAudit:async()=>null},masterUid:"reserved",corsOrigins:[],posterStorage:{signedUrl:async path=>path,upload:async(...args)=>{uploads.push(args);return{path:`${scheduleId}/40000000-0000-4000-8000-000000000001.jpg`,url:"http://local/test.jpg"}},remove:async()=>{}},repository:{execute:async()=>[],writerRequest:async()=>null}});
  const request=(token,bytes=image,type="image/jpeg")=>handler(new Request("https://edge.invalid/api/admin/posters",{method:"POST",headers:{authorization:`Bearer ${token}`,"x-jadwal-schedule-id":scheduleId,"content-type":type},body:bytes}));
  assert.equal((await request("viewer")).status,403);
  assert.equal(uploads.length,0);
  assert.equal((await request("admin",new TextEncoder().encode("<svg>"),"image/svg+xml")).status,400);
  assert.equal(uploads.length,0);
  assert.equal((await request("admin")).status,200);
  assert.equal(uploads.length,1);
});

test("member poster projection strips internal object path and returns only public URL", async () => {
  const handler=createHandler({verifyRequest:approved,identityReader:{admin:async()=>null,member:async uid=>({found:true,uid,profileId:uid,status:"Aktif"}),readActivationAudit:async()=>null},masterUid:"reserved",corsOrigins:[],posterStorage:{signedUrl:async path=>`https://synthetic-project.supabase.co/storage/v1/object/sign/jadwal-posters/${path}?token=synthetic`,upload:async()=>null,remove:async()=>{}},repository:{execute:async()=>[{id:scheduleId,posterPath:`${scheduleId}/40000000-0000-4000-8000-000000000001.jpg`,status:"published"}],writerRequest:async()=>null}});
  const response=await handler(new Request("https://edge.invalid/api/member/schedules",{headers:{authorization:"Bearer member"}}));
  const row=JSON.parse(await response.text()).data[0];
  assert.equal("posterPath" in row,false);
  assert.match(row.posterUrl,/\/object\/sign\/jadwal-posters\//);
});
