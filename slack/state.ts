/**
 * The bot's own bookkeeping: what it has already notified about, which DM
 * message shows which draft, mute. `.swarm/slack/state.json` (gitignored with
 * the rest of .swarm runtime state). Never holds tokens.
 */
import fs from "node:fs";
import path from "node:path";

import { SWARM_DIR } from "../engine/state.js";

export const SLACK_DIR = path.join(SWARM_DIR, "slack");
export const STATE_FILE = path.join(SLACK_DIR, "state.json");

export interface MessageRef {
  channel: string;
  ts: string;
}

export interface BotState {
  /** First pass recorded everything without sending. */
  seededAt?: string;
  /** PR notification ids already DMed. */
  prNotifications: string[];
  /** feature key → signature of the needs-you state last notified ("" = not needing you). */
  features: Record<string, string>;
  /** feature key → "<round>|<result>" of the last test round notified. */
  testRounds: Record<string, string>;
  /** Review requests already seen (personal ones get a DM once). */
  reviewRequests: Record<string, true>;
  /** Team-only requests waiting for the next digest. */
  teamPending: string[];
  lastDigestAt?: string;
  /** prId → signature of the draft state we last reacted to ("status|reviewedAt|stale|error"). */
  drafts: Record<string, { sig: string; reviewedAt: string }>;
  /** prId → the DM showing its draft (updated when it's posted). */
  draftMessages: Record<string, MessageRef>;
  /** DMs paused until (ISO). */
  muteUntil?: string;
}

export function emptyState(): BotState {
  return { prNotifications: [], features: {}, testRounds: {}, reviewRequests: {}, teamPending: [], drafts: {}, draftMessages: {} };
}

export function readState(file = STATE_FILE): BotState {
  try {
    return { ...emptyState(), ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return emptyState();
  }
}

export function writeState(s: BotState, file = STATE_FILE): void {
  s.prNotifications = s.prNotifications.slice(-500);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
}

export function isMuted(s: BotState, now = Date.now()): boolean {
  return !!s.muteUntil && Date.parse(s.muteUntil) > now;
}
