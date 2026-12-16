import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BatchApprovalCardSchema,
  CanonicalTranscriptEnvelopeSchema,
  CanvasNodeSchema,
  ClientUiBeaconSchema,
  ContinuityAuditReportSchema,
  createApiResponseSchema,
  CutDeskSseEventSchema,
  DryRunPreviewSchema,
  ExecutionDigestSchema,
  HttpUrlSchema,
  ID_PREFIXES,
  IsoDateTimeSchema,
  JobRecordSchema,
  MarketPartnerItemSchema,
  prefixedIdSchema,
  PricingSettingsSchema,
  ProjectSchema,
  ProviderConfigInputSchema,
  S3StagingBucketInputSchema,
  ShotSchema,
  SkillFrontmatterSchema,
  toCommandInputJsonSchema,
  UsageLedgerRecordSchema,
  VIDEO_ALLOWED_CHARACTER_SLOTS,
  VideoAllowedCharacterSlotSchema,
  VideoModelCapabilitiesSchema,
  VideoRelayChannelProfileSchema,
} from '../src/index.js';

const NOW_Z = '2026-12-10T10:30:00.000Z';
const NOW_OFFSET = '2026-12-10T18:30:00+08:00';

describe('@cutdesk/shared 核心契约校验', () => {
  it('语义前缀 ID 与 ISO-8601 时间校验同时支持 Z 与偏移量格式', () => {
    const projectIdSchema = prefixedIdSchema(ID_PREFIXES.project);
    expect(projectIdSchema.safeParse('prj_01JFK29ABCD123').success).toBe(true);
    expect(projectIdSchema.safeParse('ep_01JFK29ABCD123').success).toBe(false);

    expect(IsoDateTimeSchema.safeParse(NOW_Z).success).toBe(true);
    expect(IsoDateTimeSchema.safeParse(NOW_OFFSET).success).toBe(true);
    expect(IsoDateTimeSchema.safeParse('2026-12-10').success).toBe(false);
  });

  it('API 响应信封支持成功与结构化错误判别联合', () => {
    const schema = createApiResponseSchema(ProjectSchema);
    const okResult = schema.parse({
      ok: true,
      data: {
        id: 'prj_01JFK29ABCD123',
        title: '青云剑影',
        createdAt: NOW_Z,
        updatedAt: NOW_Z,
      },
    });
    expect(okResult.ok).toBe(true);

    const errResult = schema.parse({
      ok: false,
      error: {
        code: 'PROVIDER_DISABLED',
        message: '指定 TTS 渠道已停用，请先启用后再试。',
        retryable: false,
      },
    });
    expect(errResult.ok).toBe(false);
  });

  it('视频模型能力矩阵支持连续范围与离散枚举时长约束', () => {
    const seedance = VideoModelCapabilitiesSchema.parse({
      family: 'seedance-2.5',
      mode: 'omni_reference',
      duration: { kind: 'range', minSec: 4, maxSec: 30, defaultSec: 10 },
      maxRefImages: 9,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      disallowFirstFrameWithRefImages: true,
      supportsRefAudio: true,
      supportsRefVideo: true,
      defaultDialect: 'seedance-native',
    });
    expect(seedance.duration.kind).toBe('range');

    const veo = VideoModelCapabilitiesSchema.parse({
      family: 'veo-3',
      mode: 'frame_i2v',
      duration: { kind: 'discrete', valuesSec: [4, 6, 8], defaultSec: 6 },
      maxRefImages: 0,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      defaultDialect: 'pure-frame-i2v',
    });
    expect(veo.duration.kind).toBe('discrete');
    expect(veo.supportsNativeAudio).toBe(false);

    const veoWithAudio = VideoModelCapabilitiesSchema.parse({
      family: 'veo-3',
      mode: 'frame_i2v',
      duration: { kind: 'discrete', valuesSec: [4, 6, 8], defaultSec: 6 },
      maxRefImages: 0,
      supportsFirstFrame: true,
      supportsLastFrame: true,
      supportsNativeAudio: true,
      defaultDialect: 'pure-frame-i2v',
    });
    expect(veoWithAudio.supportsNativeAudio).toBe(true);

    // 反向拦截：minSec > maxSec 与离散默认时长不在候选集内
    expect(
      VideoModelCapabilitiesSchema.safeParse({
        family: 'bad-range',
        mode: 'frame_i2v',
        duration: { kind: 'range', minSec: 15, maxSec: 5 },
        maxRefImages: 0,
        supportsFirstFrame: true,
        supportsLastFrame: false,
        defaultDialect: 'pure-frame-i2v',
      }).success,
    ).toBe(false);

    expect(
      VideoModelCapabilitiesSchema.safeParse({
        family: 'bad-discrete',
        mode: 'frame_i2v',
        duration: { kind: 'discrete', valuesSec: [4, 6, 8], defaultSec: 10 },
        maxRefImages: 0,
        supportsFirstFrame: true,
        supportsLastFrame: false,
        defaultDialect: 'pure-frame-i2v',
      }).success,
    ).toBe(false);
  });

  it('无限画布节点强区分 entity_projection 零冗余投影与 freeform 探索节点，用量流水完整解析', () => {
    const projection = CanvasNodeSchema.parse({
      id: 'node_01',
      projectId: 'prj_01JFK29ABCD123',
      nodeKind: 'entity_projection',
      refEntityType: 'shot',
      refEntityId: 'sht_01JFK29SHOT001',
      x: 120,
      y: 240,
    });
    expect(projection.nodeKind).toBe('entity_projection');
    expect(projection.freeformPayload).toBeNull();

    // 正式实体投影严禁缺失 refEntityId
    expect(
      CanvasNodeSchema.safeParse({
        id: 'node_bad',
        projectId: 'prj_01JFK29ABCD123',
        nodeKind: 'entity_projection',
        refEntityType: 'shot',
        x: 0,
        y: 0,
      }).success,
    ).toBe(false);

    const ledger = UsageLedgerRecordSchema.parse({
      id: 'usg_01',
      jobId: 'job_01JFK29JOB0001',
      providerConfigId: 'cfg_01JFK29CFG0001',
      modality: 'video',
      modelId: 'seedance-2.5',
      unitType: 'video_second',
      unitCount: 10,
      costUsd: 0.45,
      createdAt: NOW_Z,
    });
    expect(ledger.costUsd).toBe(0.45);
  });

  it('5 层视频中转 Profile 完整支持 4 种可插拔投递策略且拒绝非法配置', () => {
    const profiles = [
      {
        wireProfileId: 'openai-videos-v1',
        mediaTransport: { mode: 'inline-data-uri', maxImagePx: 1920 },
      },
      {
        wireProfileId: 'newapi-video-generations',
        mediaTransport: {
          mode: 'presigned-put',
          signUrlTemplate: 'https://relay.example.com/sign?name={filename}',
        },
      },
      {
        wireProfileId: 'volcengine-ark-tasks',
        mediaTransport: { mode: 'openai-files-api', filesPath: '/v1/files' },
      },
      {
        wireProfileId: 'custom-json-template',
        mediaTransport: { mode: 's3-compatible-staging', bucketProfileId: 'r2-default' },
      },
    ];

    for (const p of profiles) {
      expect(VideoRelayChannelProfileSchema.safeParse(p).success).toBe(true);
    }

    expect(
      VideoRelayChannelProfileSchema.safeParse({
        wireProfileId: 'openai-videos-v1',
        mediaTransport: { mode: 'presigned-put', signUrlTemplate: 'not-a-url' },
      }).success,
    ).toBe(false);

    const pricing = PricingSettingsSchema.parse({
      currency: 'CNY',
      pricingUrl: 'https://relay.example.com/api/pricing',
      priceMultiplier: 0.5,
    });
    expect(pricing.usdToCnyRate).toBe(7.2);
    expect(pricing.priceMultiplier).toBe(0.5);

    expect(
      DryRunPreviewSchema.safeParse({
        wireProfileId: 'openai-videos-v1',
        dialect: 'seedance-native',
        mediaTransportMode: 'inline-data-uri',
        method: 'POST',
        submitUrl: 'https://relay.example.com/v1/videos',
        pollUrlTemplate: 'https://relay.example.com/v1/videos/{taskId}',
        sanitizedHeaders: { Authorization: 'Bearer sk-****1234' },
        body: { model: 'seedance-2.5' },
      }).success,
    ).toBe(true);

    // 干跑预检结果必须为已收敛的具体方言，严禁保留 auto
    expect(
      DryRunPreviewSchema.safeParse({
        wireProfileId: 'openai-videos-v1',
        dialect: 'auto',
        mediaTransportMode: 'inline-data-uri',
        method: 'POST',
        submitUrl: 'https://relay.example.com/v1/videos',
        pollUrlTemplate: 'https://relay.example.com/v1/videos/{taskId}',
        sanitizedHeaders: {},
        body: {},
      }).success,
    ).toBe(false);
  });

  it('角色单人白底双槽白名单：仅允许 identity_portrait 与 wardrobe，彻底拒绝拼图 turnaround_sheet', () => {
    expect(VIDEO_ALLOWED_CHARACTER_SLOTS).toEqual(['identity_portrait', 'wardrobe']);
    expect(VideoAllowedCharacterSlotSchema.safeParse('identity_portrait').success).toBe(true);
    expect(VideoAllowedCharacterSlotSchema.safeParse('wardrobe').success).toBe(true);
    expect(VideoAllowedCharacterSlotSchema.safeParse('turnaround_sheet').success).toBe(false);
  });

  it('分镜、任务与一致性审计报告契约完整解析并保留 epoch / revision 默认值', () => {
    const shot = ShotSchema.parse({
      id: 'sht_01JFK29SHOT001',
      episodeId: 'ep_01JFK29EP0001',
      shotNo: 1,
      durationSec: 8,
      visualPrompt: '@陆小凡 立于 #青云大殿 门前拔剑',
      createdAt: NOW_Z,
      updatedAt: NOW_Z,
    });
    expect(shot.imageEpoch).toBe(0);
    expect(shot.videoEpoch).toBe(0);
    expect(shot.continuityStatus).toBe('ok');

    const job = JobRecordSchema.parse({
      id: 'job_01JFK29JOB0001',
      projectId: 'prj_01JFK29ABCD123',
      jobType: 'video_generate',
      status: 'queued',
      initiator: 'director',
      directorSessionId: 'dir_01JFK29SES0001',
      batchId: 'batch_001',
      targetEntityType: 'shot',
      targetEntityId: 'sht_01JFK29SHOT001',
      expectedEpoch: 1,
      createdAt: NOW_Z,
      updatedAt: NOW_Z,
    });
    expect(job.progressPct).toBe(0);
    expect(job.startedAt).toBeNull();
    expect(job.finishedAt).toBeNull();

    const audit = ContinuityAuditReportSchema.parse({
      projectId: 'prj_01JFK29ABCD123',
      episodeId: 'ep_01JFK29EP0001',
      auditedAt: NOW_Z,
      targetVideoModelId: 'veo-3',
      passed: false,
      errorCount: 1,
      warningCount: 1,
      estimatedTruncationCount: 1,
      issues: [
        {
          code: 'duration_exceeds_model_cap',
          severity: 'error',
          entityType: 'shot',
          entityId: 'sht_01JFK29SHOT001',
          shotNo: 1,
          message: '镜头 #1 时长 12s 超出 veo-3 最大时长 8s',
        },
        {
          code: 'stale_upstream',
          severity: 'warning',
          entityType: 'shot',
          entityId: 'sht_01JFK29SHOT002',
          shotNo: 2,
          message: '上游尾帧已更换，需重新抽取接戏首帧',
        },
      ],
    });
    expect(audit.issues).toHaveLength(2);
  });

  it('Command 入参必须符合 Zod v4 纯 JSON Schema 可序列化子集并拦截不可序列化结构', () => {
    const validInput = z.object({
      shotId: prefixedIdSchema(ID_PREFIXES.shot),
      visualPrompt: z.string().min(1),
      durationSec: z.number().positive().default(6),
    });

    const jsonSchema = toCommandInputJsonSchema(validInput);
    expect(jsonSchema['type']).toBe('object');
    expect(jsonSchema['required']).toEqual(['shotId', 'visualPrompt']);
    expect('$schema' in jsonSchema).toBe(false);

    const providerSchema = toCommandInputJsonSchema(ProviderConfigInputSchema);
    expect(providerSchema['type']).toBe('object');

    const beaconSchema = toCommandInputJsonSchema(ClientUiBeaconSchema);
    expect(beaconSchema['type']).toBe('object');

    const digestSchema = toCommandInputJsonSchema(ExecutionDigestSchema);
    expect(digestSchema['type']).toBe('object');

    // z.date() / z.custom() / .transform() 不在纯 JSON 可序列化子集内，必须 Fail-Fast 抛错
    const invalidDateSchema = z.object({ createdAt: z.date() });
    expect(() => toCommandInputJsonSchema(invalidDateSchema)).toThrow();

    const invalidCustomSchema = z.object({ raw: z.custom<unknown>(() => true) });
    expect(() => toCommandInputJsonSchema(invalidCustomSchema)).toThrow();

    const invalidTransformSchema = z.object({
      count: z.string().transform((v) => Number(v)),
    });
    expect(() => toCommandInputJsonSchema(invalidTransformSchema)).toThrow();
  });

  it('SKILL.md Frontmatter 校验拦截路径穿越并放行合法虚拟相对路径', () => {
    const valid = SkillFrontmatterSchema.parse({
      id: 'video-prompt-dialect',
      name: '视频多模态方言提示词精修',
      mode: 'hybrid',
      summary: '按当前激活视频模型家族动态编排多模态提示词与参考槽位',
      toolsets: ['episode-storyboard', 'continuity-audit'],
      references: [{ file: 'references/seedance.md', whenModelFamilies: ['seedance-2.5'] }],
    });
    expect(valid.version).toBe('1.0.0');

    for (const badPath of [
      '../../etc/passwd',
      'references/../secret.md',
      'references/./seedance.md',
      '/Users/secret.md',
      'references//seedance.md',
      'references/',
    ]) {
      expect(
        SkillFrontmatterSchema.safeParse({
          id: 'bad-skill',
          name: '路径安全测试',
          mode: 'hybrid',
          summary: '验证各种越权或畸形技能参考路径均被严格拦截',
          references: [{ file: badPath }],
        }).success,
      ).toBe(false);
    }
  });

  it('版本化 CanonicalTranscriptEnvelope 与审批卡、SSE 全通道事件契约无损闭环', () => {
    const approvalCard = BatchApprovalCardSchema.parse({
      approvalId: 'apr_001',
      sessionId: 'dir_01JFK29SES0001',
      title: '批量生成第 1 集视频（6 镜）',
      summary: '已预检 6 个镜头，预计消耗 $1.80',
      commandType: 'shot.batch_generate_video',
      items: [
        { itemId: 'sht_01JFK29SHOT001', label: '镜头 #1', estimatedCostUsd: 0.3 },
      ],
      estimatedTotalCostUsd: 1.8,
      continuityReport: null,
      expiresAt: NOW_Z,
    });
    expect(approvalCard.allowAutoHealOnce.enabled).toBe(false);
    expect(approvalCard.allowAutoHealOnce.maxRounds).toBe(1);

    const envelope = CanonicalTranscriptEnvelopeSchema.parse({
      schemaVersion: 1,
      turns: [
        {
          turnId: 'trn_001',
          turnIndex: 0,
          role: 'user',
          parts: [{ kind: 'text', text: '把第 4 镜光影改成雨夜冷调' }],
          createdAt: NOW_Z,
        },
        {
          turnId: 'trn_002',
          turnIndex: 1,
          role: 'tool_result',
          parts: [
            {
              kind: 'tool_result',
              toolCallId: 'tc_01',
              toolName: 'inspect_visual_continuity',
              text: '详细审片结果正文',
              mediaFileIds: ['med_01JFK29MED0001'],
              compactSummary: '[已老化视觉审片摘要] 镜头#4 首帧得分 72/warn：角色服装偏暗',
            },
          ],
          createdAt: NOW_Z,
        },
        {
          turnId: 'trn_003',
          turnIndex: 2,
          role: 'assistant',
          parts: [{ kind: 'approval_card', card: approvalCard }],
          createdAt: NOW_Z,
        },
      ],
    });
    expect(envelope.turns).toHaveLength(3);

    const sseEvent = CutDeskSseEventSchema.parse({
      id: '42',
      timestamp: NOW_Z,
      projectId: 'prj_01JFK29ABCD123',
      payload: {
        type: 'director.approval_required',
        sessionId: 'dir_01JFK29SES0001',
        card: approvalCard,
      },
    });
    expect(sseEvent.payload.type).toBe('director.approval_required');

    const entityEvent = CutDeskSseEventSchema.parse({
      id: '43',
      timestamp: NOW_Z,
      projectId: 'prj_01JFK29ABCD123',
      payload: {
        type: 'entity.updated',
        projectId: 'prj_01JFK29ABCD123',
        entityType: 'shot',
        entityId: 'sht_01JFK29SHOT001',
        operation: 'patched',
        revision: 3,
        patch: { visualPrompt: '@陆小凡 雨夜收剑' },
      },
    });
    expect(entityEvent.payload.type).toBe('entity.updated');

    const refSyncEvent = CutDeskSseEventSchema.parse({
      id: '44',
      timestamp: NOW_Z,
      projectId: 'prj_01JFK29ABCD123',
      payload: {
        type: 'entity.updated',
        projectId: 'prj_01JFK29ABCD123',
        entityType: 'shot_asset_ref',
        entityId: 'ref_001',
        operation: 'created',
      },
    });
    expect(refSyncEvent.payload.type).toBe('entity.updated');

    const redoEvent = CutDeskSseEventSchema.parse({
      id: '45',
      timestamp: NOW_Z,
      projectId: 'prj_01JFK29ABCD123',
      payload: {
        type: 'command.redone',
        commandId: 'cmd_01JFK29CMD0001',
        projectId: 'prj_01JFK29ABCD123',
        label: '重做：更新第 4 镜提示词',
      },
    });
    expect(redoEvent.payload.type).toBe('command.redone');

    const toolProgressEvent = CutDeskSseEventSchema.parse({
      id: '46',
      timestamp: NOW_Z,
      projectId: 'prj_01JFK29ABCD123',
      payload: {
        type: 'director.tool_progress',
        sessionId: 'dir_01JFK29SES0001',
        toolCallId: 'tc_01',
        toolName: 'inspect_visual_continuity',
        progressPct: 50,
        message: '正在拼接第 4 镜定妆对照图',
      },
    });
    expect(toolProgressEvent.payload.type).toBe('director.tool_progress');
  });

  it('HttpUrlSchema 严格限制 http/https（拦截 javascript:/data:/file:）且兼容 z.toJSONSchema', () => {
    expect(HttpUrlSchema.safeParse('https://api.example.com/v1').success).toBe(true);
    expect(HttpUrlSchema.safeParse('http://127.0.0.1:8188/sign?name={filename}').success).toBe(true);
    expect(HttpUrlSchema.safeParse('javascript:alert(1)').success).toBe(false);
    expect(HttpUrlSchema.safeParse('data:text/html,<h1>x</h1>').success).toBe(false);
    expect(HttpUrlSchema.safeParse('file:///etc/passwd').success).toBe(false);

    expect(
      MarketPartnerItemSchema.safeParse({
        id: 'bad-partner',
        name: 'Bad',
        tagline: 'XSS',
        websiteUrl: 'javascript:alert(1)',
        supportedModalities: ['video'],
        presetProviderId: 'openai-compat',
        presetBaseUrl: 'https://api.example.com',
      }).success,
    ).toBe(false);

    const bucket = S3StagingBucketInputSchema.parse({
      id: 'oss-default',
      name: 'OSS',
      endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
      bucket: 'my-bucket',
      accessKeyId: 'AKIA123',
      secretAccessKey: 'SECRET123',
      publicBaseUrl: 'https://cdn.example.com',
      addressingStyle: 'virtual-hosted',
    });
    expect(bucket.addressingStyle).toBe('virtual-hosted');

    // 验证 z.toJSONSchema() 原生可序列化
    const jsonSchema = z.toJSONSchema(ProviderConfigInputSchema);
    expect(jsonSchema).toHaveProperty('type', 'object');
  });
});
