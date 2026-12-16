<script setup lang="ts">
import type { Asset, AssetWardrobe, JobRecord } from '@cutdesk/shared';
import { Expand, ImagePlus, Loader2, Lock, Plus, Shirt, Sparkles, Trash2, Upload, Wand2 } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../../api/http.js';
import { uploadAssetLocalImage } from '../../components/image-edit/image-edit-api.js';
import ImageEditStudioModal from '../../components/image-edit/ImageEditStudioModal.vue';
import { readLocalImageAsBase64 } from '../../components/image-edit/local-image-upload.js';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useHistoryStore } from '../../stores/history.store.js';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import AssetLightboxModal, { type AssetLightboxItem } from './AssetLightboxModal.vue';

const props = defineProps<{ asset: Asset; wardrobes: AssetWardrobe[] }>();
const graph = useProjectGraphStore();
const history = useHistoryStore();
const jobs = useJobsStore();
const system = useSystemStore();

/** 当前主视觉舞台激活槽位：null 为主定妆 / 空镜 / 道具主图，否则为指定造型卡 ID */
const activeWardrobeId = ref<string | null>(null);
const showAddWardrobe = ref(false);
const newWardrobeName = ref('');
const newWardrobePrompt = ref('');
const dispatchingKey = ref<string | null>(null);
const uploadingLocal = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const lightboxOpen = ref(false);
const lightboxIndex = ref(0);
const editModalTarget = ref<{
  slot: 'asset_portrait' | 'wardrobe'; targetEntityId: string; sourceMediaId: string;
  title: string; subtitle: string; aspectRatio: string;
} | null>(null);

watch(() => props.asset.id, () => {
  activeWardrobeId.value = null;
  showAddWardrobe.value = false;
  lightboxOpen.value = false;
  lightboxIndex.value = 0;
  editModalTarget.value = null;
});

const isScene = computed(() => props.asset.assetType === 'scene');
const isCharacter = computed(() => props.asset.assetType === 'character');
const portraitThumbUrl = computed(() => graph.getMediaUrl(props.asset.identityPortraitMediaId, 'thumb'));
const activeWardrobe = computed(() =>
  activeWardrobeId.value ? (props.wardrobes.find((w) => w.id === activeWardrobeId.value) ?? null) : null,
);

/** 查找某槽位当前活跃的生图或 AI 二次精修任务 */
function findActiveImageJob(slot: 'asset_portrait' | 'wardrobe', wardrobeId?: string): JobRecord | null {
  return (
    jobs.activeJobs.find((j) => {
      if (j.jobType !== 'image_generate' && j.jobType !== 'image_edit') return false;
      return slot === 'wardrobe'
        ? j.targetEntityType === 'wardrobe' && j.targetEntityId === wardrobeId
        : j.targetEntityType === 'asset' && j.targetEntityId === props.asset.id;
    }) ?? null
  );
}

const stageMeta = computed(() => {
  if (activeWardrobe.value) {
    return {
      key: `wardrobe:${activeWardrobe.value.id}`,
      badge: activeWardrobe.value.isDefault ? '默认造型' : '独立造型',
      title: `${props.asset.name} · ${activeWardrobe.value.name}`,
      desc: activeWardrobe.value.promptText || '单人纯净白底独立造型卡，可直接注入分镜视频参考槽',
      mediaId: activeWardrobe.value.wardrobeMediaId,
      slot: 'wardrobe' as const,
      wardrobeId: activeWardrobe.value.id,
    };
  }
  const byType = isCharacter.value
    ? { badge: '主定妆锚点', title: '主定妆卡（单人正面纯净白底）', desc: '单人正面纯净白底主定妆照，作为全剧角色外观与五官唯一参考锚点' }
    : isScene.value
      ? { badge: '空镜基准', title: '场景空镜主图（无人空间光影）', desc: '无人空镜基准图，锁定同场次空间结构、色调与光影基调' }
      : { badge: '道具设定', title: '道具单体主图（纯净白底）', desc: '纯净白底居中呈现道具核心造型、材质纹理与比例细节' };
  return { ...byType, key: 'asset_portrait', mediaId: props.asset.identityPortraitMediaId, slot: 'asset_portrait' as const, wardrobeId: undefined };
});

