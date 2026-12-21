import { handleCalOAuthRoutes } from './cal-oauth';
export interface Env {
  MAINTENANCE_MODE?: string;
  CAL_LEGACY_WEBHOOK_ENABLED?: string;
  CAL_OAUTH_ENABLED?: string;
  CAL_OAUTH_PROXY_HOST?: string;
  CAL_OAUTH_REDIRECT_URI?: string;
  CAL_OAUTH_CLIENT_ID?: string;
  CAL_OAUTH_CLIENT_SECRET?: string;
  CAL_TOKEN_ENCRYPTION_KEY?: string;
  ASSETS: Fetcher;
  INTAKE_KV?: KVNamespace;
  CAL_DB?: D1Database;
  CAL_WEBHOOK_SECRET?: string;
  CAL_ENABLED?: string;
  BREVO_API_KEY?: string;
}

import {
  handleCalRoutes,
  handleCalHealth,
  handleCalBootstrap,

  type CalEnv,
} from "./cal-handlers";

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Notary-Token",
  };
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...corsHeaders(),
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

async function handleIntakeWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.INTAKE_KV) {
    return jsonResponse(503, { error: "Storage not configured" });
  }

  if (request.method === "OPTIONS") {
    return jsonResponse(204, null);
  }

  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed" });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body.key !== "string" || body.key.trim() === "") {
    return jsonResponse(401, { error: "Access key required" });
  }

  const accessKey = body.key;
  const id = `intake-${Date.now()}-${crypto.randomUUID()}`;
  const key = `user:${accessKey}:${id}`;
  await env.INTAKE_KV.put(key, JSON.stringify(body));

  return jsonResponse(200, { success: true, id });
}

async function handleIntake(request: Request, env: Env): Promise<Response> {
  if (!env.INTAKE_KV) {
    return jsonResponse(503, { error: "Storage not configured" });
  }

  if (request.method === "OPTIONS") {
    return jsonResponse(204, null);
  }

  const url = new URL(request.url);
  const accessKey = url.searchParams.get("key");

  if (request.method === "DELETE") {
    const file = url.searchParams.get("file");
    if (!accessKey || !file) {
      return jsonResponse(400, { error: "Missing key or file parameter" });
    }
    const kvKey = `user:${accessKey}:${file}`;
    await env.INTAKE_KV.delete(kvKey);
    return jsonResponse(200, { success: true });
  }

  if (!accessKey) {
    return jsonResponse(401, { error: "Access key required" });
  }

  if (request.method === "GET") {
    const file = url.searchParams.get("file");
    if (file) {
      const kvKey = `user:${accessKey}:${file}`;
      const raw = await env.INTAKE_KV.get(kvKey);
      if (!raw) {
        return jsonResponse(404, { error: "Submission not found" });
      }
      return jsonResponse(200, JSON.parse(raw));
    }
    const list = await env.INTAKE_KV.list({ prefix: `user:${accessKey}:` });
    const files = list.keys.map((k) => ({
      name: k.name.replace(`user:${accessKey}:`, ""),
      modifiedTime: k.metadata?.modified || new Date().toISOString(),
      size: k.metadata?.size ?? 1024,
    }));
    return jsonResponse(200, { files });
  }

  return jsonResponse(405, { error: "Method not allowed" });
}

