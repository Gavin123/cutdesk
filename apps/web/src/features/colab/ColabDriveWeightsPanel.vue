<script setup lang="ts">
import { Check, ChevronDown, ChevronUp, Copy, HardDrive } from 'lucide-vue-next';
import { computed, onUnmounted, ref } from 'vue';
import type { ColabDriveModelScanResult } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const PREFERRED_CATEGORIES = [
  'checkpoints',
  'diffusion_models',
  'loras',
  'vae',
  'text_encoders',
  'latent_upscale_models',
  'controlnet',
  'embeddings',
] as const;

const props = defineProps<{
  scan: ColabDriveModelScanResult;
}>();

const system = useSystemStore();
const expanded = ref(true);
const copiedPath = ref('');
let resetTimer: number | null = null;

const categoryGroups = computed(() => {
  const keys = Object.keys(props.scan.categories);
  const ordered = [
    ...PREFERRED_CATEGORIES.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !PREFERRED_CATEGORIES.includes(k as (typeof PREFERRED_CATEGORIES)[number])).sort(),
  ];
  return ordered.map((category) => ({
    category,
    files: props.scan.categories[category] ?? [],
  }));
});

function formatBytes(sizeBytes: number): string {
  if (sizeBytes <= 0) return '—';
  const gb = sizeBytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = sizeBytes / (1024 ** 2);
  return `${mb.toFixed(1)} MB`;
}

async function copyRelPath(relPath: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(relPath);
    copiedPath.value = relPath;
    system.pushToast(`已复制权重相对路径：${relPath}`, 'success', 2000);
    if (resetTimer !== null) window.clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => {
      copiedPath.value = '';
      resetTimer = null;
    }, 1600);
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '复制路径失败', 'warn', 2600);
  }
}

onUnmounted(() => {
  if (resetTimer !== null) {
    window.clearTimeout(resetTimer);
    resetTimer = null;
  }
});
</script>

<template>
  <section class="cd-card overflow-hidden">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cd-border)] bg-[var(--cd-bg-surface)] px-4 py-2.5">
      <button
        type="button"
        class="flex cursor-pointer items-center gap-2 text-[13.5px] font-semibold text-[var(--cd-text-primary)]"
        @click="expanded = !expanded"
      >
        <HardDrive class="h-4 w-4 text-[var(--cd-ok)]" />
        <span>Google Drive 权重目录扫描结果</span>
        <span class="cd-pill cd-pill-ok tabular-nums">共 {{ scan.totalFiles }} 个权重</span>
        <span class="cd-pill font-mono text-[11.5px]">{{ scan.remoteDir }}/models</span>
        <ChevronUp v-if="expanded" class="h-4 w-4 text-[var(--cd-text-muted)]" />
        <ChevronDown v-else class="h-4 w-4 text-[var(--cd-text-muted)]" />
      </button>
      <span class="text-[12px] text-[var(--cd-text-muted)]">点击任意权重条目即可复制相对路径填入 required_models</span>
    </div>

    <div v-if="expanded" class="space-y-3 p-4">
      <div
        v-if="categoryGroups.length === 0 || scan.totalFiles === 0"
        class="rounded-lg border border-dashed border-[var(--cd-border)] py-6 text-center text-[13px] text-[var(--cd-text-muted)]"
      >
        暂未在 {{ scan.remoteDir }}/models 子目录下发现 .safetensors / .ckpt / .pt / .gguf 等权重文件。
      </div>

      <div v-else class="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div
          v-for="group in categoryGroups"
          :key="group.category"
          class="rounded-xl border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] p-3"
        >
          <div class="mb-2 flex items-center justify-between gap-2">
            <code class="font-mono text-[13px] font-semibold text-[var(--cd-accent-text)]">{{ group.category }}/</code>
            <span class="cd-pill tabular-nums text-[11.5px]">{{ group.files.length }} 个</span>
          </div>
          <div v-if="group.files.length === 0" class="text-[12px] text-[var(--cd-text-muted)]">目录为空</div>
          <div v-else class="max-h-44 space-y-1 overflow-y-auto pr-1">
            <button
              v-for="file in group.files"
              :key="file.relPath"
              type="button"
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-transparent bg-[var(--cd-bg-card)] px-2.5 py-1.5 text-left text-[12px] transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-accent-muted)]"
              :title="`点击复制：${file.relPath}`"
              @click="copyRelPath(file.relPath)"
            >
              <span class="flex min-w-0 items-center gap-1.5 font-mono text-[var(--cd-text-primary)]">
                <Check v-if="copiedPath === file.relPath" class="h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
                <Copy v-else class="h-3.5 w-3.5 shrink-0 text-[var(--cd-text-muted)]" />
                <span class="truncate">{{ file.relPath }}</span>
              </span>
              <span class="shrink-0 font-mono text-[11.5px] text-[var(--cd-text-muted)]">{{ formatBytes(file.sizeBytes) }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