const stageActiveJob = computed(() => findActiveImageJob(stageMeta.value.slot, stageMeta.value.wardrobeId));
const stageGenerating = computed(() => Boolean(stageActiveJob.value) || dispatchingKey.value === stageMeta.value.key);
const stagePreviewUrl = computed(() => graph.getMediaUrl(stageMeta.value.mediaId, 'preview'));
const stageOriginalUrl = computed(() => graph.getMediaUrl(stageMeta.value.mediaId, 'original'));
const showFaceLockBar = computed(() => isCharacter.value && (activeWardrobe.value !== null || showAddWardrobe.value));
const aspectRatioLabel = computed(() => (isScene.value ? (graph.project?.aspectRatio ?? '16:9') : '3:4 影棚定妆'));

const lightboxItems = computed<AssetLightboxItem[]>(() => {
  const base: AssetLightboxItem = {
    key: 'asset_portrait',
    title: isCharacter.value ? `${props.asset.name} · 主定妆` : props.asset.name,
    subtitle: props.asset.continuityBrief || '主视觉设定图',
    badge: isCharacter.value ? '主定妆' : isScene.value ? '空镜' : '道具',
    assetType: props.asset.assetType,
    semanticTag: props.asset.semanticTag,
    prompt: props.asset.portraitGenPrompt,
    aspectRatio: aspectRatioLabel.value,
    thumbUrl: graph.getMediaUrl(props.asset.identityPortraitMediaId, 'thumb'),
    originalUrl: graph.getMediaUrl(props.asset.identityPortraitMediaId, 'original'),
    mediaId: props.asset.identityPortraitMediaId,
    slot: 'asset_portrait',
  };
  if (!isCharacter.value) return [base];
  return [
    base,
    ...props.wardrobes.map((w) => ({
      key: `wardrobe:${w.id}`,
      title: `${props.asset.name} · ${w.name}`,
      subtitle: '独立单人白底造型卡（锁脸锚定主定妆）',
      badge: w.isDefault ? '默认造型' : w.name,
      assetType: props.asset.assetType,
      semanticTag: props.asset.semanticTag,
      prompt: w.promptText || props.asset.portraitGenPrompt,
      aspectRatio: '3:4 影棚定妆',
      thumbUrl: graph.getMediaUrl(w.wardrobeMediaId, 'thumb'),
      originalUrl: graph.getMediaUrl(w.wardrobeMediaId, 'original'),
      mediaId: w.wardrobeMediaId,
      slot: 'wardrobe' as const,
      wardrobeId: w.id,
    })),
  ];
});

async function refreshGraphAndHistory(): Promise<void> {
  const pid = graph.project?.id;
  await Promise.all([graph.refreshCurrent(), ...(pid ? [history.loadHistory(pid)] : [])]);
}

function openLightboxByKey(key: string): void {
  const idx = lightboxItems.value.findIndex((item) => item.key === key);
  lightboxIndex.value = idx >= 0 ? idx : 0;
  lightboxOpen.value = true;
}

function openEditModal(p: {
  slot: 'asset_portrait' | 'wardrobe'; wardrobeId?: string; mediaId: string | null | undefined;
  title: string; subtitle: string; aspectRatio: string;
}): void {
  if (!p.mediaId) return;
  editModalTarget.value = {
    slot: p.slot,
    targetEntityId: p.slot === 'wardrobe' && p.wardrobeId ? p.wardrobeId : props.asset.id,
    sourceMediaId: p.mediaId,
    title: p.title,
    subtitle: p.subtitle,
    aspectRatio: p.aspectRatio,
  };
}

