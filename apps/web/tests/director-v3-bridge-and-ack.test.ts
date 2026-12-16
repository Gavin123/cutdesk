import {
  ClientUiBeaconSchema,
  DirectorChoreographyAckSchema,
  isSettingsSection,
  SETTINGS_SECTION_META,
  SETTINGS_SECTIONS,
  SettingsSectionSchema,
  type DirectorChoreographyAck,
  type TtsDurationMode,
} from '@cutdesk/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { directorApi } from '../src/features/director/director-api.js';
import { applyVoiceBindingPrefill } from '../src/features/studio-pipeline/useAssetDirectorBridge.js';
import {
  resolveChoreographyRoute,
  useDirectorBridgeStore,
  type ChoreographyExecContext,
} from '../src/stores/director-bridge.store.js';
import { useTelemetryStore } from '../src/stores/telemetry.store.js';

function createMockExecContext(
  initialPath = '/',
  onPush?: (targetUrl: string) => void,
): {
  ctx: ChoreographyExecContext;
  push: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
} {
  const currentRoute = ref({
    path: initialPath,
    fullPath: initialPath,
    query: {} as Record<string, string>,
  });

  const push = vi.fn(async (to: string) => {
    const [path, qs = ''] = to.split('?');
    const query: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(qs).entries()) query[k] = v;
    currentRoute.value = { path: path!, fullPath: to, query };
    onPush?.(to);
  });

  const replace = vi.fn(async (loc: { query?: Record<string, unknown> }) => {
    const query: Record<string, string> = {};
    if (loc.query) {
      for (const [k, v] of Object.entries(loc.query)) {
        if (typeof v === 'string') query[k] = v;
      }
    }
    const qs = new URLSearchParams(query).toString();
    currentRoute.value = {
      path: currentRoute.value.path,
      fullPath: qs ? `${currentRoute.value.path}?${qs}` : currentRoute.value.path,
      query,
    };
  });

  return {
    ctx: {
      router: {
        push: push as unknown as ChoreographyExecContext['router']['push'],
        replace: replace as unknown as ChoreographyExecContext['router']['replace'],
        currentRoute: currentRoute as unknown as ChoreographyExecContext['router']['currentRoute'],
      },
      fallbackProjectId: 'prj_01TESTPROJECT',
    },
    push,
    replace,
  };
}

