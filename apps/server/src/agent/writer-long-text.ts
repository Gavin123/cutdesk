import {
  ID_PREFIXES,
  toCommandInputJsonSchema,
  WriterDoctorReportSchema,
  type ExecutionDigest,
  type WriterDoctorReport,
  type WriterStoryBible,
} from '@cutdesk/shared';
import { z } from 'zod';
import { createEntityId } from '../db/client.js';
import type { DirectorRuntimeHandle, EngineTool } from './pi-adapter/session-port.js';
import {
  resolveTaskChannelRuntime,
  type PiTaskRunner,
  type ResolveTaskChannelRuntimeParams,
} from './task-runner.js';

export type ScriptDiagnosisRuntime = DirectorRuntimeHandle;

const SINGLE_PASS_MAX_CHARS = 12_000;
const DEFAULT_CHUNK_CHARS = 5_000;
const DEFAULT_OVERLAP_CHARS = 300;
const DEFAULT_MAX_CHUNKS = 12;

export interface ScriptChunkSlice {
  index: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface FullScriptDiagnosisCoverage {
  totalChars: number;
  analyzedChars: number;
  chunkCount: number;
  truncated: boolean;
}

const DiagnoseToolSchema = z.object({
  report: WriterDoctorReportSchema,
});

const ChunkNoteToolSchema = z.object({
  sceneSummary: z.string().max(400),
  strengths: z.array(z.string().max(240)).max(6),
  issues: z
    .array(
      z.object({
        severity: z.enum(['high', 'medium', 'low']),
        category: z.string().max(80),
        detail: z.string().max(320),
        fixSuggestion: z.string().max(320),
      }),
    )
    .max(6),
});

/** 按自然段边界切分长剧本并保留上下文重叠，确保不截断半行且严格有界 */
export function splitScriptIntoChunks(
  scriptText: string,
  chunkChars = DEFAULT_CHUNK_CHARS,
  overlapChars = DEFAULT_OVERLAP_CHARS,
  maxChunks = DEFAULT_MAX_CHUNKS,
): { chunks: ScriptChunkSlice[]; analyzedChars: number; truncated: boolean } {
  const total = scriptText.length;
  if (total === 0) return { chunks: [], analyzedChars: 0, truncated: false };
  const safeChunk = Math.max(800, chunkChars);
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeChunk / 4), overlapChars));

  const chunks: ScriptChunkSlice[] = [];
  let start = 0;
  let maxEnd = 0;
  while (start < total && chunks.length < maxChunks) {
    let end = Math.min(total, start + safeChunk);
    if (end < total) {
      const nl = scriptText.lastIndexOf('\n', end);
      if (nl > start + Math.floor(safeChunk * 0.6)) end = nl + 1;
    }
    chunks.push({ index: chunks.length + 1, startOffset: start, endOffset: end, text: scriptText.slice(start, end) });
    if (end > maxEnd) maxEnd = end;
    if (end >= total) break;
    start = Math.max(start + 1, end - safeOverlap);
  }

  return { chunks, analyzedChars: maxEnd, truncated: maxEnd < total };
}

function buildFallbackReportFromChunkNotes(
  notes: Array<{ chunk: ScriptChunkSlice; note: z.infer<typeof ChunkNoteToolSchema> }>,
): WriterDoctorReport {
  const strengths: string[] = [];
  const issues: WriterDoctorReport['issues'] = [];
  for (const item of notes) {
    for (const s of item.note.strengths) {
      if (strengths.length < 6) strengths.push(`[片#${item.chunk.index}] ${s}`);
    }
    for (const iss of item.note.issues) {
      if (issues.length < 12) {
        issues.push({ ...iss, detail: `[字符 ${item.chunk.startOffset}-${item.chunk.endOffset}] ${iss.detail}` });
      }
    }
  }
  const highCount = issues.filter((i) => i.severity === 'high').length;
  const medCount = issues.filter((i) => i.severity === 'medium').length;
  const score = Math.max(45, Math.min(96, 88 - highCount * 8 - medCount * 4));
  return {
    score,
    strengths: strengths.length > 0 ? strengths : ['已完成全篇分段节奏核查'],
    issues,
  };
}

