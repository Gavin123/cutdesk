<script setup lang="ts">
import type { SkillMode } from '@cutdesk/shared';
import { FileCode2, Plus, Upload, X } from 'lucide-vue-next';
import { ref, watch } from 'vue';
import { useImeSafeEnter } from '../../composables/useImeSafeEnter.js';
import { useSkillsStore, type SkillWriteScope } from '../../stores/skills.store.js';
import { useSystemStore } from '../../stores/system.store.js';

const TOOLSET_OPTIONS = [
  'episode-storyboard', 'episode-assets', 'continuity-audit', 'studio-canvas',
  'writer-studio', 'viral-replication', 'vision-qa', 'post-export', 'project-setup', 'core-orchestrator',
] as const;

const DEFAULT_BODY = '# 技能执行规范\n\n1. **核心目标**：说明触发该技能时必须达成的产出标准。\n2. **约束红线**：列出不可违背的一致性或格式底线。\n3. **输出要求**：说明最终交付结构与校验清单。';

const props = defineProps<{ open: boolean; initialTab?: 'create' | 'import'; projectId?: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'created', skillId: string): void }>();

const skillsStore = useSkillsStore();
const system = useSystemStore();

const activeTab = ref<'create' | 'import'>('create');
const idEdited = ref(false);
const formId = ref('');
const formName = ref('');
const formMode = ref<SkillMode>('hybrid');
const formSummary = ref('');
const formToolsets = ref<string[]>(['episode-storyboard']);
const formBody = ref(DEFAULT_BODY);
const formScope = ref<SkillWriteScope>('user');
const importMarkdown = ref('');
const importOverwrite = ref(false);
const submitting = ref(false);
const errorMessage = ref<string | null>(null);

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    activeTab.value = props.initialTab ?? 'create';
    idEdited.value = false;
    formId.value = '';
    formName.value = '';
    formMode.value = 'hybrid';
    formSummary.value = '';
    formToolsets.value = ['episode-storyboard'];
    formBody.value = DEFAULT_BODY;
    formScope.value = 'user';
    importMarkdown.value = '';
    importOverwrite.value = false;
    errorMessage.value = null;
  },
);

watch(formName, (name) => {
  if (idEdited.value) return;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (slug) formId.value = slug;
});

function toggleToolset(ts: string): void {
  formToolsets.value = formToolsets.value.includes(ts)
    ? formToolsets.value.filter((i) => i !== ts)
    : [...formToolsets.value, ts];
}

async function handleFilePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  importMarkdown.value = await file.text();
  input.value = '';
}

