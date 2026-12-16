import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BudgetCalibrationSchema, VideoRelayChannelProfileSchema } from '@cutdesk/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from '../src/db/client.js';
import { runAutoMigrations } from '../src/db/migrate.js';
import { modalityDefaults, providerConfigs, systemSettings } from '../src/db/schema/foundation.js';
import { decryptSecret, loadOrCreateSecretKey } from '../src/security/crypto.js';
import { PathTraversalError } from '../src/security/path-guard.js';
import {
  applyPrivateSeedIfNeeded,
  COLAB_SUITE_SETTING_KEY,
  PRIVATE_SEED_STATE_KEY,
  resolvePrivateSeedPath,
} from '../src/security/private-seed.js';
import { loadStoredS3Buckets } from '../src/security/s3-signer.js';

const tempDirs: string[] = [];
const openHandles: DatabaseHandle[] = [];
const savedEnv = {
  CUTDESK_PRIVATE_SEED_FILE: process.env['CUTDESK_PRIVATE_SEED_FILE'],
  CUTDESK_DISABLE_PRIVATE_SEED: process.env['CUTDESK_DISABLE_PRIVATE_SEED'],
};

function createTestEnv(): { dataDir: string; dbHandle: DatabaseHandle; masterKey: Buffer } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-private-seed-test-'));
  tempDirs.push(dataDir);
  const dbPath = path.join(dataDir, 'cutdesk.db');
  const dbHandle = openDatabase(dbPath);
  openHandles.push(dbHandle);
  runAutoMigrations(dbHandle, { dataDir, dbPath });
  const masterKey = loadOrCreateSecretKey(dataDir);
  return { dataDir, dbHandle, masterKey };
}

