import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PermissionFlagsBits } from "discord.js";
import { DEFAULT_HOME_GUILD_ID, HOME_GUILD_VAR, homeGuildId, isHomeAdmin, leaveIfForeign } from "../homeGuild";
import { DiscordBot } from "../DiscordBot";
import { BillingAdmin } from "../BillingAdmin";
import { IntercomAdmin } from "../IntercomAdmin";

// The bot serves one Discord server. An Administrator of any other server the
// bot sits in (one an attacker made and invited it to) is nobody here: these
// assert what is refused, and that the home server still works.

const HOME = DEFAULT_HOME_GUILD_ID;
const OTHER = "999999999999999999";

type Where = "home" | "other" | "dm";

function interaction(where: Where, opts: { admin?: boolean; kind?: "command" | "button" } = {}) {
  const admin = opts.admin ?? true;
  const kind = opts.kind ?? "command";
  const guildId = where === "home" ? HOME : where === "other" ? OTHER : null;
  const replies: unknown[] = [];
  return {
    replies,
    guildId,
    memberPermissions: guildId ? { has: (p: bigint) => admin && p === PermissionFlagsBits.Administrator } : null,
    user: { id: "42", username: "mallory", globalName: "Mallory" },
    type: kind === "command" ? 2 : 3,
    commandName: kind === "command" ? "config" : undefined,
    customId: kind === "button" ? "billadmin_refund" : undefined,
    isChatInputCommand: () => kind === "command",
    isCommand: () => kind === "command",
    isAutocomplete: () => false,
    isButton: () => kind === "button",
    isMessageComponent: () => kind === "button",
    isModalSubmit: () => false,
    isRepliable: () => true,
    reply: async (o: unknown) => void replies.push(o),
    deferReply: async () => undefined,
    editReply: async (o: unknown) => void replies.push(o),
  };
}

function silentLog() {
  const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  return {
    warns,
    info() {},
    warn(msg: string, fields?: Record<string, unknown>) {
      warns.push({ msg, fields });
    },
    error() {},
  };
}

// A DiscordBot with nothing behind it: only the paths under test are reached.
function bareBot() {
  const bot = Object.create(DiscordBot.prototype) as Record<string, unknown>;
  const log = silentLog();
  const handled: string[] = [];
  bot.discordLog = log;
  bot.interactionSpanCtx = () => ({ op: "test", name: "test" });
  bot.handleCommand = async () => void handled.push("command");
  bot.handleButton = async () => void handled.push("button");
  return { bot, log, handled };
}

test("home guild: the Postiz server is the default, DISCORD_GUILD_ID overrides it, a malformed one stops the start", () => {
  const before = process.env[HOME_GUILD_VAR];
  try {
    delete process.env[HOME_GUILD_VAR];
    assert.equal(homeGuildId(), HOME);
    process.env[HOME_GUILD_VAR] = "123456789012345678";
    assert.equal(homeGuildId(), "123456789012345678");
    process.env[HOME_GUILD_VAR] = "not-a-server";
    assert.throws(() => homeGuildId(), /DISCORD_GUILD_ID/);
  } finally {
    if (before == null) delete process.env[HOME_GUILD_VAR];
    else process.env[HOME_GUILD_VAR] = before;
  }
});

test("isHomeAdmin: only an Administrator in the home server", () => {
  assert.equal(isHomeAdmin(interaction("home")), true);
  assert.equal(isHomeAdmin(interaction("home", { admin: false })), false);
  assert.equal(isHomeAdmin(interaction("other")), false, "another server's Administrator");
  assert.equal(isHomeAdmin(interaction("dm")), false, "a DM");
});

test("an interaction from another server is refused before any handler runs, and logged", async () => {
  const { bot, log, handled } = bareBot();
  for (const kind of ["command", "button"] as const) {
    const i = interaction("other", { kind });
    await (bot.handleInteraction as (i: unknown) => Promise<void>).call(bot, i);
    assert.equal(i.replies.length, 1);
    assert.match(JSON.stringify(i.replies[0]), /only works in the Postiz server/);
  }
  assert.deepEqual(handled, []);
  assert.equal(log.warns.length, 2);
  assert.equal(log.warns[0].msg, "interaction from another server refused");
  assert.equal(log.warns[0].fields?.["discord.guild_id"], OTHER);
  assert.equal(log.warns[0].fields?.["discord.user_id"], "42");
  assert.equal(log.warns[0].fields?.["discord.command"], "config");
  assert.equal(log.warns[1].fields?.["discord.custom_id"], "billadmin_refund");
});

test("the home server's interactions and DMs reach the handlers", async () => {
  const { bot, log, handled } = bareBot();
  await (bot.handleInteraction as (i: unknown) => Promise<void>).call(bot, interaction("home"));
  await (bot.handleInteraction as (i: unknown) => Promise<void>).call(bot, interaction("dm", { kind: "button" }));
  assert.deepEqual(handled, ["command", "button"]);
  assert.equal(log.warns.length, 0);
});

