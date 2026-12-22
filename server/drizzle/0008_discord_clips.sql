CREATE TABLE "discord_connections" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"guild_id" varchar(32) NOT NULL,
	"guild_name" varchar(100) NOT NULL,
	"channel_id" varchar(32),
	"channel_name" varchar(100),
	"connected_by" text,
	"last_posted_at" timestamp with time zone,
	"last_error" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_states" ALTER COLUMN "kind" SET DATA TYPE varchar(16) USING "kind"::text;--> statement-breakpoint
ALTER TABLE "discord_connections" ADD CONSTRAINT "discord_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_connections" ADD CONSTRAINT "discord_connections_connected_by_user_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;