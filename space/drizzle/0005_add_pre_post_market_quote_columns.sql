ALTER TABLE `quotes` ADD COLUMN `pre_last_done` real;
--> statement-breakpoint
ALTER TABLE `quotes` ADD COLUMN `pre_ts` integer;
--> statement-breakpoint
ALTER TABLE `quotes` ADD COLUMN `post_last_done` real;
--> statement-breakpoint
ALTER TABLE `quotes` ADD COLUMN `post_ts` integer;
