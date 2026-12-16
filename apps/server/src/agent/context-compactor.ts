export interface CompactionPlainRow {
  role: string;
  text: string;
}

export type CompactionSummarizerFn = (params: {
  systemPrompt: string;
  userPrompt: string;
  signal?: AbortSignal;
}) => Promise<string | null>;

export interface BuildCompactionSummaryParams {
  olderPlain: readonly CompactionPlainRow[];
  previousSummary?: string;
  allEntityIds?: readonly string[];
  effectivePromptTokens: number;
  contextWindow: number;
  extractedRules: readonly string[];
  summarizeHistory?: CompactionSummarizerFn;
  signal?: AbortSignal;
}

export const CUTDESK_ENTITY_ID_REGEX = /\b(?:prj|ep|scn|sht|ast|wdb|tak|dif|bat|cnv|med)_[0-9A-Za-z_-]{2,64}\b/g;
const CORRECTION_REGEX = /(不要|别用|禁止|严禁|否定|不对|换掉|改回|撤回|雷区|不能|别再|去掉)/;
const PENDING_TODO_REGEX = /(下一步|待办|稍后|接下来|待确认|还没|尚未|继续|待补拍|待生成)/;
const MAX_SUMMARIZER_INPUT_CHARS = 12_000;
const MIN_HISTORY_CHARS = 40;
const MAX_ENTITY_IDS = 60;

const COMPACTION_SYSTEM_PROMPT = [
  '你是 CutDesk AI 影视制片总导演的场记归档助手。请将即将归档的历史对话浓缩为四段式制片纪要，保证总导演压缩后无缝衔接创作。',
  '严格要求：',
  '1. 严禁编造对话中未出现的情节、决策或实体 ID；',
  '2. 原样保留所有出现过的实体 ID（prj_/ep_/scn_/sht_/ast_/wdb_/tak_/med_ 等）；',
  '3. 禁止输出 <session_checkpoint> 标签或代码块围栏，直接按以下四段标题输出精炼中文要点（总字数不超过 1000 字）：',
  '一、核心创作目标与已锁定审美/风格铁律',
  '二、已完成产物与核心实体 ID',
  '三、未决创作分支与下一步待办',
  '四、用户明确纠偏或否决过的雷区（严禁重犯）',
].join('\n');

const UPDATE_COMPACTION_SYSTEM_PROMPT = [
  COMPACTION_SYSTEM_PROMPT,
  '4. 当前输入包含上一次压缩沉淀的 <previous_checkpoint>：必须做增量融合更新——保留其中仍然有效的创作目标、审美铁律、核心实体 ID 与历史雷区，将已推进完成的事项合并进第二段并刷新第三段待办，严禁丢失早期已拍板设定与否决项。',
].join('\n');

/** 清洗单条历史文本中的状态脉冲与旧检查点外层标签，避免嵌套或冗余 XML 干扰摘要 */
function cleanRowText(text: string): string {
  return text
    .replace(/<workspace_(?:baseline|delta)\b[\s\S]*?<\/workspace_(?:baseline|delta)>/g, '')
    .replace(/<workspace_(?:baseline|delta)\b[\s\S]*$/m, '')
    .replace(/<\/?session_checkpoint\b[^>]*>/g, '')
    .trim();
}

/** 清洗上一次压缩纪要：剥离过期 <workspace_baseline> 与外层检查点标签，仅留纯制片纪要正文 */
function cleanPreviousSummary(raw?: string): string {
  if (!raw || !raw.trim()) return '';
  return raw
    .replace(/<workspace_(?:baseline|delta)\b[\s\S]*?<\/workspace_(?:baseline|delta)>/g, '')
    .replace(/<workspace_(?:baseline|delta)\b[\s\S]*$/m, '')
    .replace(/<\/?session_checkpoint\b[^>]*>/g, '')
    .replace(/^\[会话阶段检查点摘要\]\s*/m, '')
    .trim();
}

/** 合并旧纪要、全量无截断预扫描与本轮归档文本中的全部 CutDesk 核心实体 ID（去重保序） */
function collectMergedEntityIds(
  previousSummary: string,
  rows: readonly CompactionPlainRow[],
  preScannedIds?: readonly string[],
): string[] {
  const ids = new Set<string>();
  for (const match of previousSummary.matchAll(CUTDESK_ENTITY_ID_REGEX)) ids.add(match[0]);
  if (preScannedIds) {
    for (const id of preScannedIds) if (id) ids.add(id);
  }
  for (const item of rows) {
    for (const match of item.text.matchAll(CUTDESK_ENTITY_ID_REGEX)) ids.add(match[0]);
  }
  const all = Array.from(ids);
  return all.length <= MAX_ENTITY_IDS ? all : all.slice(-MAX_ENTITY_IDS);
}

