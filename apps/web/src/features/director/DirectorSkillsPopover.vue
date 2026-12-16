<script setup lang="ts">
import type { SkillCatalogIndexItem, SkillSourceTier } from '@cutdesk/shared';
import { ArrowRight, BookOpen, Search, Sparkles } from 'lucide-vue-next';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSkillsStore } from '../../stores/skills.store.js';

const props = defineProps<{ skills: SkillCatalogIndexItem[]; projectId?: string | null }>();
const emit = defineEmits<{ (e: 'select', skillId: string): void }>();

const router = useRouter();
const skillsStore = useSkillsStore();

const open = ref(false);
const query = ref('');
const loadError = ref<string | null>(null);
const rootRef = ref<HTMLElement | null>(null);

const enabledSkills = computed<SkillCatalogIndexItem[]>(() => {
  if (skillsStore.loaded) {
    return skillsStore.enabledSelectableSkills.map((item) => ({
      id: item.id,
      name: item.name,
      mode: item.mode,
      summary: item.summary,
      toolsets: item.toolsets,
      sourceTier: item.sourceTier,
    }));
  }
  return props.skills.filter((s) => s.id !== 'core-director');
});

const filteredSkills = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return enabledSkills.value;
  return enabledSkills.value.filter(
    (sk) =>
      sk.id.toLowerCase().includes(q) ||
      sk.name.toLowerCase().includes(q) ||
      sk.summary.toLowerCase().includes(q) ||
      sk.toolsets.some((ts) => ts.toLowerCase().includes(q)),
  );
});

function tierBadgeLabel(tier: SkillSourceTier): string {
  return tier === 'project' ? '剧目专属' : tier === 'user' ? '用户覆盖' : '官方内置';
}

async function ensureFreshSkills(): Promise<void> {
  loadError.value = null;
  try {
    await skillsStore.loadSkills(props.projectId ?? undefined);
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : '技能列表刷新失败';
  }
}

function togglePopover(): void {
  open.value = !open.value;
  if (open.value) {
    query.value = '';
    void ensureFreshSkills();
  }
}

function selectSkill(skillId: string): void {
  emit('select', skillId);
  open.value = false;
}

function goToSkillsSettings(): void {
  open.value = false;
  void router.push('/settings?section=skills');
}

function handleOutsideClick(event: PointerEvent): void {
  if (open.value && rootRef.value && !rootRef.value.contains(event.target as Node)) open.value = false;
}

function handleEscape(event: KeyboardEvent): void {
  if (open.value && event.key === 'Escape') open.value = false;
}

const { onKeydown: onSearchEnter } = useImeSafeEnter({
  onSubmit: () => {
    const first = filteredSkills.value[0];
    if (first) selectSkill(first.id);
  },
});

onMounted(() => {
  document.addEventListener('pointerdown', handleOutsideClick);
  document.addEventListener('keydown', handleEscape);
  if (!skillsStore.loaded) void ensureFreshSkills();
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', handleOutsideClick);
  document.removeEventListener('keydown', handleEscape);
});
</script>

<template>
  <div ref="rootRef" class="relative shrink-0">
    <button
      type="button"
      class="cd-pill cursor-pointer transition hover:border-[var(--cd-accent-border)] hover:text-[var(--cd-text-primary)]"
      :class="open ? 'cd-pill-accent' : ''"
      title="查看全部已启用专项技能并插入 @skill 指令"
      @click="togglePopover"
    >
      <BookOpen class="h-3 w-3 shrink-0 text-[var(--cd-accent-text)]" />
      <span>技能库 ({{ enabledSkills.length }})</span>
    </button>

    <Transition name="cd-popover">
      <div v-if="open" class="cd-glass-popover absolute bottom-full -right-12 z-40 mb-2 flex w-[332px] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]">
        <div class="space-y-2 border-b border-[var(--cd-border)] px-3 py-2.5">
          <div class="flex items-center justify-between text-[12px]">
            <span class="flex items-center gap-1.5 font-semibold text-[var(--cd-text-primary)]">
              <Sparkles class="h-3.5 w-3.5 text-[var(--cd-accent-text)]" /><span>已启用专项技能</span>
            </span>
            <span class="cd-tabular text-[11px] text-[var(--cd-text-muted)]">点击插入 @skill</span>
          </div>
          <div class="relative">
            <Search class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cd-text-muted)]" />
            <input v-model="query" type="text" placeholder="筛选技能名称或工具域..." class="cd-input !h-8 w-full !pl-8 !text-[12px]" @keydown="onSearchEnter" />
          </div>
        </div>

        <div class="max-h-[260px] space-y-1 overflow-y-auto p-2">
          <div v-if="loadError && enabledSkills.length === 0" class="px-2 py-4 text-center text-[12px] text-[var(--cd-warn)]">{{ loadError }}</div>
          <div v-else-if="filteredSkills.length === 0" class="px-2 py-5 text-center text-[12px] text-[var(--cd-text-muted)]">暂无匹配的已启用技能</div>
          <button
            v-for="sk in filteredSkills"
            :key="sk.id"
            type="button"
            class="flex w-full flex-col gap-1 rounded-xl border border-transparent p-2 text-left transition hover:border-[var(--cd-accent-border)] hover:bg-[var(--cd-bg-hover)]"
            @click="selectSkill(sk.id)"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate text-[12.5px] font-medium text-[var(--cd-text-primary)]">{{ sk.name }}</span>
              <span class="cd-pill shrink-0 !px-1.5 !py-0 text-[10px]">{{ tierBadgeLabel(sk.sourceTier) }}</span>
            </div>
            <p class="line-clamp-2 text-[11.5px] leading-snug text-[var(--cd-text-secondary)]">{{ sk.summary }}</p>
            <div v-if="sk.toolsets.length > 0" class="flex flex-wrap gap-1 pt-0.5">
              <span v-for="ts in sk.toolsets" :key="ts" class="cd-pill !px-1.5 !py-0 font-mono text-[10px]">{{ ts }}</span>
            </div>
          </button>
        </div>

        <div class="border-t border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/70 px-3 py-2">
          <button type="button" class="flex w-full items-center justify-between text-[12px] font-medium text-[var(--cd-accent-text)] transition hover:brightness-110" @click="goToSkillsSettings">
            <span>前往技能管理 →</span>
            <ArrowRight class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </Transition>
  </div>
</template>
