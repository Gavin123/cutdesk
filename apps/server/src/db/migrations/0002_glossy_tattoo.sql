CREATE TABLE `canvas_edges` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text,
	`source_node_id` text NOT NULL,
	`target_node_id` text NOT NULL,
	`edge_label` text DEFAULT '' NOT NULL,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_node_id`) REFERENCES `canvas_nodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_node_id`) REFERENCES `canvas_nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_canvas_edges_project_ep` ON `canvas_edges` (`project_id`,`episode_id`);--> statement-breakpoint
CREATE TABLE `canvas_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text,
	`node_kind` text DEFAULT 'entity_projection' NOT NULL,
	`ref_entity_type` text,
	`ref_entity_id` text,
	`x` real DEFAULT 0 NOT NULL,
	`y` real DEFAULT 0 NOT NULL,
	`width` real DEFAULT 280 NOT NULL,
	`collapsed` integer DEFAULT false NOT NULL,
	`freeform_payload_json` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_canvas_nodes_project_ep` ON `canvas_nodes` (`project_id`,`episode_id`);--> statement-breakpoint
CREATE INDEX `idx_canvas_nodes_ref` ON `canvas_nodes` (`project_id`,`ref_entity_type`,`ref_entity_id`);--> statement-breakpoint
CREATE TABLE `director_memories` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`category` text DEFAULT 'world_rule' NOT NULL,
	`content` text NOT NULL,
	`source` text DEFAULT 'user' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_director_memories_project` ON `director_memories` (`project_id`,`enabled`);--> statement-breakpoint
CREATE TABLE `director_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`status` text DEFAULT 'idle' NOT NULL,
	`unlocked_toolsets_json` text DEFAULT '[]' NOT NULL,
	`active_skill_ids_json` text DEFAULT '[]' NOT NULL,
	`last_perceived_state_json` text,
	`pending_approval_json` text,
	`active_batch_id` text,
	`checkpoint_summary` text,
	`transcript_json` text DEFAULT '{"schemaVersion":1,"turns":[]}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_director_sessions_project` ON `director_sessions` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_director_sessions_batch` ON `director_sessions` (`active_batch_id`);--> statement-breakpoint
CREATE TABLE `mcp_servers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`transport` text DEFAULT 'stdio' NOT NULL,
	`config_json` text DEFAULT '{}' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`last_probe_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_mcp_servers_enabled` ON `mcp_servers` (`enabled`);--> statement-breakpoint
CREATE TABLE `production_checklists` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text,
	`director_session_id` text,
	`items_json` text DEFAULT '[]' NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`director_session_id`) REFERENCES `director_sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_production_checklists_project` ON `production_checklists` (`project_id`,`episode_id`);