/** 构造发送给摘要 LLM 的受控历史输入（支持增量合并 previousSummary；无有效内容返回 null） */
function buildSummarizerUserPrompt(
  rows: readonly CompactionPlainRow[],
  previousSummary: string,
  entityIds: readonly string[],
  extractedRules: readonly string[],
): string | null {
  const lines: string[] = [];
  for (const row of rows) {
    const cleaned = cleanRowText(row.text);
    if (!cleaned) continue;
    const tag = row.role === 'user' ? '[用户]' : row.role === 'assistant' ? '[导演]' : `[工具:${row.role.replace(/^tool:/, '')}]`;
    lines.push(`${tag} ${cleaned}`);
  }
  let body = lines.join('\n');
  if (body.length < MIN_HISTORY_CHARS && !previousSummary) return null;
  if (body.length > MAX_SUMMARIZER_INPUT_CHARS) {
    const headLen = Math.floor(MAX_SUMMARIZER_INPUT_CHARS * 0.35);
    body = `${body.slice(0, headLen)}\n...(中段已省略)...\n${body.slice(-(MAX_SUMMARIZER_INPUT_CHARS - headLen))}`;
  }

  const sections: string[] = [];
  if (previousSummary) {
    sections.push(`以下是上一阶段沉淀的制片纪要（请在其基础上增量融合，绝不丢失有效设定、实体 ID 与雷区）：\n<previous_checkpoint>\n${previousSummary.slice(0, 3500)}\n</previous_checkpoint>`);
  }
  if (body) sections.push(`以下是本阶段新增待归档的总导演历史会话记录：\n${body}`);
  if (entityIds.length > 0) sections.push(`必须原样保留的核心实体 ID：${entityIds.join(', ')}`);
  if (extractedRules.length > 0) sections.push(`已自动沉淀的长期记忆规则：${extractedRules.join('；')}`);
  return sections.join('\n\n');
}

/** 清洗 LLM 返回的纪要正文，剔除多余代码围栏或嵌套 checkpoint 标签，并补全遗漏的关键实体 ID */
function sanitizeLlmSummary(raw: string, entityIds: readonly string[]): string {
  const cleaned = raw
    .replace(/^```[a-zA-Z]*\s*/u, '')
    .replace(/\s*```$/u, '')
    .replace(/<\/?session_checkpoint\b[^>]*>/g, '')
    .trim();
  if (!cleaned) return '';
  const missingIds = entityIds.filter((id) => !cleaned.includes(id)).slice(0, 30);
  return missingIds.length === 0 ? cleaned : `${cleaned}\n补充关键实体 ID：${missingIds.join(', ')}`;
}

/** 从历史四段纪要中按前缀提取指定段落正文（供确定性回退增量融合，防止二次压缩丢旧设定/雷区） */
function extractPreviousSection(previousSummary: string, headingPrefix: string): string {
  if (!previousSummary) return '';
  const lines = previousSummary.split(/\r?\n/);
  const captured: string[] = [];
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^[一二三四]、/.test(line)) {
      if (line.startsWith(headingPrefix)) {
        inSection = true;
        const inline = line.slice(headingPrefix.length).replace(/^[:：\s]+/, '').trim();
        if (inline) captured.push(inline);
      } else if (inSection) {
        break;
      }
      continue;
    }
    if (inSection && line && !line.startsWith('补充关键实体 ID')) {
      captured.push(line);
    }
  }
  return captured.join('；').trim();
}