test("/config's admin check: another server's Administrator and a DM are refused, the home one passes", () => {
  const { bot } = bareBot();
  const isAdmin = (i: unknown) => (bot.isAdmin as (i: unknown) => boolean).call(bot, i);
  assert.equal(isAdmin(interaction("home")), true);
  assert.equal(isAdmin(interaction("other")), false);
  assert.equal(isAdmin(interaction("dm")), false);
});

test("staff check: an Administrator member of another server is not staff", () => {
  const { bot } = bareBot();
  const isStaff = (m: unknown) => (bot.isStaffMember as (m: unknown) => boolean).call(bot, m);
  const member = (guildId: string) => ({ guild: { id: guildId }, permissions: { has: () => true } });
  assert.equal(isStaff(member(HOME)), true);
  assert.equal(isStaff(member(OTHER)), false);
});

test("/billing: another server's Administrator and a DM are refused, the home Administrator gets the panel", async () => {
  const billing = Object.create(BillingAdmin.prototype) as Record<string, unknown>;
  billing.buildRootPanel = () => ({ content: "root" });
  const handle = (i: unknown) => (billing.handleCommand as (i: unknown) => Promise<void>).call(billing, i);
  for (const where of ["other", "dm"] as const) {
    const i = interaction(where);
    await handle(i);
    assert.match(JSON.stringify(i.replies), /Administrator permission required/);
    assert.doesNotMatch(JSON.stringify(i.replies), /root/);
  }
  const home = interaction("home");
  await handle(home);
  assert.match(JSON.stringify(home.replies), /root/);
});

test("/intercom: another server's Administrator is refused, the home Administrator gets the panel", async () => {
  const admin = Object.create(IntercomAdmin.prototype) as Record<string, unknown>;
  admin.buildRootPanel = async () => ({ content: "root" });
  const handle = (i: unknown) => (admin.handleCommand as (i: unknown) => Promise<void>).call(admin, i);
  const other = interaction("other");
  await handle(other);
  assert.match(JSON.stringify(other.replies), /Administrator permission required/);
  const home = interaction("home");
  await handle(home);
  assert.match(JSON.stringify(home.replies), /root/);
});

function fakeGuild(id: string) {
  const left: string[] = [];
  return { left, guild: { id, name: `server ${id}`, ownerId: "7", leave: async () => void left.push(id) } };
}

test("leaveIfForeign: leaves another server, stays in the home one", async () => {
  const other = fakeGuild(OTHER);
  const home = fakeGuild(HOME);
  assert.equal(await leaveIfForeign(other.guild, "guildCreate", true), true);
  assert.equal(await leaveIfForeign(home.guild, "guildCreate", true), false);
  assert.deepEqual(other.left, [OTHER]);
  assert.deepEqual(home.left, []);
});

test("the bot leaves another server on guildCreate and on ready", async () => {
  const { bot } = bareBot();
  const home = fakeGuild(HOME);
  const other = fakeGuild(OTHER);
  const joined = fakeGuild("888888888888888888");
  const client = Object.assign(new EventEmitter(), {
    user: { tag: "bot#0001" },
    guilds: { cache: new Map([[HOME, home.guild], [OTHER, other.guild]]) },
  });
  bot.client = client;
  (bot.setupEventHandlers as () => void).call(bot);

  client.emit("ready");
  client.emit("guildCreate", joined.guild);
  client.emit("guildCreate", home.guild);
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(other.left, [OTHER]);
  assert.deepEqual(joined.left, ["888888888888888888"]);
  assert.deepEqual(home.left, []);
});

test("leaveIfForeign: leaves nothing while the home server is not among the bot's servers", async () => {
  const other = fakeGuild(OTHER);
  assert.equal(await leaveIfForeign(other.guild, "ready", false), false);
  assert.deepEqual(other.left, []);
});

test("a wrong but well-formed DISCORD_GUILD_ID never makes the bot leave the server it is in", async () => {
  const before = process.env[HOME_GUILD_VAR];
  process.env[HOME_GUILD_VAR] = "123456789012345678"; // a channel or role id typed by mistake
  try {
    const { bot } = bareBot();
    const postiz = fakeGuild(HOME);
    const client = Object.assign(new EventEmitter(), {
      user: { tag: "bot#0001" },
      guilds: { cache: new Map([[HOME, postiz.guild]]) },
    });
    bot.client = client;
    (bot.setupEventHandlers as () => void).call(bot);

    client.emit("ready");
    // Re-invited after a kick: still not left.
    client.emit("guildCreate", postiz.guild);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(postiz.left, []);
  } finally {
    if (before == null) delete process.env[HOME_GUILD_VAR];
    else process.env[HOME_GUILD_VAR] = before;
  }
});
