<script setup lang="ts">
import type { MediaAssetRef, Shot, Take } from '@cutdesk/shared';
import { Cpu, Download, FileCode, Film, Music, Sparkles, Subtitles, Volume2, X } from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';
import { apiRequest, downloadAuthorizedFile, withMediaAuthToken } from '../../api/http.js';
import StudioSplitter from '../../components/shared/StudioSplitter.vue';
import { useJobsStore } from '../../stores/jobs.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import ExportCinemaPanel from './ExportCinemaPanel.vue';

interface ExportCapabilitiesPayload {
  ffmpeg: { available: boolean; version: string | null; selectedVideoEncoder: string; availableLgplEncoders: string[] };
  optionalPlugins: Array<{ id: string; displayName: string; fileExtension: string; experimentalNote?: string }>;
}

const graph = useProjectGraphStore();
const jobs = useJobsStore();
const system = useSystemStore();

const containerRef = ref<HTMLElement | null>(null);
const leftPanePct = ref(47);
const capabilities = ref<ExportCapabilitiesPayload | null>(null);

const resolution = ref<'720p' | '1080p'>('1080p');
const fps = ref<24 | 30>(24);
const normalizeLoudness = ref(true);
const burnSubtitles = ref(false);
const bgmDucking = ref(false);
const bgmMediaId = ref<string | null>(null);
const bgmFileName = ref('');
const bgmPreviewUrl = ref<string | null>(null);
const uploadingBgm = ref(false);
const exporting = ref(false);

const activeExportJobId = ref<string | null>(null);
const selectedArchiveTakeId = ref<string | null>(null);
const inspectedShotIds = ref<string[]>([]);

const shots = computed(() => graph.activeEpisodeShots);
const readyShots = computed(() => shots.value.filter((s) => Boolean(s.activeVideoTakeId)));
const totalDurationSec = computed(() => shots.value.reduce((acc, s) => acc + s.durationSec, 0));
const archivedExports = computed(() =>
  graph.activeEpisodeId ? graph.getTakes('episode', graph.activeEpisodeId, 'video') : [],
);

watch(
  () => graph.activeEpisodeId,
  () => {
    activeExportJobId.value = null;
    selectedArchiveTakeId.value = null;
    inspectedShotIds.value = shots.value.filter((s) => Boolean(s.activeVideoTakeId)).map((s) => s.id);
  },
  { immediate: true },
);

watch(
  () => graph.project?.id,
  () => {
    activeExportJobId.value = null;
    selectedArchiveTakeId.value = null;
    bgmMediaId.value = null;
    bgmFileName.value = '';
    bgmPreviewUrl.value = null;
    bgmDucking.value = false;
  },
);

const latestExportJob = computed(() => {
  const epId = graph.activeEpisodeId;
  if (activeExportJobId.value) {
    const hit = jobs.list.find((j) => j.id === activeExportJobId.value && j.episodeId === epId);
    if (hit) return hit;
  }
  return jobs.list.find((j) => j.jobType === 'video_export' && j.episodeId === epId) ?? null;
});

const selectedArchiveTake = computed<Take | null>(() =>
  selectedArchiveTakeId.value
    ? (archivedExports.value.find((t) => t.id === selectedArchiveTakeId.value) ?? null)
    : (archivedExports.value[0] ?? null),
);

const activePlayerInfo = computed(() => {
  if (selectedArchiveTakeId.value && selectedArchiveTake.value) {
    const media = graph.getMedia(selectedArchiveTake.value.mediaFileId);
    return {
      label: `归档 v${selectedArchiveTake.value.versionNo}`,
      videoUrl: graph.getMediaUrl(selectedArchiveTake.value.mediaFileId, 'original'),
      rawPath: media?.originalUrl ?? null,
    };
  }
  const res = latestExportJob.value?.result;
  if (res && latestExportJob.value?.status === 'succeeded' && typeof res['videoUrl'] === 'string') {
    return {
      label: `最新成片 · ${res['width'] ?? ''}×${res['height'] ?? ''}`,
      videoUrl: withMediaAuthToken(res['videoUrl']),
      rawPath: res['videoUrl'],
    };
  }
  if (selectedArchiveTake.value) {
    const media = graph.getMedia(selectedArchiveTake.value.mediaFileId);
    return {
      label: `归档 v${selectedArchiveTake.value.versionNo}`,
      videoUrl: graph.getMediaUrl(selectedArchiveTake.value.mediaFileId, 'original'),
      rawPath: media?.originalUrl ?? null,
    };
  }
  return { label: '尚未合成成片', videoUrl: null, rawPath: null };
});