function openEditModalFromStage(): void {
  const m = stageMeta.value;
  openEditModal({ slot: m.slot, wardrobeId: m.wardrobeId, mediaId: m.mediaId, title: m.title, subtitle: m.desc, aspectRatio: aspectRatioLabel.value });
}

function openEditModalFromLightbox(item: AssetLightboxItem): void {
  lightboxOpen.value = false;
  openEditModal({ slot: item.slot, wardrobeId: item.wardrobeId, mediaId: item.mediaId, title: item.title, subtitle: item.subtitle, aspectRatio: item.aspectRatio });
}

async function triggerImageGen(slot: 'asset_portrait' | 'wardrobe', wardrobeId?: string): Promise<void> {
  const key = wardrobeId ? `${slot}:${wardrobeId}` : slot;
  dispatchingKey.value = key;
  try {
    await apiRequest(`/api/v1/studio/assets/${props.asset.id}/generate-image`, {
      method: 'POST',
      body: { slot, ...(wardrobeId ? { wardrobeId } : {}) },
    });
    if (graph.project?.id) void jobs.fetchJobs(graph.project.id);
    const label = slot === 'wardrobe' ? '造型独立单图卡' : isScene.value ? '空镜主图' : isCharacter.value ? '主定妆卡' : '道具主图';
    system.pushToast(`已派发「${props.asset.name}」${label}生成任务`, 'info', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '派发图像任务失败', 'error', 4000);
  } finally {
    dispatchingKey.value = null;
  }
}

function triggerLocalUpload(): void {
  if (!uploadingLocal.value) fileInputRef.value?.click();
}

async function handleLocalFileChange(evt: Event): Promise<void> {
  const input = evt.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  uploadingLocal.value = true;
  try {
    const { mimeType, dataBase64 } = await readLocalImageAsBase64(file);
    await uploadAssetLocalImage(props.asset.id, {
      slot: stageMeta.value.slot,
      ...(stageMeta.value.wardrobeId ? { wardrobeId: stageMeta.value.wardrobeId } : {}),
      mimeType,
      dataBase64,
    });
    await refreshGraphAndHistory();
    system.pushToast(`已上传并替换「${stageMeta.value.title}」`, 'success', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '本地上传图片失败', 'error', 4000);
  } finally {
    uploadingLocal.value = false;
  }
}

async function handleAddWardrobe(): Promise<void> {
  const name = newWardrobeName.value.trim();
  if (!name) return;
  try {
    const res = await apiRequest<{ wardrobe: AssetWardrobe }>(`/api/v1/studio/assets/${props.asset.id}/wardrobes`, {
      method: 'POST',
      body: { name, promptText: newWardrobePrompt.value.trim(), isDefault: props.wardrobes.length === 0 },
    });
    newWardrobeName.value = '';
    newWardrobePrompt.value = '';
    showAddWardrobe.value = false;
    await refreshGraphAndHistory();
    activeWardrobeId.value = res.wardrobe.id;
    system.pushToast(`已新增造型卡「${name}」`, 'success');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '新增造型卡失败', 'error', 3500);
  }
}