async function handleCreate(): Promise<void> {
  errorMessage.value = null;
  if (!formId.value.trim() || !formName.value.trim()) {
    errorMessage.value = '请填写技能 ID（kebab-case）与显示名称。';
    return;
  }
  if (formSummary.value.trim().length < 10) {
    errorMessage.value = 'L1 摘要至少需要 10 个字符，以便总导演准确检索。';
    return;
  }
  submitting.value = true;
  try {
    const created = await skillsStore.createCustomSkill({
      id: formId.value.trim(),
      name: formName.value.trim(),
      mode: formMode.value,
      summary: formSummary.value.trim(),
      toolsets: formToolsets.value,
      bodyMarkdown: formBody.value,
      scope: formScope.value,
      ...(formScope.value === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    system.pushToast(`已创建自定义技能「${created.frontmatter.name}」`, 'success', 2400);
    emit('created', created.id);
    emit('close');
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '创建技能失败';
  } finally {
    submitting.value = false;
  }
}

async function handleImport(): Promise<void> {
  errorMessage.value = null;
  if (!importMarkdown.value.trim()) {
    errorMessage.value = '请粘贴或上传包含 YAML Frontmatter 的 SKILL.md 内容。';
    return;
  }
  submitting.value = true;
  try {
    const imported = await skillsStore.importSkillMarkdown({
      rawMarkdown: importMarkdown.value,
      scope: formScope.value,
      overwrite: importOverwrite.value,
      ...(formScope.value === 'project' && props.projectId ? { projectId: props.projectId } : {}),
    });
    system.pushToast(`已导入技能「${imported.frontmatter.name}」(${imported.id})`, 'success', 2400);
    emit('created', imported.id);
    emit('close');
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '导入 SKILL.md 失败';
  } finally {
    submitting.value = false;
  }
}

const { onKeydown: onSingleEnter } = useImeSafeEnter({ onSubmit: () => void handleCreate() });
const { onKeydown: onEditorEnter } = useImeSafeEnter({
  requireModifier: true,
  onSubmit: () => void (activeTab.value === 'create' ? handleCreate() : handleImport()),
});
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cd-scrim)] p-4 backdrop-blur-sm" @click.self="emit('close')">
    <div class="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--cd-border-strong)] bg-[var(--cd-overlay-bg)] shadow-[var(--cd-shadow-panel)]">
      <div class="flex items-center justify-between border-b border-[var(--cd-border)] px-5 py-3.5">
        <div class="flex items-center gap-2">
          <FileCode2 class="h-4.5 w-4.5 text-[var(--cd-accent-text)]" />
          <h2 class="text-[16px] font-semibold text-[var(--cd-text-primary)]">新增或导入开放技能包</h2>
        </div>
        <button type="button" class="cd-btn cd-btn-sm cd-btn-ghost" aria-label="关闭弹窗" @click="emit('close')">
          <X class="h-4 w-4" />
        </button>
      </div>

      <div class="flex items-center justify-between gap-3 border-b border-[var(--cd-border)] bg-[var(--cd-bg-elevated)]/60 px-5 py-2.5">
        <div class="cd-seg">
          <button type="button" class="cd-seg-btn" :class="activeTab === 'create' ? 'cd-seg-btn-active' : ''" @click="activeTab = 'create'; errorMessage = null">表单创建新技能</button>
          <button type="button" class="cd-seg-btn" :class="activeTab === 'import' ? 'cd-seg-btn-active' : ''" @click="activeTab = 'import'; errorMessage = null">粘贴 / 上传 SKILL.md 导入</button>
        </div>
        <select v-model="formScope" class="cd-select !h-8 w-auto !text-[12px]">
          <option value="user">用户全局层 (user)</option>
          <option v-if="projectId" value="project">当前剧目层 (project)</option>
        </select>
      </div>

      <div class="flex-1 space-y-3 overflow-y-auto px-5 py-4 text-[13px]">
        <div v-if="errorMessage" class="rounded-xl border border-[var(--cd-danger)]/40 bg-[var(--cd-danger-bg)] px-3.5 py-2 text-[12.5px] text-[var(--cd-danger)]">{{ errorMessage }}</div>

        <template v-if="activeTab === 'create'">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class="flex flex-col gap-1">
              <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">技能名称</span>
              <input v-model="formName" type="text" placeholder="如：古风动作分镜增强" class="cd-input" @keydown="onSingleEnter" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">唯一标识 ID (kebab-case)</span>
              <input v-model="formId" type="text" placeholder="如：wuxia-action-shots" class="cd-input font-mono" @input="idEdited = true" @keydown="onSingleEnter" />
            </label>
          </div>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label class="flex flex-col gap-1">
              <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">运行模式</span>
              <select v-model="formMode" class="cd-select">
                <option value="hybrid">双模混合 (hybrid)</option>
                <option value="interactive">交互对话 (interactive)</option>
                <option value="task">流水线任务 (task)</option>
              </select>
            </label>
            <label class="flex flex-col gap-1 sm:col-span-2">
              <span class="flex items-center justify-between text-[12px] font-medium text-[var(--cd-text-secondary)]">
                <span>一句话 L1 检索摘要（10~200 字）</span>
                <span class="cd-tabular text-[11px] text-[var(--cd-text-muted)]">{{ formSummary.trim().length }}/200</span>
              </span>
              <input v-model="formSummary" type="text" placeholder="简洁描述总导演何时激活该技能及核心职责" class="cd-input" @keydown="onSingleEnter" />
            </label>
          </div>
          <div class="space-y-1.5">
            <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">关联工具域 (toolsets)</span>
            <div class="flex flex-wrap gap-1.5">
              <button v-for="ts in TOOLSET_OPTIONS" :key="ts" type="button" class="cd-pill cursor-pointer font-mono transition" :class="formToolsets.includes(ts) ? 'cd-pill-accent' : 'hover:border-[var(--cd-accent-border)]'" @click="toggleToolset(ts)">{{ ts }}</button>
            </div>
          </div>
          <label class="flex flex-col gap-1">
            <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">规范正文 Markdown（⌘/Ctrl+Enter 提交）</span>
            <textarea v-model="formBody" rows="6" class="cd-textarea font-mono text-[12px] leading-relaxed" @keydown="onEditorEnter" />
          </label>
        </template>

        <template v-else>
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--cd-border-strong)] bg-[var(--cd-bg-elevated)] px-3.5 py-2.5">
            <span class="text-[12px] text-[var(--cd-text-secondary)]">上传本地 .md 文件或直接粘贴完整 SKILL.md</span>
            <label class="cd-btn cd-btn-sm cursor-pointer">
              <Upload class="h-3.5 w-3.5" /><span>选择本地 .md</span>
              <input type="file" accept=".md,text/markdown,text/plain" class="hidden" @change="handleFilePicked" />
            </label>
          </div>
          <label class="flex flex-col gap-1">
            <span class="text-[12px] font-medium text-[var(--cd-text-secondary)]">完整 SKILL.md 文本（自动解析 Frontmatter id）</span>
            <textarea v-model="importMarkdown" rows="9" placeholder="---\nid: my-custom-skill\nname: 我的自定义技能\nmode: hybrid\nsummary: 至少十个字的中文摘要描述该技能的职责\ntoolsets: [episode-storyboard]\n---\n\n# 技能正文" class="cd-textarea font-mono text-[12px] leading-relaxed" @keydown="onEditorEnter" />
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-[12.5px] text-[var(--cd-text-secondary)]">
            <input v-model="importOverwrite" type="checkbox" class="accent-[var(--cd-accent)]" />
            <span>允许覆盖同名技能（覆写已存在的同 ID 技能覆盖层）</span>
          </label>
        </template>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-[var(--cd-border)] px-5 py-3">
        <button type="button" class="cd-btn cd-btn-ghost" @click="emit('close')">取消</button>
        <button type="button" class="cd-btn cd-btn-primary" :disabled="submitting" @click="activeTab === 'create' ? handleCreate() : handleImport()">
          <Plus v-if="activeTab === 'create'" class="h-4 w-4" /><Upload v-else class="h-4 w-4" />
          <span>{{ submitting ? '校验落盘中...' : activeTab === 'create' ? '创建自定义技能' : '解析并导入 SKILL.md' }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
