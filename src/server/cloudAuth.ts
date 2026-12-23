import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface CloudUser {
  email: string;
  name: string;
  picture?: string;
}

export interface CloudAuthConfig {
  publicUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  sessionSecret: string;
  allowedEmails: Set<string>;
  syncToken?: string;
  /** Injectable token/userinfo exchange for unit tests */
  exchangeCode?: (code: string, redirectUri: string) => Promise<CloudUser>;
}

const SESSION_COOKIE = 'familycfo_session';
const STATE_COOKIE = 'familycfo_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

interface SessionPayload extends CloudUser {
  iat: number;
  exp: number;
}

export function signSession(user: CloudUser, secret: string, ttlMs = SESSION_TTL_MS): string {
  const now = Date.now();
  const payload: SessionPayload = { ...user, iat: now, exp: now + ttlMs };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySession(token: string | undefined, secret: string, allowedEmails: Set<string>): CloudUser | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!data || typeof data.email !== 'string' || typeof data.exp !== 'number') return null;
    if (Date.now() >= data.exp) return null;
    if (!allowedEmails.has(data.email.toLowerCase())) return null;
    return { email: data.email.toLowerCase(), name: data.name || data.email, picture: data.picture };
  } catch {
    return null;
  }
}

export function verifySyncToken(authHeader: string | undefined, syncToken: string | undefined): boolean {
  if (!syncToken || !authHeader) return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  return provided.length > 0 && safeEqual(provided, syncToken);
}

