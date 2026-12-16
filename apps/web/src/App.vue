<script setup lang="ts">
import { ref } from 'vue';
import AppShell from './components/layout/AppShell.vue';

const viewRef = ref<{ refreshActiveProject?: () => Promise<void> } | null>(null);

function handleEntityUpdated(payload: { entityType: string; entityId: string }): void {
  if (payload.entityType === 'project' || payload.entityType === 'proposed_diff') {
    void viewRef.value?.refreshActiveProject?.();
  }
}
</script>

<template>
  <AppShell @entity-updated="handleEntityUpdated">
    <RouterView v-slot="{ Component, route }">
      <Transition name="cd-page" mode="out-in">
        <component :is="Component" :key="route.path" ref="viewRef" />
      </Transition>
    </RouterView>
  </AppShell>
</template>