/** 确定性规则回退：无可用 LLM 或摘要调用失败/超时时，输出同构增量四段式制片纪要 */
function buildDeterministicSummaryBody(
  rows: readonly CompactionPlainRow[],
  previousSummary: string,
  entityIds: readonly string[],
  extractedRules: readonly string[],
): string {
  const cleanedUsers = rows.filter((r) => r.role === 'user').map((r) => cleanRowText(r.text)).filter(Boolean);
  const assistantNotes = rows
    .filter((r) => r.role === 'assistant')
    .map((r) => cleanRowText(r.text).slice(0, 160))
    .filter(Boolean)
    .slice(-3);
  const toolNotes = rows
    .filter((r) => r.role.startsWith('tool:'))
    .slice(-6)
    .map((r) => `${r.role} => ${cleanRowText(r.text).slice(0, 110)}`);
  const pendingNotes = [...cleanedUsers, ...assistantNotes]
    .filter((t) => PENDING_TODO_REGEX.test(t))
    .slice(-3)
    .map((t) => t.slice(0, 140));
  const tabooNotes = cleanedUsers.filter((t) => CORRECTION_REGEX.test(t)).slice(-4).map((t) => t.slice(0, 160));

  const prevGoal = extractPreviousSection(previousSummary, '一、核心创作目标与已锁定审美/风格铁律');
  const prevArtifacts = extractPreviousSection(previousSummary, '二、已完成产物与核心实体 ID');
  const prevTaboo = extractPreviousSection(previousSummary, '四、用户明确纠偏或否决过的雷区（严禁重犯）');

  const goalParts: string[] = [];
  if (prevGoal && prevGoal !== '延续当前剧目制作流水线') goalParts.push(prevGoal.slice(0, 320));
  if (cleanedUsers.length > 0) goalParts.push(cleanedUsers.slice(-4).join('；').slice(0, 380));
  if (extractedRules.length > 0) goalParts.push(`已沉淀记忆：${extractedRules.join('；')}`);

  const artifactParts: string[] = [];
  if (prevArtifacts) artifactParts.push(`前期归档：${prevArtifacts.slice(0, 260)}`);
  if (toolNotes.length > 0) artifactParts.push(`工具回执：${toolNotes.join(' | ').slice(0, 420)}`);
  if (assistantNotes.length > 0) artifactParts.push(`阶段结论：${assistantNotes.join('；').slice(0, 300)}`);
  artifactParts.push(`核心实体 ID：${entityIds.join(', ') || '无'}`);

  const mergedTabooParts: string[] = [];
  if (prevTaboo && prevTaboo !== '无显式否决记录') mergedTabooParts.push(prevTaboo.slice(0, 280));
  if (tabooNotes.length > 0) mergedTabooParts.push(tabooNotes.join('；'));

  return [
    `一、核心创作目标与已锁定审美/风格铁律：${goalParts.join('；') || '延续当前剧目制作流水线'}`,
    `二、已完成产物与核心实体 ID：${artifactParts.join('；')}`,
    `三、未决创作分支与下一步待办：${pendingNotes.length > 0 ? pendingNotes.join('；') : '承接近期对话上下文推进当前制作阶段'}`,
    `四、用户明确纠偏或否决过的雷区（严禁重犯）：${mergedTabooParts.length > 0 ? mergedTabooParts.join('；') : '无显式否决记录'}`,
  ].join('\n');
}

/** 构造规范包裹的 <session_checkpoint> 摘要（优先 LLM 增量四段式语义摘要，失败自动回退确定性规则摘要） */
export async function buildCompactionSummary(params: BuildCompactionSummaryParams): Promise<string> {
  const previousSummary = cleanPreviousSummary(params.previousSummary);
  const entityIds = collectMergedEntityIds(previousSummary, params.olderPlain, params.allEntityIds);
  let body = '';

  if (params.summarizeHistory && !params.signal?.aborted && (params.olderPlain.length > 0 || previousSummary)) {
    const userPrompt = buildSummarizerUserPrompt(params.olderPlain, previousSummary, entityIds, params.extractedRules);
    if (userPrompt) {
      try {
        const llmRaw = await params.summarizeHistory({
          systemPrompt: previousSummary ? UPDATE_COMPACTION_SYSTEM_PROMPT : COMPACTION_SYSTEM_PROMPT,
          userPrompt,
          signal: params.signal,
        });
        if (llmRaw) body = sanitizeLlmSummary(llmRaw, entityIds);
      } catch {
        // LLM 摘要异常时无缝降级至下方确定性四段摘要，绝不阻断主会话压缩流程
        body = '';
      }
    }
  }

  if (!body) {
    body = buildDeterministicSummaryBody(params.olderPlain, previousSummary, entityIds, params.extractedRules);
  }

  return [
    `<session_checkpoint compacted_from_tokens="${params.effectivePromptTokens}" context_window="${params.contextWindow}">`,
    body,
    '</session_checkpoint>',
  ].join('\n');
}
