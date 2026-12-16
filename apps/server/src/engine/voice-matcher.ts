import { ProviderError, type TtsVoiceItem } from '@cutdesk/providers';
import type { DialogueLine, VoiceBinding } from '@cutdesk/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { modalityDefaults, projects, providerConfigs } from '../db/schema/foundation.js';
import { assets, episodes, shots } from '../db/schema/production.js';
import { createGcpAuthProvider } from '../providers/gcp-vertex-auth.js';
import { toRuntimeProviderConfig } from '../routes/provider-mapper.js';
import type { CutDeskAppDeps } from '../routes/types.js';
import {
  analyzeCharacterVoiceProfile,
  inferCharacterGender,
  scoreAndRankVoiceCandidates,
  stripRelationalObjectClauses,
  type ScoredVoiceCandidate,
  type VoiceGender,
} from './voice-archetypes.js';

export { analyzeCharacterVoiceProfile, inferCharacterGender, stripRelationalObjectClauses };
export type { ScoredVoiceCandidate, VoiceGender };

export interface CharacterVoiceSuggestion {
  providerConfigId: string;
  providerId: string;
  channelName: string;
  voiceId: string;
  voiceName: string;
  baseSpeed: number;
  stylePrompt: string;
  sampleText: string;
  archetype: string;
  gender: VoiceGender;
  reason: string;
  candidates: ScoredVoiceCandidate[];
}

export interface AutoAssignVoiceItemResult
  extends Pick<
    CharacterVoiceSuggestion,
    'voiceId' | 'voiceName' | 'archetype' | 'gender' | 'stylePrompt' | 'sampleText' | 'reason'
  > {
  assetId: string;
  assetName: string;
}

/** 解析目标 TTS 渠道：显式指定 -> 默认 tts 路由 -> 首个已启用 TTS 渠道 */
export function resolveTargetTtsProviderRow(
  db: CutDeskAppDeps['db'],
  explicitProviderConfigId?: string,
): typeof providerConfigs.$inferSelect {
  if (explicitProviderConfigId) {
    const row = db.select().from(providerConfigs).where(eq(providerConfigs.id, explicitProviderConfigId)).get();
    if (!row) throw new ProviderError('PROVIDER_NOT_FOUND', `TTS 渠道 "${explicitProviderConfigId}" 不存在。`);
    if (row.modality !== 'tts') throw new ProviderError('PROVIDER_MODALITY_MISMATCH', `渠道「${row.name}」并非 TTS 模态。`);
    if (!row.enabled) throw new ProviderError('PROVIDER_DISABLED', `TTS 渠道「${row.name}」已停用，请先启用。`);
    return row;
  }

  const def = db.select().from(modalityDefaults).where(eq(modalityDefaults.modality, 'tts')).get();
  if (def) {
    const defRow = db.select().from(providerConfigs).where(eq(providerConfigs.id, def.providerConfigId)).get();
    if (defRow && defRow.modality === 'tts' && defRow.enabled) return defRow;
  }

  const firstEnabled = db
    .select()
    .from(providerConfigs)
    .where(and(eq(providerConfigs.modality, 'tts'), eq(providerConfigs.enabled, true)))
    .orderBy(asc(providerConfigs.createdAt))
    .get();
  if (!firstEnabled) {
    throw new ProviderError('PROVIDER_NOT_FOUND', '设置中心尚未启用任何 TTS 配音渠道。');
  }
  return firstEnabled;
}

