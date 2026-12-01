import type { Env } from './types';

const COOKIE = 'psh_session';
const SESSION_DAYS = 30;

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function secretOf(env: Env): string | null {
  if (!env.DASHBOARD_PASSWORD) return null;
  return env.SESSION_SECRET || `psh:${env.DASHBOARD_PASSWORD}`;
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function isAuthed(req: Request, env: Env): Promise<boolean> {
  const secret = secretOf(env);
  if (!secret) return false;
  const cookie = req.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(secret, exp));
}

export async function login(req: Request, env: Env): Promise<Response> {
  const secret = secretOf(env);
  if (!secret) return Response.json({ error: '伺服器尚未設定 DASHBOARD_PASSWORD' }, { status: 500 });
  const body = await req.json<{ password?: string }>().catch(() => ({} as { password?: string }));
  // 簡單防暴力破解：每次登入嘗試固定延遲
  await new Promise((r) => setTimeout(r, 400));
  if (!body.password || !safeEqual(body.password, env.DASHBOARD_PASSWORD!)) {
    return Response.json({ error: '密碼錯誤' }, { status: 401 });
  }
  const exp = String(Date.now() + SESSION_DAYS * 86_400_000);
  const value = `${exp}.${await hmac(secret, exp)}`;
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return Response.json({ ok: true }, {
    headers: { 'Set-Cookie': `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}` },
  });
}

export function logout(): Response {
  return Response.json({ ok: true }, { headers: { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` } });
}
