CREATE TABLE `__tmp_checklist_session_map` (
	`checklist_id` text PRIMARY KEY NOT NULL,
	`director_session_id` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `__tmp_checklist_session_map` (`checklist_id`, `director_session_id`) SELECT `id`, `director_session_id` FROM `production_checklists` WHERE `director_session_id` IS NOT NULL;--> statement-breakpoint
UPDATE `production_checklists` SET `director_session_id` = NULL WHERE `director_session_id` IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_director_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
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
INSERT INTO `__new_director_sessions`("id", "project_id", "title", "status", "unlocked_toolsets_json", "active_skill_ids_json", "last_perceived_state_json", "pending_approval_json", "active_batch_id", "checkpoint_summary", "transcript_json", "created_at", "updated_at") SELECT "id", "project_id", "title", "status", "unlocked_toolsets_json", "active_skill_ids_json", "last_perceived_state_json", "pending_approval_json", "active_batch_id", "checkpoint_summary", "transcript_json", "created_at", "updated_at" FROM `director_sessions`;--> statement-breakpoint
DROP TABLE `director_sessions`;--> statement-breakpoint
ALTER TABLE `__new_director_sessions` RENAME TO `director_sessions`;--> statement-breakpoint
CREATE INDEX `idx_director_sessions_project` ON `director_sessions` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_director_sessions_batch` ON `director_sessions` (`active_batch_id`);--> statement-breakpoint
CREATE INDEX `idx_director_sessions_updated` ON `director_sessions` (`updated_at`);--> statement-breakpoint
UPDATE `production_checklists` SET `director_session_id` = (SELECT `m`.`director_session_id` FROM `__tmp_checklist_session_map` AS `m` WHERE `m`.`checklist_id` = `production_checklists`.`id`) WHERE `id` IN (SELECT `checklist_id` FROM `__tmp_checklist_session_map`);--> statement-breakpoint
DROP TABLE `__tmp_checklist_session_map`;
