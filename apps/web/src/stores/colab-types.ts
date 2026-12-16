export type ColabGpuTier = 'G4' | 'H100' | 'A100' | 'L4' | 'T4' | 'CPU';
export type ColabApiMode = 'auto' | 'official_api' | 'legacy_tunnel';
export type ColabGpuStrategyPresetId = 'balanced' | 'high_vram' | 'budget_t4' | 'custom';
export type ColabWorkflowSource = 'builtin' | 'custom_local' | 'custom_drive';
export type ColabWorkflowCategory = 'recommended' | 'ref_lock' | 'speed' | 'advanced';
export type ColabAdultLevel = 'nsfw' | 'capable' | 'general';

export interface ColabAccountMeta {
  alias: string;
  email: string;
  tier: string;
  priority: number;
  enabled: boolean;
  notes: string;
  hasToken: boolean;
  updatedAt?: string;
}

export interface ColabH3Recipe {
  presetId: string;
  precision: 'fp16' | 'fp8' | 'int8';
  qualityTier: 'turbo' | 'balanced' | 'cinema';
  steps: number;
  cfgScale: number;
  enableAntiBurn: boolean;
  enableMotionStabilizer: boolean;
  enableSeamlessAnimeVae: boolean;
}

export interface ColabSuiteConfig {
  apiMode: ColabApiMode;
  quotaProject: string;
  idleShutdownMinutes: number;
  autoSwitchAccount: boolean;
  gpuPriority: ColabGpuTier[];
  selectedModes: string[];
  h3Preset: ColabH3Recipe;
  rcloneRemoteDir: string;
  driveOwnerEmail: string;
  activeAccountAlias: string;
  accounts: ColabAccountMeta[];
  autoAcquire: {
    enabled: boolean;
    strategyPreset: ColabGpuStrategyPresetId;
    intervalSec: number;
    maxAttempts: number;
    maxDurationMin: number;
    autoWarmup: boolean;
    keepAliveHold: boolean;
  };
  keepAliveHold: boolean;
  autoCacheHfToDrive?: boolean;
  rcloneConfExists: boolean;
}

export interface ColabWorkflowModelItem {
  id: string;
  name: string;
  mediaType: 'video' | 'image';
  family: string;
  source: ColabWorkflowSource;
  category: ColabWorkflowCategory;
  adultLevel: ColabAdultLevel;
  template: string;
  loraName: string;
  steps: number;
  defaultSteps: number;
  defaultSize: [number, number];
  supportsReferenceImages: boolean;
  modelSource: 'drive_ready' | 'hf_auto_cache';
  badge: string;
  minVramGb: number;
  vramLabel: string;
  supportedGpus: ColabGpuTier[];
  requiredModels: string[];
  hfModelUrls?: Record<string, string>;
  aliases?: string[];
  overridesBuiltin?: boolean;
  summary: string;
  strengths?: string;
  tips?: string;
  tags: string[];
}

export interface ColabQuickCombo {
  id: string;
  name: string;
  description: string;
  modes: string[];
  adultLevel: ColabAdultLevel;
  badge?: string;
}

export interface ColabDriveSyncResult {
  source: 'drive_api';
  remoteDir: string;
  syncedFiles: string[];
  removedFiles: string[];
  workflowsCount: number;
  customDriveCount: number;
  workflows: ColabWorkflowModelItem[];
  syncedAt: string;
}

export interface ColabDriveModelEntry {
  name: string;
  relPath: string;
  category: string;
  sizeBytes: number;
  modifiedTime?: string;
}

export interface ColabDriveWorkflowReadiness {
  total: number;
  ready: number;
  missing: string[];
}

export interface ColabDriveModelScanResult {
  source: 'drive_api';
  remoteDir: string;
  scannedAt: string;
  totalFiles: number;
  categories: Record<string, ColabDriveModelEntry[]>;
  workflowReadiness: Record<string, ColabDriveWorkflowReadiness>;
}

export interface ColabDriveLayoutInitResult {
  source: 'drive_api';
  remoteDir: string;
  engineRootFolderId: string;
  engineRootUrl: string;
  modelsFolderId: string;
  modelsFolderUrl: string;
  workflowsFolderId: string;
  workflowsFolderUrl: string;
  createdPaths: string[];
  reusedPaths: string[];
  initializedAt: string;
}

export interface ColabDriveLayoutInspectResult {
  source: 'drive_api';
  remoteDir: string;
  ready: boolean;
  engineRootFolderId: string | null;
  engineRootUrl: string | null;
  modelsFolderId: string | null;
  modelsFolderUrl: string | null;
  workflowsFolderId: string | null;
  workflowsFolderUrl: string | null;
  existingPaths: string[];
  missingPaths: string[];
  checkedAt: string;
}

