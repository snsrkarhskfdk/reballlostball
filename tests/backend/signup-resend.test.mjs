import test from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const source = readFileSync(new URL("../../supabase/functions/signup-with-login-id/index.ts", import.meta.url), "utf8");
const code = stripTypeScriptTypes(source.replace(/^import\s*\{[\s\S]*?\}\s*from\s*"[^"]+";\s*/gm, ""));
const app = readFileSync(new URL("../../app.js", import.meta.url), "utf8");
async function run({status=200,exists=false,mode,block="",network=false,invalid=false}={}){
 let handler,calls=[],logs=[];
 class HE extends Error{constructor(status,code,msg){super(msg);this.status=status;this.code=code;}}
 const deps={Deno:{serve:h=>handler=h},HttpError:HE,cleanString:v=>String(v??""),isEmailLike:v=>v.includes("@"),normalizeEmail:v=>String(v??"").trim().toLowerCase(),normalizeLoginId:v=>String(v??""),normalizePhone:v=>String(v??""),assertAllowedOrigin:()=>{},jsonResponse:(_r,p,s)=>({status:s,body:p}),optionsResponse:()=>({status:204}),publicErrorResponse:(_r,e)=>({status:e.status??500,body:{code:e.code??"ERROR"}}),readJson:r=>r.body,safeLog:(_l,_r,c)=>logs.push(c),clientIp:()=>"fixture-ip",enforceRateLimit:async(_r,scope,sub)=>{calls.push(["rate",scope,sub]);if(scope===block)throw new HE(429,"RATE_LIMITED","")},verifyCaptcha:async()=>{calls.push(["captcha"]);if(block==="captcha")throw new HE(403,"CAPTCHA_INVALID","")},rpc:async(n)=>{calls.push(["rpc",n]);return {loginIdExists:exists,emailExists:exists}},authAdmin:async()=>{calls.push(["admin"]);return {response:{ok:true},payload:{id:"synthetic"}}},authPublic:async(p,i)=>{calls.push(["public",p,JSON.parse(i.body)]);if(network)throw Error("upstream detail");return {response:{ok:status>=200&&status<300,status}}},AbortSignal:{timeout:()=>({})}};
 new Function(...Object.keys(deps),code)(...Object.values(deps));
 const body={loginId:"fixture-user",email:invalid?"invalid":"synthetic@example.invalid",password:"fixture-only",profile:{name:"Synthetic",phone:"01000000000"},captchaToken:"synthetic",...(mode?{mode}:{})};
 let response=await handler({method:"POST",body});return {response,calls,logs};
}
async function verify(){
 let count=0;
 function ok(v,msg){if(!v)throw Error(msg);count++;}
 let baseline=(await run()).response;
 ok(baseline.status===202&&!/보냈습니다|발송 완료/.test(baseline.body.message),"neutral response");
 for(const mode of [undefined,"resend"])for(const exists of [false,true])for(const status of [200,400,404,422,429,500,503]){
  let r=await run({mode,exists,status});ok(JSON.stringify(r.response)===JSON.stringify(baseline),"response mismatch");ok(r.calls.filter(c=>c[0]==="public").length===1,"single send");ok(mode!=="resend"||!r.calls.some(c=>c[0]==="admin"||c[0]==="rpc"),"resend mutates account");ok(r.calls.findIndex(c=>c[0]==="captcha")<r.calls.findIndex(c=>c[1]==="auth_signup_email"),"captcha ordering");ok(JSON.stringify(r.logs)===JSON.stringify(status===429?["EMAIL_RATE_LIMITED"]:status>=400?["EMAIL_REQUEST_FAILED"]:[]),"safe log");
 }
 for(const mode of [undefined,"resend"]){let r=await run({mode,network:true});ok(JSON.stringify(r.response)===JSON.stringify(baseline),"network leaks");for(const block of ["captcha","auth_signup_pre","auth_signup_email"]){let x=await run({mode,block});ok(!x.calls.some(c=>c[0]==="public"||c[0]==="admin"),"blocked sends");}let x=await run({mode,invalid:true});ok(x.response.status===400&&!x.calls.some(c=>c[0]==="public"),"invalid sends");}
 ok(app.includes('data-auth-mode="signup-resend"')&&app.includes('data-route="/signup/resend"')&&app.includes('await resetCaptchaControl(form.querySelector("[data-captcha-control]"))'),"frontend wiring");
 return count;
}
test("signup resend recovery: upstream status privacy, captcha, shared quota and UI wiring", async () => { await verify(); });