/** 从当前剧目分镜台词与原始剧本抽取最多 3 句角色真实对白作为语境线索 */
function extractCharacterDialogues(
  db: CutDeskAppDeps['db'],
  projectId: string,
  asset: typeof assets.$inferSelect,
): string[] {
  const epRows = db.select({ id: episodes.id, rawScript: episodes.rawScript })
    .from(episodes).where(eq(episodes.projectId, projectId)).orderBy(asc(episodes.episodeNo)).all();
  if (epRows.length === 0) return [];

  const collected: string[] = [];
  const seen = new Set<string>();
  const pushLine = (text: string) => {
    const cleaned = text.replace(/^[「“"'\s]+|[」”"'\s]+$/g, '').trim();
    if (cleaned.length < 2 || seen.has(cleaned) || collected.length >= 3) return;
    seen.add(cleaned);
    collected.push(cleaned);
  };

  const shotRows = db.select({ dialogueLinesJson: shots.dialogueLinesJson })
    .from(shots).where(inArray(shots.episodeId, epRows.map((e) => e.id))).orderBy(asc(shots.shotNo)).all();

  const names = new Set([asset.name.trim(), asset.semanticTag.trim()].filter(Boolean));
  for (const shot of shotRows) {
    if (collected.length >= 3) break;
    const lines = JSON.parse(shot.dialogueLinesJson) as DialogueLine[];
    for (const line of lines) {
      if (line.characterAssetId === asset.id || names.has(line.speakerName.trim())) pushLine(line.text);
    }
  }

  if (collected.length < 3) {
    const escaped = [...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    if (escaped) {
      const lineRe = new RegExp(`^[@#]?(?:${escaped})(?:\\s*[（(][^）)]*[）)])?\\s*[：:]\\s*(.+)$`);
      for (const ep of epRows) {
        for (const rawLine of ep.rawScript.split(/\r?\n/)) {
          const match = rawLine.trim().match(lineRe);
          if (match?.[1]) pushLine(match[1]);
          if (collected.length >= 3) return collected;
        }
      }
    }
  }
  return collected;
}

/** 拉取目标 TTS 渠道音色候选：fish-audio 按原型双关键词实网搜索，其余渠道拉取列表 */
async function fetchCandidateVoices(
  deps: CutDeskAppDeps,
  provRow: typeof providerConfigs.$inferSelect,
  fishKeywords: readonly [string, string],
): Promise<TtsVoiceItem[]> {
  const runtimeCfg = toRuntimeProviderConfig(provRow, deps.masterKey);
  const plugin = deps.providerRegistry.getForModality(provRow.providerId, 'tts');
  const ctx = {
    config: runtimeCfg,
    httpClient: deps.httpClient,
    mediaProcessor: deps.mediaProcessor,
    s3Staging: deps.s3Staging,
    gcpAuthProvider: createGcpAuthProvider(deps.httpClient),
  };

  if (provRow.providerId !== 'fish-audio') {
    return plugin.tts!.listVoices(ctx);
  }

  const dedup = new Map<string, TtsVoiceItem>();
  for (const keyword of fishKeywords) {
    try {
      const items = await plugin.tts!.listVoices(ctx, { keyword, language: 'zh', pageSize: 16 });
      for (const item of items) {
        if (!dedup.has(item.voiceId)) dedup.set(item.voiceId, item);
      }
    } catch (err) {
      deps.logger.warn({ err, keyword, providerConfigId: provRow.id }, 'Fish Audio 关键词搜音色失败，尝试回退默认列表');
    }
  }

  if (dedup.size === 0) {
    const fallback = await plugin.tts!.listVoices(ctx, { language: 'zh', pageSize: 24 });
    for (const item of fallback) {
      if (!dedup.has(item.voiceId)) dedup.set(item.voiceId, item);
    }
  }
  return [...dedup.values()];
}

function collectProjectUsedVoiceIds(db: CutDeskAppDeps['db'], projectId: string, excludeAssetId?: string): Set<string> {
  const rows = db.select({ id: assets.id, voiceBindingJson: assets.voiceBindingJson })
    .from(assets).where(and(eq(assets.projectId, projectId), eq(assets.assetType, 'character'))).all();
  const used = new Set<string>();
  for (const row of rows) {
    if ((excludeAssetId && row.id === excludeAssetId) || !row.voiceBindingJson) continue;
    const binding = JSON.parse(row.voiceBindingJson) as VoiceBinding;
    if (binding.voiceId) used.add(binding.voiceId);
  }
  return used;
}

function persistVoiceBinding(deps: CutDeskAppDeps, asset: typeof assets.$inferSelect, suggestion: CharacterVoiceSuggestion): void {
  const binding: VoiceBinding = {
    providerConfigId: suggestion.providerConfigId,
    voiceId: suggestion.voiceId,
    voiceName: suggestion.voiceName,
    baseSpeed: suggestion.baseSpeed,
    stylePrompt: suggestion.stylePrompt,
    durationMode: 'natural',
  };
  const nextRev = asset.revision + 1;
  deps.db.update(assets)
    .set({ voiceBindingJson: JSON.stringify(binding), revision: nextRev, updatedAt: new Date().toISOString() })
    .where(eq(assets.id, asset.id)).run();
  deps.sseHub.publish(
    { type: 'entity.updated', projectId: asset.projectId, entityType: 'asset', entityId: asset.id, operation: 'patched', revision: nextRev, patch: { voiceBinding: binding } },
    asset.projectId,
  );
}

/** 基于角色人设、剧本对白语境与同剧已用音色防撞声，为单个角色推荐最佳配音方案 */
export async function suggestVoiceForCharacterAsset(
  deps: CutDeskAppDeps,
  params: {
    assetId: string;
    providerConfigId?: string;
    refresh?: boolean;
    usedVoiceIdsOverride?: ReadonlySet<string>;
  },
): Promise<CharacterVoiceSuggestion> {
  const asset = deps.db.select().from(assets).where(eq(assets.id, params.assetId)).get();
  if (!asset) throw new ProviderError('NOT_FOUND', `目标角色资产 "${params.assetId}" 不存在。`);

  const project = deps.db.select().from(projects).where(eq(projects.id, asset.projectId)).get();
  const provRow = resolveTargetTtsProviderRow(deps.db, params.providerConfigId);
  const dialogues = extractCharacterDialogues(deps.db, asset.projectId, asset);
  const profile = analyzeCharacterVoiceProfile({
    name: asset.name,
    continuityBrief: asset.continuityBrief,
    portraitGenPrompt: asset.portraitGenPrompt,
    projectStylePreset: project?.visualStylePreset ?? '',
    dialogueSamples: dialogues,
  });

  const fishKeywords: readonly [string, string] =
    profile.isAncient && !profile.spec.fishKeywords[0].includes('古风')
      ? [profile.gender === 'female' ? '古风女声' : '古风男声', profile.spec.fishKeywords[0]]
      : profile.spec.fishKeywords;

  const rawCandidates = await fetchCandidateVoices(deps, provRow, fishKeywords);
  if (rawCandidates.length === 0) {
    throw new ProviderError('PROVIDER_UPSTREAM_ERROR', `TTS 渠道「${provRow.name}」未返回任何可用音色。`);
  }

  const usedVoiceIds =
    params.usedVoiceIdsOverride ?? collectProjectUsedVoiceIds(deps.db, asset.projectId, asset.id);
  const ranked = scoreAndRankVoiceCandidates({
    candidates: rawCandidates,
    targetGender: profile.gender,
    matchTags: profile.spec.matchTags,
    isAncient: profile.isAncient,
    usedVoiceIds,
  });
  const top = ranked[0]!;
  const genderLabel = profile.gender === 'female' ? '女性' : profile.gender === 'male' ? '男性' : '中性';
  const reason = `识别为「${profile.archetype}（${genderLabel}）」，${
    dialogues.length > 0 ? `结合 ${dialogues.length} 句剧本对白` : '结合剧目画风'
  }${top.alreadyUsed ? '匹配贴合度最高音色' : '并避开同剧已用音色'}。`;

  return {
    providerConfigId: provRow.id,
    providerId: provRow.providerId,
    channelName: provRow.name,
    voiceId: top.voiceId,
    voiceName: top.name,
    baseSpeed: profile.spec.defaultSpeed,
    stylePrompt: profile.stylePrompt,
    sampleText: profile.sampleText,
    archetype: profile.archetype,
    gender: profile.gender,
    reason,
    candidates: ranked.slice(0, 8),
  };
}

/** 串行为剧目内待配音角色自动分配不撞声的默认音色，落库并推送 entity.updated SSE */
export async function autoAssignProjectCharacterVoices(
  deps: CutDeskAppDeps,
  params: { projectId: string; providerConfigId?: string; overwriteExisting?: boolean },
): Promise<{ assignedCount: number; skippedCount: number; results: AutoAssignVoiceItemResult[] }> {
  const project = deps.db.select().from(projects).where(eq(projects.id, params.projectId)).get();
  if (!project) throw new ProviderError('NOT_FOUND', `目标剧目 "${params.projectId}" 不存在。`);

  const charAssets = deps.db.select().from(assets)
    .where(and(eq(assets.projectId, params.projectId), eq(assets.assetType, 'character')))
    .orderBy(asc(assets.createdAt)).all();

  const overwrite = params.overwriteExisting === true;
  const usedVoiceIds = overwrite ? new Set<string>() : collectProjectUsedVoiceIds(deps.db, params.projectId);
  let assignedCount = 0;
  let skippedCount = 0;
  const results: AutoAssignVoiceItemResult[] = [];

  for (const asset of charAssets) {
    if (!overwrite && asset.voiceBindingJson) {
      skippedCount += 1;
      continue;
    }
    const suggestion = await suggestVoiceForCharacterAsset(deps, {
      assetId: asset.id,
      providerConfigId: params.providerConfigId,
      usedVoiceIdsOverride: usedVoiceIds,
    });
    persistVoiceBinding(deps, asset, suggestion);
    usedVoiceIds.add(suggestion.voiceId);
    assignedCount += 1;
    results.push({
      assetId: asset.id,
      assetName: asset.name,
      voiceId: suggestion.voiceId,
      voiceName: suggestion.voiceName,
      archetype: suggestion.archetype,
      gender: suggestion.gender,
      stylePrompt: suggestion.stylePrompt,
      sampleText: suggestion.sampleText,
      reason: suggestion.reason,
    });
  }
  return { assignedCount, skippedCount, results };
}

/** 新建单个角色后 best-effort 自动推荐并绑定默认音色（无已启用 TTS 渠道或外网超时绝不阻断创建） */
export async function tryAutoAssignSingleCharacterVoice(
  deps: CutDeskAppDeps,
  assetId: string,
): Promise<typeof assets.$inferSelect | null> {
  const enabledTts = deps.db
    .select({ id: providerConfigs.id })
    .from(providerConfigs)
    .where(and(eq(providerConfigs.modality, 'tts'), eq(providerConfigs.enabled, true)))
    .get();
  if (!enabledTts) return null;

  try {
    const asset = deps.db.select().from(assets).where(eq(assets.id, assetId)).get();
    if (!asset || asset.assetType !== 'character' || asset.voiceBindingJson) return null;
    const suggestion = await suggestVoiceForCharacterAsset(deps, { assetId });
    persistVoiceBinding(deps, asset, suggestion);
    return deps.db.select().from(assets).where(eq(assets.id, asset.id)).get() ?? null;
  } catch (err) {
    deps.logger.warn({ err, assetId }, '新建角色自动绑定默认音色跳过');
    return null;
  }
}
