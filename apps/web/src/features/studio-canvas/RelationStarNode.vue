<script setup lang="ts">
import type { Asset } from '@cutdesk/shared';
import { Handle, Position } from '@vue-flow/core';
import { Clapperboard, MapPin } from 'lucide-vue-next';
import { computed } from 'vue';

export interface RelationStarNodeData {
  asset: Asset;
  thumbUrl: string | null;
  shotCount: number;
  relationCount: number;
  dimmed: boolean;
  highlighted: boolean;
  isSelected: boolean;
  gradientIndex: number;
}

const props = defineProps<{
  data: RelationStarNodeData;
  selected?: boolean;
}>();

const AVATAR_GRADIENTS = [
  'from-indigo-500 via-violet-500 to-purple-600',
  'from-emerald-500 via-teal-500 to-cyan-600',
  'from-violet-500 via-fuchsia-500 to-pink-500',
  'from-sky-500 via-indigo-500 to-blue-600',
];

const isCharacter = computed(() => props.data.asset.assetType === 'character');
const isActive = computed(() => Boolean(props.selected) || props.data.isSelected || props.data.highlighted);
const avatarGradient = computed(() => AVATAR_GRADIENTS[props.data.gradientIndex % AVATAR_GRADIENTS.length]!);
const initialChar = computed(() => props.data.asset.name.trim().slice(0, 1) || '?');

const HANDLES = [
  { id: 'top', pos: Position.Top },
  { id: 'right', pos: Position.Right },
  { id: 'bottom', pos: Position.Bottom },
  { id: 'left', pos: Position.Left },
] as const;
</script>

<template>
  <div
    class="group relative select-none transition-all duration-200"
    :class="[
      data.dimmed ? 'scale-[0.97] opacity-25' : 'opacity-100',
      isActive ? 'z-10' : '',
    ]"
  >
    <!-- 四向隐形/悬停微亮拉线手柄（配合 ConnectionMode.Loose 自由拉线建关系） -->
    <Handle
      v-for="h in HANDLES"
      :id="h.id"
      :key="h.id"
      type="source"
      :position="h.pos"
      class="!h-3 !w-3 !rounded-full !border-2 !border-[var(--cd-bg-card)] !opacity-0 !transition-all group-hover:!opacity-95 hover:!scale-125"
      :class="isCharacter ? '!bg-emerald-400 !shadow-[0_0_8px_rgba(16,185,129,0.8)]' : '!bg-sky-400 !shadow-[0_0_8px_rgba(56,189,248,0.8)]'"
    />

    <!-- 角色星图节点：64×64 圆形高清定妆头像 + 发光外环 + @标签 + 出场镜数 -->
    <div
      v-if="isCharacter"
      class="flex w-[144px] flex-col items-center rounded-2xl border bg-[var(--cd-bg-card)]/95 px-3 py-3 text-center backdrop-blur-md transition-all duration-200"
      :class="
        isActive
          ? 'border-emerald-400 shadow-[0_0_26px_rgba(16,185,129,0.34)] ring-1 ring-emerald-400/50'
          : 'border-[var(--cd-border-strong)] shadow-[var(--cd-shadow-card)] hover:border-emerald-400/65'
      "
    >
      <div
        class="relative flex h-16 w-16 items-center justify-center rounded-full p-[2px] transition-shadow"
        :class="
          isActive
            ? 'bg-gradient-to-tr from-emerald-400 via-indigo-400 to-violet-400 shadow-[0_0_20px_rgba(99,102,241,0.45)]'
            : 'bg-gradient-to-tr from-emerald-500/75 to-indigo-400/60'
        "
      >
        <div
          v-if="data.thumbUrl"
          class="cd-portrait-stage flex h-full w-full items-center justify-center overflow-hidden rounded-full"
        >
          <img :src="data.thumbUrl" :alt="data.asset.name" class="h-full w-full object-contain" />
        </div>
        <div
          v-else
          class="flex h-full w-full items-center justify-center rounded-full bg-gradient-to-br text-[20px] font-bold text-white"
          :class="avatarGradient"
        >
          {{ initialChar }}
        </div>
        <span
          class="absolute -bottom-0.5 -right-0.5 flex items-center gap-0.5 rounded-full border border-[var(--cd-bg-card)] px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums shadow"
          :class="data.shotCount > 0 ? 'bg-emerald-500 text-white' : 'bg-[var(--cd-bg-elevated)] text-[var(--cd-text-muted)]'"
        >
          <Clapperboard class="h-2.5 w-2.5" />{{ data.shotCount }}镜
        </span>
      </div>

      <p class="mt-2 w-full truncate text-[13.5px] font-semibold text-[var(--cd-text-primary)]">
        {{ data.asset.name }}
      </p>
      <span class="mt-1 max-w-full truncate rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] text-emerald-400">
        @{{ data.asset.semanticTag }}
      </span>
    </div>

    <!-- 场景星图节点：148×84 16:9 高清电影空镜缩略图卡 + 天蓝边框光晕 -->
    <div
      v-else
      class="w-[152px] overflow-hidden rounded-2xl border bg-[var(--cd-bg-card)]/95 backdrop-blur-md transition-all duration-200"
      :class="
        isActive
          ? 'border-sky-400 shadow-[0_0_26px_rgba(56,189,248,0.38)] ring-1 ring-sky-400/50'
          : 'border-sky-400/45 shadow-[0_6px_18px_rgba(14,165,233,0.16)] hover:border-sky-400/80'
      "
    >
      <div class="relative h-[84px] w-[150px] overflow-hidden bg-[var(--cd-bg-media)]">
        <img v-if="data.thumbUrl" :src="data.thumbUrl" :alt="data.asset.name" class="h-full w-full object-cover" />
        <div v-else class="flex h-full w-full flex-col items-center justify-center gap-1 bg-gradient-to-br from-sky-950/75 to-slate-900 text-sky-300/70">
          <MapPin class="h-5 w-5" />
          <span class="text-[11px]">空镜待出图</span>
        </div>
        <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-black/20" />
        <span class="absolute right-1.5 top-1.5 inline-flex items-center gap-0.5 rounded-full bg-black/65 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-sky-200 ring-1 ring-sky-400/35">
          <Clapperboard class="h-2.5 w-2.5" />{{ data.shotCount }}镜
        </span>
      </div>
      <div class="flex items-center justify-between gap-1.5 px-2.5 py-2">
        <span class="truncate text-[12.5px] font-semibold text-[var(--cd-text-primary)]">{{ data.asset.name }}</span>
        <span class="shrink-0 rounded-md bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10.5px] text-sky-400">
          #{{ data.asset.semanticTag }}
        </span>
      </div>
    </div>
  </div>
</template>
