import {test,expect} from 'bun:test';
import worker from '../worker';
const env = { CAL_ENABLED:'1', CAL_DB:{}, ASSETS:{fetch:async()=>new Response('spa shell')} } as any;
const call = (path:string,method='GET') => worker.fetch(new Request('https://preview.invalid'+path,{method}),env);
test('Cal host: no API or unknown association may fall through to SPA', async()=>{
 for(const path of ['/api/no-such-route','/api/cal/oauth/nope','/.well-known/assetlinks.json']){
   const res=await call(path);expect(res.status).toBe(404);expect(res.headers.get('content-type')).toContain('application/json');
 }
 for(const path of ['/','/book/example','/settings','/features','/bookings'])expect(await (await call(path)).text()).toBe('spa shell');
});
test('wrong method is 405, public setup is fresh; shared key never reaches UI',async()=>{
 const r=await call('/api/cal/platform','POST');expect(r.status).toBe(405);expect(r.headers.get('allow')).toContain('GET');
 const p=await call('/api/cal/platform');expect(p.status).toBe(200);expect(p.headers.get('cache-control')).toContain('no-store');
 expect((await p.json()).webhookSecret).toBeNull();
});
test('Cal mode does not mount reset or legacy intake; no account on bootstrap',async()=>{
 expect((await call('/api/intake')).status).toBe(404);
 expect((await call('/api/cal/verify-reset','POST')).status).toBe(404);
 expect((await (await call('/api/bootstrap')).json()).intakeToken).toBeNull();
});
