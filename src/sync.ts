/**
 * Home-PC scraper → Cloud sync runner (`npm run sync`).
 * Runs `israeli-bank-scrapers` locally on your home computer so bank logins never
 * leave your machine and Israeli banks see your home IP, then pushes only the
 * scraped accounts/transactions JSON over HTTPS to your 24/7 cloud instance.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as readline from 'node:readline';
import { createScraper, CompanyTypes } from 'israeli-bank-scrapers';
import type { Page } from 'puppeteer';
import { loadConfig } from './config.js';
import { findBrowser, NO_BROWSER } from './browser.js';
import { getDb } from './db/connection.js';
import { recordScrapeRun, saveScrapedAccount } from './db/ingestRepo.js';
import { runPipeline } from './pipeline.js';
import type { ScrapedAccount } from './ingest/normalize.js';

function loadEnvFile(filename: string): void {
  const full = resolve(filename);
  if (!existsSync(full)) return;
  for (const rawLine of readFileSync(full, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

async function promptOtp(company: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(res => {
    rl.question(`\n🔐 Enter SMS OTP for ${company}: `, answer => {
      rl.close();
      res(answer.trim());
    });
  });
}

async function startHapoalimOtpWatcher(page: Page): Promise<void> {
  const maxWait = 90_000;
  let waited = 0;
  while (waited < maxWait) {
    try {
      const otpModal = await page.$('poalim-separated-characters-input');
      if (otpModal) {
        const otp = await promptOtp('hapoalim');
        if (!otp) return;
        const inputs = await page.$$('poalim-separated-characters-input input');
        for (let i = 0; i < Math.min(otp.length, inputs.length); i++) {
          await inputs[i].type(otp[i], { delay: 50 });
        }
        const submitBtn = await page.$('button.btn-red_1');
        if (submitBtn) await submitBtn.click();
        return;
      }
      const url = page.url();
      if (!url.includes('login') && !url.includes('auth')) return;
    } catch {
      // navigation in progress
    }
    await new Promise(r => setTimeout(r, 1000));
    waited += 1000;
  }
}

async function main(): Promise<void> {
  loadEnvFile('.env.sync');
  const cloudUrl = (process.env.CLOUD_URL || '').trim().replace(/\/$/, '');
  const syncToken = (process.env.SYNC_TOKEN || '').trim();
  if (!cloudUrl || !syncToken) {
    console.error('Missing CLOUD_URL or SYNC_TOKEN. Copy .env.sync.example to .env.sync and fill both values.');
    process.exitCode = 1;
    return;
  }

  console.log(`Checking cloud server ${cloudUrl}...`);
  const healthRes = await fetch(`${cloudUrl}/api/sync/health`, {
    headers: { authorization: `Bearer ${syncToken}` },
  });
  if (!healthRes.ok) {
    const msg = await healthRes.text().catch(() => healthRes.statusText);
    console.error(`Cloud sync auth/health check failed (${healthRes.status}): ${msg}`);
    process.exitCode = 1;
    return;
  }
  const health = await healthRes.json() as { accountsCount: number; lastSyncAt: string | null };
  console.log(`Cloud connected ✓ (active accounts: ${health.accountsCount}, last sync: ${health.lastSyncAt ?? 'never'})`);

  const config = await loadConfig();
  const browser = await findBrowser();
  if (!browser) throw new Error(NO_BROWSER);

  const startDate = process.env.SCRAPE_FROM ? new Date(`${process.env.SCRAPE_FROM}T00:00:00`) : new Date();
  if (Number.isNaN(startDate.getTime())) throw new Error(`SCRAPE_FROM is not a valid date: ${process.env.SCRAPE_FROM}`);
  if (!process.env.SCRAPE_FROM) startDate.setMonth(startDate.getMonth() - 3);
  const only = process.env.SCRAPE_ONLY?.split(',').map(s => s.trim()).filter(Boolean);

  const accountsPayload: { companyId: string; account: ScrapedAccount }[] = [];
  const runsPayload: { company: string; startedAt: string; success: boolean; errorType?: string; errorMessage?: string }[] = [];

  for (const entry of config.accounts) {
    if (only && !only.includes(entry.companyId)) continue;
    const startedAt = new Date().toISOString();
    console.log(`\nScraping ${entry.companyId}...`);
    try {
      const scraper = createScraper({
        companyId: CompanyTypes[entry.companyId],
        startDate,
        futureMonthsToScrape: 2,
        additionalTransactionInformation: false,
        includeRawTransaction: true,
        verbose: false,
        combineInstallments: false,
        showBrowser: process.env.SHOW_BROWSER !== '0',
        timeout: 120_000,
        defaultTimeout: 120_000,
        navigationRetryCount: 1,
        executablePath: browser.path,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-infobars',
          '--disable-dev-shm-usage',
          '--window-size=1920,1080',
        ],
        preparePage: async (page: Page) => {
          const ua = await page.browser().userAgent();
          await page.setUserAgent(ua.replace('HeadlessChrome', 'Chrome'));
          await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
            Object.defineProperty(navigator, 'languages', { get: () => ['he-IL', 'he', 'en-US', 'en'] });
          });
          await page.setExtraHTTPHeaders({ 'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7' });
          if (entry.companyId === 'hapoalim') startHapoalimOtpWatcher(page).catch(() => {});
        },
      });

      const result = await scraper.scrape(entry.credentials as never);
      if (!result.success) {
        console.error(`  ✗ ${entry.companyId}: ${result.errorType} ${result.errorMessage ?? ''}`);
        runsPayload.push({ company: entry.companyId, startedAt, success: false, errorType: result.errorType, errorMessage: result.errorMessage });
        continue;
      }

      const scraped = (result.accounts ?? []) as unknown as ScrapedAccount[];
      for (const acc of scraped) {
        accountsPayload.push({ companyId: entry.companyId, account: acc });
        console.log(`  ✓ ${entry.companyId}:${acc.accountNumber} — ${acc.txns?.length ?? 0} rows`);
      }
      runsPayload.push({ company: entry.companyId, startedAt, success: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ✗ ${entry.companyId}: ${msg}`);
      runsPayload.push({ company: entry.companyId, startedAt, success: false, errorType: 'EXCEPTION', errorMessage: msg });
    }
  }

  // Optional local backup mirror
  if (process.env.SYNC_SAVE_LOCAL === '1' && accountsPayload.length) {
    const db = getDb();
    const ids: number[] = [];
    db.transaction(() => {
      for (const item of accountsPayload) {
        const res = saveScrapedAccount(db, item.companyId, item.account);
        ids.push(...res.insertedIds, ...res.updatedIds);
      }
      for (const r of runsPayload) recordScrapeRun(db, r);
    })();
    await runPipeline(db, { txIds: [...new Set(ids)], categoryApiUrl: config.categoryApiUrl });
    console.log('Local bank.db backup updated ✓');
  }

  console.log(`\nPushing ${accountsPayload.length} accounts to ${cloudUrl}...`);
  const pushRes = await fetch(`${cloudUrl}/api/sync/push`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${syncToken}`,
    },
    body: JSON.stringify({ accounts: accountsPayload, runs: runsPayload }),
  });
  if (!pushRes.ok) {
    const errText = await pushRes.text().catch(() => pushRes.statusText);
    console.error(`Push failed (${pushRes.status}): ${errText}`);
    process.exitCode = 1;
    return;
  }
  const summary = await pushRes.json() as {
    batchId: number;
    accountsSynced: number;
    newTransactions: number;
    updatedTransactions: number;
  };
  console.log(
    `Cloud sync done ✓ (batch #${summary.batchId}: ${summary.accountsSynced} accounts, ${summary.newTransactions} new, ${summary.updatedTransactions} updated)`,
  );
}

main().catch(err => {
  console.error('Sync failed:', err);
  process.exitCode = 1;
});
