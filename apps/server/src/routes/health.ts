import { Hono } from 'hono';
import type { CutDeskAppDeps } from './types.js';

/** 创建服务健康与运行指标路由 */
export function createHealthRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const journalMode = deps.sqlite.pragma('journal_mode', { simple: true }) as string;
    const { items, diagnostics } = deps.skillLoader.listSkillCatalogWithDiagnostics();
    return c.json({
      ok: true,
      data: {
        status: 'ok',
        version: '0.1.0',
        serverTime: new Date().toISOString(),
        sqliteJournalMode: journalMode,
        sseSubscribers: deps.sseHub.getSubscriberCount(),
        registeredProviders: deps.providerRegistry.list().map((p) => p.id),
        builtinSkillsCount: items.length,
        skillDiagnosticsCount: diagnostics.length,
      },
    });
  });

  return router;
}
