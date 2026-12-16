import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type JsonValue,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { buildPiModel } from './session-port.js';

function readLatestUserText(context: TranscriptContext): string {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const m = context.messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    return m.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

/** 剥离注入的 <workspace_baseline> / <workspace_delta> / <turn_attachments> XML，仅保留用户原始意图正文 */
function stripWorkspacePulseXml(raw: string): string {
  return raw
    .replace(/<workspace_baseline[\s\S]*?<\/workspace_baseline>/g, '')
    .replace(/<workspace_delta[\s\S]*?<\/workspace_delta>/g, '')
    .replace(/<turn_attachments[\s\S]*?<\/turn_attachments>/g, '')
    .trim();
}

function readLatestToolResult(
  context: TranscriptContext,
): { toolName: string; text: string; isError: boolean } | null {
  const last = context.messages[context.messages.length - 1];
  if (!last || last.role !== 'toolResult') return null;
  const text = last.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  return { toolName: last.toolName, text, isError: last.isError };
}

function buildMockMessage(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: 'stop' | 'toolUse',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 180,
      output: 95,
      cacheRead: 120,
      cacheWrite: 40,
      totalTokens: 435,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function emitToolUse(stream: ReturnType<typeof createAssistantMessageEventStream>, model: Model<Api>, tc: ToolCall): void {
  const msg = buildMockMessage(model, [tc], 'toolUse');
  stream.push({ type: 'start', partial: msg });
  stream.push({ type: 'done', reason: 'toolUse', message: msg });
  stream.end(msg);
}

function emitTextStop(stream: ReturnType<typeof createAssistantMessageEventStream>, model: Model<Api>, text: string): void {
  const msg = buildMockMessage(model, [{ type: 'text', text }], 'stop');
  stream.push({ type: 'start', partial: msg });
  stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: msg });
  stream.push({ type: 'done', reason: 'stop', message: msg });
  stream.end(msg);
}

const RICH_MEDIA_TOOLS = new Set(['read_asset_detail', 'read_shot_detail', 'show_media_in_chat', 'list_project_assets']);

