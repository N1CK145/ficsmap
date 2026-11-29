import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { IssueTrackerConfig } from './issueTracker.js';

export interface Config {
  publicUrl: string;
  port: number;
  discordClientId: string;
  discordClientSecret: string;
  ownerDiscordIds: Set<string>;
  /** SteamID64s that may sign in with Steam without an invite (server owners, like OWNER_DISCORD_IDS). */
  ownerSteamIds: Set<string>;
  /** Steam Web API key for names and avatars of Steam accounts; null shows the SteamID instead. */
  steamApiKey: string | null;
  sessionSecret: string;
  trustProxy: string | false;
  /**
   * Lower-case header that carries the client IP set by an edge proxy (e.g. `cf-connecting-ip` behind Cloudflare),
   * trusted only on requests whose direct peer matches `trustProxy`; `false` = off.
   */
  clientIpHeader: string | false;
  dbPath: string;
  datasetDir: string;
  datasetVersion: string;
  webDir: string;
  logLevel: string;
  cookieSecure: boolean;
  /** Forgejo/Gitea repository that gets an issue per POI picture report (ISSUE_TRACKER_URL and _TOKEN); null = off. */
  issueTracker: IssueTrackerConfig | null;
}

const schema = z.object({
  PUBLIC_URL: z.url(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DISCORD_CLIENT_ID: z.string().min(1),
  DISCORD_CLIENT_SECRET: z.string().min(1),
  OWNER_DISCORD_IDS: z.string().default(''),
  OWNER_STEAM_IDS: z.string().default(''),
  STEAM_API_KEY: z.string().optional(),
  SESSION_SECRET: z.string().min(32),
  TRUST_PROXY: z.string().optional(),
  CLIENT_IP_HEADER: z.string().optional(),
  DB_PATH: z.string().min(1).default('./data-local/app.db'),
  DATASET_DIR: z.string().min(1).default('./data'),
  DATASET_VERSION: z.string().min(1).default('latest'),
  WEB_DIR: z.string().min(1).default('./dist/web'),
  LOG_LEVEL: z.string().min(1).default('info'),
  COOKIE_SECURE: z.string().optional(),
  ISSUE_TRACKER_URL: z.union([z.literal(''), z.url()]).optional(),
  ISSUE_TRACKER_TOKEN: z.string().optional(),
  ISSUE_TRACKER_LABELS: z.string().optional(),
});

/** Folder names that look like game versions (`1.2.5.0`, `1.2.4.1`): dot-separated numbers. */
const GAME_VERSION = /^\d+(\.\d+)*$/;

/** Compares two game version folder names number by number (`1.2.10.0` > `1.2.9.1`; missing parts count as 0). */
export function compareGameVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The dataset folders in `dir`: subfolders that hold a `collectibles.min.json`. */
function datasetFolders(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter(e => e.isDirectory() && existsSync(join(dir, e.name, 'collectibles.min.json')))
        .map(e => e.name)
    : [];
}

/**
 * The dataset version to serve when `DATASET_VERSION` is unset or `latest`: the only folder in `dir`, or, with
 * several, the newest of those named like a game version. Fails when there is none, or several without a version
 * name to choose by.
 */
export function latestDatasetVersion(dir: string): string {
  const found = datasetFolders(dir);
  if (found.length === 1) return found[0]!;
  const versions = found.filter(f => GAME_VERSION.test(f)).sort(compareGameVersions);
  if (versions.length === 0) {
    throw new Error(
      found.length === 0
        ? `No dataset in ${dir}: it needs a folder with collectibles.min.json (set DATASET_DIR or build one)`
        : `DATASET_VERSION=latest cannot choose among ${found.join(', ')} in ${dir}: name the folders like the game version or set DATASET_VERSION`,
    );
  }
  return versions[versions.length - 1]!;
}

const idSet = (list: string): Set<string> => new Set(list.split(',').map(s => s.trim()).filter(Boolean));

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const e = schema.parse(env);
  return {
    publicUrl: e.PUBLIC_URL,
    port: e.PORT,
    discordClientId: e.DISCORD_CLIENT_ID,
    discordClientSecret: e.DISCORD_CLIENT_SECRET,
    ownerDiscordIds: idSet(e.OWNER_DISCORD_IDS),
    ownerSteamIds: idSet(e.OWNER_STEAM_IDS),
    steamApiKey: e.STEAM_API_KEY?.trim() || null,
    sessionSecret: e.SESSION_SECRET,
    trustProxy: e.TRUST_PROXY ? e.TRUST_PROXY : false,
    clientIpHeader: e.CLIENT_IP_HEADER?.trim() ? e.CLIENT_IP_HEADER.trim().toLowerCase() : false,
    dbPath: e.DB_PATH,
    datasetDir: e.DATASET_DIR,
    datasetVersion: e.DATASET_VERSION === 'latest' ? latestDatasetVersion(e.DATASET_DIR) : e.DATASET_VERSION,
    webDir: e.WEB_DIR,
    logLevel: e.LOG_LEVEL,
    cookieSecure: e.COOKIE_SECURE?.toLowerCase() !== 'false',
    issueTracker: e.ISSUE_TRACKER_URL && e.ISSUE_TRACKER_TOKEN?.trim()
      ? { url: e.ISSUE_TRACKER_URL.replace(/\/+$/, ''), token: e.ISSUE_TRACKER_TOKEN.trim(), labels: [...idSet(e.ISSUE_TRACKER_LABELS ?? '')] }
      : null,
  };
}

/** Valid but suspicious settings, logged as warnings at startup. */
export function configWarnings(c: Config): string[] {
  const out: string[] = [];
  if (c.ownerDiscordIds.size === 0 && c.ownerSteamIds.size === 0) {
    out.push('OWNER_DISCORD_IDS and OWNER_STEAM_IDS are empty: only existing accounts and invited users can log in');
  }
  if (c.clientIpHeader && !c.trustProxy) {
    out.push('CLIENT_IP_HEADER is set but TRUST_PROXY is empty: the header is ignored');
  }
  return out;
}

/** Settings that look like a mistake, from the raw environment (they do not reach the Config). */
export function envWarnings(env: NodeJS.ProcessEnv): string[] {
  const url = env.ISSUE_TRACKER_URL?.trim(), token = env.ISSUE_TRACKER_TOKEN?.trim();
  if (url && !token) return ['ISSUE_TRACKER_URL is set but ISSUE_TRACKER_TOKEN is empty: POI picture reports open no issues'];
  if (token && !url) return ['ISSUE_TRACKER_TOKEN is set but ISSUE_TRACKER_URL is empty: POI picture reports open no issues'];
  return [];
}