async function handleFeedback(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return jsonResponse(204, null);
  }

  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed" });
  }

  if (!env.BREVO_API_KEY) {
    return jsonResponse(503, { error: "Feedback service not configured" });
  }

  let body: {
    name?: string;
    email?: string;
    state?: string;
    type?: string;
    message?: string;
    screenshotBase64?: string;
    screenshotFilename?: string;
    userAgent?: string;
  } = {};

  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  if (!body.message || body.message.trim().length === 0) {
    return jsonResponse(400, { error: "Message is required" });
  }

  const senderEmail = body.email && body.email.includes("@") ? body.email.trim() : "no-reply@notarylog.net";
  const senderName = body.name?.trim() || "Notary User";
  const category = body.type || "General Feedback / Request";
  const userState = body.state?.trim() || "Unspecified";

  // Escape HTML in user message
  const escapedMessage = body.message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const emailHtml = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b; padding: 20px;">
      <h2 style="color: #0f172a; border-bottom: 2px solid #e2e8f0; padding-bottom: 10px;">
        [Notary-Log] ${category}
      </h2>
      <p><strong>From:</strong> ${senderName} (&lt;${senderEmail}&gt;)</p>
      <p><strong>State of Practice:</strong> ${userState}</p>
      <p><strong>Category:</strong> ${category}</p>
      <div style="background: #f8fafc; border-left: 4px solid #3b82f6; padding: 12px 16px; margin: 20px 0; border-radius: 4px;">
        <p style="white-space: pre-wrap; margin: 0; font-size: 15px; line-height: 1.5;">${escapedMessage}</p>
      </div>
      <p style="font-size: 12px; color: #64748b; margin-top: 30px; border-top: 1px solid #e2e8f0; padding-top: 10px;">
        <strong>Device info:</strong> ${body.userAgent || "Unknown"}<br />
        <strong>Timestamp:</strong> ${new Date().toISOString()}
      </p>
    </div>
  `;

  const payload: Record<string, unknown> = {
    sender: { name: "Notary-Log Feedback", email: "feedback@notarylog.net" },
    to: [{ email: "info@justlegalsolutions.org", name: "Just Legal Solutions" }],
    replyTo: { email: senderEmail, name: senderName },
    subject: `[Notary-Log Feedback] ${category} - ${userState}`,
    htmlContent: emailHtml,
  };

  if (body.screenshotBase64) {
    const cleanBase64 = body.screenshotBase64.replace(/^data:image\/[a-z]+;base64,/, "");
    // Brevo attachment limit ~10MB; truncate if huge
    if (cleanBase64.length > 7 * 1024 * 1024) {
      return jsonResponse(413, { error: "Screenshot too large (max ~5MB)" });
    }
    payload.attachment = [
      {
        name: body.screenshotFilename || "screenshot.png",
        content: cleanBase64,
      },
    ];
  }

  try {
    const brevoRes = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "accept": "application/json",
        "api-key": env.BREVO_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!brevoRes.ok) {
      console.error("Feedback service status", brevoRes.status);
      return jsonResponse(502, { error: "Failed to deliver email" });
    }

    return jsonResponse(200, { success: true, message: "Feedback delivered successfully" });
  } catch (err) {
    console.error("Feedback dispatch failed");
    return jsonResponse(500, { error: "Internal server error" });
  }
}

const methods: [RegExp,string][] = [
  [/^\/api\/(health|bootstrap|me|cal\/platform|bookings|book\/[^/]+)$/, 'GET'],
  [/^\/api\/(feedback|notary\/register|cal\/webhook(?:\/[^/]+)?|bookings\/[^/]+\/(?:dismiss|journal-linked))$/, 'POST'],
  [/^\/api\/me\/cal$/, 'GET, PATCH'],
  [/^\/api\/bookings\/[^/]+$/, 'GET, DELETE'],
  [/^\/api\/cal\/oauth\/(?:start|status|callback)$/, 'GET'],
  [/^\/api\/cal\/oauth\/(?:disconnect|sync)$/, 'POST'],
  [/^\/api\/cal\/oauth\/binding$/, 'GET, POST'],
];
// Journal-only distribution methods table (feedback/intake intake surface).
const journalMethods: [RegExp,string][] = [
  [/^\/api\/feedback$/, 'POST'],
  [/^\/api\/intake-webhook$/, 'POST'],
  [/^\/api\/intake$/, 'DELETE, GET'],
];
// App Link / Universal Link verification files in Cal mode.
const WELL_KNOWN = new Set(['/.well-known/assetlinks.json','/.well-known/apple-app-site-association']);
const miss = () => Response.json({error:'Not found'},{status:404});
async function dispatch(request:Request, url:URL, env:Env, db:D1Database) {
  const path = url.pathname;
  const allow = methods.find(([pattern])=>pattern.test(path))?.[1];
  if (!allow) return miss();
  if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{Allow:allow,...corsHeaders()}});
  if (!allow.split(', ').includes(request.method)) return Response.json({error:'Method not allowed'},{status:405,headers:{Allow:allow,...corsHeaders()}});
  const cal:CalEnv = {CAL_DB:db,CAL_ENABLED:env.CAL_ENABLED,CAL_WEBHOOK_SECRET:env.CAL_WEBHOOK_SECRET,
    CAL_LEGACY_WEBHOOK_ENABLED:env.CAL_LEGACY_WEBHOOK_ENABLED};
  if (path === '/api/health') return handleCalHealth(cal);
  if (path === '/api/bootstrap') return handleCalBootstrap(cal);
  if (path === '/api/feedback') return handleFeedback(request,env);
  if (path.startsWith('/api/cal/oauth/') && env.CAL_OAUTH_PROXY_HOST) {
    // Zo Computer proxy: route the OAuth flow through the approved Zo host until
    // Cal.com approves the notarylog.net client for all users. Joe-ordered stopgap.
    const upstream = env.CAL_OAUTH_PROXY_HOST.replace(/\/$/, '');
    const target = upstream + url.pathname + url.search;
    const headers = new Headers(request.headers);
    headers.set('x-forwarded-host', url.host);
    headers.set('x-notarylog-origin', url.origin);
    headers.set('x-forwarded-proto', 'https');
    const init: RequestInit = { method: request.method, headers, redirect: 'manual' };
    if (!['GET','HEAD'].includes(request.method)) {
      const body = await request.arrayBuffer();
      if (body.byteLength > 0) init.body = body;
    }
    const upstreamRes = await fetch(target, init);
    const res = new Response(upstreamRes.body, upstreamRes);
    res.headers.set('access-control-allow-origin', '*');
    res.headers.set('access-control-allow-headers', 'Content-Type, Authorization, X-Notary-Token');
    res.headers.set('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    return res;
  }
  if (path.startsWith('/api/cal/oauth/')) {
    const cfg = {CAL_DB:db, CAL_OAUTH_ENABLED:env.CAL_OAUTH_ENABLED, CAL_WEBHOOK_SECRET:env.CAL_WEBHOOK_SECRET,
      CAL_LEGACY_WEBHOOK_ENABLED:env.CAL_LEGACY_WEBHOOK_ENABLED,
      CAL_OAUTH_CLIENT_ID:env.CAL_OAUTH_CLIENT_ID, CAL_OAUTH_CLIENT_SECRET:env.CAL_OAUTH_CLIENT_SECRET,
      CAL_OAUTH_REDIRECT_URI:env.CAL_OAUTH_REDIRECT_URI, CAL_TOKEN_ENCRYPTION_KEY:env.CAL_TOKEN_ENCRYPTION_KEY};
    return await handleCalOAuthRoutes(request,url,cfg) ?? miss();
  }
  return await handleCalRoutes(request,url,cal) ?? miss();
}
// Maintenance banner page (served for all app routes while MAINTENANCE_MODE=1).
// APIs and App Link verification files stay up so the flag flips back with one deploy.
const MAINTENANCE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Notary-Log — Down for Maintenance</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
    background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
  .card{max-width:520px;width:100%;background:#1e293b;border-radius:12px;padding:40px 32px;text-align:center;
    border:1px solid #334155}
  h1{font-size:1.5rem;margin:0 0 12px;color:#f8fafc}
  p{font-size:1rem;line-height:1.6;margin:0 0 10px;color:#cbd5e1}
  .note{font-size:.85rem;color:#94a3b8;margin-top:18px}
  .dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#f59e0b;margin-right:8px;
    animation:pulse 1.5s infinite}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
</style></head>
<body><div class="card">
  <h1><span class="dot"></span>Notary-Log is down for maintenance</h1>
  <p>The site is temporarily unavailable while we complete scheduled maintenance.</p>
  <p>We'll be back online shortly.</p>
  <p class="note">Your journal data is safe — it is stored on your own device and is not affected.</p>
  <p class="note">Questions? <a href="mailto:joe@notarylog.net" style="color:#60a5fa">joe@notarylog.net</a></p>
</div></body></html>`;
function maintenanceResponse(): Response {
  return new Response(MAINTENANCE_HTML, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '3600',
    },
  });
}
export default {
  async fetch(request:Request,env:Env):Promise<Response> {
    const url=new URL(request.url), path=url.pathname;
    if (env.MAINTENANCE_MODE === '1' && request.method === 'GET' &&
        path !== '/api' && !path.startsWith('/api/') && !path.startsWith('/.well-known/')) {
      return maintenanceResponse();
    }
    if (env.CAL_DB || env.CAL_ENABLED==='1') {
      if (path.startsWith('/.well-known/')) {
        // Android App Links / Apple Universal Links verification files must be
        // served as static assets in Cal mode; anything else stays a JSON 404.
        if (WELL_KNOWN.has(path)) {
          const asset = await env.ASSETS.fetch(request);
          if (asset.ok) return asset;
        }
        return miss();
      }
      if (path==='/api' || path.startsWith('/api/')) {
        let r:Response;
        try {
          r = env.CAL_DB ? await dispatch(request,url,env,env.CAL_DB) : Response.json({error:'Scheduling unavailable'},{status:503});
        } catch {
          r = Response.json({error:'Scheduling unavailable'},{status:503});
        }
        const out = new Response(r.body,r);
        out.headers.set('Cache-Control','private, no-store');
        out.headers.set('Referrer-Policy','no-referrer');
        out.headers.set('X-Content-Type-Options','nosniff');
        // Native app (Capacitor origin) is cross-origin; the API is token-authenticated
        // (no cookies), so a blanket allow-origin restores the pre-swap CORS contract.
        out.headers.set('Access-Control-Allow-Origin','*');
        return out;
      }
    } else {
      // Separate journal-only distribution, no change to its intake surface.
      // Same JSON 404 / 405-with-Allow contract as Cal mode; unknown /api/*
      // must not fall through to the SPA shell.
      if(path==='/api' || path.startsWith('/api/')) {
        const allow = journalMethods.find(([pattern])=>pattern.test(path))?.[1];
        if (!allow) return miss();
        if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{Allow:allow}});
        if (!allow.split(', ').includes(request.method)) return Response.json({error:'Method not allowed'},{status:405,headers:{Allow:allow}});
      }
      if(path==='/api/feedback') return handleFeedback(request,env);
      if(path==='/api/intake-webhook') return handleIntakeWebhook(request,env);
      if(path==='/api/intake') return handleIntake(request,env);
    }
    return env.ASSETS.fetch(request);
  },
};
