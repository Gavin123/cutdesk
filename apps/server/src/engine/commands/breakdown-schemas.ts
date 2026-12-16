import { TimeOfDaySchema } from '@cutdesk/shared';
import { z } from 'zod';

const BreakdownSceneItemSchema = z.object({
  sceneNo: z.number().int().positive(),
  title: z.string().trim().min(1).max(120),
  sceneTag: z.string().trim().min(1).max(60),
  timeOfDay: TimeOfDaySchema.default('day'),
  lightingMood: z.string().max(200).default(''),
});

const BreakdownDialogueItemSchema = z.object({
  speakerName: z.string().trim().min(1).max(60),
  text: z.string().trim().min(1).max(500),
  emotion: z.string().max(40).optional(),
});

const BreakdownShotItemSchema = z.object({
  sceneNo: z.number().int().positive(),
  shotNo: z.number().int().positive(),
  durationSec: z.number().positive().max(60),
  shotSize: z.string().max(40).default('中景'),
  cameraMove: z.string().max(80).default('固定镜头'),
  spatialBlocking: z.string().max(240).default(''),
  visualPrompt: z.string().min(1).max(600),
  dialogueLines: z.array(BreakdownDialogueItemSchema).default([]),
  continuityMode: z.enum(['independent', 'chain_prev_tail']).default('independent'),
});

export const ApplyEpisodeBreakdownCommandInputSchema = z.object({
  episodeId: z.string().min(1),
  scenes: z.array(BreakdownSceneItemSchema).min(1),
  shots: z.array(BreakdownShotItemSchema).min(1),
  characters: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        semanticTag: z.string().trim().min(1).max(60),
        brief: z.string().max(120).default(''),
      }),
    )
    .default([]),
  sceneAssets: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        semanticTag: z.string().trim().min(1).max(60),
        lightingHint: z.string().max(200).default(''),
      }),
    )
    .default([]),
});

export type ApplyEpisodeBreakdownInput = z.infer<typeof ApplyEpisodeBreakdownCommandInputSchema>;