async function handleDeleteWardrobe(wardrobeId: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/studio/wardrobes/${wardrobeId}`, { method: 'DELETE' });
    if (activeWardrobeId.value === wardrobeId) activeWardrobeId.value = null;
    await refreshGraphAndHistory();
    system.pushToast('已删除造型卡', 'info');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '删除造型卡失败', 'error', 3500);
  }
}

const { onKeydown: onWardrobeEnter } = useImeSafeEnter({ onSubmit: () => void handleAddWardrobe() });
</script>

<template>
  <div class="space-y-4">
    <input ref="fileInputRef" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" @change="handleLocalFileChange" />

    <!-- 顶部英雄视觉舞台（Hero Stage） -->
    <div class="overflow-hidden rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] shadow-[var(--cd-shadow-card)]">
      <div class="group relative flex h-[320px] items-center justify-center overflow-hidden bg-[var(--cd-bg-media)] xl:h-[360px]" :class="{ 'cursor-zoom-in': Boolean(stageOriginalUrl) && !stageGenerating }" @click="!stageGenerating && stageOriginalUrl && openLightboxByKey(stageMeta.key)">
        <template v-if="stagePreviewUrl">
          <div v-if="isScene" class="relative h-full w-full overflow-hidden">
            <img :src="stagePreviewUrl" :alt="asset.name" class="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.02]" />
            <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/45 via-transparent to-black/20" />
          </div>
          <div v-else class="flex h-full w-full items-center justify-center px-6 pb-5 pt-14">
            <div class="relative flex h-full max-w-[92%] items-center justify-center overflow-hidden rounded-2xl bg-white p-2 shadow-[0_18px_48px_rgba(0,0,0,0.42)] ring-1 ring-white/30">
              <img :src="stagePreviewUrl" :alt="asset.name" class="max-h-full max-w-full rounded-xl object-contain transition-transform duration-500 ease-out group-hover:scale-[1.02]" />
            </div>
          </div>
        </template>

        <div v-else-if="!stageGenerating" class="flex flex-col items-center gap-3 px-6 text-center">
          <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-[var(--cd-accent-text)]"><ImagePlus class="h-7 w-7 opacity-80" /></div>
          <div>
            <p class="text-[14.5px] font-medium text-white/90">{{ stageMeta.title }}</p>
            <p class="mt-1 max-w-md text-[12.5px] text-white/55">{{ stageMeta.desc }}</p>
          </div>
          <div class="mt-1 flex items-center gap-2">
            <button type="button" class="cd-btn cd-btn-primary" @click.stop="triggerImageGen(stageMeta.slot, stageMeta.wardrobeId)"><Sparkles class="h-4 w-4" /><span>AI 一键生成</span></button>
            <button type="button" class="cd-btn" :disabled="uploadingLocal" @click.stop="triggerLocalUpload">
              <Loader2 v-if="uploadingLocal" class="h-4 w-4 animate-spin" /><Upload v-else class="h-4 w-4" /><span>{{ uploadingLocal ? '上传中...' : '本地上传' }}</span>
            </button>
          </div>
        </div>

        <div v-if="stageGenerating" class="cd-shimmer-skeleton absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/55 backdrop-blur-sm" @click.stop>
          <div class="cd-glass-popover flex h-16 w-16 items-center justify-center rounded-full border border-indigo-400/45 bg-indigo-950/60 shadow-[var(--cd-accent-glow)]"><Loader2 class="h-7 w-7 animate-spin text-indigo-300" /></div>
          <div class="text-center">
            <p class="text-[14px] font-semibold text-white">正在绘制高清设定图 <span v-if="stageActiveJob" class="ml-1 font-mono tabular-nums text-indigo-300">{{ stageActiveJob.progressPct }}%</span></p>
            <p class="mt-1 text-[12px] text-white/70">{{ stageActiveJob?.progressMsg || '模型已受理，完成后自动无刷新呈现' }}</p>
          </div>
        </div>

        <div class="pointer-events-none absolute inset-x-4 top-3.5 z-10 flex items-center justify-between gap-2">
          <div class="cd-glass-popover flex items-center gap-2 rounded-full border border-white/15 bg-black/55 px-3 py-1 text-[12px] text-white/95">
            <span class="h-2 w-2 rounded-full" :class="stageGenerating ? 'animate-pulse bg-indigo-400' : stageMeta.mediaId ? 'bg-emerald-400' : 'bg-slate-400'" />
            <span class="font-semibold">{{ stageMeta.badge }}</span><span class="text-white/55">·</span><span class="max-w-[220px] truncate text-white/80">{{ stageMeta.title }}</span>
          </div>
          <span class="cd-glass-popover hidden rounded-full border border-white/15 bg-black/50 px-2.5 py-1 font-mono text-[11.5px] text-white/80 sm:inline-flex">{{ aspectRatioLabel }}</span>
        </div>

        <div v-if="stagePreviewUrl && !stageGenerating" class="pointer-events-none absolute bottom-3 right-3.5 z-10 hidden items-center gap-1.5 rounded-full border border-white/15 bg-black/55 px-2.5 py-1 text-[11.5px] text-white/80 opacity-0 backdrop-blur-md transition duration-200 group-hover:opacity-100 sm:inline-flex">
          <Expand class="h-3 w-3 text-indigo-300" /><span>点击画面进入灯箱</span>
        </div>
      </div>

      <!-- 底部精雕影棚动作坞 -->
      <div v-if="stagePreviewUrl && !stageGenerating" class="flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/85 px-4 py-2.5 backdrop-blur-md">
        <div class="flex min-w-0 items-center gap-2 text-[12.5px] text-[var(--cd-text-secondary)]">
          <span class="h-2 w-2 shrink-0 rounded-full bg-[var(--cd-ok)] shadow-[0_0_8px_rgba(16,185,129,0.55)]" />
          <span class="truncate font-medium text-[var(--cd-text-primary)]">{{ stageMeta.badge }}已就绪</span>
          <span class="hidden text-[var(--cd-text-muted)] xl:inline">· 已自动作为全剧视觉一致性锚点</span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <button type="button" class="cd-btn cd-btn-sm whitespace-nowrap !h-8 !px-3" @click="openLightboxByKey(stageMeta.key)"><Expand class="h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" /><span>灯箱审图</span></button>
          <button type="button" class="cd-btn cd-btn-sm whitespace-nowrap !h-8 !border-[var(--cd-accent-border)] !bg-[var(--cd-accent-muted)] !px-3 !text-[var(--cd-accent-text)]" @click="openEditModalFromStage"><Wand2 class="h-3.5 w-3.5 shrink-0" /><span>AI 编辑</span></button>
          <button type="button" class="cd-btn cd-btn-sm whitespace-nowrap !h-8 !px-3" :disabled="uploadingLocal" @click="triggerLocalUpload"><Loader2 v-if="uploadingLocal" class="h-3.5 w-3.5 shrink-0 animate-spin" /><Upload v-else class="h-3.5 w-3.5 shrink-0" /><span>{{ uploadingLocal ? '上传中...' : '替换图片' }}</span></button>
          <button type="button" class="cd-btn cd-btn-primary cd-btn-sm whitespace-nowrap !h-8 !px-3.5" :disabled="dispatchingKey !== null" @click="triggerImageGen(stageMeta.slot, stageMeta.wardrobeId)"><Sparkles class="h-3.5 w-3.5 shrink-0" /><span>AI 重绘</span></button>
        </div>
      </div>
    </div>

    <!-- 角色横向多造型 / 视角独立单图卡画廊 -->
    <div v-if="isCharacter" class="space-y-3 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-4 shadow-[var(--cd-shadow-card)]">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <Shirt class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">多造型 / 视角独立单图卡</span>
          <span class="cd-pill cd-pill-accent font-mono">{{ wardrobes.length + 1 }}</span>
          <span class="hidden text-[12px] text-[var(--cd-text-muted)] lg:inline">单人纯净白底独立单图，可直接注入分镜参考槽</span>
        </div>
        <button type="button" class="cd-btn cd-btn-sm" @click="showAddWardrobe = !showAddWardrobe">
          <Plus class="h-3.5 w-3.5" /><span>{{ showAddWardrobe ? '收起表单' : '新增造型 / 视角' }}</span>
        </button>
      </div>

      <div v-if="showFaceLockBar" class="flex items-center gap-3 rounded-xl border border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)] px-3.5 py-2.5">
        <div class="cd-portrait-stage flex h-11 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-white/40 shadow-sm">
          <img v-if="portraitThumbUrl" :src="portraitThumbUrl" :alt="asset.name" class="h-full w-full object-contain" />
          <Lock v-else class="h-3.5 w-3.5 text-slate-500" />
        </div>
        <div class="min-w-0 flex-1 text-[12.5px] leading-snug">
          <div class="flex items-center gap-1.5 font-semibold text-[var(--cd-accent-text)]"><Lock class="h-3.5 w-3.5 shrink-0" /><span>主定妆锁脸锚定已激活</span></div>
          <p class="mt-0.5 text-[var(--cd-text-secondary)]">生成造型变体时自动注入主定妆照为参考锚点，锁死五官与体态，仅换妆造</p>
        </div>
      </div>

      <div v-if="showAddWardrobe" class="grid grid-cols-1 gap-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3 sm:grid-cols-12">
        <input v-model="newWardrobeName" type="text" placeholder="造型 / 视角名（如：雨夜战损装 / 侧身持剑）" class="cd-input !h-9 sm:col-span-4" @keydown="onWardrobeEnter" />
        <input v-model="newWardrobePrompt" type="text" placeholder="服饰、妆造或镜头视角细描（自动锚定主定妆五官）" class="cd-input !h-9 sm:col-span-6" @keydown="onWardrobeEnter" />
        <button type="button" class="cd-btn cd-btn-primary !h-9 sm:col-span-2" :disabled="!newWardrobeName.trim()" @click="handleAddWardrobe">添加</button>
      </div>

      <div class="flex gap-3 overflow-x-auto pb-1">
        <div class="group relative flex w-32 shrink-0 cursor-pointer flex-col overflow-hidden rounded-xl border transition-all duration-200" :class="activeWardrobeId === null ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] shadow-[var(--cd-accent-glow)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] hover:border-[var(--cd-border-strong)]'" @click="activeWardrobeId = null">
          <div class="cd-portrait-stage relative flex aspect-[4/5] w-full items-center justify-center overflow-hidden p-1.5">
            <img v-if="portraitThumbUrl" :src="portraitThumbUrl" :alt="asset.name" class="h-full w-full object-contain" />
            <Shirt v-else class="h-6 w-6 text-slate-400" />
            <div v-if="findActiveImageJob('asset_portrait') || dispatchingKey === 'asset_portrait'" class="cd-shimmer-skeleton absolute inset-0 flex items-center justify-center bg-black/45"><Loader2 class="h-5 w-5 animate-spin text-indigo-300" /></div>
            <span class="absolute left-1.5 top-1.5 rounded-md bg-[var(--cd-accent)] px-1.5 py-0.5 text-[10.5px] font-semibold text-white shadow">主定妆</span>
            <span class="absolute bottom-1.5 right-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-white/80" :class="asset.identityPortraitMediaId ? 'bg-[var(--cd-ok)]' : 'bg-slate-400'" />
          </div>
          <div class="flex items-center justify-between gap-1 px-2.5 py-2 text-[12px]">
            <span class="truncate font-semibold text-[var(--cd-text-primary)]">默认定妆</span>
            <div class="flex shrink-0 items-center gap-1">
              <button v-if="asset.identityPortraitMediaId" type="button" class="rounded p-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" title="灯箱查看大图" @click.stop="openLightboxByKey('asset_portrait')"><Expand class="h-3.5 w-3.5" /></button>
              <button type="button" class="font-medium text-[var(--cd-accent-text)] hover:underline" :disabled="dispatchingKey !== null" @click.stop="triggerImageGen('asset_portrait')">重绘</button>
            </div>
          </div>
        </div>

        <div v-for="w in wardrobes" :key="w.id" class="group relative flex w-36 shrink-0 cursor-pointer flex-col overflow-hidden rounded-xl border transition-all duration-200" :class="activeWardrobeId === w.id ? 'border-[var(--cd-accent)] bg-[var(--cd-accent-muted)] shadow-[var(--cd-accent-glow)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] hover:border-[var(--cd-border-strong)]'" @click="activeWardrobeId = w.id">
          <div class="cd-portrait-stage relative flex aspect-[4/5] w-full items-center justify-center overflow-hidden p-1.5">
            <img v-if="graph.getMediaUrl(w.wardrobeMediaId, 'thumb')" :src="graph.getMediaUrl(w.wardrobeMediaId, 'thumb')!" :alt="w.name" class="h-full w-full object-contain" />
            <Shirt v-else class="h-6 w-6 text-slate-400" />
            <div v-if="findActiveImageJob('wardrobe', w.id) || dispatchingKey === `wardrobe:${w.id}`" class="cd-shimmer-skeleton absolute inset-0 flex items-center justify-center bg-black/45"><Loader2 class="h-5 w-5 animate-spin text-indigo-300" /></div>
            <span v-if="w.isDefault" class="absolute left-1.5 top-1.5 rounded-md bg-[var(--cd-ok)] px-1.5 py-0.5 text-[10.5px] font-semibold text-white shadow">默认</span>
            <span class="absolute bottom-1.5 right-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-white/80" :class="w.wardrobeMediaId ? 'bg-[var(--cd-ok)]' : 'bg-slate-400'" />
          </div>
          <div class="flex items-center justify-between gap-1 px-2.5 py-2 text-[12px]">
            <span class="truncate font-medium text-[var(--cd-text-primary)]" :title="w.name">{{ w.name }}</span>
            <div class="flex shrink-0 items-center gap-1">
              <button v-if="w.wardrobeMediaId" type="button" class="rounded p-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-text-primary)]" title="灯箱查看大图" @click.stop="openLightboxByKey(`wardrobe:${w.id}`)"><Expand class="h-3.5 w-3.5" /></button>
              <button type="button" class="font-medium text-[var(--cd-accent-text)] hover:underline" :disabled="dispatchingKey !== null" @click.stop="triggerImageGen('wardrobe', w.id)">{{ w.wardrobeMediaId ? '重绘' : '出图' }}</button>
              <button type="button" class="rounded p-0.5 text-[var(--cd-text-muted)] hover:text-[var(--cd-danger)]" title="删除造型卡" @click.stop="handleDeleteWardrobe(w.id)"><Trash2 class="h-3.5 w-3.5" /></button>
            </div>
          </div>
        </div>

        <button type="button" class="flex w-32 shrink-0 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)]/55 px-3 py-6 text-center text-[var(--cd-text-secondary)] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-accent-muted)]/60 hover:text-[var(--cd-accent-text)]" @click="showAddWardrobe = true">
          <span class="flex h-10 w-10 items-center justify-center rounded-full border border-dashed border-current"><Plus class="h-5 w-5" /></span>
          <span class="text-[12.5px] font-medium">新增造型 / 视角</span>
        </button>
      </div>
    </div>

    <AssetLightboxModal :open="lightboxOpen" :items="lightboxItems" :active-index="lightboxIndex" :regenerating="dispatchingKey !== null" @close="lightboxOpen = false" @update:active-index="(idx) => (lightboxIndex = idx)" @regenerate="(item) => triggerImageGen(item.slot, item.wardrobeId)" @edit="openEditModalFromLightbox" />

    <ImageEditStudioModal v-if="editModalTarget && graph.project" :open="true" :project-id="graph.project.id" :edit-slot="editModalTarget.slot" :target-entity-id="editModalTarget.targetEntityId" :source-media-id="editModalTarget.sourceMediaId" :title="editModalTarget.title" :subtitle="editModalTarget.subtitle" :aspect-ratio="editModalTarget.aspectRatio" @close="editModalTarget = null" @adopted="editModalTarget = null" />
  </div>
</template>