/** 构造零密钥 mock-studio 确定性总导演流式桩（覆盖审片/审批/记忆/技能/富媒体回显/填表/导航） */
export function createMockDirectorStreamFn(): StreamFn {
  let callSeq = 0;
  return (model, context) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const latestTool = readLatestToolResult(context);
      const rawLatestUser = readLatestUserText(context);
      const userText = stripWorkspacePulseXml(rawLatestUser);
      const idSuffix = `${Date.now()}_${++callSeq}`;

      // 若上一跳已执行过工具，汇总返回中文执行回执（直出概念图/视频后自动追加下一步建议胶囊）
      if (latestTool) {
        if (!latestTool.isError && latestTool.toolName === 'generate_image_preview') {
          emitToolUse(stream, model, {
            type: 'toolCall',
            id: `tc_next_img_${idSuffix}`,
            name: 'suggest_next_actions',
            arguments: {
              actions: [
                { label: '做成 5 秒视频预览', prompt: '基于刚刚的概念图做一条视频预览，加入缓慢推进运镜', kind: 'media' },
                { label: '再出两张变体', prompt: '保持同画风再画两张不同机位的概念图', kind: 'create' },
                { label: '切到无限画布编排', prompt: '切到无限画布查看并编排素材节点', kind: 'navigate' },
              ],
            } as Record<string, JsonValue>,
          });
          return;
        }
        if (!latestTool.isError && latestTool.toolName === 'generate_video_preview') {
          emitToolUse(stream, model, {
            type: 'toolCall',
            id: `tc_next_vid_${idSuffix}`,
            name: 'suggest_next_actions',
            arguments: {
              actions: [
                { label: '调整运镜再试一版', prompt: '把镜头节奏放缓，做一条视频预览', kind: 'media' },
                { label: '做一致性体检', prompt: '帮我做一次当前分镜的一致性体检', kind: 'audit' },
                { label: '进入分镜批量制作', prompt: '批量生成视频并先给我审批预估', kind: 'create' },
              ],
            } as Record<string, JsonValue>,
          });
          return;
        }
        if (!latestTool.isError && latestTool.toolName === 'suggest_next_actions') {
          emitTextStop(stream, model, '已完成多媒体预览生成，您可直接在卡片上采纳到工作台，或点击下方建议继续推进创作。');
          return;
        }
        if (!latestTool.isError && RICH_MEDIA_TOOLS.has(latestTool.toolName)) {
          const tableReply = [
            `已完成「${latestTool.toolName}」媒体回显与档案核查，媒体卡片已在上方渲染：`,
            '',
            '| 项目 | 状态 | 说明 |',
            '| :--- | :--- | :--- |',
            `| 工具来源 | 已完成 | \`${latestTool.toolName}\` |`,
            '| 富媒体回显 | 已同步 | 已通过 `richMedia` 通道直出并持久化 |',
            '',
            '```json',
            latestTool.text.slice(0, 260),
            '```',
          ].join('\n');
          emitTextStop(stream, model, tableReply);
          return;
        }
        const replyText = latestTool.isError
          ? `工具「${latestTool.toolName}」已拦截或报错：${latestTool.text.slice(0, 240)}`
          : `已完成「${latestTool.toolName}」调度与核查：${latestTool.text.slice(0, 320)}`;
        emitTextStop(stream, model, replyText);
        return;
      }

      // 1. 识别批准续跑令牌：提取 approvalToken 直接派发 B 类批次任务
      const tokenMatch = userText.match(/approvalToken[:=\s]+(apr_[a-zA-Z0-9]+)/);
      if (tokenMatch) {
        const kindMatch = userText.match(/kind[:=\s]+(video|image|tts)/);
        const kind = kindMatch ? kindMatch[1]! : 'video';
        const shotMatches = [...userText.matchAll(/\b(sht_[0-9A-Za-z_-]{6,64})\b/g)].map((m) => m[1]!);
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_batch_${idSuffix}`,
          name: 'dispatch_batch_generation',
          arguments: {
            kind,
            shotIds: Array.from(new Set(shotMatches)),
            approvalToken: tokenMatch[1]!,
          } as Record<string, JsonValue>,
        });
        return;
      }

      // 2. 批量生成指令：先走 propose_production_plan 挂起待用户审批
      if (/(批量|生成视频|生成首帧|出视频|批量配音|重拍)/.test(userText)) {
        const kind = /配音|tts/i.test(userText) ? 'tts' : /首帧|出图|图片/.test(userText) ? 'image' : 'video';
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_plan_${idSuffix}`,
          name: 'propose_production_plan',
          arguments: {
            title: `批量生成确认（${kind.toUpperCase()}）`,
            summary: '已核对当前集一致性与费用预估，请确认勾选镜头与可选限额自愈授权后放行。',
            kind,
          } as Record<string, JsonValue>,
        });
        return;
      }

      // 3. 审片指令：调用 inspect_visual_continuity
      if (/(审片|检查画面|视觉一致性|穿帮)/.test(userText)) {
        const shotMatch = userText.match(/\b(sht_[0-9A-Za-z_-]{6,64})\b/);
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_qa_${idSuffix}`,
          name: 'inspect_visual_continuity',
          arguments: (shotMatch ? { shotId: shotMatch[1]! } : {}) as Record<string, JsonValue>,
        });
        return;
      }

      // 4. 记住长期规则指令：写入 director_memories
      if (/(记住|画风规则|人设铁律|长期记忆)/.test(userText)) {
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_mem_${idSuffix}`,
          name: 'save_director_memory',
          arguments: {
            category: 'style_decree',
            content: userText.replace(/<workspace_[\s\S]*$/m, '').trim().slice(0, 300),
          } as Record<string, JsonValue>,
        });
        return;
      }

      // 5. 跨模块激活技能指令
      const skillMatch = userText.match(/@skill:([a-z0-9-]+)/i);
      if (skillMatch) {
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_skill_${idSuffix}`,
          name: 'activate_skill',
          arguments: { skillId: skillMatch[1]! } as Record<string, JsonValue>,
        });
        return;
      }

      // 6. 富媒体回显演练：展示资产/图片/回显/看看第几镜
      if (/(展示资产|展示图片|回显|看看第)/.test(userText)) {
        const explicitAsset = userText.match(/\b(ast_[0-9A-Za-z_-]{6,64})\b/)?.[1];
        const explicitShot = userText.match(/\b(sht_[0-9A-Za-z_-]{6,64})\b/)?.[1];
        const pulseAsset = rawLatestUser.match(/\b(ast_[0-9A-Za-z_-]{6,64})\b/)?.[1];
        if (explicitShot) {
          emitToolUse(stream, model, {
            type: 'toolCall',
            id: `tc_shot_${idSuffix}`,
            name: 'read_shot_detail',
            arguments: { shotId: explicitShot } as Record<string, JsonValue>,
          });
          return;
        }
        if (explicitAsset) {
          emitToolUse(stream, model, {
            type: 'toolCall',
            id: `tc_asset_${idSuffix}`,
            name: 'read_asset_detail',
            arguments: { assetId: explicitAsset } as Record<string, JsonValue>,
          });
          return;
        }
        if (pulseAsset) {
          emitToolUse(stream, model, {
            type: 'toolCall',
            id: `tc_media_${idSuffix}`,
            name: 'show_media_in_chat',
            arguments: { assetIds: [pulseAsset], title: '资产富媒体回显' } as Record<string, JsonValue>,
          });
          return;
        }
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_assets_${idSuffix}`,
          name: 'list_project_assets',
          arguments: { includeMedia: true } as Record<string, JsonValue>,
        });
        return;
      }

      // 7. 安全表单预填演练：填充表单 / 帮我填
      if (/(填充表单|帮我填)/.test(userText)) {
        const formTarget = /剧本/.test(userText)
          ? 'script_draft'
          : /音色|配音/.test(userText)
            ? 'voice_binding'
            : /分镜/.test(userText)
              ? 'shot_editor'
              : /剧目|项目/.test(userText)
                ? 'create_project'
                : 'asset_create';
        const formFields: Record<string, JsonValue> =
          formTarget === 'script_draft'
            ? { rawScript: '第一场 雨夜天台\n@林晚 撑伞望向霓虹深处。' }
            : formTarget === 'voice_binding'
              ? { voiceId: 'mock_voice_hero', voiceName: '清冷男声', baseSpeed: 1.05, stylePrompt: '冷静克制', targetDurationSec: 4.5 }
              : formTarget === 'shot_editor'
                ? { shotSize: '特写', cameraMove: '缓慢推镜', visualPrompt: '@林晚 在 #雨夜霓虹街巷 回眸凝视' }
                : formTarget === 'create_project'
                  ? { title: '赛博雨夜短剧', aspectRatio: '9:16', visualStylePreset: 'cyberpunk-neon' }
                  : { name: '新角色', assetType: 'character', continuityBrief: '黑色风衣，冷静沉着' };
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_fill_${idSuffix}`,
          name: 'prefill_form',
          arguments: { formTarget, formFields } as Record<string, JsonValue>,
        });
        return;
      }

      // 8. 协同页面导航演练：切到 / 打开设置 / 设置页 / MCP / 去资产
      if (/(切到|打开设置|设置页|去资产)/.test(userText)) {
        const navArgs: Record<string, JsonValue> = /打开设置|设置页|mcp/i.test(userText)
          ? /mcp/i.test(userText)
            ? { surface: 'settings', settingsSection: 'agent_mcp', label: '前往设置中心-Agent 与 MCP 扩展' }
            : { surface: 'settings', settingsSection: 'ai_models', label: '前往设置中心-AI 服务与模型中枢' }
          : /去资产|资产/.test(userText)
            ? { surface: 'pipeline', pipelineStage: 'assets', label: '前往资产工坊' }
            : /双栏/.test(userText)
              ? { surface: 'split_dual', label: '前往分镜与画布双栏' }
              : /画布/.test(userText)
                ? { surface: 'canvas', label: '前往无限画布' }
                : { surface: 'pipeline', pipelineStage: 'storyboard', label: '前往分镜台' };
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_nav_${idSuffix}`,
          name: 'navigate_ui',
          arguments: navArgs,
        });
        return;
      }

      // 9. 聊天内直出概念图演练：概念图 / 画一张 / 画两张
      if (/(概念图|画一张|画两张)/.test(userText)) {
        const count = /画两张|两张/.test(userText) ? 2 : 1;
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_dimg_${idSuffix}`,
          name: 'generate_image_preview',
          arguments: {
            prompt: userText.slice(0, 240),
            label: count > 1 ? '赛博概念图方案' : '概念图预览',
            aspectRatio: '16:9',
            count,
          } as Record<string, JsonValue>,
        });
        return;
      }

      // 10. 聊天内直出视频预览演练：视频预览 / 做一条视频
      if (/(视频预览|做一条视频)/.test(userText)) {
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_dvid_${idSuffix}`,
          name: 'generate_video_preview',
          arguments: {
            prompt: userText.slice(0, 240),
            label: '镜头动作预览',
            aspectRatio: '16:9',
            durationSec: 5,
          } as Record<string, JsonValue>,
        });
        return;
      }

      // 11. 开放需求自主弹出决策选项卡演练：帮我策划 / 拍一个 / 拿不定主意
      if (/(帮我策划|拍一个|拿不定主意)/.test(userText)) {
        emitToolUse(stream, model, {
          type: 'toolCall',
          id: `tc_ask_${idSuffix}`,
          name: 'ask_user_options',
          arguments: {
            title: '确定短片创作方向',
            question: '在正式动笔与出图前，请先轻点确认您偏好的风格方向与画幅规格：',
            options: [
              { id: 'opt_cyber', label: '赛博雨夜悬疑', value: '赛博雨夜悬疑', description: '霓虹冷暖强对比、高张力慢推镜头' },
              { id: 'opt_wuxia', label: '水墨古风武侠', value: '水墨古风武侠', description: '留白意境、飘逸衣袂与凌厉动作戏' },
              { id: 'opt_warm', label: '治愈都市轻喜剧', value: '治愈都市轻喜剧', description: '柔光胶片质感、轻快对白节奏' },
            ],
            fields: [
              {
                key: 'aspectRatio',
                label: '目标画幅',
                kind: 'radio',
                defaultValue: '9:16',
                options: [
                  { id: 'ar_9_16', label: '9:16 竖屏短剧', value: '9:16' },
                  { id: 'ar_16_9', label: '16:9 横屏电影', value: '16:9' },
                ],
              },
              {
                key: 'includeVoice',
                label: '同步规划角色配音',
                kind: 'switch',
                defaultValue: true,
              },
            ],
            allowCustomInput: true,
          } as Record<string, JsonValue>,
        });
        return;
      }

      const cleanPrompt = userText.replace(/<workspace_[\s\S]*$/m, '').trim();
      const reply = `总导演已实时感知当前工作台状态。针对指令「${cleanPrompt.slice(0, 80)}」，可随时要求我检查一致性病灶、调整分镜提示词、执行视觉审片，或输出带费用预估的批量生成审批计划卡。`;
      emitTextStop(stream, model, reply);
    });
    return stream;
  };
}

