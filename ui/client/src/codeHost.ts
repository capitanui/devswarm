/**
 * The code host for the client. All knowledge of the host (PR references,
 * addresses, team names, the organisation prefix) lives in the engine's
 * module, shared with the server and the Slack bot; the client only supplies
 * the `codeHost` block it got from GET /api/config (see appConfig.ts).
 */
export { codeHostOf, slugify, type CodeHost, type CodeHostSettings, type PrRef } from "../../../engine/codehost.ts";
