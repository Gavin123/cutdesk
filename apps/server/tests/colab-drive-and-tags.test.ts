import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeHttpClientPort, SafeHttpRequest, SafeHttpResponse } from '@cutdesk/providers';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createCutDeskServer } from '../src/app.js';
import { COLAB_PROVIDER_ID, resetColabBridgeRuntime } from '../src/colab/colab-bridge.js';
import { COLAB_MODEL_CATALOG, COLAB_QUICK_COMBOS, getColabCatalogSnapshot } from '../src/colab/colab-catalog.js';
import {
  clearColabDriveTokenCache,
  parseRcloneDriveConfig,
  scanColabDriveModels,
  syncColabDriveCustomWorkflows,
} from '../src/colab/colab-drive.js';
import { ColabCustomWorkflowMetaSchema } from '../src/colab/colab-types.js';
import { parseColabBundle, saveColabRcloneConf, saveColabSuiteConfig } from '../src/colab/colab-vault.js';
import {
  discoverCustomColabWorkflows,
  getCustomWorkflowSpecGuide,
  listMergedColabWorkflows,
  normalizeCustomMetaInput,
  resolveCustomWorkflowsDir,
  resolveDriveCustomWorkflowsDir,
  saveCustomColabWorkflow,
} from '../src/colab/colab-workflows.js';
import { providerConfigs } from '../src/db/schema/foundation.js';
import { createColabRoutes } from '../src/routes/colab.js';
import type { CutDeskAppDeps } from '../src/routes/types.js';
import { loadOrCreateSecretKey } from '../src/security/crypto.js';
import { normalizeColabSuiteFromSeed } from '../src/security/private-seed-colab.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'cutdesk-colab-drive-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockHttp(handler: (req: SafeHttpRequest) => SafeHttpResponse | Promise<SafeHttpResponse>): SafeHttpClientPort {
  return {
    async request(req) {
      return handler(req);
    },
  };
}

function jsonResp(data: unknown, status = 200): SafeHttpResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify(data),
  };
}

function createHarness(httpClient?: SafeHttpClientPort) {
  const dataDir = createTempDir();
  const server = createCutDeskServer({
    dataDir,
    dbPath: path.join(dataDir, 'cutdesk.db'),
    logLevel: 'silent',
    sseOptions: { heartbeatIntervalMs: 0 },
    httpClient,
  });
  const masterKey = loadOrCreateSecretKey(dataDir, server.config.secretKey);
  const deps: CutDeskAppDeps = {
    config: server.config,
    sqlite: server.sqlite,
    db: server.db,
    logger: server.logger,
    masterKey,
    httpClient: httpClient ?? makeMockHttp(() => jsonResp({})),
    mediaProcessor: server.mediaIngest.createMediaProcessorPort(),
    s3Staging: {
      async uploadObject() {
        return { publicUrl: 'https://example.invalid/unused' };
      },
    },
    providerRegistry: server.providerRegistry,
    skillLoader: server.skillLoader,
    taskRunner: server.taskRunner,
    directorRegistry: server.directorRegistry,
    uiStateCache: server.uiStateCache,
    mediaIngest: server.mediaIngest,
    mediaGc: server.mediaGc,
    sseHub: server.sseHub,
    jobEngine: server.jobEngine,
    commandDispatcher: server.commandDispatcher,
    toolExporter: server.toolExporter,
  };
  const colabApp = new Hono();
  colabApp.route('/api/v1/colab', createColabRoutes(deps));
  return { dataDir, server, masterKey, colabApp };
}

const VALID_WORKFLOW_JSON = {
  '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{PROMPT}}' } },
  '2': { class_type: 'KSampler', inputs: { steps: '{{STEPS}}', seed: '{{SEED}}' } },
};

