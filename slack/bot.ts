/**
 * Shared runtime context for the router and the notifier: the Slack client,
 * the swarm's API, the ONE allowed user, the DM channel, and the bot state.
 * The bot only ever posts into the DM with the configured user.
 */
import type { SwarmApi } from "./api.js";
import type { Block, SlackWeb } from "./slackApi.js";
import { readState, writeState, type BotState, type MessageRef } from "./state.js";

/** App Home publisher (set by home.ts once the context exists). */
export interface HomeCtl {
  /** Publish now, optionally with a one-off outcome line at the top. */
  publish(flash?: string): Promise<void>;
  /** Publish soon (debounced: at most once per 30s). */
  request(): void;
}

export interface BotCtx {
  web: SlackWeb;
  api: SwarmApi;
  /** The only Slack user allowed to use the bot. */
  userId: string;
  log: (msg: string) => void;
  store: { state: BotState; save(): void };
  /** Open (once) and return the DM channel with the user. */
  dmChannel(): Promise<string>;
  /** Post into the user's DM (the only place the bot posts). */
  dm(text: string, blocks: Block[]): Promise<MessageRef>;
  /** Blocks of messages we posted / saw in clicks, so results can be drawn onto them later. */
  remember(ref: MessageRef, blocks: Block[]): void;
  recall(ref: MessageRef): Block[] | undefined;
  home?: HomeCtl;
}

export function createCtx(opts: {
  web: SlackWeb;
  api: SwarmApi;
  userId: string;
  log: (msg: string) => void;
  stateFile?: string;
}): BotCtx {
  const state = readState(opts.stateFile);
  const cache = new Map<string, Block[]>();
  let dmId: string | null = null;
  const keyOf = (r: MessageRef) => `${r.channel}:${r.ts}`;
  const ctx: BotCtx = {
    web: opts.web,
    api: opts.api,
    userId: opts.userId,
    log: opts.log,
    store: { state, save: () => writeState(state, opts.stateFile) },
    async dmChannel() {
      if (!dmId) dmId = await opts.web.openDm(opts.userId);
      return dmId;
    },
    async dm(text, blocks) {
      const ref = await opts.web.postMessage(await ctx.dmChannel(), text, blocks);
      ctx.remember(ref, blocks);
      return ref;
    },
    remember(ref, blocks) {
      cache.set(keyOf(ref), blocks);
      if (cache.size > 300) cache.delete(cache.keys().next().value as string);
    },
    recall: (ref) => cache.get(keyOf(ref)),
  };
  return ctx;
}
