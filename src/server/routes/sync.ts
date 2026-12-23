import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DB } from '../../db/connection.js';
import { recordScrapeRun, saveScrapedAccount } from '../../db/ingestRepo.js';
import type { ScrapedAccount } from '../../ingest/normalize.js';
import { runPipeline } from '../../pipeline.js';

const scrapedAccountSchema = z.object({
  companyId: z.string().min(1).max(64),
  account: z.object({
    accountNumber: z.string().min(1),
    balance: z.number().optional(),
    currency: z.string().optional(),
    cardFrame: z.number().optional(),
    savingsAccount: z.boolean().optional(),
    info: z.record(z.string(), z.unknown()).optional(),
    txns: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
});

const scrapeRunSchema = z.object({
  company: z.string().min(1).max(64),
  startedAt: z.string().min(1),
  success: z.boolean(),
  errorType: z.string().optional(),
  errorMessage: z.string().optional(),
  newTransactions: z.number().int().min(0).optional(),
});

const syncPushSchema = z.object({
  accounts: z.array(scrapedAccountSchema).default([]),
  runs: z.array(scrapeRunSchema).default([]),
  fetchRates: z.boolean().optional(),
});

/**
 * Machine-to-machine sync routes so the home PC can scrape Israeli banks locally
 * (keeping bank credentials and Chrome strictly on the home PC) and push only
 * normalized bank/card results to the 24/7 cloud instance.
 */
export function syncRoutes(app: FastifyInstance, db: DB): void {
  app.get('/api/sync/health', async () => {
    const accountsCount = db.prepare(`SELECT COUNT(*) FROM accounts WHERE active = 1`).pluck().get() as number;
    const lastSyncAt = db.prepare(`SELECT MAX(finished_at) FROM scrape_runs WHERE success = 1`).pluck().get() as string | null;
    return { ok: true, accountsCount, lastSyncAt };
  });

  app.post('/api/sync/push', { bodyLimit: 50 * 1024 * 1024 }, async (req, reply) => {
    const parsed = syncPushSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid sync payload', details: parsed.error.issues.slice(0, 5) });
    }
    const { accounts, runs, fetchRates } = parsed.data;
    const batchId = Number(db.prepare('INSERT INTO scrape_batches DEFAULT VALUES').run().lastInsertRowid);
    const assignBatch = db.prepare('UPDATE transactions SET scrape_batch_id = ? WHERE id = ?');

    const newIds: number[] = [];
    const updatedIds: number[] = [];
    const perCompanyNew = new Map<string, number>();

    db.transaction(() => {
      for (const item of accounts) {
        const saved = saveScrapedAccount(db, item.companyId, item.account as unknown as ScrapedAccount);
        for (const id of saved.insertedIds) assignBatch.run(batchId, id);
        newIds.push(...saved.insertedIds);
        updatedIds.push(...saved.updatedIds);
        perCompanyNew.set(item.companyId, (perCompanyNew.get(item.companyId) ?? 0) + saved.insertedIds.length);
      }
      for (const run of runs) {
        recordScrapeRun(db, {
          company: run.company,
          startedAt: run.startedAt,
          success: run.success,
          errorType: run.errorType,
          errorMessage: run.errorMessage,
          newTransactions: run.newTransactions ?? perCompanyNew.get(run.company) ?? 0,
        });
      }
      db.prepare('UPDATE scrape_batches SET finished_at = CURRENT_TIMESTAMP WHERE id = ?').run(batchId);
    })();

    const categoryApiUrl = (db.prepare(`SELECT value FROM settings WHERE key = 'category_api_url'`).pluck().get() as string | undefined) || undefined;
    const pipeline = await runPipeline(db, {
      txIds: [...new Set([...newIds, ...updatedIds])],
      categoryApiUrl,
      fetchRates: fetchRates ?? true,
    });

    return {
      ok: true,
      batchId,
      accountsSynced: accounts.length,
      newTransactions: newIds.length,
      updatedTransactions: updatedIds.length,
      pipeline,
    };
  });
}
