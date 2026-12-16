import {
  compileCharacterStudioPrompt,
  compileImageStylePrompt,
  compileVideoStylePhrase,
  ProviderError,
} from '@cutdesk/providers';
import {
  CreateStylePresetInputSchema,
  StylePresetCompilePreviewInputSchema,
  UpdateStylePresetInputSchema,
  type StylePreset,
  type StylePresetCompilePreviewInput,
} from '@cutdesk/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  createStylePreset,
  deleteStylePreset,
  getStylePresetByIdOrSlug,
  listStylePresets,
  resetBuiltinStylePreset,
  resolveProjectStylePreset,
  updateStylePreset,
} from '../styles/style-preset-store.js';
import type { CutDeskAppDeps } from './types.js';

const DEFAULT_PREVIEW_SAMPLE = '年轻剑客立于雨夜青石长街，玄黑衣袂微扬，眼神沉静坚毅';

function respondProviderError(c: Context, err: unknown) {
  if (err instanceof ProviderError) {
    const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
    return c.json({ ok: false, error: { code: err.code, message: err.message } }, status);
  }
  throw err;
}

function respondValidationError(c: Context, message: string) {
  return c.json({ ok: false, error: { code: 'VALIDATION_ERROR', message } }, 400);
}

/** 基于已有预设与前端编辑中草稿拼装临时预览 StylePreset */
function mergeDraftPreset(
  base: StylePreset | undefined,
  draft: NonNullable<StylePresetCompilePreviewInput['draftPreset']>,
): StylePreset {
  return {
    id: base?.id ?? 'style_draft_preview',
    slug: draft.slug?.trim() || base?.slug || 'draft-preview',
    name: draft.name?.trim() || base?.name || '草稿预览画风',
    category: base?.category ?? 'custom',
    isLiveAction: draft.isLiveAction ?? base?.isLiveAction ?? false,
    imagePrompt: draft.imagePrompt?.trim() || base?.imagePrompt || '',
    negativePrompt: draft.negativePrompt ?? base?.negativePrompt ?? '',
    videoStylePhrase: draft.videoStylePhrase?.trim() || base?.videoStylePhrase || '',
    characterStudioPrefix: draft.characterStudioPrefix ?? base?.characterStudioPrefix ?? '',
    paletteColors: base?.paletteColors ?? ['#0F172A', '#6366F1', '#E2E8F0'],
    description: base?.description ?? '',
    sortOrder: base?.sortOrder ?? 999,
    isBuiltin: base?.isBuiltin ?? false,
    isActive: base?.isActive ?? true,
    updatedAt: base?.updatedAt ?? new Date().toISOString(),
  };
}

/** 创建影视画风预设 CRUD、内置还原与双通道编译预览 REST 路由 */
export function createStylePresetsRoutes(deps: Pick<CutDeskAppDeps, 'db'>): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const allParam = c.req.query('all');
    const includeInactive = allParam === '1' || allParam === 'true';
    return c.json({ ok: true, data: listStylePresets(deps.db, { includeInactive }) });
  });

  router.post('/preview-compile', async (c) => {
    const parsed = StylePresetCompilePreviewInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return respondValidationError(c, parsed.error.issues[0]?.message ?? '预览参数非法');
    }
    const input = parsed.data;
    const matchedPreset = input.styleIdOrSlug
      ? getStylePresetByIdOrSlug(deps.db, input.styleIdOrSlug)
      : resolveProjectStylePreset(deps.db, input.visualStylePreset);
    const effectivePreset = input.draftPreset
      ? mergeDraftPreset(matchedPreset, input.draftPreset)
      : matchedPreset;

    const sample = input.samplePrompt?.trim() || DEFAULT_PREVIEW_SAMPLE;
    const fallbackText = effectivePreset ? undefined : input.visualStylePreset;
    const img = compileImageStylePrompt({
      basePrompt: sample,
      preset: effectivePreset,
      visualStylePreset: fallbackText,
    });
    const studio = compileCharacterStudioPrompt({
      basePrompt: sample,
      preset: effectivePreset,
      visualStylePreset: fallbackText,
      assetName: input.assetName,
      continuityBrief: input.continuityBrief,
    });
    const videoStylePhrase = compileVideoStylePhrase(fallbackText, effectivePreset);

    return c.json({
      ok: true,
      data: {
        imagePrompt: img.prompt,
        negativePrompt: img.negativePrompt,
        characterStudioPrompt: studio.prompt,
        characterStudioNegativePrompt: studio.negativePrompt,
        characterStudioTrack: studio.track,
        videoStylePhrase,
        matchedPreset: matchedPreset ?? null,
      },
    });
  });

  router.post('/', async (c) => {
    const parsed = CreateStylePresetInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return respondValidationError(c, parsed.error.issues[0]?.message ?? '新建画风参数非法');
    }
    try {
      return c.json({ ok: true, data: createStylePreset(deps.db, parsed.data) }, 201);
    } catch (err) {
      return respondProviderError(c, err);
    }
  });

  router.put('/:id', async (c) => {
    const parsed = UpdateStylePresetInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return respondValidationError(c, parsed.error.issues[0]?.message ?? '更新画风参数非法');
    }
    try {
      return c.json({ ok: true, data: updateStylePreset(deps.db, c.req.param('id'), parsed.data) });
    } catch (err) {
      return respondProviderError(c, err);
    }
  });

  router.delete('/:id', (c) => {
    try {
      return c.json({ ok: true, data: deleteStylePreset(deps.db, c.req.param('id')) });
    } catch (err) {
      return respondProviderError(c, err);
    }
  });

  router.post('/:id/reset', (c) => {
    try {
      return c.json({ ok: true, data: resetBuiltinStylePreset(deps.db, c.req.param('id')) });
    } catch (err) {
      return respondProviderError(c, err);
    }
  });

  return router;
}
