CREATE TABLE `watch_item_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol` text NOT NULL,
	`group_name` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `watch_item_groups_symbol_group` ON `watch_item_groups` (`symbol`,`group_name`);