function handleSplitDrag(deltaPx: number): void {
  const totalW = containerRef.value?.clientWidth ?? 1000;
  if (totalW > 0) leftPanePct.value = Math.min(64, Math.max(34, leftPanePct.value + (deltaPx / totalW) * 100));
}

function getShotThumbUrl(shot: Shot): string | null {
  if (shot.activeImageTakeId) {
    const url = graph.getMediaUrl(graph.takesById[shot.activeImageTakeId]?.mediaFileId, 'thumb');
    if (url) return url;
  }
  for (const r of graph.shotRefsByShotId[shot.id] ?? []) {
    const url = graph.getMediaUrl(graph.assetsById[r.assetId]?.identityPortraitMediaId, 'thumb');
    if (url) return url;
  }
  return null;
}

function toggleShotInspect(shotId: string): void {
  inspectedShotIds.value = inspectedShotIds.value.includes(shotId)
    ? inspectedShotIds.value.filter((id) => id !== shotId)
    : [...inspectedShotIds.value, shotId];
}

async function loadCapabilities(): Promise<void> {
  try {
    capabilities.value = await apiRequest<ExportCapabilitiesPayload>('/api/v1/studio/export/capabilities');
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '探测编码器能力失败', 'error', 3500);
  }
}

async function handleBgmFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const pid = graph.project?.id;
  if (!file || !pid) return;
  uploadingBgm.value = true;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
    const uploaded = await apiRequest<MediaAssetRef>('/api/v1/media/upload', {
      method: 'POST',
      body: { projectId: pid, mediaKind: 'audio', mimeType: file.type || 'audio/mpeg', dataBase64: btoa(binary) },
    });
    bgmMediaId.value = uploaded.id;
    bgmFileName.value = file.name;
    bgmPreviewUrl.value = withMediaAuthToken(uploaded.originalUrl);
    bgmDucking.value = true;
    system.pushToast(`已上传背景音乐「${file.name}」`, 'success', 2500);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '上传背景音乐失败', 'error', 3500);
  } finally {
    uploadingBgm.value = false;
    input.value = '';
  }
}

function clearBgm(): void {
  bgmMediaId.value = null;
  bgmFileName.value = '';
  bgmPreviewUrl.value = null;
  bgmDucking.value = false;
}

async function handleExportMp4(): Promise<void> {
  const ep = graph.activeEpisode;
  if (!ep) return;
  if (bgmDucking.value && !bgmMediaId.value) {
    system.pushToast('已开启 BGM 人声闪避，请先上传背景音乐文件', 'warn', 3200);
    return;
  }
  exporting.value = true;
  selectedArchiveTakeId.value = null;
  try {
    const res = await apiRequest<{ job: { id: string } }>(`/api/v1/studio/episodes/${ep.id}/export/mp4`, {
      method: 'POST',
      body: { resolution: resolution.value, fps: fps.value, normalizeLoudness: normalizeLoudness.value, burnSubtitles: burnSubtitles.value, bgmDucking: bgmDucking.value, bgmMediaId: bgmDucking.value ? bgmMediaId.value : null },
    });
    activeExportJobId.value = res.job.id;
    system.pushToast('已提交硬件加速成片合成任务', 'info', 2600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '发起成片合成失败', 'error', 4000);
  } finally {
    exporting.value = false;
  }
}

async function handleDownload(url: string, fallbackName: string): Promise<void> {
  try {
    await downloadAuthorizedFile(url, fallbackName);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '下载导出文件失败', 'error', 3500);
  }
}

watch(
  () => system.runtimeEnv?.ffmpeg.available,
  (next, prev) => {
    if (next !== prev) void loadCapabilities();
  },
);

onMounted(() => void loadCapabilities());
</script>

