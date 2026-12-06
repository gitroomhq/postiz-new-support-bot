import { createHash, randomBytes } from "node:crypto";
import { DashboardSession as DbRow, PrismaClient } from "../../generated/prisma/client";

// DB-backed sessions for the dashboard (dashboard_sessions): survive
// deploy restarts, 7d sliding idle / 30d absolute (user-chosen), row id =
// SHA-256 hex of the cookie token so a DB dump yields nothing usable. An
// in-memory read-through cache keeps the hot path off the DB; lastSeenAt is
// written behind (≥60s between writes).

export const IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const MAX_SESSIONS_PER_ADMIN = 10;
const MAX_SESSIONS_GLOBAL = 50;

export type StandingAuthMethod = "authentik";

export interface StandingSession {
  idHash: string;
  // The sign-in subject at the identity provider (the column is called
  // discordUserId).
  subject: string;
  name: string;
  email: string;
  // The dashboard areas the person's groups open, comma separated.
  areas: string;
  // "admin" | "operator", from the person's groups at the last check.
  role: string;
  // Encrypted; empty on a session of the former sign-in, which is refused.
  refreshToken: string;
  epoch: number;
  uaFirst: string | null;
  ipFirst: string | null;
  ipLast: string | null;
  // The person's last sign-in time at the provider (a confirmation moves it).
  authAt: Date | null;
  lastVerifiedAt: Date;
  createdAt: Date;
  lastSeenAt: Date;
  absoluteExpiresAt: Date;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class DashboardDbSessions {
  private cache = new Map<string, { row: DbRow; cachedAt: number; lastWriteAt: number }>();

  constructor(private prisma: PrismaClient) {}

  // Creates a session and returns the raw cookie token (exists only in the
  // Set-Cookie header from here on).
  async create(input: {
    subject: string;
    name: string;
    email: string;
    areas: string;
    role: string;
    refreshToken: string | null;
    authAt: Date;
    epoch: number;
    ua?: string | null;
    ip?: string | null;
  }): Promise<string> {
    await this.enforceCaps(input.subject);
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    await this.prisma.dashboardSession.create({
      data: {
        id: hashSessionToken(token),
        discordUserId: input.subject,
        adminName: input.name.slice(0, 200),
        email: input.email.slice(0, 200),
        areas: input.areas.slice(0, 80),
        role: input.role,
        refreshToken: input.refreshToken ?? "",
        epoch: input.epoch,
        state: "active",
        authMethod: "authentik",
        stepUpAt: input.authAt,
        lastVerifiedAt: now,
        uaFirst: input.ua?.slice(0, 300) ?? null,
        ipFirst: input.ip?.slice(0, 60) ?? null,
        ipLast: input.ip?.slice(0, 60) ?? null,
        absoluteExpiresAt: new Date(now.getTime() + ABSOLUTE_TTL_MS),
      },
    });
    return token;
  }

  // null = missing/expired/revoked/epoch-mismatch (row is deleted on the way
  // out so revocation is immediate and storage stays bounded).
  async get(token: string, currentEpoch: number, meta?: { ip?: string | null }): Promise<StandingSession | null> {
    if (!token) return null;
    const idHash = hashSessionToken(token);
    const now = Date.now();

    const cached = this.cache.get(idHash);
    let row: DbRow | null;
    if (cached && now - cached.cachedAt < 5_000) {
      row = cached.row;
    } else {
      row = await this.prisma.dashboardSession.findUnique({ where: { id: idHash } });
      if (row) this.cache.set(idHash, { row, cachedAt: now, lastWriteAt: cached?.lastWriteAt ?? 0 });
    }
    if (!row || row.revokedAt) {
      this.cache.delete(idHash);
      return null;
    }
    if (row.epoch !== currentEpoch || now - row.lastSeenAt.getTime() > IDLE_TTL_MS || now > row.absoluteExpiresAt.getTime()) {
      await this.delete(idHash);
      return null;
    }

    // Sliding idle: write-behind, ≥60s apart.
    const entry = this.cache.get(idHash);
    row.lastSeenAt = new Date(now);
    if (meta?.ip) row.ipLast = meta.ip.slice(0, 60);
    if (!entry || now - entry.lastWriteAt >= LAST_SEEN_WRITE_INTERVAL_MS) {
      this.cache.set(idHash, { row, cachedAt: now, lastWriteAt: now });
      await this.prisma.dashboardSession
        .update({ where: { id: idHash }, data: { lastSeenAt: row.lastSeenAt, ipLast: row.ipLast } })
        .catch(() => this.cache.delete(idHash));
    } else {
      entry.row = row;
      entry.cachedAt = now;
    }
    return toStanding(idHash, row);
  }

  // Security page: every live session for one admin, newest first.
  async listForUser(discordUserId: string, currentEpoch: number): Promise<StandingSession[]> {
    const rows = await this.prisma.dashboardSession.findMany({
      where: { discordUserId, revokedAt: null, epoch: currentEpoch },
      orderBy: { createdAt: "desc" },
    });
    const now = Date.now();
    return rows
      .filter((r) => now - r.lastSeenAt.getTime() <= IDLE_TTL_MS && now <= r.absoluteExpiresAt.getTime())
      .map((r) => toStanding(r.id, r));
  }

  async revokeByIdHash(discordUserId: string, idHash: string): Promise<boolean> {
    const res = await this.prisma.dashboardSession.updateMany({
      // Owner-scoped — the Security page can only revoke the caller's own sessions.
      where: { id: idHash, discordUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    this.cache.delete(idHash);
    return res.count > 0;
  }

  async delete(idHash: string): Promise<void> {
    this.cache.delete(idHash);
    await this.prisma.dashboardSession.deleteMany({ where: { id: idHash } });
  }

  // A confirmation at the provider (a fresh sign-in): the sensitive actions
  // look at this for a short window.
  async markConfirmed(idHash: string, authAt: Date): Promise<void> {
    this.cache.delete(idHash);
    await this.prisma.dashboardSession.updateMany({ where: { id: idHash }, data: { stepUpAt: authAt } });
  }

  // The provider confirmed the person again; it may hand out a new refresh
  // token and a changed role.
  async markVerified(idHash: string, update: { name: string; email: string; areas: string; role: string; refreshToken: string | null }): Promise<void> {
    this.cache.delete(idHash);
    await this.prisma.dashboardSession.updateMany({
      where: { id: idHash },
      data: {
        lastVerifiedAt: new Date(),
        adminName: update.name.slice(0, 200),
        email: update.email.slice(0, 200),
        areas: update.areas.slice(0, 80),
        role: update.role,
        ...(update.refreshToken ? { refreshToken: update.refreshToken } : {}),
      },
    });
  }

  async deleteForUser(subject: string): Promise<number> {
    for (const [id, entry] of this.cache) if (entry.row.discordUserId === subject) this.cache.delete(id);
    const res = await this.prisma.dashboardSession.deleteMany({ where: { discordUserId: subject } });
    return res.count;
  }

  // Bounded storage: evict dead rows, cap per-admin and global live sessions
  // (oldest first — the new login wins over a forgotten one).
  private async enforceCaps(discordUserId: string): Promise<void> {
    const cutoff = new Date(Date.now() - ABSOLUTE_TTL_MS);
    await this.prisma.dashboardSession.deleteMany({
      where: { OR: [{ absoluteExpiresAt: { lt: new Date() } }, { createdAt: { lt: cutoff } }, { revokedAt: { not: null } }] },
    });
    const mine = await this.prisma.dashboardSession.findMany({
      where: { discordUserId },
      orderBy: { createdAt: "asc" },
    });
    if (mine.length >= MAX_SESSIONS_PER_ADMIN) {
      const drop = mine.slice(0, mine.length - MAX_SESSIONS_PER_ADMIN + 1);
      await this.prisma.dashboardSession.deleteMany({ where: { id: { in: drop.map((r) => r.id) } } });
      for (const r of drop) this.cache.delete(r.id);
    }
    const total = await this.prisma.dashboardSession.count();
    if (total >= MAX_SESSIONS_GLOBAL) {
      const oldest = await this.prisma.dashboardSession.findMany({
        orderBy: { createdAt: "asc" },
        take: total - MAX_SESSIONS_GLOBAL + 1,
      });
      await this.prisma.dashboardSession.deleteMany({ where: { id: { in: oldest.map((r) => r.id) } } });
      for (const r of oldest) this.cache.delete(r.id);
    }
  }
}

function toStanding(idHash: string, row: DbRow): StandingSession {
  return {
    idHash,
    subject: row.discordUserId,
    name: row.adminName,
    email: row.email,
    areas: row.areas,
    role: row.role,
    refreshToken: row.refreshToken,
    epoch: row.epoch,
    uaFirst: row.uaFirst,
    ipFirst: row.ipFirst,
    ipLast: row.ipLast,
    authAt: row.stepUpAt,
    lastVerifiedAt: row.lastVerifiedAt,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
  };
}