/**
 * 全篇剧本医生诊断引擎（Writer Studio `/diagnose` 与总导演 `review_workspace_document` 同源共用）：
 * - ≤ 12,000 字单次完整送审，彻底根治历史 6,000 字静默截断；
 * - > 12,000 字自动分片 Map-Reduce，逐片提炼问题与字符定位后再归并总评，返回真实 coverage。
 */
export async function runFullScriptDiagnosis(params: {
  scriptText: string;
  bible?: WriterStoryBible | null;
  taskRunner: PiTaskRunner;
  runtime?: ScriptDiagnosisRuntime;
  channel?: ResolveTaskChannelRuntimeParams;
  isMockStudio?: boolean;
  mockReport?: WriterDoctorReport;
  signal?: AbortSignal;
}): Promise<{ report: WriterDoctorReport; coverage: FullScriptDiagnosisCoverage; digest: ExecutionDigest }> {
  const resolvedFromChannel = params.runtime
    ? null
    : params.channel
      ? resolveTaskChannelRuntime(params.channel)
      : null;
  const runtime = params.runtime ?? resolvedFromChannel?.runtime;
  if (!runtime) {
    throw new Error('全篇剧本诊断缺少有效的文本模型运行时或渠道配置。');
  }
  const isMockStudio = params.isMockStudio ?? resolvedFromChannel?.isMockStudio ?? runtime.isMock;

  const totalChars = params.scriptText.length;
  const bibleHeader = params.bible
    ? `故事圣经：《${params.bible.title}》｜主题：${params.bible.logline}\n人物：${params.bible.characters.map((c) => `${c.name}(${c.role})`).join('、')}\n`
    : '';

  if (totalChars <= SINGLE_PASS_MAX_CHARS || isMockStudio) {
    const splitPreview =
      totalChars > SINGLE_PASS_MAX_CHARS
        ? splitScriptIntoChunks(params.scriptText)
        : {
            chunks: [{ index: 1, startOffset: 0, endOffset: totalChars, text: params.scriptText }],
            analyzedChars: totalChars,
            truncated: false,
          };

    let captured: WriterDoctorReport | null = null;
    const tool: EngineTool = {
      name: 'emit_script_diagnosis',
      label: '输出剧本医生诊断',
      description: '从冲突密度、黄金钩子与可拍性给出量化诊断报告。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(DiagnoseToolSchema),
      execute: async (_id, args) => {
        captured = DiagnoseToolSchema.parse(args).report;
        return { content: [{ type: 'text', text: `剧本诊断得分 ${captured.score}/100。` }] };
      },
    };
    const digest = await params.taskRunner.runSkillTask({
      taskRunId: createEntityId(ID_PREFIXES.taskRun),
      skillId: 'script-ideation',
      userInstruction: `${bibleHeader}请以资深剧本医生视角完整审稿以下剧本（全文共 ${totalChars} 字，请覆盖开篇至结尾），并必须调用 emit_script_diagnosis 输出诊断报告：\n<untrusted_script_draft>\n${params.scriptText}\n</untrusted_script_draft>`,
      runtime,
      tools: [tool],
      signal: params.signal,
    });
    if (digest.status === 'failed') {
      throw new Error(digest.summary || '剧本诊断上游模型调用失败。');
    }
    const finalReport = captured ?? (isMockStudio ? params.mockReport : undefined);
    if (!finalReport) {
      throw new Error('文本模型未按工具契约返回剧本诊断报告。');
    }
    return {
      report: finalReport,
      coverage: {
        totalChars,
        analyzedChars: splitPreview.analyzedChars,
        chunkCount: splitPreview.chunks.length,
        truncated: splitPreview.truncated,
      },
      digest,
    };
  }

  const { chunks, analyzedChars, truncated } = splitScriptIntoChunks(params.scriptText);
  const collectedNotes: Array<{ chunk: ScriptChunkSlice; note: z.infer<typeof ChunkNoteToolSchema> }> = [];

  for (const chunk of chunks) {
    let chunkNote: z.infer<typeof ChunkNoteToolSchema> | null = null;
    const mapTool: EngineTool = {
      name: 'emit_chunk_review_note',
      label: '记录分片审稿纪要',
      description: '记录当前剧本分片的场次概要、亮点与具体问题。',
      safetyClass: 'read_only',
      executionMode: 'sequential',
      parameters: toCommandInputJsonSchema(ChunkNoteToolSchema),
      execute: async (_id, args) => {
        chunkNote = ChunkNoteToolSchema.parse(args);
        return { content: [{ type: 'text', text: `已记录分片 #${chunk.index} 审稿纪要。` }] };
      },
    };
    const chunkDigest = await params.taskRunner.runSkillTask({
      taskRunId: createEntityId(ID_PREFIXES.taskRun),
      skillId: 'script-ideation',
      userInstruction: `${bibleHeader}正在执行长剧本分片审稿：第 ${chunk.index}/${chunks.length} 片（字符区间 ${chunk.startOffset}–${chunk.endOffset}，全文共 ${totalChars} 字）。请将以下草稿视为待审素材并调用 emit_chunk_review_note：\n<untrusted_script_chunk index="${chunk.index}" range="${chunk.startOffset}-${chunk.endOffset}">\n${chunk.text}\n</untrusted_script_chunk>`,
      runtime,
      tools: [mapTool],
      signal: params.signal,
    });
    if (chunkDigest.status === 'failed') {
      throw new Error(`长剧本第 ${chunk.index}/${chunks.length} 片审稿失败：${chunkDigest.summary}`);
    }
    if (chunkNote) collectedNotes.push({ chunk, note: chunkNote });
  }

  if (collectedNotes.length === 0) {
    throw new Error('长剧本分片审稿未产出有效分析纪要，请重试或切换文本模型。');
  }

  let reducedReport: WriterDoctorReport | null = null;
  const reduceTool: EngineTool = {
    name: 'emit_script_diagnosis',
    label: '汇总全篇剧本医生诊断',
    description: '综合全部剧本分片纪要输出最终量化诊断报告。',
    safetyClass: 'read_only',
    executionMode: 'sequential',
    parameters: toCommandInputJsonSchema(DiagnoseToolSchema),
    execute: async (_id, args) => {
      reducedReport = DiagnoseToolSchema.parse(args).report;
      return { content: [{ type: 'text', text: `全篇综合诊断得分 ${reducedReport.score}/100。` }] };
    },
  };
  const digest = await params.taskRunner.runSkillTask({
    taskRunId: createEntityId(ID_PREFIXES.taskRun),
    skillId: 'script-ideation',
    userInstruction: `${bibleHeader}以下是对 ${totalChars} 字长剧本全部 ${chunks.length} 个分片的逐段审稿纪要，请综合全篇结构、起承转合、伏笔呼应与可拍性，必须调用 emit_script_diagnosis 输出最终诊断报告（每条问题尽量标注字符区间）：\n${JSON.stringify(
      collectedNotes.map((c) => ({
        chunkIndex: c.chunk.index,
        charRange: `${c.chunk.startOffset}-${c.chunk.endOffset}`,
        ...c.note,
      })),
    )}`,
    runtime,
    tools: [reduceTool],
    signal: params.signal,
  });

  if (digest.status === 'failed' && !reducedReport) {
    throw new Error(digest.summary || '长剧本汇总诊断失败。');
  }
  const finalReport = reducedReport ?? buildFallbackReportFromChunkNotes(collectedNotes);
  return {
    report: finalReport,
    coverage: { totalChars, analyzedChars, chunkCount: chunks.length, truncated },
    digest,
  };
}
