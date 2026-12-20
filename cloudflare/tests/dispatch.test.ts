import {test,expect} from 'bun:test';
import worker from '../worker';

const assetLinksBody = JSON.stringify([{ app_name: 'Notary-log' }]);
const aasaBody = JSON.stringify({ applinks: { apps: [], details: [] } });

function makeAssets(map: Record<string, [string, string]>) {
  return {
    fetch: async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      const hit = map[path];
      if (hit) return new Response(hit[0], { headers: { 'content-type': hit[1] } });
      if (path.startsWith('/.well-known/')) return new Response('asset not found', { status: 404 });
      return new Response('spa shell');
    },
  } as any;
}

const env = {
  CAL_ENABLED: '1',
  CAL_DB: {},
  CAL_LEGACY_WEBHOOK_ENABLED: '0',
  ASSETS: makeAssets({
    '/.well-known/assetlinks.json': [assetLinksBody, 'application/json'],
    '/.well-known/apple-app-site-association': [aasaBody, 'application/json'],
  }),
} as any;
const call = (path:string,method='GET') => worker.fetch(new Request('https://preview.invalid'+path,{method}),env);
test('Cal host: no API or unknown association may fall through to SPA', async()=>{
 for(const path of ['/api/no-such-route','/api/cal/oauth/nope']){ // well-known moved to its own test below
   const res=await call(path);expect(res.status).toBe(404);expect(res.headers.get('content-type')).toContain('application/json');
 }
 for(const path of ['/','/book/example','/settings','/features','/bookings'])expect(await (await call(path)).text()).toBe('spa shell');
});
test('Cal mode: /.well-known/assetlinks.json and apple AASA serve from ASSETS; unknown well-known still 404 JSON', async()=>{
 const al=await call('/.well-known/assetlinks.json');
 expect(al.status).toBe(200);expect(al.headers.get('content-type')).toContain('application/json');
 expect(await al.text()).toBe(assetLinksBody);
 const aasa=await call('/.well-known/apple-app-site-association');
 expect(aasa.status).toBe(200);expect(aasa.headers.get('content-type')).toContain('application/json');
 expect(await aasa.text()).toBe(aasaBody);
 // Unknown well-known paths (and missing assets) still 404 JSON.
 for(const path of ['/.well-known/other.json','/.well-known/com.apple.developer']){
   const res=await call(path);expect(res.status).toBe(404);expect(res.headers.get('content-type')).toContain('application/json');
 }
});
test('Cal mode: missing asset in well-known falls back to 404 JSON', async()=>{
 const noAssetEnv={ CAL_ENABLED:'1', CAL_DB:{}, ASSETS:makeAssets({}) } as any;
 const res=await worker.fetch(new Request('https://preview.invalid/.well-known/assetlinks.json'),noAssetEnv);
 expect(res.status).toBe(404);expect(res.headers.get('content-type')).toContain('application/json');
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
test('CORS: native app origin can read API responses and preflights pass',async()=>{
 // Regression (2026-12-20): wrapper stripped allow-origin and the method gate
 // answered preflights without CORS headers -> Capacitor app got "Failed to fetch".
 const h=await call('/api/health');
 expect(h.status).toBe(200);
 expect(h.headers.get('access-control-allow-origin')).toBe('*');
 expect(h.headers.get('access-control-allow-methods')).toContain('POST');
 const pre=await call('/api/notary/register','OPTIONS');
 expect(pre.status).toBe(204);
 expect(pre.headers.get('access-control-allow-origin')).toBe('*');
 expect(pre.headers.get('access-control-allow-headers')).toContain('X-Notary-Token');
 expect(pre.headers.get('allow')).toContain('POST');
 const m405=await call('/api/cal/platform','POST');
 expect(m405.headers.get('access-control-allow-origin')).toBe('*');
});

// ---- Journal-only mode (no CAL_DB, no CAL_ENABLED) ----
const journalEnv={ ASSETS:{fetch:async()=>new Response('spa shell')} } as any;
const jcall=(path:string,method='GET')=>worker.fetch(new Request('https://preview.invalid'+path,{method}),journalEnv);
test('journal-only: unknown /api/* is 404 JSON, not SPA HTML', async()=>{
 for(const path of ['/api/no-such-route','/api/cal/platform','/api/health']){
  const res=await jcall(path);
  expect(res.status).toBe(404);
  expect(res.headers.get('content-type')).toContain('application/json');
  expect((await res.json()).error).toBeDefined();
 }
});
test('journal-only: known endpoints keep behavior, wrong method is 405 with Allow', async()=>{
 const fb405=await jcall('/api/feedback');
 expect(fb405.status).toBe(405);
 expect(fb405.headers.get('allow')).toContain('POST');
 const postRes=await jcall('/api/feedback','POST');
 expect(postRes.status).toBe(503); // no BREVO key configured -> service not configured (known-route behavior intact)
 expect((await postRes.json()).error).toBeDefined();
 const spa=await jcall('/');
 expect(await spa.text()).toBe('spa shell');
 const iw=await jcall('/api/intake-webhook','GET');
 expect(iw.status).toBe(405);
 expect(iw.headers.get('allow')).toContain('POST');
});
