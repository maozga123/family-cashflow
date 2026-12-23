import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/connection.js';
import { buildApp } from '../src/server/app.js';
import { signSession, type CloudAuthConfig } from '../src/server/cloudAuth.js';

const SECRET = 'a'.repeat(48);
const SYNC_TOKEN = 'sync-secret-token-1234567890abcdef';

function makeConfig(overrides: Partial<CloudAuthConfig> = {}): CloudAuthConfig {
  return {
    publicUrl: 'https://cashflow.example.com',
    googleClientId: 'test-client-id',
    googleClientSecret: 'test-client-secret',
    sessionSecret: SECRET,
    allowedEmails: new Set(['husband@gmail.com', 'wife@gmail.com']),
    syncToken: SYNC_TOKEN,
    ...overrides,
  };
}

describe('cloud auth & email allowlist', () => {
  it('blocks unauthenticated requests and redirects browser routes to /login', async () => {
    const db = openDb(':memory:');
    const app = buildApp(db, { cloudAuth: makeConfig() });

    const apiRes = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(apiRes.statusCode).toBe(401);

    const pageRes = await app.inject({ method: 'GET', url: '/' });
    expect(pageRes.statusCode).toBe(302);
    expect(pageRes.headers.location).toBe('/login');

    const loginRes = await app.inject({ method: 'GET', url: '/login' });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.body).toContain('/auth/google');

    const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);

    await app.close();
    db.close();
  });

  it('allows only allowlisted emails via Google OAuth callback and rejects others with 403', async () => {
    const db = openDb(':memory:');
    let returnedEmail = 'stranger@gmail.com';
    const app = buildApp(db, {
      cloudAuth: makeConfig({
        exchangeCode: async () => ({ email: returnedEmail, name: 'Test User' }),
      }),
    });

    // Step 1: start OAuth flow to get state cookie
    const start1 = await app.inject({ method: 'GET', url: '/auth/google' });
    expect(start1.statusCode).toBe(302);
    const state1 = new URL(start1.headers.location as string).searchParams.get('state')!;
    const stateCookie1 = (start1.headers['set-cookie'] as string).split(';')[0];

    // Step 2: unauthorized email is denied with 403
    const denied = await app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=abc&state=${state1}`,
      headers: { cookie: stateCookie1 },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toContain('stranger@gmail.com');

    // Step 3: allowlisted email gets signed session cookie and can access /api/meta
    returnedEmail = 'Wife@Gmail.com';
    const start2 = await app.inject({ method: 'GET', url: '/auth/google' });
    const state2 = new URL(start2.headers.location as string).searchParams.get('state')!;
    const stateCookie2 = (start2.headers['set-cookie'] as string).split(';')[0];
    const allowed = await app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=xyz&state=${state2}`,
      headers: { cookie: stateCookie2 },
    });
    expect(allowed.statusCode).toBe(302);
    expect(allowed.headers.location).toBe('/');
    const setCookies = Array.isArray(allowed.headers['set-cookie'])
      ? allowed.headers['set-cookie']
      : [allowed.headers['set-cookie'] as string];
    const sessionCookie = setCookies.find(c => c.startsWith('familycfo_session='))!.split(';')[0];

    const metaRes = await app.inject({ method: 'GET', url: '/api/meta', headers: { cookie: sessionCookie } });
    expect(metaRes.statusCode).toBe(200);

    const meRes = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: sessionCookie } });
    expect(meRes.json()).toEqual({
      cloudMode: true,
      user: { email: 'wife@gmail.com', name: 'Test User' },
    });

    // Local-only endpoints stay blocked in cloud mode even when authenticated
    const scrapePost = await app.inject({
      method: 'POST',
      url: '/api/scrape',
      headers: { cookie: sessionCookie, origin: 'https://cashflow.example.com' },
      payload: {},
    });
    expect(scrapePost.statusCode).toBe(403);

    await app.close();
    db.close();
  });

  it('rejects tampered or disallowed session cookies', async () => {
    const db = openDb(':memory:');
    const app = buildApp(db, { cloudAuth: makeConfig() });

    const validForStranger = signSession({ email: 'other@gmail.com', name: 'Other' }, SECRET);
    const res1 = await app.inject({ method: 'GET', url: '/api/meta', headers: { cookie: `familycfo_session=${validForStranger}` } });
    expect(res1.statusCode).toBe(401);

    const validForOwner = signSession({ email: 'husband@gmail.com', name: 'Owner' }, SECRET);
    const res2 = await app.inject({ method: 'GET', url: '/api/meta', headers: { cookie: `familycfo_session=${validForOwner}tampered` } });
    expect(res2.statusCode).toBe(401);

    await app.close();
    db.close();
  });

  it('authenticates /api/sync/push with SYNC_TOKEN and ingests accounts without touching manual edits', async () => {
    const db = openDb(':memory:');
    const app = buildApp(db, { cloudAuth: makeConfig() });

    const unauth = await app.inject({ method: 'POST', url: '/api/sync/push', payload: { accounts: [], runs: [] } });
    expect(unauth.statusCode).toBe(401);

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/sync/push',
      headers: { authorization: 'Bearer wrong-token' },
      payload: { accounts: [], runs: [] },
    });
    expect(wrong.statusCode).toBe(401);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/sync/push',
      headers: { authorization: `Bearer ${SYNC_TOKEN}` },
      payload: {
        fetchRates: false,
        accounts: [
          {
            companyId: 'leumi',
            account: {
              accountNumber: '123456',
              balance: 14500,
              currency: 'ILS',
              txns: [
                {
                  identifier: 'tx-1001',
                  date: '2026-12-10T00:00:00.000Z',
                  processedDate: '2026-12-10T00:00:00.000Z',
                  description: 'שופרסל דיל',
                  originalAmount: -320.5,
                  originalCurrency: 'ILS',
                  chargedAmount: -320.5,
                  chargedCurrency: 'ILS',
                  status: 'completed',
                  type: 'normal',
                },
              ],
            },
          },
        ],
        runs: [{ company: 'leumi', startedAt: new Date().toISOString(), success: true }],
      },
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.ok).toBe(true);
    expect(body.newTransactions).toBe(1);

    // Verify synced transaction is visible in DB
    const count = db.prepare(`SELECT COUNT(*) FROM transactions WHERE account_id = 'leumi:123456'`).pluck().get();
    expect(count).toBe(1);

    await app.close();
    db.close();
  });
});
