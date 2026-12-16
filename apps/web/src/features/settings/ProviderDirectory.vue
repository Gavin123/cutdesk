<script setup lang="ts">
import { isSubscriptionProviderId, type ProviderConfigPublic } from '@cutdesk/shared';
import { AudioLines, Box, Boxes, Cloud, Cpu, Orbit, Pencil, Search, Sparkles, Unplug, X } from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { useProvidersStore } from '../../stores/providers.store.js';
import ColabHubEntryCard from './ColabHubEntryCard.vue';
import GcpQuotaCard from './GcpQuotaCard.vue';
import ProviderChannelCard from './ProviderChannelCard.vue';
import SubscriptionHubPanel from './SubscriptionHubPanel.vue';
import { buildProviderGroups, groupKey } from './provider-directory.js';
import { MODALITY_CONSOLE_CARDS } from './provider-presets.js';

const emit = defineEmits<{
  (e: 'edit', config: ProviderConfigPublic): void;
  (e: 'select-video-channel', config: ProviderConfigPublic): void;
}>();
const providers = useProvidersStore();
const query = ref('');
const selected = ref('');
const choosing = ref(false);
const groups = computed(() => buildProviderGroups(providers.configs));
const sections = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  const visible = groups.value.filter(group =>
    [group.label, group.project, ...group.channels.map(c => c.name)].some(name => name?.toLowerCase().includes(keyword)),
  );
  return [
    { label: '已添加', items: visible.filter(g => g.channels.some(c => c.enabled)) },
    { label: '已停用', items: visible.filter(g => g.channels.length && g.channels.every(c => !c.enabled)) },
    { label: '可接入', items: visible.filter(g => !g.channels.length) },
  ].filter(section => section.items.length);
});
const active = computed(() => {
  const visible = sections.value.flatMap(section => section.items);
  return visible.find(g => g.key === selected.value) ?? visible[0];
});
watch(() => active.value?.key, key => {
  choosing.value = false;
  if (key && !query.value && providers.configs.length) selected.value = key;
}, { immediate: true });

const quotaChannel = computed(() => {
  const group = active.value;
  if (group?.providerId !== 'gemini-vertex') return;
  return group.channels.find(c => c.budget !== null) ?? group.channels[0];
});
const marks: Record<string, typeof Cloud> = {
  'gemini-vertex': Cloud, 'grok-build': Orbit, 'openai-codex': Boxes,
  'claude-oauth': Sparkles, 'colab-bridge': Cpu, 'fish-audio': AudioLines, 'openai-compat': Unplug,
};

const tones: Record<string, string> = {
  'gemini-vertex': 'text-blue-500', 'colab-bridge': 'text-amber-500',
  'claude-oauth': 'text-orange-500', 'fish-audio': 'text-rose-400',
};

function selectConfig(config: ProviderConfigPublic): void {
  query.value = '';
  selected.value = groupKey(config);
  choosing.value = false;
}
defineExpose({ selectConfig });
</script>