<template>
  <div ref="containerRef" data-tour="export-workspace" class="flex h-full min-h-0 flex-1 overflow-hidden">
    <!-- 左栏：镜头缩略图轨 + 后期成片参数 + 多格式交付按钮 -->
    <section class="cd-card flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden" :style="{ width: `${leftPanePct}%` }">
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--cd-border)] px-5 py-3.5">
        <div class="flex items-center gap-2">
          <Film class="h-4 w-4 text-[var(--cd-accent-text)]" />
          <span class="text-[15px] font-semibold tracking-tight text-[var(--cd-text-primary)]">成片镜头序列与后期配置</span>
        </div>
        <button
          v-if="capabilities && !capabilities.ffmpeg.available"
          type="button"
          class="cd-pill cd-pill-danger cursor-pointer font-mono transition hover:brightness-110"
          title="点击查看 FFmpeg 安装指引并重新检测"
          @click="system.openDepsGuideModal()"
        >
          <Cpu class="h-3.5 w-3.5" />
          <span>未检测到 FFmpeg · 点此查看安装指引</span>
        </button>
        <span v-else-if="capabilities" class="cd-pill cd-pill-ok font-mono">
          <Cpu class="h-3.5 w-3.5" />
          <span>{{ capabilities.ffmpeg.selectedVideoEncoder }}</span>
        </span>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <div class="space-y-3 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-4 shadow-[var(--cd-shadow-card)]">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">
              成片镜头轨（已定版 {{ readyShots.length }}/{{ shots.length }} 镜 · 约 {{ totalDurationSec.toFixed(1) }}s）
            </span>
            <span class="text-[12px] text-[var(--cd-text-muted)]">全集已定版镜头将按序号自动拼接</span>
          </div>

          <div v-if="shots.length === 0" class="rounded-xl border border-dashed border-[var(--cd-border)] py-6 text-center text-[13px] text-[var(--cd-text-muted)]">
            当前剧集尚无镜头，请先在 Step 03 生成视频分镜。
          </div>

          <div v-else class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <div
              v-for="s in shots"
              :key="s.id"
              class="cursor-pointer overflow-hidden rounded-xl border transition"
              :class="inspectedShotIds.includes(s.id) ? 'border-[var(--cd-accent-border)] bg-[var(--cd-accent-muted)]' : 'border-[var(--cd-border)] bg-[var(--cd-bg-card)] hover:border-[var(--cd-border-strong)]'"
              @click="toggleShotInspect(s.id)"
            >
              <div class="relative flex h-20 items-center justify-center bg-[var(--cd-bg-media)]">
                <img v-if="getShotThumbUrl(s)" :src="getShotThumbUrl(s)!" :alt="`镜 ${s.shotNo}`" class="h-full w-full object-cover" />
                <Film v-else class="h-5 w-5 text-white/35" />
                <span class="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white">#{{ String(s.shotNo).padStart(2, '0') }}</span>
                <span class="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white">{{ s.durationSec }}s</span>
              </div>
              <div class="flex items-center justify-between px-2.5 py-1.5 text-[12px]">
                <span :class="s.activeVideoTakeId ? 'font-medium text-[var(--cd-ok)]' : 'text-[var(--cd-text-muted)]'">
                  {{ s.activeVideoTakeId ? '视频就绪' : '待出片' }}
                </span>
                <Volume2 v-if="s.activeAudioTakeId" class="h-3.5 w-3.5 text-[var(--cd-warn)]" title="已配音" />
              </div>
            </div>
          </div>
        </div>

        <div class="space-y-3.5 rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-4 shadow-[var(--cd-shadow-card)]">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-[14px] font-semibold text-[var(--cd-text-primary)]">后期母版与音画参数</span>
            <div class="flex items-center gap-2">
              <div class="cd-seg !p-0.5">
                <button type="button" class="cd-seg-btn !h-7 !px-3 !text-[12px]" :class="{ 'cd-seg-btn-active': resolution === '720p' }" @click="resolution = '720p'">720p</button>
                <button type="button" class="cd-seg-btn !h-7 !px-3 !text-[12px]" :class="{ 'cd-seg-btn-active': resolution === '1080p' }" @click="resolution = '1080p'">1080p</button>
              </div>
              <div class="cd-seg !p-0.5">
                <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': fps === 24 }" @click="fps = 24">24fps</button>
                <button type="button" class="cd-seg-btn !h-7 !px-2.5 !text-[12px]" :class="{ 'cd-seg-btn-active': fps === 30 }" @click="fps = 30">30fps</button>
              </div>
            </div>
          </div>

          <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label class="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2.5 text-[13px] font-medium">
              <input v-model="burnSubtitles" type="checkbox" class="h-4 w-4 accent-[var(--cd-accent)]" /><span>烧录中文字幕</span>
            </label>
            <label class="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2.5 text-[13px] font-medium">
              <input v-model="normalizeLoudness" type="checkbox" class="h-4 w-4 accent-[var(--cd-accent)]" /><span>-14 LUFS 响度</span>
            </label>
            <label class="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] px-3 py-2.5 text-[13px] font-medium">
              <input v-model="bgmDucking" type="checkbox" class="h-4 w-4 accent-[var(--cd-accent)]" /><span>BGM 人声闪避</span>
            </label>
          </div>

          <div class="space-y-2.5 rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-card)] p-3 text-[12.5px]">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="flex items-center gap-2 text-[var(--cd-text-secondary)]">
                <Music class="h-4 w-4 text-[var(--cd-accent-text)]" />
                <span>{{ bgmFileName ? `BGM：${bgmFileName}（混音 25% · Auto-Duck）` : '上传背景音乐（MP3 / WAV，自动启用人声闪避）' }}</span>
              </span>
              <div class="flex items-center gap-1.5">
                <label class="cd-btn cd-btn-sm">
                  <span>{{ uploadingBgm ? '上传中...' : bgmFileName ? '更换 BGM' : '上传 BGM' }}</span>
                  <input type="file" accept="audio/*" class="hidden" :disabled="uploadingBgm" @change="handleBgmFileChange" />
                </label>
                <button v-if="bgmMediaId" type="button" class="cd-btn cd-btn-ghost cd-btn-sm !px-1.5" @click="clearBgm">
                  <X class="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <audio v-if="bgmPreviewUrl" :src="bgmPreviewUrl" controls class="h-8 w-full" />
          </div>

          <button type="button" class="cd-btn cd-btn-primary cd-btn-lg w-full" :disabled="exporting || !graph.activeEpisode || readyShots.length === 0" @click="handleExportMp4">
            <Sparkles class="h-4 w-4" /><span>{{ exporting ? '派发合成中...' : '导出 MP4 成片' }}</span>
          </button>

          <div v-if="graph.activeEpisode" class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <button type="button" class="cd-btn cd-btn-sm" @click="handleDownload(`/api/v1/studio/episodes/${graph.activeEpisode.id}/export/srt`, `${graph.activeEpisode.id}.srt`)">
              <Subtitles class="h-3.5 w-3.5 text-[var(--cd-ok)]" /><span>SRT 字幕</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm" @click="handleDownload(`/api/v1/studio/episodes/${graph.activeEpisode.id}/export/ass`, `${graph.activeEpisode.id}.ass`)">
              <Subtitles class="h-3.5 w-3.5 text-[var(--cd-warn)]" /><span>ASS 字幕</span>
            </button>
            <button type="button" class="cd-btn cd-btn-sm" @click="handleDownload(`/api/v1/studio/episodes/${graph.activeEpisode.id}/export/fcpxml`, `${graph.activeEpisode.id}.fcpxml`)">
              <FileCode class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>FCPXML 1.10</span>
            </button>
            <button
              v-for="p in capabilities?.optionalPlugins ?? []"
              :key="p.id"
              type="button"
              class="cd-btn cd-btn-sm"
              @click="handleDownload(`/api/v1/studio/episodes/${graph.activeEpisode.id}/export/plugin/${p.id}`, `${graph.activeEpisode.id}-${p.id}.${p.fileExtension}`)"
            >
              <Download class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span class="truncate">{{ p.displayName }}</span>
            </button>
          </div>
        </div>
      </div>
    </section>

    <StudioSplitter orientation="vertical" :hud-text="`${Math.round(leftPanePct)}%`" @drag-delta="handleSplitDrag" />

    <ExportCinemaPanel :player-label="activePlayerInfo.label" :video-url="activePlayerInfo.videoUrl" :raw-download-path="activePlayerInfo.rawPath" :latest-job="latestExportJob" :archived-exports="archivedExports" :selected-take-id="selectedArchiveTake?.id ?? null" :episode-id="graph.activeEpisode?.id ?? 'cutdesk'" @select-take="(id) => (selectedArchiveTakeId = id)" @download="handleDownload" />
  </div>
</template>
