import { PermissionFlagsBits } from "discord.js";
import { envStr } from "../config/env";
import { log } from "../util/logger";

// The one Discord server this bot serves. Every admin and staff check is a
// check IN THIS SERVER: a Discord permission bit means nothing in a server the
// bot was invited to by somebody else, so an Administrator anywhere else is
// nobody here. The bot also leaves every other server it finds itself in.
//
// The Postiz server is the default; DISCORD_GUILD_ID overrides it. A value
// that is not a Discord id stops the start rather than locking the bot to
// nothing (or to the wrong server) silently.

export const DEFAULT_HOME_GUILD_ID = "1243410146097500202";
export const HOME_GUILD_VAR = "DISCORD_GUILD_ID";

const SNOWFLAKE = /^\d{17,20}$/;

const guildLog = log.child("discord:guild");

export function homeGuildId(): string {
  const raw = envStr(HOME_GUILD_VAR);
  if (raw == null) return DEFAULT_HOME_GUILD_ID;
  if (!SNOWFLAKE.test(raw)) throw new Error(`${HOME_GUILD_VAR} is not a Discord server id`);
  return raw;
}

export function isHomeGuild(guildId: string | null | undefined): boolean {
  return !!guildId && guildId === homeGuildId();
}

// What every gate reads off an interaction. memberPermissions is null in DMs.
export interface GuildGateInteraction {
  guildId: string | null;
  memberPermissions: { has(permission: bigint): boolean } | null;
}

// A Discord Administrator of the home server, in the home server.
export function isHomeAdmin(interaction: GuildGateInteraction): boolean {
  return isHomeGuild(interaction.guildId) && !!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
}

// A member object counts only when it belongs to the home server.
export function isHomeMember(member: { guild: { id: string } } | null | undefined): boolean {
  return !!member && isHomeGuild(member.guild.id);
}

export interface LeavableGuild {
  id: string;
  name: string;
  ownerId: string;
  leave(): Promise<unknown>;
}

// Leaves a server that is not the home server. Returns whether it left.
// Leaves nothing while the bot cannot see its home server: a wrong (but
// well-formed) id must not make it walk out of the real one.
export async function leaveIfForeign(
  guild: LeavableGuild,
  event: "ready" | "guildCreate",
  homePresent: boolean
): Promise<boolean> {
  if (isHomeGuild(guild.id)) return false;
  if (!homePresent) {
    guildLog.error("not leaving a server: the home server is not among the bot's servers", undefined, {
      "discord.event": event,
      "discord.guild_id": guild.id,
      "discord.guild_name": guild.name,
      "discord.home_guild_id": homeGuildId(),
    });
    return false;
  }
  guildLog.warn("leaving a server that is not the home server", {
    "discord.event": event,
    "discord.guild_id": guild.id,
    "discord.guild_name": guild.name,
    "discord.guild_owner_id": guild.ownerId,
  });
  try {
    await guild.leave();
    return true;
  } catch (e) {
    guildLog.error("could not leave a server that is not the home server", e, { "discord.guild_id": guild.id });
    return false;
  }
}