async function flushNavigationTicks(): Promise<void> {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe('director v3：SettingsSection 单源校验、编排路由、ACK 回执与跨页清污', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    useDirectorBridgeStore().clearHudTimer();
    vi.restoreAllMocks();
  });

  it('SettingsSection 单源契约精准锁定 6 个合法分区，并拒绝历史非法别名', () => {
    expect(SETTINGS_SECTIONS).toEqual([
      'ai_models',
      'skills',
      'styles',
      'agent_mcp',
      'relay_storage',
      'general_desktop',
    ]);

    for (const section of SETTINGS_SECTIONS) {
      expect(isSettingsSection(section)).toBe(true);
      expect(SettingsSectionSchema.safeParse(section).success).toBe(true);
      expect(SETTINGS_SECTION_META[section].label.length).toBeGreaterThan(0);
      expect(SETTINGS_SECTION_META[section].summary.length).toBeGreaterThan(0);
    }

    for (const invalid of ['mcp', 'models', 'colab', 'desktop', '', null, undefined, 42]) {
      expect(isSettingsSection(invalid)).toBe(false);
      expect(SettingsSectionSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('resolveChoreographyRoute 精确推导 agent_mcp、拦截非法 mcp 并支持 split_dual 双栏查询参数', () => {
    const pid = 'prj_01DEMO';

    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', tab: 'agent_mcp', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/settings?section=agent_mcp');

    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', tab: 'relay_storage', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/settings?section=relay_storage');

    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/settings');

    // 非法设置中心 section 必须返回 null，绝不拼接错误 query
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', tab: 'mcp', respectUserActivityLock: true },
        pid,
      ),
    ).toBeNull();
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'settings', tab: 'models', respectUserActivityLock: true },
        pid,
      ),
    ).toBeNull();

    // split_dual 与 canvas?tab=split_dual 均精确推导 ?tab=split_dual
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'split_dual', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/canvas/prj_01DEMO?tab=split_dual');
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'split_dual', respectUserActivityLock: true },
        null,
      ),
    ).toBe('/canvas?tab=split_dual');
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'canvas', tab: 'split_dual', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/canvas/prj_01DEMO?tab=split_dual');
    expect(
      resolveChoreographyRoute(
        { action: 'navigate', surface: 'canvas', tab: 'graph', respectUserActivityLock: true },
        pid,
      ),
    ).toBe('/canvas/prj_01DEMO?tab=graph');
  });

  it('执行合法导航编排后等待路由落定并回传真实 applied ACK', async () => {
    const telemetry = useTelemetryStore();
    const bridge = useDirectorBridgeStore();
    const ackSpy = vi
      .spyOn(directorApi, 'sendChoreographyAck')
      .mockResolvedValue({ accepted: true, matched: true });

    const { ctx, push } = createMockExecContext('/studio/prj_01TESTPROJECT?stage=script', (url) => {
      if (url.startsWith('/settings')) {
        telemetry.surface = 'settings';
        telemetry.pipelineStage = null;
        telemetry.setActiveTab('agent_mcp');
      }
    });

    bridge.executeChoreography(
      {
        actionId: 'act_nav_agent_mcp',
        action: 'navigate',
        surface: 'settings',
        tab: 'agent_mcp',
        respectUserActivityLock: true,
      },
      ctx,
    );
    await flushNavigationTicks();

    expect(push).toHaveBeenCalledWith('/settings?section=agent_mcp');
    expect(ackSpy).toHaveBeenCalledTimes(1);

    const payload = ackSpy.mock.calls[0]![0] as DirectorChoreographyAck;
    expect(DirectorChoreographyAckSchema.safeParse(payload).success).toBe(true);
    expect(payload.actionId).toBe('act_nav_agent_mcp');
    expect(payload.status).toBe('applied');
    expect(payload.actualState).toMatchObject({
      surface: 'settings',
      pipelineStage: null,
      activeTab: 'agent_mcp',
      routeFullPath: '/settings?section=agent_mcp',
    });
  });

  it('3 秒活跃锁拦截编排时暂存并回传 queued_by_user_lock ACK，用户放行后再回传 applied ACK', async () => {
    const telemetry = useTelemetryStore();
    const bridge = useDirectorBridgeStore();
    const ackSpy = vi
      .spyOn(directorApi, 'sendChoreographyAck')
      .mockResolvedValue({ accepted: true, matched: true });

    const { ctx, push } = createMockExecContext('/studio/prj_01TESTPROJECT', (url) => {
      if (url.includes('tab=split_dual')) {
        telemetry.surface = 'split_dual';
        telemetry.pipelineStage = null;
        telemetry.setActiveTab('split_dual');
      }
    });

    telemetry.markUserInteraction(Date.now());
    expect(telemetry.isUserActivelyEditing()).toBe(true);

    bridge.executeChoreography(
      {
        actionId: 'act_locked_split_dual',
        action: 'navigate',
        surface: 'split_dual',
        respectUserActivityLock: true,
      },
      ctx,
    );

    expect(push).not.toHaveBeenCalled();
    expect(bridge.queuedEvent?.actionId).toBe('act_locked_split_dual');
    expect(bridge.hud.mode).toBe('queued');
    expect(ackSpy).toHaveBeenCalledTimes(1);

    const queuedAck = ackSpy.mock.calls[0]![0] as DirectorChoreographyAck;
    expect(DirectorChoreographyAckSchema.safeParse(queuedAck).success).toBe(true);
    expect(queuedAck.actionId).toBe('act_locked_split_dual');
    expect(queuedAck.status).toBe('queued_by_user_lock');

    bridge.applyQueuedNow(ctx);
    await flushNavigationTicks();

    expect(push).toHaveBeenCalledWith('/canvas/prj_01TESTPROJECT?tab=split_dual');
    expect(ackSpy).toHaveBeenCalledTimes(2);
    const appliedAck = ackSpy.mock.calls[1]![0] as DirectorChoreographyAck;
    expect(appliedAck.actionId).toBe('act_locked_split_dual');
    expect(appliedAck.status).toBe('applied');
    expect(appliedAck.actualState.surface).toBe('split_dual');
  });

  it('非法设置页 section 必须阻断跳转并立即回传 invalid_target ACK', async () => {
    const bridge = useDirectorBridgeStore();
    const ackSpy = vi
      .spyOn(directorApi, 'sendChoreographyAck')
      .mockResolvedValue({ accepted: true, matched: true });
    const { ctx, push } = createMockExecContext('/');

    bridge.executeChoreography(
      {
        actionId: 'act_invalid_settings_mcp',
        action: 'navigate',
        surface: 'settings',
        tab: 'mcp',
        respectUserActivityLock: true,
      },
      ctx,
    );
    await flushNavigationTicks();

    expect(push).not.toHaveBeenCalled();
    expect(ackSpy).toHaveBeenCalledTimes(1);

    const invalidAck = ackSpy.mock.calls[0]![0] as DirectorChoreographyAck;
    expect(DirectorChoreographyAckSchema.safeParse(invalidAck).success).toBe(true);
    expect(invalidAck.actionId).toBe('act_invalid_settings_mcp');
    expect(invalidAck.status).toBe('invalid_target');
    expect(invalidAck.message).toContain('mcp');
  });

  it('跨页 resetCrossPageState 彻底清理 pipelineStage、选区与摘要，杜绝 settings/script 污染拼接', () => {
    const telemetry = useTelemetryStore();

    telemetry.surface = 'pipeline';
    telemetry.setActiveProject('prj_01CLEAN');
    telemetry.activeEpisodeId = 'ep_01CLEAN';
    telemetry.pipelineStage = 'script';
    telemetry.selectedShotIds = ['sht_01CLEAN'];
    telemetry.selectedAssetIds = ['ast_01CLEAN'];
    telemetry.selectedCanvasNodeIds = ['cn_01CLEAN'];
    telemetry.activeTakeId = 'tak_01CLEAN';
    telemetry.setActiveTab('character');
    telemetry.setFormSummary('正在编辑第1集剧本草稿(120字, 已修改)');

    // 从制片流水线切到设置中心：清理 pipelineStage 与旧选区，但保留有效项目与剧集上下文
    telemetry.surface = 'settings';
    telemetry.resetCrossPageState('settings');
    telemetry.setActiveTab('agent_mcp');

    expect(telemetry.pipelineStage).toBeNull();
    expect(telemetry.selectedShotIds).toEqual([]);
    expect(telemetry.selectedAssetIds).toEqual([]);
    expect(telemetry.selectedCanvasNodeIds).toEqual([]);
    expect(telemetry.activeTakeId).toBeNull();
    expect(telemetry.formSummary).toBeNull();
    expect(telemetry.activeProjectId).toBe('prj_01CLEAN');
    expect(telemetry.activeEpisodeId).toBe('ep_01CLEAN');

    const settingsBeacon = telemetry.beacon;
    expect(ClientUiBeaconSchema.safeParse(settingsBeacon).success).toBe(true);
    expect(settingsBeacon.surface).toBe('settings');
    expect(settingsBeacon.activeIds.pipelineStage).toBeNull();
    expect(settingsBeacon.activeTab).toBe('agent_mcp');

    // 切回无子页签的首页时同步清理 activeTab
    telemetry.surface = 'projects';
    telemetry.resetCrossPageState('projects');
    expect(telemetry.activeTab).toBeNull();
  });

  it('applyVoiceBindingPrefill 安全预填角色音色参数、夹紧语速并在给定目标秒数时切到控时模式', () => {
    const selectedConfigId = ref('prv_old');
    const selectedVoiceId = ref('old_voice');
    const selectedVoiceName = ref('旧音色名');
    const baseSpeed = ref(1.0);
    const stylePrompt = ref('');
    const durationMode = ref<TtsDurationMode>('natural');
    const targetDurationSec = ref<number | null>(null);

    applyVoiceBindingPrefill(
      {
        providerConfigId: 'prv_01FISH',
        voiceId: '7f92f8afb8ec43bf81429cc1c9199cb1',
        voiceName: '清冷男声',
        baseSpeed: 2.8,
        stylePrompt: '冷静克制',
        targetDurationSec: 6.5,
      },
      { selectedConfigId, selectedVoiceId, selectedVoiceName, baseSpeed, stylePrompt, durationMode, targetDurationSec },
    );

    expect(selectedConfigId.value).toBe('prv_01FISH');
    expect(selectedVoiceId.value).toBe('7f92f8afb8ec43bf81429cc1c9199cb1');
    expect(selectedVoiceName.value).toBe('清冷男声');
    expect(baseSpeed.value).toBe(2);
    expect(stylePrompt.value).toBe('冷静克制');
    expect(durationMode.value).toBe('fit');
    expect(targetDurationSec.value).toBe(6.5);
  });
});
