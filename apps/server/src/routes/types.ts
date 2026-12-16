import type {
  MediaProcessorPort,
  ProviderPluginRegistry,
  S3StagingUploadPort,
  SafeHttpClientPort,
} from '@cutdesk/providers';
import type { SkillOverlayLoader } from '@cutdesk/skills';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { ChoreographyAckBus } from '../agent/choreography-ack-bus.js';
import type { DirectorSessionRegistry } from '../agent/session-actor.js';
import type { SessionUiStateCache } from '../agent/state-diff-pulse.js';
import type { WorkspaceSnapshotCache } from '../agent/workspace-snapshot-cache.js';
import type { PiTaskRunner } from '../agent/task-runner.js';
import type { CutDeskServerConfig } from '../config/env.js';
import type { CutDeskDb } from '../db/client.js';
import type { CommandDispatcher } from '../engine/command-dispatcher.js';
import type { DurableJobEngine } from '../engine/job-engine.js';
import type { SseHub } from '../engine/sse-hub.js';
import type { UnifiedToolExporter } from '../engine/tool-exporter.js';
import type { MediaGcGuard } from '../media/gc.js';
import type { MediaIngestService } from '../media/ingest.js';
import type { SubscriptionPiBridge } from '../agent/pi-adapter/index.js';
import type { SubscriptionService } from '../providers/subscription-service.js';

/** 注入各 REST 路由模块的统一服务依赖上下文 */
export interface CutDeskAppDeps {
  config: CutDeskServerConfig;
  sqlite: Database.Database;
  db: CutDeskDb;
  logger: Logger;
  masterKey: Buffer;
  httpClient: SafeHttpClientPort;
  mediaProcessor: MediaProcessorPort;
  s3Staging: S3StagingUploadPort;
  providerRegistry: ProviderPluginRegistry;
  skillLoader: SkillOverlayLoader;
  taskRunner: PiTaskRunner;
  directorRegistry: DirectorSessionRegistry;
  uiStateCache: SessionUiStateCache;
  workspaceSnapshotCache?: WorkspaceSnapshotCache;
  choreographyAckBus?: ChoreographyAckBus;
  mediaIngest: MediaIngestService;
  mediaGc: MediaGcGuard;
  sseHub: SseHub;
  jobEngine: DurableJobEngine;
  commandDispatcher: CommandDispatcher;
  toolExporter: UnifiedToolExporter;
  subscriptionBridge?: SubscriptionPiBridge;
  subscriptionService?: SubscriptionService;
}
