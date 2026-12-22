CREATE TABLE "chat_settings" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"reply_to_mentions" boolean DEFAULT true NOT NULL,
	"random_reply_pct" integer DEFAULT 5 NOT NULL,
	"cooldown_seconds" integer DEFAULT 60 NOT NULL,
	"user_cooldown_seconds" integer DEFAULT 20 NOT NULL,
	"ignored_users" jsonb DEFAULT '["nightbot","streamelements","streamlabs","moobot","fossabot","wizebot","soundalerts","sery_bot"]'::jsonb NOT NULL,
	"paused_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "external_id" varchar(64);--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "delivery_error" varchar(200);--> statement-breakpoint
ALTER TABLE "chat_settings" ADD CONSTRAINT "chat_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_tenant_external_idx" ON "chat_messages" USING btree ("tenant_id","external_id");--> statement-breakpoint
INSERT INTO "chat_settings" ("tenant_id") SELECT "id" FROM "tenants" ON CONFLICT DO NOTHING;
