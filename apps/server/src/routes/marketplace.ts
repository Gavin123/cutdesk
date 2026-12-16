import { loadMarketPartnerCatalog } from '@cutdesk/providers';
import { Hono } from 'hono';
import type { CutDeskAppDeps } from './types.js';

/** 中立开源「模型与算力市场」目录接口（支持远端 JSON 热更新与离线中立回退，零隐私上报） */
export function createMarketplaceRoutes(deps: CutDeskAppDeps): Hono {
  const router = new Hono();

  router.get('/catalog', async (c) => {
    const result = await loadMarketPartnerCatalog({
      registryUrl: deps.config.marketRegistryUrl,
      httpClient: deps.httpClient,
    });
    return c.json({ ok: true, data: result });
  });

  return router;
}