afterEach(() => {
  resetColabBridgeRuntime();
  clearColabDriveTokenCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Colab 18+ 分级标签体系、双目录自定义发现、Google Drive 直连同步与权重扫描', () => {
  it('14 套内置分级/擅长/调参完整、快捷组合预设齐备、规范指南含全量字段与占位符', () => {
    expect(COLAB_MODEL_CATALOG).toHaveLength(14);
    for (const item of COLAB_MODEL_CATALOG) {
      expect(item.adultLevel).toBe(item.family === 'MiniMax-H3' ? 'capable' : 'general');
      expect(item.strengths && item.strengths.length > 6).toBe(true);
      expect(item.tips && item.tips.length > 6).toBe(true);
    }

    const snap = getColabCatalogSnapshot();
    expect(snap.quickCombos).toBe(COLAB_QUICK_COMBOS);
    const comboPairs = snap.quickCombos.map((c) => c.modes.join('+'));
    expect(comboPairs).toEqual(
      expect.arrayContaining([
        'sdxl_lustify_v9_t2i+h3_easy_ref2v_v11_8step',
        'sdxl_lustify_v9_t2i+smoothmix_wan22_i2v',
        'h3_easy_ref2v_v11_8step+smoothmix_wan22_i2v',
        'smoothmix_wan22_i2v+smoothmix_wan22_t2v',
        'flux_dev_t2i+h3_easy_selflift',
      ]),
    );

    const guide = getCustomWorkflowSpecGuide();
    expect(guide.metaFields.map((f) => f.field)).toEqual(expect.arrayContaining(['adultLevel', 'strengths', 'tips']));
    expect(guide.placeholders.map((p) => p.token)).toEqual(
      expect.arrayContaining([
        '{{PROMPT}}',
        '{{NEGATIVE_PROMPT}}',
        '{{WIDTH}}',
        '{{HEIGHT}}',
        '{{STEPS}}',
        '{{SEED}}',
        '{{FILENAME_PREFIX}}',
        '{{IMAGE_1}}',
        '{{IMAGE_2}}',
        '{{IMAGE_3}}',
        '{{IMAGE_4}}',
        '{{SECONDS}}',
        '{{FPS}}',
        '{{LENGTH}}',
        '{{FIRST_FRAME}}',
        '{{REF_IMAGE_1}}',
      ]),
    );
  });

  it('双目录发现优先级（本地覆写 Drive）、adult_level/strengths/tips 归一化与自动推导及 tags 上限校验', () => {
    const dataDir = createTempDir();
    const driveDir = resolveDriveCustomWorkflowsDir(dataDir);
    const localDir = resolveCustomWorkflowsDir(dataDir);
    fs.mkdirSync(driveDir, { recursive: true });
    fs.mkdirSync(localDir, { recursive: true });

    // 1) Drive 目录：显式蛇形 adult_level + strengths + tips
    fs.writeFileSync(
      path.join(driveDir, 'sdxl_lustify_v9_t2i.meta.json'),
      JSON.stringify({
        id: 'sdxl_lustify_v9_t2i',
        label: 'Lustify v9 写实生图',
        media_type: 'image',
        family: 'SDXL',
        adult_level: 'nsfw',
        strengths: '高质感 18+ 写实人像与肤质细节',
        tips: '推荐 28 步搭配自然光影描述',
        tags: ['18+', '写实人像', 'SDXL'],
        required_models: ['checkpoints/lustifySDXLNSFW_v9.safetensors'],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(driveDir, 'sdxl_lustify_v9_t2i.json'), JSON.stringify(VALID_WORKFLOW_JSON), 'utf8');

    // 2) Drive 目录：未显式提供 adult_level，验证按 tags(成人/nsfw) 与 family(H3) 自动推导
    fs.writeFileSync(
      path.join(driveDir, 'smoothmix_wan22_i2v.meta.json'),
      JSON.stringify({
        id: 'smoothmix_wan22_i2v',
        label: 'SmoothMix Wan2.2 I2V (Drive)',
        media_type: 'video',
        family: 'Wan-2.2',
        tags: ['成人向', '高动态'],
        required_models: ['diffusion_models/smoothmix_wan22_i2v.safetensors'],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(driveDir, 'smoothmix_wan22_i2v.json'), JSON.stringify(VALID_WORKFLOW_JSON), 'utf8');

    fs.writeFileSync(
      path.join(driveDir, 'custom_h3_auto.meta.json'),
      JSON.stringify({
        id: 'custom_h3_auto',
        label: 'H3 自动分级测试',
        media_type: 'video',
        family: 'MiniMax-H3',
        tags: ['剧情'],
        required_models: ['diffusion_models/h3_i2v_fp8.safetensors'],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(driveDir, 'custom_h3_auto.json'), JSON.stringify(VALID_WORKFLOW_JSON), 'utf8');

    // 3) 本地目录同 ID 覆写 smoothmix_wan22_i2v
    saveCustomColabWorkflow(dataDir, {
      meta: {
        id: 'smoothmix_wan22_i2v',
        label: 'SmoothMix Wan2.2 I2V (本地精调)',
        mediaType: 'video',
        family: 'Wan-2.2',
        adultLevel: 'nsfw',
        strengths: '本地精调版更稳帧率',
        tips: '步数设为 16',
        tags: ['NSFW', '本地精调'],
        requiredModels: ['diffusion_models/smoothmix_wan22_i2v.safetensors'],
      },
      workflowJson: VALID_WORKFLOW_JSON,
    });

    const discovered = discoverCustomColabWorkflows(dataDir);
    const lustify = discovered.find((w) => w.id === 'sdxl_lustify_v9_t2i')!;
    expect(lustify.source).toBe('custom_drive');
    expect(lustify.adultLevel).toBe('nsfw');
    expect(lustify.strengths).toContain('写实人像');
    expect(lustify.tips).toContain('28 步');

    const h3Auto = discovered.find((w) => w.id === 'custom_h3_auto')!;
    expect(h3Auto.source).toBe('custom_drive');
    expect(h3Auto.adultLevel).toBe('capable');

    const overridden = discovered.find((w) => w.id === 'smoothmix_wan22_i2v')!;
    expect(overridden.source).toBe('custom_local');
    expect(overridden.name).toBe('SmoothMix Wan2.2 I2V (本地精调)');
    expect(overridden.strengths).toBe('本地精调版更稳帧率');

    // 4) tags 上限为 8，超出 8 个应抛 Zod 校验错
    expect(() =>
      ColabCustomWorkflowMetaSchema.parse(
        normalizeCustomMetaInput({
          id: 'too_many_tags',
          label: '标签超限',
          media_type: 'image',
          tags: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'],
          required_models: ['checkpoints/a.safetensors'],
        }),
      ),
    ).toThrow();
  });

  it('Google Drive API v3 令牌自动刷新、拉取自定义工作流、清理孤立缓存、不触碰本地目录并扫描权重就绪度', async () => {
    let oauthCalls = 0;
    let sawTeamDriveQuery = false;

    const lustifyMeta = {
      id: 'sdxl_lustify_v9_t2i',
      label: 'Lustify v9 写实定妆',
      media_type: 'image',
      family: 'SDXL',
      adult_level: 'nsfw',
      strengths: '写实人像肤质细腻',
      tips: 'CFG 5.5 步数 28',
      tags: ['18+', 'SDXL'],
      required_models: ['checkpoints/lustifySDXLNSFW_v9.safetensors', 'vae/sdxl_vae.safetensors'],
    };

    const httpClient = makeMockHttp((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        const form = new URLSearchParams(req.body ?? '');
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe('mock_drive_refresh_token');
        return jsonResp({ access_token: 'mock_fresh_drive_token', expires_in: 3600 });
      }

      const url = new URL(req.url);
      expect(req.headers?.Authorization).toBe('Bearer mock_fresh_drive_token');

      if (url.pathname === '/drive/v3/files') {
        expect(url.searchParams.get('supportsAllDrives')).toBe('true');
        expect(url.searchParams.get('includeItemsFromAllDrives')).toBe('true');
        if (url.searchParams.get('corpora') === 'drive' && url.searchParams.get('driveId') === '0ATeamDriveMock') {
          sawTeamDriveQuery = true;
        }
        const q = url.searchParams.get('q') ?? '';
        // 逐级文件夹定位：Colab -> ComfyUI -> workflows -> custom / models
        if (q.includes("name = 'Colab'") && q.includes("'0ATeamDriveMock' in parents")) {
          return jsonResp({ files: [{ id: 'dir_colab', name: 'Colab' }] });
        }
        if (q.includes("name = 'ComfyUI'") && q.includes("'dir_colab' in parents")) {
          return jsonResp({ files: [{ id: 'dir_comfy', name: 'ComfyUI' }] });
        }
        if (q.includes("name = 'workflows'") && q.includes("'dir_comfy' in parents")) {
          return jsonResp({ files: [{ id: 'dir_workflows', name: 'workflows' }] });
        }
        if (q.includes("name = 'custom'") && q.includes("'dir_workflows' in parents")) {
          return jsonResp({ files: [{ id: 'dir_custom', name: 'custom' }] });
        }
        if (q.includes("'dir_custom' in parents")) {
          return jsonResp({
            files: [
              { id: 'f_meta', name: 'sdxl_lustify_v9_t2i.meta.json', size: '512', mimeType: 'application/json' },
              { id: 'f_tpl', name: 'sdxl_lustify_v9_t2i.json', size: '384', mimeType: 'application/json' },
              { id: 'f_evil', name: '../escape.json', size: '100', mimeType: 'application/json' },
              { id: 'f_huge', name: 'huge_file.json', size: String(5 * 1024 * 1024), mimeType: 'application/json' },
              { id: 'f_readme', name: 'README.md', size: '128', mimeType: 'text/markdown' },
            ],
          });
        }
        // models 权重扫描
        if (q.includes("name = 'models'") && q.includes("'dir_comfy' in parents")) {
          return jsonResp({ files: [{ id: 'dir_models', name: 'models' }] });
        }
        if (q.includes("'dir_models' in parents")) {
          return jsonResp({
            files: [
              { id: 'cat_ckpt', name: 'checkpoints' },
              { id: 'cat_diff', name: 'diffusion_models' },
              { id: 'cat_vae', name: 'vae' },
              { id: 'cat_loras', name: 'loras' },
            ],
          });
        }
        if (q.includes("'cat_ckpt' in parents")) {
          return jsonResp({
            files: [
              { id: 'w_lustify', name: 'lustifySDXLNSFW_v9.safetensors', size: '6938000000', mimeType: 'application/octet-stream' },
              { id: 'w_note', name: 'notes.txt', size: '64', mimeType: 'text/plain' },
            ],
          });
        }
        if (q.includes("'cat_diff' in parents")) {
          return jsonResp({
            files: [
              { id: 'sub_h3', name: 'h3', mimeType: 'application/vnd.google-apps.folder' },
            ],
          });
        }
        if (q.includes("'sub_h3' in parents")) {
          return jsonResp({
            files: [
              { id: 'w_h3_i2v', name: 'h3_i2v_fp8.safetensors', size: '14200000000', mimeType: 'application/octet-stream' },
            ],
          });
        }
        if (q.includes("'cat_vae' in parents")) {
          return jsonResp({
            files: [
              { id: 'w_h3_vae', name: 'h3_video_vae.safetensors', size: '512000000', mimeType: 'application/octet-stream' },
            ],
          });
        }
        if (q.includes("'cat_loras' in parents")) {
          return jsonResp({
            files: [
              { id: 'w_h3_lora', name: 'h3_easy_selflift_v1.safetensors', size: '280000000', mimeType: 'application/octet-stream' },
            ],
          });
        }
        return jsonResp({ files: [] });
      }

      if (url.pathname === '/drive/v3/files/f_meta' && url.searchParams.get('alt') === 'media') {
        return jsonResp(lustifyMeta);
      }
      if (url.pathname === '/drive/v3/files/f_tpl' && url.searchParams.get('alt') === 'media') {
        return jsonResp(VALID_WORKFLOW_JSON);
      }
      throw new Error(`未 mock 的 Drive 请求: ${req.method} ${req.url}`);
    });

    const { dataDir, server, masterKey, colabApp } = createHarness(httpClient);
    try {
      // 未配置 rclone.conf 时必须 Fail-Fast 报错
      await expect(
        syncColabDriveCustomWorkflows({ db: server.db, masterKey, dataDir, httpClient }),
      ).rejects.toThrow(/rclone\.conf/);

      // 写入含已过期 token 与 team_drive 的 rclone.conf
      const expiredToken = JSON.stringify({
        access_token: 'old_expired_token',
        refresh_token: 'mock_drive_refresh_token',
        expiry: '2020-01-01T00:00:00Z',
      });
      const rcloneConf = [
        '[gdrive]',
        'type = drive',
        'client_id = mock-drive-cid',
        'client_secret = mock-drive-csec',
        'team_drive = 0ATeamDriveMock',
        `token = ${expiredToken}`,
      ].join('\n');
      expect(parseRcloneDriveConfig(rcloneConf, 'gdrive').teamDriveId).toBe('0ATeamDriveMock');
      saveColabRcloneConf(dataDir, rcloneConf);
      saveColabSuiteConfig(server.db, dataDir, { rcloneRemoteDir: 'gdrive:Colab/ComfyUI' });

      // 预置 1 个将被清理的 Drive 孤立文件和 1 个绝不能被触碰的本地自定义文件
      const driveDir = resolveDriveCustomWorkflowsDir(dataDir);
      fs.mkdirSync(driveDir, { recursive: true });
      fs.writeFileSync(path.join(driveDir, 'stale_old.meta.json'), '{}', 'utf8');
      saveCustomColabWorkflow(dataDir, {
        meta: {
          id: 'keep_local_only',
          label: '本地常驻模型',
          mediaType: 'image',
          requiredModels: ['checkpoints/local.safetensors'],
        },
        workflowJson: VALID_WORKFLOW_JSON,
      });

      // 通过 REST POST /workflows/sync 触发直连同步
      const syncRes = await colabApp.request('/api/v1/colab/workflows/sync', { method: 'POST' });
      expect(syncRes.status).toBe(200);
      const syncBody = (await syncRes.json()) as {
        ok: true;
        data: {
          source: string;
          syncedFiles: string[];
          removedFiles: string[];
          customDriveCount: number;
          workflows: Array<{ id: string; source: string; adultLevel: string }>;
        };
      };
      expect(syncBody.data.source).toBe('drive_api');
      expect(syncBody.data.syncedFiles).toEqual(['sdxl_lustify_v9_t2i.json', 'sdxl_lustify_v9_t2i.meta.json']);
      expect(syncBody.data.removedFiles).toEqual(['stale_old.meta.json']);
      expect(syncBody.data.customDriveCount).toBe(1);
      expect(sawTeamDriveQuery).toBe(true);

      // 校验 0o600 落盘、孤立文件清理与本地目录零干扰
      const syncedMetaPath = path.join(driveDir, 'sdxl_lustify_v9_t2i.meta.json');
      expect(fs.existsSync(syncedMetaPath)).toBe(true);
      expect(fs.existsSync(path.join(driveDir, 'stale_old.meta.json'))).toBe(false);
      expect(fs.existsSync(path.join(resolveCustomWorkflowsDir(dataDir), 'keep_local_only.meta.json'))).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(syncedMetaPath).mode & 0o777).toBe(0o600);
      }

      // 校验合并目录与渠道 availableModels 已同步刷新
      const merged = listMergedColabWorkflows(dataDir);
      expect(merged.some((w) => w.id === 'sdxl_lustify_v9_t2i' && w.source === 'custom_drive')).toBe(true);
      const colabRows = server.db.select().from(providerConfigs).where(eq(providerConfigs.providerId, COLAB_PROVIDER_ID)).all();
      expect(colabRows.length).toBeGreaterThanOrEqual(1);

      // 通过 REST GET /models/scan 扫描网盘权重目录（命中令牌缓存，不重复刷新 OAuth）
      const scanRes = await colabApp.request('/api/v1/colab/models/scan');
      expect(scanRes.status).toBe(200);
      expect(oauthCalls).toBe(1);
      const scanBody = (await scanRes.json()) as {
        ok: true;
        data: {
          source: string;
          totalFiles: number;
          categories: Record<string, Array<{ relPath: string }>>;
          workflowReadiness: Record<string, { total: number; ready: number; missing: string[] }>;
        };
      };
      expect(scanBody.data.source).toBe('drive_api');
      expect(scanBody.data.totalFiles).toBe(4);
      expect(scanBody.data.categories['diffusion_models']?.map((f) => f.relPath)).toEqual([
        'diffusion_models/h3/h3_i2v_fp8.safetensors',
      ]);
      // h3_easy_selflift 依赖的 3 个权重（含嵌套目录 h3/h3_i2v_fp8.safetensors）全部命中就绪
      expect(scanBody.data.workflowReadiness['h3_easy_selflift']).toEqual({
        total: 3,
        ready: 3,
        missing: [],
      });
      // sdxl_lustify_v9_t2i：checkpoint 命中，sdxl_vae.safetensors 缺失
      expect(scanBody.data.workflowReadiness['sdxl_lustify_v9_t2i']).toEqual({
        total: 2,
        ready: 1,
        missing: ['vae/sdxl_vae.safetensors'],
      });

      // 直接调用 scanColabDriveModels 也一致
      const directScan = await scanColabDriveModels({ db: server.db, dataDir, httpClient });
      expect(directScan.totalFiles).toBe(4);
    } finally {
      server.close();
    }
  });

  it('private-seed-colab 在 drive.engine_root 缺失时从 .env 读取 DRIVE_ENGINE_ROOT，且 bundle 默认模式无旧别名残留', () => {
    const vaultRoot = createTempDir('cutdesk-seed-vault-');
    const normalized = normalizeColabSuiteFromSeed({
      rawColabSuite: {
        drive: { rclone_remote: 'gdrive', master_account: 'studio@example.com' },
        bridge: { default_gpu: 'A100' },
      },
      vaultFiles: [
        {
          relPath: '.env',
          content: Buffer.from('# Colab Engine Env\nDRIVE_ENGINE_ROOT="Colab/ComfyUI"\n', 'utf8'),
        },
        {
          relPath: 'secrets/rclone.conf',
          content: Buffer.from('[gdrive]\ntype = drive\n', 'utf8'),
        },
      ],
      vaultRoot,
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.rcloneRemoteDir).toBe('gdrive:Colab/ComfyUI');
    expect(normalized!.rcloneConfExists).toBe(true);

    // 当 drive.engine_root 显式提供时优先使用显式值
    const explicit = normalizeColabSuiteFromSeed({
      rawColabSuite: {
        drive: { rclone_remote: 'gdrive', engine_root: 'Explicit/Root' },
      },
      vaultFiles: [
        { relPath: '.env', content: Buffer.from('DRIVE_ENGINE_ROOT=Colab/ComfyUI\n', 'utf8') },
      ],
      vaultRoot,
    });
    expect(explicit!.rcloneRemoteDir).toBe('gdrive:Explicit/Root');

    // parseColabBundle 默认 selectedModes 为规范 ID h3_easy_selflift
    const preview = parseColabBundle({
      bridge: { default_gpu: 'A100' },
      drive: { rclone_remote: 'gdrive', engine_root: 'Colab/ComfyUI' },
    });
    expect(preview.config.selectedModes).toEqual(['h3_easy_selflift']);
  });

  it('Google Drive 标准目录一键幂等初始化（POST /drive/init-layout & GET /drive/layout）与 autoCacheHfToDrive 配置持久化', async () => {
    // 内存虚拟 Google Drive 目录树，验证先查后建、二次幂等零重复与 manifest/README 写入
    let nextId = 1;
    const nodes = new Map<string, { id: string; parentId: string; name: string; mimeType: string; content?: string }>();
    const FOLDER_MIME = 'application/vnd.google-apps.folder';

    const httpClient = makeMockHttp((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return jsonResp({ access_token: 'mock_init_token', expires_in: 3600 });
      }
      const url = new URL(req.url);
      if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const nameMatch = q.match(/name = '([^']+)'/);
        const parentMatch = q.match(/'([^']+)' in parents/);
        const onlyFolder = q.includes(`mimeType = '${FOLDER_MIME}'`);
        const excludeFolder = q.includes(`mimeType != '${FOLDER_MIME}'`);
        const matches = Array.from(nodes.values()).filter((n) => {
          if (nameMatch && n.name !== nameMatch[1]) return false;
          if (parentMatch && n.parentId !== parentMatch[1]) return false;
          if (onlyFolder && n.mimeType !== FOLDER_MIME) return false;
          if (excludeFolder && n.mimeType === FOLDER_MIME) return false;
          return true;
        });
        return jsonResp({ files: matches.map((m) => ({ id: m.id, name: m.name, mimeType: m.mimeType })) });
      }
      if (url.pathname === '/drive/v3/files' && req.method === 'POST') {
        const body = JSON.parse(req.body ?? '{}') as { name: string; mimeType: string; parents: string[] };
        const id = `fld_${nextId++}`;
        nodes.set(id, { id, parentId: body.parents[0]!, name: body.name, mimeType: body.mimeType });
        return jsonResp({ id, name: body.name });
      }
      if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
        const raw = req.body ?? '';
        const metaMatch = raw.match(/\{"name":"([^"]+)","parents":\["([^"]+)"\],"mimeType":"([^"]+)"\}/);
        if (!metaMatch) throw new Error(`unexpected multipart payload: ${raw.slice(0, 120)}`);
        const id = `fil_${nextId++}`;
        nodes.set(id, { id, parentId: metaMatch[2]!, name: metaMatch[1]!, mimeType: metaMatch[3]!, content: raw });
        return jsonResp({ id, name: metaMatch[1]! });
      }
      throw new Error(`unexpected drive req: ${req.method} ${req.url}`);
    });

    const { dataDir, server, colabApp } = createHarness(httpClient);
    try {
      saveColabRcloneConf(
        dataDir,
        [
          '[gdrive]',
          'type = drive',
          'client_id = cid',
          'client_secret = csec',
          `token = ${JSON.stringify({ access_token: 'tok', refresh_token: 'rt', expiry: '2020-01-01T00:00:00Z' })}`,
        ].join('\n'),
      );

      // 1) 初始空网盘检查：ready=false 且报告全部缺失标准目录
      const inspectBefore = await colabApp.request('/api/v1/colab/drive/layout');
      expect(inspectBefore.status).toBe(200);
      const beforeData = ((await inspectBefore.json()) as { data: { ready: boolean; missingPaths: string[] } }).data;
      expect(beforeData.ready).toBe(false);
      expect(beforeData.missingPaths).toContain('models/checkpoints');
      expect(beforeData.missingPaths).toContain('workflows/custom');

      // 2) 一键初始化：全量创建 CutDesk/ComfyUI、8 大权重子目录、workflows/custom、cache、exports、manifest 与 README
      const init1Res = await colabApp.request('/api/v1/colab/drive/init-layout', { method: 'POST' });
      expect(init1Res.status).toBe(200);
      const init1 = ((await init1Res.json()) as {
        data: {
          remoteDir: string;
          engineRootUrl: string;
          modelsFolderUrl: string;
          workflowsFolderUrl: string;
          createdPaths: string[];
          reusedPaths: string[];
        };
      }).data;
      expect(init1.remoteDir).toBe('gdrive:CutDesk/ComfyUI');
      expect(init1.engineRootUrl).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\/fld_/);
      expect(init1.modelsFolderUrl).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\/fld_/);
      expect(init1.workflowsFolderUrl).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\/fld_/);
      expect(init1.createdPaths).toContain('models/checkpoints');
      expect(init1.createdPaths).toContain('models/diffusion_models');
      expect(init1.createdPaths).toContain('workflows/custom');
      expect(init1.createdPaths).toContain('.cutdesk-manifest.json');
      expect(init1.createdPaths).toContain('workflows/custom/README.txt');
      expect(init1.reusedPaths).toHaveLength(0);

      // 3) 再次检查应 ready=true，零缺失；二次调用 init-layout 100% 幂等零重复创建
      const inspectAfter = await colabApp.request('/api/v1/colab/drive/layout');
      const afterData = ((await inspectAfter.json()) as { data: { ready: boolean; missingPaths: string[] } }).data;
      expect(afterData.ready).toBe(true);
      expect(afterData.missingPaths).toHaveLength(0);

      const totalNodesAfterFirst = nodes.size;
      const init2Res = await colabApp.request('/api/v1/colab/drive/init-layout', { method: 'POST' });
      expect(init2Res.status).toBe(200);
      const init2 = ((await init2Res.json()) as { data: { createdPaths: string[]; reusedPaths: string[] } }).data;
      expect(init2.createdPaths).toHaveLength(0);
      expect(init2.reusedPaths.length).toBeGreaterThanOrEqual(14);
      expect(nodes.size).toBe(totalNodesAfterFirst);

      // 4) 验证 autoCacheHfToDrive 开关持久化
      const putCfg = await colabApp.request('/api/v1/colab/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoCacheHfToDrive: true }),
      });
      expect(putCfg.status).toBe(200);
      const savedCfg = ((await putCfg.json()) as { data: { autoCacheHfToDrive: boolean } }).data;
      expect(savedCfg.autoCacheHfToDrive).toBe(true);
    } finally {
      server.close();
    }
  });
});