export interface ColabCustomSpecGuide {
  version: string;
  storageDir: string;
  fileConvention: string;
  metaFields: Array<{
    field: string;
    snakeAlias: string;
    required: boolean;
    rule: string;
    description: string;
  }>;
  placeholders: Array<{ token: string; description: string }>;
  exampleMeta: Record<string, unknown>;
  exampleWorkflowJson: Record<string, unknown>;
}

export interface ColabCatalogSnapshot {
  models: ColabWorkflowModelItem[];
  quickCombos?: ColabQuickCombo[];
  gpus: Array<{
    tier: ColabGpuTier;
    label: string;
    vramLabel: string;
    estimatedCuPerHour: number;
    summary: string;
  }>;
  gpuStrategies: Array<{
    id: ColabGpuStrategyPresetId;
    name: string;
    description: string;
    gpuPriority: ColabGpuTier[];
    intervalSec: number;
    maxAttempts: number;
    maxDurationMin: number;
  }>;
  h3Recipes: Array<{
    id: string;
    name: string;
    badge: string;
    description: string;
    recipe: ColabH3Recipe;
  }>;
}

export interface ColabRuntimeAssignment {
  endpoint: string;
  accelerator: string;
  variant: number;
  machineShape: number;
  proxyUrl: string;
  proxyExpiresAt: string;
  officialRuntimeName?: string;
  apiSource: 'official_api' | 'legacy_tunnel';
  quotaProject?: string;
}

export interface ColabKeepAliveSnapshot {
  state: 'inactive' | 'manual_hold' | 'active_workload' | 'grace_window' | 'paused_idle' | 'stopped_safety';
  label: string;
  manualHold: boolean;
  holdStartedAt: string | null;
  pingCount: number;
  lastPingAt: string | null;
  nextPingAt: string | null;
  consecutiveFailures: number;
  idleGraceCapMin: number;
  lastReason: string;
}

export interface ColabRuntimeTelemetry {
  gpu: string;
  comfyuiReady: boolean;
  endpoint: string;
  accelerator: string;
  installedModels: string[];
}

export interface ColabRuntimeStatus {
  runtimeState: 'offline' | 'idle' | 'starting' | 'stopping' | 'running_warming' | 'ready';
  runtimeSummary?: string;
  comfyReady: boolean;
  runningGpu: string | null;
  warmedModes: string[];
  warmedVideoModes: string[];
  warmedImageModes: string[];
  activeWarmedMode: string | null;
  installedModelsCount?: number;
  activeAccountAlias: string;
  accounts: ColabAccountMeta[];
  rcloneConfExists: boolean;
  rcloneAvailable: boolean;
  hasEnvOAuthClient: boolean;
  keepAliveHold: boolean;
  keepAlive?: ColabKeepAliveSnapshot;
  activeRuntime: ColabRuntimeAssignment | null;
  telemetry?: ColabRuntimeTelemetry | null;
  ccu: {
    currentBalance: number;
    consumptionRateHourly: number;
    assignmentsCount: number;
    eligibleGpus: string[];
    eligibleTpus: string[];
  } | null;
  assignments: ColabRuntimeAssignment[];
  bootProgress: {
    jobId: string | null;
    active: boolean;
    stage: string;
    stageIndex: number;
    stageTotal: number;
    stageLabel: string;
    detail: string;
    gpu: string;
    selectedModes: string[];
    accountAlias: string;
    endpoint: string | null;
    accelerator: string | null;
    elapsedSec: number;
    modelProgress?: { current: number; total: number; currentFile: string } | null;
    error: string | null;
    suggestion: string | null;
  };
  autoAcquire: {
    jobId: string | null;
    active: boolean;
    phase: string;
    phaseLabel: string;
    detail: string;
    gpuCandidates: ColabGpuTier[];
    currentGpu: string;
    accountAlias?: string;
    autoWarmup?: boolean;
    keepAliveHold?: boolean;
    attempt: number;
    maxAttempts: number;
    intervalSec: number;
    maxDurationMin: number;
    elapsedSec?: number;
    nextRetryAt: string | null;
    lastError: string | null;
    lastErrorKind?: string | null;
    stopReason: string | null;
    safetyAdvice: string | null;
  };
  logs: string[];
  probeError: string | null;
  checkedAt: string;
}

export interface ColabLocalCredentialCandidate {
  id: string;
  label: string;
  filePath: string;
  exists: boolean;
  accountEmail: string;
  hasRefreshToken: boolean;
  hasClientCreds: boolean;
}

export interface ColabOAuthSession {
  sessionId: string;
  status: 'pending' | 'authorized' | 'error' | 'cancelled' | 'expired';
  authUrl: string;
  redirectUri: string;
  alias: string;
  email?: string;
  error?: string;
  expiresAt: string;
}
