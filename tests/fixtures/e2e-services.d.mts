export interface StubCall {
  tool: string;
  args: Record<string, any>;
  error?: string;
}
export interface StubIssue {
  key: string;
  id?: string;
  summary: string;
  description?: string;
  status: string;
  assignee?: string;
  priority?: string;
  labels?: string[];
  comments?: Array<{ body: string }>;
  links?: Array<{ url: string; title: string }>;
}
interface StubMcp {
  url: string;
  requests: Array<{ method?: string; authorization?: string }>;
  calls: StubCall[];
  writes: Array<Record<string, any>>;
  close(): Promise<void>;
}
export interface StubTracker extends StubMcp {
  issues: Map<string, Required<Pick<StubIssue, "key" | "status">> & StubIssue>;
  add(issue: StubIssue): void;
}
export interface StubPull {
  number: number;
  owner: string;
  repo: string;
  title: string;
  body: string;
  head: string;
  base: string;
  state: string;
  merged: boolean;
  url: string;
}
export interface StubCodeHost extends StubMcp {
  pulls: StubPull[];
  merge(number: number): StubPull;
}
export function startTracker(
  toolNames: string[],
  opts: { token: string; site: string; me: string; workflow: Record<string, { category: string; transitions: Record<string, string> }> },
): Promise<StubTracker>;
export function startCodeHost(toolNames: string[], opts: { token: string; site: string; login: string }): Promise<StubCodeHost>;
