<script setup lang="ts">
import { AudioLines, ChevronDown, Loader2, RefreshCw, Wand2 } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useHistoryStore } from '../../stores/history.store.js';
import { useProjectGraphStore } from '../../stores/project-graph.store.js';
import { useSystemStore } from '../../stores/system.store.js';
import { autoAssignProjectVoices } from './voice-tts-api.js';

const graph = useProjectGraphStore();
const history = useHistoryStore();
const system = useSystemStore();

const menuOpen = ref(false);
const assigning = ref(false);
const rootRef = ref<HTMLElement | null>(null);

const characterCount = computed(() => graph.characterAssets.length);
const unboundCount = computed(() => graph.characterAssets.filter((a) => !a.voiceBinding).length);

function toggleMenu(): void {
  if (assigning.value || characterCount.value === 0) return;
  menuOpen.value = !menuOpen.value;
}

function handleOutsideClick(event: MouseEvent): void {
  if (!menuOpen.value) return;
  const target = event.target as Node | null;
  if (rootRef.value && target && !rootRef.value.contains(target)) {
    menuOpen.value = false;
  }
}

async function runAutoAssign(overwriteExisting: boolean): Promise<void> {
  const pid = graph.project?.id;
  if (!pid) return;
  menuOpen.value = false;
  assigning.value = true;
  try {
    const res = await autoAssignProjectVoices(pid, { overwriteExisting });
    await Promise.all([graph.refreshCurrent(), history.loadHistory(pid)]);
    if (res.assignedCount === 0 && res.skippedCount > 0) {
      system.pushToast(`全部 ${res.skippedCount} 位角色均已绑定音色，无需补齐`, 'info', 3000);
    } else {
      system.pushToast(
        `智能配音完成：已分配 ${res.assignedCount} 位角色，跳过 ${res.skippedCount} 位`,
        'success',
        3600,
      );
    }
  } catch (err) {
    system.pushToast(err instanceof Error ? err.message : '一键智能配音失败', 'error', 4000);
  } finally {
    assigning.value = false;
  }
}

onMounted(() => document.addEventListener('click', handleOutsideClick));
onUnmounted(() => document.removeEventListener('click', handleOutsideClick));
</script>

<template>
  <div ref="rootRef" class="relative">
    <button
      type="button"
      class="cd-btn cd-btn-sm"
      :disabled="assigning || characterCount === 0"
      title="按剧本与角色人设自动分配不撞声配音"
      @click.stop="toggleMenu"
    >
      <Loader2 v-if="assigning" class="h-3.5 w-3.5 animate-spin text-[var(--cd-ok)]" />
      <AudioLines v-else class="h-3.5 w-3.5 text-[var(--cd-ok)]" />
      <span>{{ assigning ? '配音匹配中...' : `一键智能配音${unboundCount > 0 ? ` (未绑 ${unboundCount})` : ''}` }}</span>
      <ChevronDown class="h-3 w-3 opacity-70" />
    </button>

    <div
      v-if="menuOpen"
      class="absolute right-0 top-full z-30 mt-1.5 w-60 rounded-xl border border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] p-1.5 shadow-xl"
    >
      <button
        type="button"
        class="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--cd-bg-card)]"
        :disabled="unboundCount === 0"
        @click="runAutoAssign(false)"
      >
        <Wand2 class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-ok)]" />
        <div class="min-w-0">
          <div class="text-[12.5px] font-medium text-[var(--cd-text-primary)]">仅补齐未配音角色</div>
          <div class="text-[11px] text-[var(--cd-text-muted)]">保留已有绑定，仅补齐 {{ unboundCount }} 位未绑角色</div>
        </div>
      </button>
      <button
        type="button"
        class="mt-1 flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--cd-bg-card)]"
        @click="runAutoAssign(true)"
      >
        <RefreshCw class="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cd-accent-text)]" />
        <div class="min-w-0">
          <div class="text-[12.5px] font-medium text-[var(--cd-text-primary)]">按剧本重排全剧角色音色</div>
          <div class="text-[11px] text-[var(--cd-text-muted)]">覆盖全部 {{ characterCount }} 位角色并防撞声重排</div>
        </div>
      </button>
    </div>
  </div>
</template>