/** 将 mock-studio 封装为可注册至 ModelRuntime 的原生 Pi Provider（零密钥直接通过校验） */
export function createMockDirectorProvider(modelId: string, supportsVision: boolean): Provider {
  const model = buildPiModel({
    id: modelId,
    name: modelId,
    provider: 'mock-studio',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:0',
    contextWindow: 128_000,
    maxTokens: 4_096,
    reasoning: false,
    supportsVision,
  });
  const streamFn = createMockDirectorStreamFn();
  return {
    id: 'mock-studio',
    name: 'Mock Studio',
    baseUrl: model.baseUrl,
    auth: {
      apiKey: {
        name: 'Mock Studio Key',
        login: async () => ({ type: 'api_key', key: 'mock-studio-key' }),
        check: async () => ({ type: 'api_key', source: 'mock-studio' }),
        resolve: async () => ({ auth: { apiKey: 'mock-studio-key' }, source: 'mock-studio' }),
      },
    },
    getModels: () => [model],
    stream: (m, ctx, opts) => streamFn(m, ctx, opts as SimpleStreamOptions | undefined) as ReturnType<typeof createAssistantMessageEventStream>,
    streamSimple: (m, ctx, opts) => streamFn(m, ctx, opts) as ReturnType<typeof createAssistantMessageEventStream>,
  };
}
