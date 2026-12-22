CREATE TABLE "team_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" varchar(40) NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"twitch_logins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_roles_tenant_id_name_unique" UNIQUE("tenant_id","name")
);
--> statement-breakpoint
ALTER TABLE "chat_settings" ADD COLUMN "access" jsonb DEFAULT '{"groups":[{"id":"stream","name":"Stream control","rule":{"level":"moderator","roles":[]}}],"commands":{"replies":{"group":null,"rule":{"level":"everyone","roles":[]}},"title":{"group":"stream","rule":{"level":"moderator","roles":[]}},"category":{"group":"stream","rule":{"level":"moderator","roles":[]}},"clip":{"group":"stream","rule":{"level":"moderator","roles":[]}}}}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "permissions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "team_role_id" uuid;--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "permissions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "team_role_id" uuid;--> statement-breakpoint
ALTER TABLE "team_roles" ADD CONSTRAINT "team_roles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_team_role_id_team_roles_id_fk" FOREIGN KEY ("team_role_id") REFERENCES "public"."team_roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_team_role_id_team_roles_id_fk" FOREIGN KEY ("team_role_id") REFERENCES "public"."team_roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "memberships" SET "permissions" = '["personality","ai_budget","playground","live_chat","activity"]'::jsonb WHERE "role" = 'manager';--> statement-breakpoint
UPDATE "invites" SET "permissions" = '["personality","ai_budget","playground","live_chat","activity"]'::jsonb WHERE "role" = 'manager';--> statement-breakpoint
UPDATE "chat_settings" SET "access" = jsonb_build_object(
  'groups', jsonb_build_array(jsonb_build_object('id', 'stream', 'name', 'Stream control', 'rule', jsonb_build_object('level', CASE WHEN "mods_can_edit_stream" THEN 'moderator' ELSE 'broadcaster' END, 'roles', '[]'::jsonb))),
  'commands', ("access" -> 'commands'));--> statement-breakpoint
ALTER TABLE "chat_settings" DROP COLUMN "mods_can_edit_stream";