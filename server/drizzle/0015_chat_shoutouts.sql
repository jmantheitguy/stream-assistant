ALTER TABLE "chat_settings" ALTER COLUMN "access" SET DEFAULT '{"groups":[{"id":"stream","name":"Stream control","rule":{"level":"moderator","roles":[]}}],"commands":{"replies":{"group":null,"rule":{"level":"everyone","roles":[]}},"title":{"group":"stream","rule":{"level":"moderator","roles":[]}},"category":{"group":"stream","rule":{"level":"moderator","roles":[]}},"clip":{"group":"stream","rule":{"level":"moderator","roles":[]}},"shoutout":{"group":"stream","rule":{"level":"moderator","roles":[]}}}}'::jsonb;--> statement-breakpoint
ALTER TABLE "chat_settings" ADD COLUMN "shoutouts_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_settings" ADD COLUMN "auto_shoutout_raids" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing channels get the new command: in the "Stream control" group when they still have it, otherwise moderators.
UPDATE "chat_settings" SET "access" = jsonb_set("access", '{commands,shoutout}',
  CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements("access"->'groups') g WHERE g->>'id' = 'stream')
    THEN '{"group":"stream","rule":{"level":"moderator","roles":[]}}'::jsonb
    ELSE '{"group":null,"rule":{"level":"moderator","roles":[]}}'::jsonb END)
WHERE NOT ("access"->'commands' ? 'shoutout');
