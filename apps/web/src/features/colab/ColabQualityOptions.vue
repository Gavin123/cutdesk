<script setup lang="ts">
import { Check } from 'lucide-vue-next';
import type { ColabCatalogSnapshot, ColabH3Recipe } from '../../stores/colab-types.js';

defineProps<{ catalog: ColabCatalogSnapshot; compact: boolean }>();
const recipe = defineModel<ColabH3Recipe>({ required: true });
</script>

<template>
  <div class="space-y-5">
    <div class="grid gap-2 sm:grid-cols-2">
      <button
        v-for="item in catalog.h3Recipes" :key="item.id" class="choice"
        :aria-pressed="recipe.presetId === item.id" @click="recipe = { ...item.recipe }"
      >
        <span class="flex items-center justify-between gap-2">
          {{ item.name }} <Check v-if="recipe.presetId === item.id" :size="15" />
        </span>
        <small>{{ compact ? item.recipe.precision.toUpperCase() + ' · ' + item.recipe.steps + ' 步' : item.description }}</small>
      </button>
    </div>
    <template v-if="!compact">
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <label>推理精度<select v-model="recipe.precision" class="cd-input mt-1">
          <option value="fp16">FP16</option><option value="fp8">FP8</option><option value="int8">INT8</option>
        </select></label>
        <label>画质档位<select v-model="recipe.qualityTier" class="cd-input mt-1">
          <option value="turbo">极速</option><option value="balanced">均衡</option><option value="cinema">影院</option>
        </select></label>
        <label>采样步数<input v-model.number="recipe.steps" class="cd-input mt-1" type="number" min="4" max="60" /></label>
        <label>CFG 引导强度<input v-model.number="recipe.cfgScale" class="cd-input mt-1" type="number" min="1" max="15" step="0.1" /></label>
      </div>
      <div class="flex flex-wrap gap-5 accent-[var(--cd-accent)]">
        <label><input v-model="recipe.enableAntiBurn" type="checkbox" /> 防烧脸</label>
        <label><input v-model="recipe.enableMotionStabilizer" type="checkbox" /> 动作稳定</label>
        <label><input v-model="recipe.enableSeamlessAnimeVae" type="checkbox" /> 动漫无缝解码</label>
      </div>
    </template>
  </div>
</template>
