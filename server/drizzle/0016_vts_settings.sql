CREATE TABLE "vts_settings" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"on_ai" boolean DEFAULT false NOT NULL,
	"on_voice" boolean DEFAULT false NOT NULL,
	"on_random" boolean DEFAULT false NOT NULL,
	"on_chat" boolean DEFAULT false NOT NULL,
	"hotkeys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"random_pct" integer DEFAULT 10 NOT NULL,
	"cooldown_seconds" integer DEFAULT 60 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_settings" ALTER COLUMN "access" SET DEFAULT '{"groups":[{"id":"stream","name":"Stream control","rule":{"level":"moderator","roles":[]}}],"commands":{"replies":{"group":null,"rule":{"level":"everyone","roles":[]}},"title":{"group":"stream","rule":{"level":"moderator","roles":[]}},"category":{"group":"stream","rule":{"level":"moderator","roles":[]}},"clip":{"group":"stream","rule":{"level":"moderator","roles":[]}},"shoutout":{"group":"stream","rule":{"level":"moderator","roles":[]}},"vts":{"group":"stream","rule":{"level":"moderator","roles":[]}}}}'::jsonb;--> statement-breakpoint
ALTER TABLE "vts_settings" ADD CONSTRAINT "vts_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Existing channels get the new command: in the "Stream control" group when they still have it, otherwise moderators.
UPDATE "chat_settings" SET "access" = jsonb_set("access", '{commands,vts}',
  CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements("access"->'groups') g WHERE g->>'id' = 'stream')
    THEN '{"group":"stream","rule":{"level":"moderator","roles":[]}}'::jsonb
    ELSE '{"group":null,"rule":{"level":"moderator","roles":[]}}'::jsonb END)
WHERE NOT ("access"->'commands' ? 'vts');