<template>
  <div class="directory grid overflow-hidden rounded-2xl border border-[var(--cd-border)] bg-[var(--cd-bg-surface)] text-[13.5px]">
    <aside class="min-w-0 border-b border-[var(--cd-border)] p-3 md:border-r md:border-b-0">
      <label class="flex items-center gap-2 rounded-lg border border-[var(--cd-border)] bg-[var(--cd-bg-elevated)] px-3 py-2 focus-within:border-[var(--cd-accent-border)]">
        <Search class="size-4 shrink-0 text-[var(--cd-text-muted)]" />
        <input v-model="query" type="search" aria-label="搜索服务商" placeholder="搜索服务商" class="w-full min-w-0 bg-transparent outline-none" />
      </label>
      <div class="mt-3 max-h-48 space-y-4 overflow-y-auto md:max-h-[calc(100vh-310px)] md:min-h-72">
        <div v-for="section in sections" :key="section.label" class="space-y-1">
          <div v-if="section.label !== '已添加'" class="px-3 py-1 text-xs text-[var(--cd-text-muted)]">{{ section.label }}</div>
          <button
            v-for="group in section.items" :key="group.key" type="button"
            :aria-pressed="active?.key === group.key"
            class="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-left transition"
            :class="active?.key === group.key ? 'bg-[var(--cd-accent-muted)] text-[var(--cd-accent-text)]' : 'hover:bg-[var(--cd-bg-hover)]'"
            @click="selected = group.key"
          >
            <component :is="marks[group.providerId] ?? Box" class="size-5 shrink-0" :class="tones[group.providerId]" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium" :title="group.label">{{ group.label }}</span>
              <span v-if="group.project" class="block truncate text-xs opacity-75" :title="group.project">{{ group.project }}</span>
            </span>
            <span v-if="group.channels.length" class="text-xs tabular-nums opacity-75">{{ group.channels.length }}</span>
          </button>
        </div>
      </div>
    </aside>
    <section v-if="active" :key="active.key" class="min-w-0 space-y-6 p-4 lg:p-7">
      <header class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex min-w-0 flex-wrap items-center gap-3">
          <component :is="marks[active.providerId] ?? Box" class="size-7 text-[var(--cd-accent-text)]" />
          <h2 class="break-all text-[19px] font-semibold">{{ active.providerId === 'gemini-vertex' ? 'Google Vertex AI' : active.label }}</h2>
          <span v-if="active.channels.length" class="text-xs text-[var(--cd-text-secondary)]">
            {{ active.channels.filter(c => c.enabled).length }} / {{ active.channels.length }} 已启用
          </span>
        </div>
        <button
          v-if="active.channels.length" type="button" class="cd-btn cd-btn-sm"
          @click="active.channels.length === 1 ? emit('edit', active.channels[0]!) : choosing = !choosing"
        >
          <Pencil class="size-3.5" /> 编辑配置
        </button>
      </header>
      <div v-if="choosing" class="rounded-xl border border-[var(--cd-border)] p-3">
        <div class="flex items-center justify-between px-2 text-xs text-[var(--cd-text-secondary)]">
          选择要编辑的渠道
          <button type="button" aria-label="关闭渠道选择" class="cd-btn cd-btn-ghost cd-btn-sm" @click="choosing = false"><X class="size-4" /></button>
        </div>
        <button
          v-for="channel in active.channels" :key="channel.id" type="button"
          class="block w-full cursor-pointer rounded-lg p-2 text-left hover:bg-[var(--cd-bg-hover)]"
          @click="choosing = false; emit('edit', channel)"
        >
          {{ MODALITY_CONSOLE_CARDS.find(card => card.key === channel.modality)!.title }} · {{ channel.name }}
        </button>
      </div>
      <GcpQuotaCard v-if="quotaChannel" :key="quotaChannel.id" :config="quotaChannel" />
      <ColabHubEntryCard v-if="active.providerId === 'colab-bridge'" />
      <SubscriptionHubPanel v-if="isSubscriptionProviderId(active.providerId)" :provider-id="active.providerId" />
      <div v-if="active.channels.length">
        <h3 class="pb-3 text-[15px] font-semibold">模型管理</h3>
        <ProviderChannelCard
          v-for="channel in active.channels" :key="channel.id" :config="channel"
          :show-name="active.channels.filter(c => c.modality === channel.modality).length > 1"
          :is-default="providers.defaultByModality[channel.modality]?.providerConfigId === channel.id"
          @edit="emit('edit', $event)" @select-video-channel="emit('select-video-channel', $event)"
        />
      </div>
    </section>
    <div v-else class="flex min-h-40 items-center justify-center gap-3 text-[var(--cd-text-secondary)]">
      未找到服务商
      <button type="button" class="cd-btn cd-btn-sm" @click="query = ''">清除搜索</button>
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 768px) {
  .directory { grid-template-columns: clamp(190px, 27%, 290px) minmax(0, 1fr); }
}
</style>