export function loadCloudConfigFromEnv(): CloudAuthConfig | null {
  if (process.env.CLOUD_MODE !== '1') return null;
  const publicUrl = (process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
  const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const googleClientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const sessionSecret = (process.env.SESSION_SECRET || '').trim();
  const rawEmails = (process.env.ALLOWED_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const syncToken = (process.env.SYNC_TOKEN || '').trim() || undefined;

  const missing: string[] = [];
  if (!publicUrl || !/^https?:\/\/.+/.test(publicUrl)) missing.push('PUBLIC_URL');
  if (!googleClientId) missing.push('GOOGLE_CLIENT_ID');
  if (!googleClientSecret) missing.push('GOOGLE_CLIENT_SECRET');
  if (sessionSecret.length < 32) missing.push('SESSION_SECRET (min 32 chars)');
  if (rawEmails.length === 0) missing.push('ALLOWED_EMAILS');
  if (missing.length) {
    throw new Error(`CLOUD_MODE=1 requires environment variables: ${missing.join(', ')}`);
  }

  return {
    publicUrl,
    googleClientId,
    googleClientSecret,
    sessionSecret,
    allowedEmails: new Set(rawEmails),
    syncToken,
  };
}

async function defaultExchangeGoogleCode(
  code: string,
  redirectUri: string,
  clientId: string,
  clientSecret: string,
): Promise<CloudUser> {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) {
    const body = await tokenRes.text().catch(() => '');
    throw new Error(`Google token exchange failed (${tokenRes.status}): ${body.slice(0, 200)}`);
  }
  const tokens = await tokenRes.json() as { access_token?: string };
  if (!tokens.access_token) throw new Error('Google did not return an access_token');

  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!userRes.ok) throw new Error(`Google userinfo failed (${userRes.status})`);
  const info = await userRes.json() as { email?: string; email_verified?: boolean; name?: string; picture?: string };
  if (!info.email || !info.email_verified) throw new Error('Google account email is missing or unverified');
  return { email: info.email.toLowerCase(), name: info.name || info.email, picture: info.picture };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function renderLoginPage(opts: { error?: string; forbiddenEmail?: string } = {}): string {
  const alertHtml = opts.forbiddenEmail
    ? `<div class="alert" role="alert">החשבון <strong dir="ltr">${escapeHtml(opts.forbiddenEmail)}</strong> אינו מורשה לגשת למערכת זו.<br>הגישה מוגבלת לחשבונות המשפחה בלבד.</div>`
    : opts.error
      ? `<div class="alert" role="alert">${escapeHtml(opts.error)}</div>`
      : '';
  return `<!doctype html>
<html lang="he" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0f172a" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <title>הכספים של הבית · התחברות</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px;
      font-family: 'Heebo', system-ui, -apple-system, 'Segoe UI', sans-serif;
      background: radial-gradient(circle at 20% 20%, rgba(79,70,229,0.16), transparent 55%),
                  radial-gradient(circle at 80% 80%, rgba(16,185,129,0.14), transparent 55%),
                  #0b1120;
      color: #f8fafc;
    }
    .card {
      width: 100%; max-width: 400px; padding: 32px 28px; border-radius: 20px;
      background: rgba(15, 23, 42, 0.85); backdrop-filter: blur(18px);
      border: 1px solid rgba(148, 163, 184, 0.2);
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .logo {
      width: 56px; height: 56px; margin: 0 auto 18px; border-radius: 16px;
      display: grid; place-items: center; font-size: 26px; font-weight: 800; color: #fff;
      background: linear-gradient(135deg, #6366f1, #3b82f6 55%, #10b981);
      box-shadow: 0 12px 30px rgba(99, 102, 241, 0.35);
    }
    h1 { margin: 0 0 8px; font-size: 1.5rem; font-weight: 700; }
    p { margin: 0 0 24px; color: #94a3b8; font-size: 0.95rem; line-height: 1.5; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 12px;
      width: 100%; padding: 13px 18px; border-radius: 12px; border: 0;
      background: #ffffff; color: #0f172a; font: inherit; font-weight: 600; font-size: 1rem;
      text-decoration: none; cursor: pointer; transition: transform .15s ease, box-shadow .15s ease;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
    }
    .btn:hover { transform: translateY(-1px); box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35); }
    .alert {
      margin-bottom: 18px; padding: 12px 14px; border-radius: 12px; font-size: 0.875rem; line-height: 1.5;
      background: rgba(244, 63, 94, 0.14); border: 1px solid rgba(244, 63, 94, 0.35); color: #fecdd3;
    }
    .foot { margin-top: 20px; font-size: 0.78rem; color: #64748b; }
  </style>
</head>
<body>
  <main class="card">
    <div class="logo" aria-hidden="true">₪</div>
    <h1>הכספים של הבית</h1>
    <p>תזרים, תחזית ותקציב משפחתי מאובטח.<br>הגישה מותרת רק לחשבונות Google המורשים.</p>
    ${alertHtml}
    <a class="btn" href="/auth/google">
      <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
      </svg>
      התחברות עם Google
    </a>
    <div class="foot">פרטי הבנק נשארים מקומית במחשב הביתי בלבד</div>
  </main>
</body>
</html>`;
}

const PUBLIC_PATHS = new Set([
  '/login',
  '/healthz',
  '/auth/google',
  '/auth/google/callback',
  '/auth/me',
  '/auth/logout',
  '/manifest.webmanifest',
  '/sw.js',
  '/icon.png',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/favicon.ico',
]);

function isBlockedInCloud(method: string, path: string): boolean {
  if (/^\/api\/(?:mobile|browser|agent)(?:\/|$)/i.test(path)) return true;
  if (method !== 'GET' && /^\/api\/scrape(?:\/|$)/i.test(path)) return true;
  return false;
}

export function registerCloudAuth(app: FastifyInstance, config: CloudAuthConfig): void {
  const publicOrigin = new URL(config.publicUrl).origin;
  const isHttps = config.publicUrl.startsWith('https://');
  const cookieSecurity = isHttps ? 'Secure; ' : '';
  const redirectUri = `${config.publicUrl}/auth/google/callback`;

  const userFromRequest = (req: FastifyRequest): CloudUser | null => {
    const cookies = parseCookies(req.headers.cookie);
    return verifySession(cookies[SESSION_COOKIE], config.sessionSecret, config.allowedEmails);
  };

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');

    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url, publicOrigin).pathname);
    } catch {
      return reply.code(400).send({ error: 'invalid path' });
    }

    if (PUBLIC_PATHS.has(path)) return;

    // Machine-to-machine sync endpoint from the home PC
    if (path.startsWith('/api/sync/')) {
      if (!config.syncToken) {
        return reply.code(503).send({ error: 'SYNC_TOKEN is not configured on this server' });
      }
      if (!verifySyncToken(req.headers.authorization, config.syncToken)) {
        return reply.code(401).send({ error: 'invalid sync token' });
      }
      return;
    }

    if (isBlockedInCloud(req.method, path)) {
      return reply.code(403).send({ error: 'פעולה זו זמינה רק בהרצה מקומית; בענן הנתונים מסתנכרנים מהמחשב הביתי' });
    }

    // Same-origin CSRF protection on mutating API calls
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin && req.headers.origin !== publicOrigin) {
      return reply.code(403).send({ error: 'same-origin requests only' });
    }

    const user = userFromRequest(req);
    if (!user) {
      if (path.startsWith('/api/')) {
        return reply.code(401).send({ error: 'נדרשת התחברות' });
      }
      return reply.redirect('/login');
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/login', async (req, reply) => {
    if (userFromRequest(req)) return reply.redirect('/');
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(renderLoginPage());
  });

  app.get('/auth/me', async req => ({
    cloudMode: true,
    user: userFromRequest(req),
  }));

  app.get('/auth/google', async (_req, reply) => {
    const state = randomBytes(24).toString('base64url');
    reply.header('set-cookie', `${STATE_COOKIE}=${state}; ${cookieSecurity}HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=600`);
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', config.googleClientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('prompt', 'select_account');
    url.searchParams.set('state', state);
    return reply.redirect(url.toString());
  });

  app.get('/auth/google/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string };
    const cookies = parseCookies(req.headers.cookie);
    const savedState = cookies[STATE_COOKIE];
    reply.header('set-cookie', `${STATE_COOKIE}=; ${cookieSecurity}HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=0`);

    if (q.error) {
      return reply.code(400).type('text/html; charset=utf-8').send(renderLoginPage({ error: 'ההתחברות בוטלה. נסו שוב.' }));
    }
    if (!q.code || !q.state || !savedState || !safeEqual(q.state, savedState)) {
      return reply.code(400).type('text/html; charset=utf-8').send(renderLoginPage({ error: 'פג תוקף בקשת ההתחברות. נסו שוב.' }));
    }

    try {
      const user = config.exchangeCode
        ? await config.exchangeCode(q.code, redirectUri)
        : await defaultExchangeGoogleCode(q.code, redirectUri, config.googleClientId, config.googleClientSecret);

      if (!config.allowedEmails.has(user.email.toLowerCase())) {
        return reply.code(403).type('text/html; charset=utf-8').send(renderLoginPage({ forbiddenEmail: user.email }));
      }

      const token = signSession(user, config.sessionSecret);
      reply.header(
        'set-cookie',
        `${SESSION_COOKIE}=${token}; ${cookieSecurity}HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      );
      return reply.redirect('/');
    } catch (err) {
      app.log.error(err, 'Google OAuth callback failed');
      return reply.code(500).type('text/html; charset=utf-8').send(renderLoginPage({ error: 'שגיאה באימות מול Google. נסו שוב.' }));
    }
  });

  app.post('/auth/logout', async (_req, reply) => {
    reply.header('set-cookie', `${SESSION_COOKIE}=; ${cookieSecurity}HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true };
  });
}

export function registerLocalAuthMeta(app: FastifyInstance): void {
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/auth/me', async () => ({ cloudMode: false, user: null }));
}
