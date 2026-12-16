CREATE TABLE `command_history` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text,
	`actor` text NOT NULL,
	`director_session_id` text,
	`command_type` text NOT NULL,
	`undo_scope` text NOT NULL,
	`label` text NOT NULL,
	`before_snapshot_json` text NOT NULL,
	`after_snapshot_json` text NOT NULL,
	`is_undone` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_command_history_project_created` ON `command_history` (`project_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text,
	`job_type` text NOT NULL,
	`status` text NOT NULL,
	`initiator` text NOT NULL,
	`director_session_id` text,
	`batch_id` text,
	`target_entity_type` text,
	`target_entity_id` text,
	`expected_epoch` integer,
	`provider_config_id` text,
	`model_id` text,
	`external_task_id` text,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`result_json` text,
	`progress_pct` integer DEFAULT 0 NOT NULL,
	`progress_msg` text DEFAULT '' NOT NULL,
	`estimated_cost_usd` real,
	`actual_cost_usd` real,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`next_run_at` text,
	`error_code` text,
	`error_message` text,
	`started_at` text,
	`finished_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_jobs_status_next_run` ON `jobs` (`status`,`next_run_at`);--> statement-breakpoint
CREATE INDEX `idx_jobs_provider_status` ON `jobs` (`provider_config_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_jobs_batch_status` ON `jobs` (`batch_id`,`status`);--> statement-breakpoint
CREATE TABLE `media_files` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`sha256` text NOT NULL,
	`media_kind` text NOT NULL,
	`mime_type` text NOT NULL,
	`byte_size` integer NOT NULL,
	`width` integer,
	`height` integer,
	`duration_ms` integer,
	`original_rel_path` text NOT NULL,
	`preview_rel_path` text,
	`thumb_rel_path` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_media_files_project_sha256` ON `media_files` (`project_id`,`sha256`);--> statement-breakpoint
CREATE TABLE `modality_defaults` (
	`modality` text PRIMARY KEY NOT NULL,
	`provider_config_id` text NOT NULL,
	`model_id` text NOT NULL,
	`default_params_json` text DEFAULT '{}' NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`provider_config_id`) REFERENCES `provider_configs`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`aspect_ratio` text DEFAULT '16:9' NOT NULL,
	`visual_style_preset` text DEFAULT '' NOT NULL,
	`story_bible_json` text DEFAULT '{}' NOT NULL,
	`is_sample` integer DEFAULT false NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_projects_updated_at` ON `projects` (`updated_at`);--> statement-breakpoint
CREATE TABLE `proposed_diffs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`director_session_id` text,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`base_revision` integer NOT NULL,
	`before_payload_json` text NOT NULL,
	`proposed_payload_json` text NOT NULL,
	`rationale` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_proposed_diffs_project_status` ON `proposed_diffs` (`project_id`,`status`);--> statement-breakpoint
CREATE TABLE `provider_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`name` text NOT NULL,
	`modality` text NOT NULL,
	`base_url` text,
	`encrypted_api_key` text,
	`is_local_service` integer DEFAULT false NOT NULL,
	`default_model` text,
	`enabled` integer DEFAULT true NOT NULL,
	`concurrency_limit` integer DEFAULT 2 NOT NULL,
	`relay_profile_json` text,
	`pricing_settings_json` text,
	`budget_json` text,
	`extra_config_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_provider_configs_modality_enabled` ON `provider_configs` (`modality`,`enabled`);--> statement-breakpoint
CREATE TABLE `system_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `usage_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text,
	`provider_config_id` text NOT NULL,
	`modality` text NOT NULL,
	`model_id` text NOT NULL,
	`unit_type` text NOT NULL,
	`unit_count` real NOT NULL,
	`cost_usd` real NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_usage_ledger_provider_created` ON `usage_ledger` (`provider_config_id`,`created_at`);