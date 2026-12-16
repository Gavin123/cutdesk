ALTER TABLE `director_sessions` ADD `pi_session_file` text;--> statement-breakpoint
ALTER TABLE `director_sessions` ADD `turn_count` integer DEFAULT 0 NOT NULL;