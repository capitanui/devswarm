export interface HttpStub {
  url: string;
  requests: Array<{ method: string; headers: Record<string, string | string[] | undefined>; body: string }>;
  sessions: Map<string, unknown>;
  closed: unknown[];
  close(): Promise<void>;
}
export const STUB_TOOLS: Array<{ name: string; description?: string }>;
export function startHttpStub(opts?: { sse?: boolean; auth?: string; echoAuth?: boolean; html?: boolean; redirect?: string }): Promise<HttpStub>;
