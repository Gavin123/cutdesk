<script setup lang="ts">
import { ref } from 'vue';
import { useColabStore } from '../../stores/colab.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const colab = useColabStore();
const system = useSystemStore();
const pending = ref(false);

async function toggle() {
  if (!colab.status) return;
  pending.value = true;
  try {
    await colab.toggleKeepAlive(!colab.status.keepAliveHold);
    system.pushToast(colab.status.keepAliveHold ? '已暂停闲置关机，实例可能持续计费' : '已恢复闲置关机配置', 'info');
  } catch (error) {
    system.pushToast(error instanceof Error ? error.message : '修改闲置关机设置失败', 'error');
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <label class="flex items-center gap-2 text-xs text-[var(--cd-text-secondary)]">
    <input type="checkbox" class="accent-[var(--cd-accent)]" :disabled="pending" :checked="colab.status?.keepAliveHold" @click.prevent="toggle" />
    暂停闲置关机（持续计费，仍可能被平台回收）
  </label>
</template>