function restoreEnvKey(key: 'CUTDESK_PRIVATE_SEED_FILE' | 'CUTDESK_DISABLE_PRIVATE_SEED'): void {
  const prev = savedEnv[key];
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

afterEach(() => {
  restoreEnvKey('CUTDESK_PRIVATE_SEED_FILE');
  restoreEnvKey('CUTDESK_DISABLE_PRIVATE_SEED');
  while (openHandles.length > 0) {
    const h = openHandles.pop()!;
    if (h.sqlite.open) h.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('private-seed 外部私有种子配置与双模安全导入器', () => {
  it('resolvePrivateSeedPath 严格遵循禁用开关与三级优先级，开源空目录返回 null', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cutdesk-seed-resolve-'));
    tempDirs.push(root);

    const explicitFile = path.join(root, 'explicit.json');
    const envFile = path.join(root, 'env.json');
    const bundledDir = path.join(root, 'optional-seed');
    const bundledFile = path.join(bundledDir, 'private-seed.json');
    fs.mkdirSync(bundledDir, { recursive: true });

    // 空目录（模拟公开开源包）返回 null
    expect(resolvePrivateSeedPath(undefined, bundledDir)).toBeNull();

    // 仅存在 bundledSeedDir/private-seed.json -> 命中第 ③ 级
    fs.writeFileSync(bundledFile, '{}', 'utf8');
    expect(resolvePrivateSeedPath(undefined, bundledDir)).toBe(path.resolve(bundledFile));

    // 设置 CUTDESK_PRIVATE_SEED_FILE -> 命中第 ② 级优先于 bundled
    fs.writeFileSync(envFile, '{}', 'utf8');
    process.env['CUTDESK_PRIVATE_SEED_FILE'] = envFile;
    expect(resolvePrivateSeedPath(undefined, bundledDir)).toBe(path.resolve(envFile));

    // 传入 explicitPath -> 命中第 ① 级最高优先
    fs.writeFileSync(explicitFile, '{}', 'utf8');
    expect(resolvePrivateSeedPath(explicitFile, bundledDir)).toBe(path.resolve(explicitFile));

    // CUTDESK_DISABLE_PRIVATE_SEED=1 -> 强制禁用返回 null
    process.env['CUTDESK_DISABLE_PRIVATE_SEED'] = '1';
    expect(resolvePrivateSeedPath(explicitFile, bundledDir)).toBeNull();
  });

  it('支持 CutDesk 原生格式完整导入：凭据加密、默认路由、S3 临时桶、Colab 与 0600 vault 文件', () => {
    const { dataDir, dbHandle, masterKey } = createTestEnv();
    const seedFile = path.join(dataDir, 'native-seed.json');
    const secretTextKey = 'sk-test-native-text-key-placeholder-001';
    const secretS3Key = 's3-test-secret-access-key-placeholder';

    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        providers: [
          {
            providerId: 'openai-compat',
            name: 'Native Text Primary',
            modality: 'text',
            baseUrl: 'https://api.example.com/v1',
            apiKey: secretTextKey,
            defaultModel: 'gpt-4.1',
            enabled: true,
            concurrencyLimit: 4,
          },
          {
            providerId: 'openai-compat',
            name: 'Native Video Relay',
            modality: 'video',
            baseUrl: 'https://relay.example.com',
            apiKey: 'sk-test-native-video-key-placeholder-002',
            defaultModel: 'seedance-2.5',
            enabled: true,
          },
        ],
        modalityDefaults: {
          text: { providerName: 'Native Text Primary', modelId: 'gpt-4.1' },
        },
        s3Buckets: [
          {
            id: 'r2-staging',
            name: 'R2 Staging Bucket',
            endpoint: 'https://r2.example.com',
            bucket: 'cutdesk-tmp',
            region: 'auto',
            addressingStyle: 'path',
            accessKeyId: 'AK_TEST_PLACEHOLDER',
            secretAccessKey: secretS3Key,
            publicBaseUrl: 'https://cdn.example.com',
            keyPrefix: 'staging',
          },
        ],
        colabSuiteConfig: { autoWake: true, region: 'us-central1' },
        colabVaultFiles: {
          'tokens/colab-auth.json': { token: 'mock-colab-token-placeholder' },
        },
      }),
      'utf8',
    );

    const res = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });

    expect(res.applied).toBe(true);
    expect(res.summary.providersInserted).toBe(2);
    expect(res.summary.defaultsSet).toBe(2);
    expect(res.summary.s3BucketsInserted).toBe(1);
    expect(res.summary.colabSuiteApplied).toBe(true);
    expect(res.summary.colabVaultFilesWritten).toBe(1);

    const rows = dbHandle.db.select().from(providerConfigs).all();
    const textRow = rows.find((r) => r.name === 'Native Text Primary')!;
    expect(textRow.encryptedApiKey?.startsWith('enc:v1:')).toBe(true);
    expect(textRow.encryptedApiKey).not.toContain(secretTextKey);
    expect(decryptSecret(textRow.encryptedApiKey!, masterKey)).toBe(secretTextKey);

    const videoRow = rows.find((r) => r.name === 'Native Video Relay')!;
    const parsedRelay = VideoRelayChannelProfileSchema.parse(JSON.parse(videoRow.relayProfileJson!));
    expect(parsedRelay).toEqual({
      wireProfileId: 'newapi-video-generations',
      mediaTransport: { mode: 'inline-data-uri' },
    });

    const buckets = loadStoredS3Buckets(dbHandle.db);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.encryptedSecretAccessKey.startsWith('enc:v1:')).toBe(true);
    expect(decryptSecret(buckets[0]!.encryptedSecretAccessKey, masterKey)).toBe(secretS3Key);

    const vaultFile = path.join(dataDir, 'colab-vault', 'tokens', 'colab-auth.json');
    expect(fs.existsSync(vaultFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(vaultFile, 'utf8'))).toEqual({
      token: 'mock-colab-token-placeholder',
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(vaultFile).mode & 0o777).toBe(0o600);
    }

    const stateRow = dbHandle.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, PRIVATE_SEED_STATE_KEY))
      .get();
    expect(stateRow).toBeDefined();
    expect(stateRow!.valueJson).not.toContain(secretTextKey);
    expect(stateRow!.valueJson).not.toContain(secretS3Key);
    const parsedState = JSON.parse(stateRow!.valueJson) as {
      appliedAt: string;
      seedSha256: string;
      summary: { providersInserted: number };
    };
    expect(parsedState.seedSha256).toBe(res.seedSha256);
    expect(parsedState.summary.providersInserted).toBe(2);
  });

  it('兼容外部历史结构：provider 映射、GCP SA JSON 加密、预算校准、Fish TTS 补录与默认路由选择', () => {
    const { dataDir, dbHandle, masterKey } = createTestEnv();
    const seedFile = path.join(dataDir, 'compat-seed.json');

    const fakeGcpServiceAccountJson = JSON.stringify({
      type: 'service_account',
      project_id: 'demo-gcp-project',
      private_key_id: 'mock-key-id-001',
      private_key: 'mock-gcp-sa-private-key-placeholder-not-real',
      client_email: 'runner@demo-gcp-project.iam.gserviceaccount.com',
    });
    const fakeFishKey = 'fa-test-fish-tts-key-placeholder-999';

    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        ai_service_configs: [
          {
            service_type: 'image',
            provider: 'gcp_vertex',
            name: 'Vertex Imagen Main',
            base_url: 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-gcp-project/locations/us-central1/publishers/google',
            api_key: fakeGcpServiceAccountJson,
            model: 'imagen-3.0-generate-002',
            is_active: true,
            is_default: true,
            budget_usd: 300,
            calibrated_spent_usd: 42.5,
            settings: {
              gcp_project: 'demo-gcp-project',
              gcp_location: 'us-central1',
              reasoning_effort: 'high',
              note: '主视觉定妆节点',
            },
          },
          {
            service_type: 'video',
            provider: 'openai_compat',
            name: 'Aggregated Video Relay',
            base_url: 'https://gateway.example.com',
            api_key: 'sk-test-video-gateway-placeholder-123',
            model: ['veo-3', 'veo-3-fast'],
            is_active: true,
            is_default: false,
            settings: {
              protocol: 'newapi',
              poll_interval_ms: 3500,
            },
          },
        ],
        compute_nodes: [
          {
            name: 'Colab Worker A',
            provider: 'colab_bridge',
            modality: 'video',
            endpoint: 'https://colab-bridge.example.com',
            auth_token: 'colab-test-token-placeholder',
            default_model: 'wan-2.1',
            is_active: true,
            is_default: true,
          },
        ],
        app_settings: {
          colab_suite_config: {
            bridge: { default_gpu: 'H100', idle_stop_minutes: 30, auto_failover: true },
            drive: { master_account: 'studio@example.com', rclone_remote: 'gdrive', engine_root: 'CutDesk/ComfyUI' },
          },
          fish_tts_config: {
            api_key: fakeFishKey,
            default_voice_id: 'voice_demo_01',
          },
        },
        colab_vault_files: {
          'sa-bundle.json': fakeGcpServiceAccountJson,
          'accounts/registry.json': JSON.stringify({
            active_account: 'studio_main',
            accounts: [{ alias: 'studio_main', email: 'studio@example.com', tier: 'Colab Pro+', priority: 1, enabled: true }],
          }),
          'accounts/studio_main/.config/colab-cli/token.json': JSON.stringify({ refresh_token: 'mock-refresh-placeholder' }),
          'secrets/rclone.conf': '[gdrive]\ntype = drive\n',
        },
      }),
      'utf8',
    );

    const res = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });

    expect(res.applied).toBe(true);
    expect(res.summary.providersInserted).toBe(4);
    expect(res.summary.colabSuiteApplied).toBe(true);
    expect(res.summary.colabVaultFilesWritten).toBe(4);

    const rows = dbHandle.db.select().from(providerConfigs).all();
    const vertexRow = rows.find((r) => r.name === 'Vertex Imagen Main')!;
    expect(vertexRow.providerId).toBe('gemini-vertex');
    expect(vertexRow.encryptedApiKey?.startsWith('enc:v1:')).toBe(true);
    expect(vertexRow.encryptedApiKey).not.toContain('mock-gcp-sa-private-key-placeholder');
    expect(decryptSecret(vertexRow.encryptedApiKey!, masterKey)).toBe(fakeGcpServiceAccountJson);

    const vertexExtra = JSON.parse(vertexRow.extraConfigJson) as Record<string, unknown>;
    expect(vertexExtra['gcpProject']).toBe('demo-gcp-project');
    expect(vertexExtra['gcpLocation']).toBe('us-central1');
    expect(vertexExtra['reasoningEffort']).toBe('high');
    expect(vertexExtra['note']).toBe('主视觉定妆节点');

    const parsedBudget = BudgetCalibrationSchema.parse(JSON.parse(vertexRow.budgetJson!));
    expect(parsedBudget.budgetUsd).toBe(300);
    expect(parsedBudget.calibratedSpentUsd).toBe(42.5);

    const videoRow = rows.find((r) => r.name === 'Aggregated Video Relay')!;
    expect(videoRow.providerId).toBe('openai-compat');
    expect(videoRow.defaultModel).toBe('veo-3');
    const videoExtra = JSON.parse(videoRow.extraConfigJson) as Record<string, unknown>;
    expect(videoExtra['availableModels']).toEqual(['veo-3', 'veo-3-fast']);
    expect(videoExtra['protocol']).toBe('newapi');
    expect(videoExtra['poll_interval_ms']).toBe(3500);
    expect(videoExtra['pollIntervalMs']).toBe(3500);
    expect(VideoRelayChannelProfileSchema.parse(JSON.parse(videoRow.relayProfileJson!))).toEqual({
      wireProfileId: 'newapi-video-generations',
      mediaTransport: { mode: 'inline-data-uri' },
    });

    const fishRow = rows.find((r) => r.providerId === 'fish-audio' && r.modality === 'tts')!;
    expect(fishRow).toBeDefined();
    expect(decryptSecret(fishRow.encryptedApiKey!, masterKey)).toBe(fakeFishKey);

    const colabNode = rows.find((r) => r.name === 'Colab Worker A')!;
    expect(colabNode.providerId).toBe('colab-bridge');

    // 默认路由校验：video 优先绑定 is_default: true 的 Colab Worker A，tts 绑定补录的 Fish Audio
    const defaults = dbHandle.db.select().from(modalityDefaults).all();
    const videoDef = defaults.find((d) => d.modality === 'video')!;
    const ttsDef = defaults.find((d) => d.modality === 'tts')!;
    const imageDef = defaults.find((d) => d.modality === 'image')!;
    expect(videoDef.providerConfigId).toBe(colabNode.id);
    expect(ttsDef.providerConfigId).toBe(fishRow.id);
    expect(imageDef.providerConfigId).toBe(vertexRow.id);

    const colabSetting = dbHandle.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY))
      .get();
    const parsedColab = JSON.parse(colabSetting!.valueJson) as {
      activeAccountAlias: string;
      idleShutdownMinutes: number;
      driveOwnerEmail: string;
      rcloneConfExists: boolean;
      gpuPriority: string[];
      accounts: Array<{ alias: string; hasToken: boolean }>;
    };
    expect(parsedColab.activeAccountAlias).toBe('studio_main');
    expect(parsedColab.idleShutdownMinutes).toBe(30);
    expect(parsedColab.driveOwnerEmail).toBe('studio@example.com');
    expect(parsedColab.rcloneConfExists).toBe(true);
    expect(parsedColab.gpuPriority[0]).toBe('H100');
    expect(parsedColab.accounts).toEqual([expect.objectContaining({ alias: 'studio_main', hasToken: true })]);
  });

  it('colab-vault 存在路径穿越载荷时立即抛出 PathTraversalError 阻断宿主机写入', () => {
    const { dataDir, dbHandle, masterKey } = createTestEnv();
    const seedFile = path.join(dataDir, 'malicious-seed.json');
    const outsideProbe = path.join(dataDir, 'escaped.txt');

    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        colab_vault_files: {
          '../escaped.txt': 'should-never-be-written',
        },
      }),
      'utf8',
    );

    expect(() =>
      applyPrivateSeedIfNeeded({
        db: dbHandle.db,
        masterKey,
        dataDir,
        explicitPath: seedFile,
      }),
    ).toThrow(PathTraversalError);
    expect(fs.existsSync(outsideProbe)).toBe(false);
  });

  it('二次启动严格幂等且永不覆盖用户修改（含相同种子短路与变更种子增量跳过）', () => {
    const { dataDir, dbHandle, masterKey } = createTestEnv();
    const seedFile = path.join(dataDir, 'idempotent-seed.json');

    const baseSeed = {
      providers: [
        {
          providerId: 'openai-compat',
          name: 'Editable Text Channel',
          modality: 'text',
          baseUrl: 'https://initial.example.com/v1',
          apiKey: 'sk-test-initial-key-placeholder-001',
          defaultModel: 'gpt-4o',
          enabled: true,
          isDefault: true,
        },
      ],
      colabSuiteConfig: { mode: 'initial' },
      colabVaultFiles: { 'cred.txt': 'initial-secret-placeholder' },
    };
    fs.writeFileSync(seedFile, JSON.stringify(baseSeed), 'utf8');

    const first = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });
    expect(first.applied).toBe(true);
    expect(first.summary.providersInserted).toBe(1);

    // 模拟用户手工修改渠道、colab 配置和 vault 文件
    dbHandle.db
      .update(providerConfigs)
      .set({ baseUrl: 'https://user-edited.example.com/v1', defaultModel: 'gpt-4.1-mini' })
      .where(eq(providerConfigs.name, 'Editable Text Channel'))
      .run();
    dbHandle.db
      .update(systemSettings)
      .set({ valueJson: JSON.stringify({ mode: 'user-edited' }) })
      .where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY))
      .run();
    const vaultPath = path.join(dataDir, 'colab-vault', 'cred.txt');
    fs.writeFileSync(vaultPath, 'user-modified-vault-content', 'utf8');

    // 1. 相同种子二次启动 -> 直接幂等跳过
    const second = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });
    expect(second.applied).toBe(false);

    // 2. 种子新增一条渠道（SHA256 变化）-> 仅增补新渠道，用户修改项全部保留
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        ...baseSeed,
        providers: [
          ...baseSeed.providers,
          {
            providerId: 'fish-audio',
            name: 'Added TTS Channel',
            modality: 'tts',
            baseUrl: 'https://api.fish.audio',
            apiKey: 'fa-test-added-key-placeholder-002',
            defaultModel: 'speech-1.6',
            enabled: true,
          },
        ],
      }),
      'utf8',
    );
    const third = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });
    expect(third.applied).toBe(true);
    expect(third.summary.providersInserted).toBe(1);
    expect(third.summary.providersSkipped).toBe(1);
    expect(third.summary.colabSuiteApplied).toBe(false);
    expect(third.summary.colabVaultFilesSkipped).toBe(1);

    const editedRow = dbHandle.db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.name, 'Editable Text Channel'))
      .get()!;
    expect(editedRow.baseUrl).toBe('https://user-edited.example.com/v1');
    expect(editedRow.defaultModel).toBe('gpt-4.1-mini');

    const editedColab = dbHandle.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, COLAB_SUITE_SETTING_KEY))
      .get()!;
    expect(JSON.parse(editedColab.valueJson)).toEqual({ mode: 'user-edited' });
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe('user-modified-vault-content');
  });

  it('CUTDESK_DISABLE_PRIVATE_SEED=1 时完全跳过导入且不写入任何记录', () => {
    const { dataDir, dbHandle, masterKey } = createTestEnv();
    const seedFile = path.join(dataDir, 'disabled-seed.json');
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        providers: [
          {
            providerId: 'openai-compat',
            name: 'Should Not Import',
            modality: 'text',
            apiKey: 'sk-test-disabled-placeholder-003',
            defaultModel: 'gpt-4o',
          },
        ],
      }),
      'utf8',
    );

    process.env['CUTDESK_DISABLE_PRIVATE_SEED'] = '1';
    const res = applyPrivateSeedIfNeeded({
      db: dbHandle.db,
      masterKey,
      dataDir,
      explicitPath: seedFile,
    });
    expect(res.applied).toBe(false);
    expect(res.seedPath).toBeNull();
    expect(dbHandle.db.select().from(providerConfigs).all()).toHaveLength(0);
  });
});
