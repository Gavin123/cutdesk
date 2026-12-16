<script setup lang="ts">
import type { AspectRatio } from '@cutdesk/shared';
import { ChevronDown, ChevronUp, Loader2, Wand2 } from 'lucide-vue-next';
import { ref } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import type { ModelHubSelectableItem } from '../../utils/colab-warm-filter.js';
import ImageEditReferenceBar from './ImageEditReferenceBar.vue';

const QUICK_CHIPS = [
  '精修光影质感',
  '更换服饰配色',
  '微调表情神态',
  '替换环境背景',
  '手持新增道具',
  '细节高清强化',
] as const;

const ASPECT_OPTIONS: AspectRatio[] = ['16:9', '9:16', '3:4', '4:3', '1:1'];
const SIZE_OPTIONS = ['1K', '2K', '4K'] as const;

const props = defineProps<{
  projectId: string;
  excludeMediaId: string;
  prompt: string;
  negativePrompt: string;
  referenceMediaIds: string[];
  selectableModels: ModelHubSelectableItem[];
  selectedModelKey: string;
  aspectRatio: AspectRatio;
  size: '1K' | '2K' | '4K';
  hasMask: boolean;
  running: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:prompt', value: string): void;
  (e: 'update:negativePrompt', value: string): void;
  (e: 'update:referenceMediaIds', value: string[]): void;
  (e: 'change-model', key: string): void;
  (e: 'update:aspectRatio', value: AspectRatio): void;
  (e: 'change-size', value: '1K' | '2K' | '4K'): void;
  (e: 'submit'): void;
}>();

const showNegative = ref(false);

function appendChip(chip: string): void {
  const cur = props.prompt.trim();
  emit('update:prompt', cur ? `${cur}，${chip}` : chip);
}

const { onKeydown: onPromptEnter } = useImeSafeEnter({
  onSubmit: () => emit('submit'),
});
</script>

<template>
  <aside class="flex w-[364px] shrink-0 flex-col border-l border-white/10 bg-[#0d101b]">
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
      <div class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <label class="text-[12.5px] font-semibold text-white/90">自然语言精修指令</label>
          <span v-if="hasMask" class="rounded-full border border-fuchsia-400/45 bg-fuchsia-500/20 px-2 py-0.5 text-[11px] font-medium text-fuchsia-200">已绘制局部遮罩</span>
          <span v-else class="text-[11px] text-white/45">Enter 提交 · Shift+Enter 换行</span>
        </div>
        <textarea
          :value="prompt"
          rows="4"
          placeholder="描述你希望局部修改或整体精修的画面变化（如：将外套改为深墨绿丝绒材质，保留人物五官与姿势）..."
          class="cd-textarea !border-white/15 !bg-black/40 !text-[13px] !text-white placeholder:!text-white/35"
          :disabled="running"
          @input="emit('update:prompt', ($event.target as HTMLTextAreaElement).value)"
          @keydown="onPromptEnter"
        />
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="chip in QUICK_CHIPS"
            :key="chip"
            type="button"
            class="rounded-full border border-white/12 bg-white/6 px-2.5 py-1 text-[11.5px] text-white/80 transition hover:border-indigo-400/50 hover:bg-indigo-500/20 hover:text-indigo-200"
            :disabled="running"
            @click="appendChip(chip)"
          >
            + {{ chip }}
          </button>
        </div>
      </div>

      <ImageEditReferenceBar
        :model-value="referenceMediaIds"
        :project-id="projectId"
        :exclude-media-id="excludeMediaId"
        :disabled="running"
        @update:model-value="emit('update:referenceMediaIds', $event)"
      />

      <div class="space-y-3 border-t border-white/10 pt-3.5">
        <label class="block space-y-1.5">
          <span class="text-[12px] font-medium text-white/75">图像编辑模型</span>
          <select
            :value="selectedModelKey"
            class="cd-select !h-9 !border-white/15 !bg-black/40 !text-[12.5px] !text-white"
            :disabled="running"
            @change="emit('change-model', ($event.target as HTMLSelectElement).value)"
          >
            <option v-if="selectableModels.length === 0" value="">请先在模型中枢启用图像渠道</option>
            <option v-for="m in selectableModels" :key="m.key" :value="m.key">
              {{ m.channelName }} · {{ m.displayLabel }}{{ m.badge ? ` [${m.badge}]` : '' }}
            </option>
          </select>
        </label>

        <div class="grid grid-cols-2 gap-2.5">
          <label class="block space-y-1">
            <span class="text-[12px] font-medium text-white/70">目标画幅</span>
            <select
              :value="aspectRatio"
              class="cd-select !h-8 !border-white/15 !bg-black/40 !text-[12.5px] !text-white"
              :disabled="running"
              @change="emit('update:aspectRatio', ($event.target as HTMLSelectElement).value as AspectRatio)"
            >
              <option v-for="ar in ASPECT_OPTIONS" :key="ar" :value="ar">{{ ar }}</option>
            </select>
          </label>
          <label class="block space-y-1">
            <span class="text-[12px] font-medium text-white/70">输出清晰度</span>
            <select
              :value="size"
              class="cd-select !h-8 !border-white/15 !bg-black/40 !text-[12.5px] !text-white"
              :disabled="running"
              @change="emit('change-size', ($event.target as HTMLSelectElement).value as '1K' | '2K' | '4K')"
            >
              <option v-for="sz in SIZE_OPTIONS" :key="sz" :value="sz">{{ sz }}</option>
            </select>
          </label>
        </div>

        <div>
          <button type="button" class="inline-flex items-center gap-1 text-[12px] text-white/60 transition hover:text-white/90" @click="showNegative = !showNegative">
            <ChevronUp v-if="showNegative" class="h-3.5 w-3.5" />
            <ChevronDown v-else class="h-3.5 w-3.5" />
            <span>负向提示词（可选）</span>
          </button>
          <textarea
            v-if="showNegative"
            :value="negativePrompt"
            rows="2"
            placeholder="希望避免出现的元素，如：模糊、畸变、多余手指、水印..."
            class="cd-textarea mt-1.5 !border-white/15 !bg-black/40 !text-[12.5px] !text-white placeholder:!text-white/35"
            :disabled="running"
            @input="emit('update:negativePrompt', ($event.target as HTMLTextAreaElement).value)"
          />
        </div>
      </div>
    </div>

    <div class="shrink-0 border-t border-white/10 bg-[#090c14] p-4">
      <button type="button" class="cd-btn cd-btn-primary !h-10 w-full justify-center" :disabled="running || !prompt.trim()" @click="emit('submit')">
        <Loader2 v-if="running" class="h-4 w-4 animate-spin" />
        <Wand2 v-else class="h-4 w-4" />
        <span>{{ running ? 'AI 精修绘制中...' : '开始 AI 精修' }}</span>
      </button>
    </div>
  </aside>
</template>
