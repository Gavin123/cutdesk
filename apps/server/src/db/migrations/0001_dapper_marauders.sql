CREATE TABLE `asset_relations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source_asset_id` text NOT NULL,
	`target_asset_id` text NOT NULL,
	`relation_label` text NOT NULL,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_asset_relations_project` ON `asset_relations` (`project_id`);--> statement-breakpoint
CREATE TABLE `asset_wardrobes` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`name` text NOT NULL,
	`wardrobe_media_id` text,
	`prompt_text` text DEFAULT '' NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`wardrobe_media_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_asset_wardrobes_asset` ON `asset_wardrobes` (`asset_id`);--> statement-breakpoint
CREATE TABLE `assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`asset_type` text NOT NULL,
	`name` text NOT NULL,
	`semantic_tag` text NOT NULL,
	`portrait_gen_prompt` text DEFAULT '' NOT NULL,
	`continuity_brief` text DEFAULT '' NOT NULL,
	`identity_portrait_media_id` text,
	`turnaround_sheet_media_id` text,
	`portrait_epoch` integer DEFAULT 0 NOT NULL,
	`voice_binding_json` text,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`identity_portrait_media_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`turnaround_sheet_media_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_assets_project_semantic_tag` ON `assets` (`project_id`,`semantic_tag`);--> statement-breakpoint
CREATE INDEX `idx_assets_project_type` ON `assets` (`project_id`,`asset_type`);--> statement-breakpoint
CREATE TABLE `episodes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_no` integer NOT NULL,
	`title` text NOT NULL,
	`raw_script` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_episodes_project_no` ON `episodes` (`project_id`,`episode_no`);--> statement-breakpoint
CREATE TABLE `scenes` (
	`id` text PRIMARY KEY NOT NULL,
	`episode_id` text NOT NULL,
	`scene_no` integer NOT NULL,
	`title` text NOT NULL,
	`scene_asset_id` text,
	`time_of_day` text DEFAULT 'day' NOT NULL,
	`lighting_mood` text DEFAULT '' NOT NULL,
	`default_wardrobe_map_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scene_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_scenes_episode_no` ON `scenes` (`episode_id`,`scene_no`);--> statement-breakpoint
CREATE TABLE `shot_asset_refs` (
	`id` text PRIMARY KEY NOT NULL,
	`shot_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`wardrobe_id` text,
	`slot_role` text NOT NULL,
	FOREIGN KEY (`shot_id`) REFERENCES `shots`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`wardrobe_id`) REFERENCES `asset_wardrobes`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_shot_asset_refs_slot` ON `shot_asset_refs` (`shot_id`,`asset_id`,`slot_role`);--> statement-breakpoint
CREATE TABLE `shots` (
	`id` text PRIMARY KEY NOT NULL,
	`episode_id` text NOT NULL,
	`scene_id` text,
	`shot_no` integer NOT NULL,
	`duration_sec` real DEFAULT 5 NOT NULL,
	`shot_size` text DEFAULT '中景' NOT NULL,
	`camera_move` text DEFAULT '固定镜头' NOT NULL,
	`spatial_blocking` text DEFAULT '' NOT NULL,
	`visual_prompt` text DEFAULT '' NOT NULL,
	`dialogue_lines_json` text DEFAULT '[]' NOT NULL,
	`continuity_mode` text DEFAULT 'independent' NOT NULL,
	`continuity_status` text DEFAULT 'ok' NOT NULL,
	`tail_frame_from_shot_id` text,
	`active_image_take_id` text,
	`active_video_take_id` text,
	`active_audio_take_id` text,
	`image_epoch` integer DEFAULT 0 NOT NULL,
	`video_epoch` integer DEFAULT 0 NOT NULL,
	`audio_epoch` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scene_id`) REFERENCES `scenes`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_shots_episode_no` ON `shots` (`episode_id`,`shot_no`);--> statement-breakpoint
CREATE TABLE `takes` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_type` text NOT NULL,
	`owner_id` text NOT NULL,
	`modality` text NOT NULL,
	`version_no` integer NOT NULL,
	`media_file_id` text NOT NULL,
	`provider_config_id` text,
	`model_id` text,
	`compiled_prompt_snapshot` text DEFAULT '' NOT NULL,
	`job_id` text,
	`is_starred` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_takes_owner_modality` ON `takes` (`owner_type`,`owner_id`,`modality`);