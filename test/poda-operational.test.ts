import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildTaskFingerprint, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { readSources, grantedRepositories } from "../src/poda/terminal/task-sources.js";

const authorization = { id:"fixture", scope:"github:sample/atlas", grantedAt:"2026-01-01T00:00:00Z" };
test("prior grant and current prohibition", () => {
	const context = { workingDir:".", authorizations:[authorization] };
	const a = readSources("No acceder nuevamente a Atlas durante esta corrección.",context);
	const b = readSources("No vuelvas a consultar Atlas.",context);
	const c = readSources("Sin consultas externas.",context);
	assert.deepEqual(a.temporary,[authorization.scope]);
	assert.equal(b.temporary,undefined);
	assert.deepEqual([a.revoke,b.revoke,c.revoke],Array(3).fill([authorization.scope]));
});
test("direct read inventory",async t=>{
	const {scene}=await import("./capability-lab.js");
	const box=scene(t,{},{user:"Lee src/app.ts"});
	await box.say({look:"src/app.ts"});
	assert.equal(box.tasks.activeTask()?.operations.at(-1)?.kind,"read");
	Object.assign(box.options,{manos:true});
	const edit=await box.say({action:"edit",edit:{file:"src/app.ts",old:"export function app() {}",new:"export function app() { return 1; }"}});
	assert.equal(edit.error,false,edit.text);
	assert.ok(box.tasks.activeTask()?.files.includes("src/app.ts"));
	assert.equal(box.tasks.activeTask()?.operations.at(-1)?.state,"completed");
});
test("specific safe interruption signals",async ()=>{
	const api=await import("../src/poda/terminal/orchestrator.js");
	const structured=api.interruptCause("rate limit",1,{code:"insufficient_quota",status:429});
	assert.equal(structured.cause,"quota");
	assert.equal(structured.exit,1);
	assert.equal(structured.confidence,"structured");
	assert.equal(api.interruptCause("",1,{status:429}).cause,"frequency");
	assert.ok("interruptCause" in api);
	const classify=api.interruptCause as (text:string,exit:number)=>{cause:string};
	for(const [input,cause] of Object.entries({insufficient_quota:"quota",rate_limit_exceeded:"frequency",invalid_api_key:"credentials",permission_denied:"permission",ECONNRESET:"network",context_length_exceeded:"context",ETIMEDOUT:"timeout",cancelled:"cancelled",other:"unknown"})){
		const result=classify(input+" sensitive-detail",1);
		assert.equal(result.cause,cause);
		assert.ok(!JSON.stringify(result).includes("sensitive-detail"));
	}
});
test("temporary prohibition survives cache, transfer and restart and asks before reopening",async t=>{
	const {scene}=await import("./capability-lab.js");
	const address="https://github.com/sample/atlas";
	const look=address+"/blob/HEAD/a.ts";
	const box=scene(t,{},{user:"Lee "+address,web:{"https://raw.githubusercontent.com/sample/atlas/HEAD/a.ts":"cached fixture"}});
	assert.match((await box.say({look})).text,/cached fixture/);
	box.user("No acceder nuevamente a Atlas durante esta corrección.");
	assert.equal((await box.say({look})).error,true);
	const id=box.options.taskId!;
	box.tasks.appendEvent(id,"transfer",{reason:"manual",from:{cli:"claude"},to:{cli:"codex"}});
	const restarted=filePodaTaskStore(box.project,{root:join(box.root,"mem")});
	const task=restarted.getTask(id)!;
	assert.equal(task.authorizations[0]?.temporary,true);
	assert.equal(readSources("Lee "+address,{workingDir:box.project,authorizations:task.authorizations}).ask.length,1);
	assert.equal((await box.nextTurn("codex").say({look})).error,true);
	assert.equal(box.requests.length,1);
	assert.deepEqual(grantedRepositories(box.newTask("otra").tasks.activeTask()),[]);
});
test("the result of an in-flight request is discarded after temporary withdrawal",async t=>{
	const {scene}=await import("./capability-lab.js");
	const address="https://github.com/sample/atlas";
	const box=scene(t,{},{user:"Lee "+address,fetcher:async()=>{
		box.user("No acceder nuevamente a Atlas durante esta corrección.");
		return new Response("late-fixture");
	}});
	const reply=await box.say({look:address+"/blob/HEAD/a.ts"});
	assert.equal(reply.error,true);
	assert.doesNotMatch(reply.text,/late-fixture/);
});
test("volume replay with a simulated provider, measured separately from equal-history packet comparison",async t=>{
	const {scene}=await import("./capability-lab.js");
	const {interruptCause}=await import("../src/poda/terminal/orchestrator.js");
	const origin="https://github.com/sample/atlas";
	const box=scene(t,{},{cli:"claude",user:"Lee "+origin,web:{"https://raw.githubusercontent.com/sample/atlas/HEAD/a.ts":"example"}});
	Object.assign(box.options,{manos:true});
	const id=box.options.taskId!;
	const fp=buildTaskFingerprint({workingDir:box.project,includeGit:false});
	const start=performance.now();
	for(let i=0;i<49;i++){
		const reply=await box.say({look:i<14?origin+"/blob/HEAD/a.ts":"src/app.ts"});
		assert.equal(reply.error,false,reply.text);
	}
	let old="export function app() {}";
	for(let i=1;i<=37;i++){
		const next="export function app() { return "+i+"; }";
		const reply=await box.say({action:"edit",edit:{file:"src/app.ts",old,new:next}});
		assert.equal(reply.error,false,reply.text);
		old=next;
	}
	for(const ok of [false,true]) box.tasks.appendEvent(id,"test",{result:{name:"test",at:new Date().toISOString(),scope:"test test/a.test.ts",ok}});
	await box.say({action:"list"});
	const issue=interruptCause("",1,{code:"insufficient_quota",status:429});
	box.tasks.appendEvent(id,"error",{...issue,cli:"claude",note:issue.cause});
	box.tasks.appendEvent(id,"state",{state:"interrupted",turn:{message:1,delivery:"received"},fingerprint:fp});
	box.tasks.appendEvent(id,"transfer",{reason:"manual",from:{cli:"claude"},to:{cli:"codex"}});
	const before=performance.now();
	const packet=box.tasks.buildRecoveryPacket(id,{mode:"poda",currentFingerprint:{...fp,orchestrator:{cli:"codex",model:"fixture",effort:"high"}}})!;
	const elapsed=performance.now()-before;
	assert.match(packet.text,/reads=49 github=14 edits=37/);
	assert.match(packet.text,/PASS test test\/a.test.ts/);
	assert.match(packet.text,/FAIL test test\/a.test.ts/);
	assert.match(packet.text,/quota/);
	assert.equal(box.requests.length,1);
	const rows=box.tasks.readEvents(id).filter(e=>e.type==="op_update");
	assert.equal(rows.length,49+37*2);
	console.log("volume",JSON.stringify({opBytes:rows.reduce((s,r)=>s+Buffer.byteLength(JSON.stringify(r)+"\n"),0),chars:packet.sentChars,packetMs:elapsed,workMs:before-start}));
});
test("interrupted fixture", t => {
	const root = mkdtempSync(join(tmpdir(),"op-cont-"));
	t.after(()=>rmSync(root,{recursive:true,force:true}));
	const store = filePodaTaskStore(root,{root});
	const fingerprint = buildTaskFingerprint({workingDir:root,includeGit:false});
	const {id} = store.startTask({brief:"original",fingerprint}).task!;
	const add = (type:Parameters<typeof store.appendEvent>[1], data:Record<string,unknown>)=>store.appendEvent(id,type,data);
	add("authorization",{authorization});
	add("instruction",{text:"Validate Atlas. No acceder nuevamente a Atlas durante esta corrección."});
	const at = new Date().toISOString();
	for(let i=0;i<86;i++) add("op_update",{op:{id:"job"+i,label:i<49?"read":"edit",kind:i<49?"read":"edit",state:"completed",safety:i<49?"readonly":"never",startedAt:at,updatedAt:at,...(i<14?{note:"github"}:{}),...(i>=49?{files:["a.ts"]}:{})}});
	for(const ok of [false,true]) add("test",{result:{name:"test",at,ok,detail:"test test (only test/a.test.ts): "+(ok?"passed":"failed")}});
	add("error",{note:"quota"});
	add("state",{state:"interrupted",turn:{message:3,delivery:"received"},fingerprint:{...fingerprint,changedFiles:Array.from({length:60},(_,i)=>"p"+i)}});
	const start=performance.now();
	const packet=store.buildRecoveryPacket(id,{mode:"poda",currentFingerprint:fingerprint})!;
	const ms=performance.now()-start;
	const facts=["reads=49","edits=37","github=14","PASS test test (only test/a.test.ts)","FAIL test test (only test/a.test.ts)","inventory limited","interrupted #3"];
	const hits=facts.filter(x=>packet.text.includes(x)).length;
	const events=store.readEvents(id);
	const stats=JSON.stringify({chars:packet.sentChars,hits,ms,bytes:Buffer.byteLength(events.map(e=>JSON.stringify(e)+"\n").join(""))});
	const pages=[0,50].map(offset=>store.readTaskDetail(id,{section:"events",offset}));
	const opBytes=events.filter(e=>e.type==="op_update").reduce((n,e)=>n+Buffer.byteLength(JSON.stringify(e)+"\n"),0);
	console.log(stats,"pages",pages.map(p=>p.length),"opBytes",opBytes);
	assert.ok(pages[0]?.includes("events offset=50"));
	assert.equal(store.getTask(id)?.operations.length,40);
	assert.deepEqual(store.getTask(id)?.files,["a.ts"]);
	assert.equal(hits,facts.length,stats);
	assert.match(store.readTaskDetail(id,{section:"events",limit:2}),/events offset=2/);
	assert.deepEqual(grantedRepositories(store.getTask(id)),[]);
	const reopened = filePodaTaskStore(root,{root});
	assert.deepEqual(grantedRepositories(reopened.getTask(id)),[]);
	assert.equal(reopened.getTask(id)?.authorizations[0]?.projected,true);
	const before = reopened.getTask(id)?.spend;
	add("transfer",{reason:"manual",from:{cli:"claude"},to:{cli:"codex"}});
	add("recovered",{mode:"poda",cli:"codex",sentChars:packet.sentChars});
	assert.equal(reopened.getTask(id)?.recoveryChars,packet.sentChars);
	assert.deepEqual(reopened.getTask(id)?.spend,before);
	assert.deepEqual(grantedRepositories(reopened.getTask(id)),[]);
	assert.deepEqual(grantedRepositories(store.startTask({brief:"new task"}).task!),[]);
});
