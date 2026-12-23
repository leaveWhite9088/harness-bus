export interface Context {
  percent: number | null;
  used?: number;
  size?: number;
}

export interface ProviderSupport {
  type: string;
  label: string;
  supported: boolean;
  protocol?: 'anthropic' | 'openai';
  scope?: 'process';
  enabled?: boolean;
  reason?: string | null;
}

export interface ProviderCli {
  type: string;
  label: string;
  protocol: 'anthropic' | 'openai';
  protocols?: ('anthropic' | 'openai')[];
  scope: 'process';
}

export interface Provider {
  id: string;
  name: string;
  keyHint: string;
  endpoints: { anthropic?: string; openai?: string };
  models: string[];
  contexts?: Record<string, number>;
  maxOutputs?: Record<string, number>;
  types: string[];
  support: ProviderSupport[];
  usedBy: string[];
}

export interface ProviderTestResult {
  type: string;
  ok: boolean;
  skipped?: string;
  detail: string;
  ms: number;
}

export interface ProviderTest {
  id: string;
  model: string;
  endpoints: Record<string, { ok: boolean; status: number | null; detail: string; ms: number }>;
  results: ProviderTestResult[];
}

export interface RoleTemplate {
  id: string;
  name: string;
  role: string;
  cautions?: string;
  dir: string;
  type: string;
  model: string;
  prompt: string;
  source?: 'builtin' | 'user' | 'workspace';
}

export interface UpstreamRetryInfo {
  count: number;
  at: number;
  message: string;
  willRetry?: boolean;
}

export interface ThreadActivity {
  jobId?: string;
  startedAt: number;
  elapsedMs?: number;
  idleMs?: number;
  phase?: string;
  upstreamRetry?: UpstreamRetryInfo | null;
  tool: string | null;
  toolCalls: number;
  openTools: number;
  openToolMs?: number;
  openToolSummary?: string | null;
  quietSince?: number | null;
  thinking?: number;
}

export interface ThreadIsolationDiffFile {
  status: string;
  path: string;
  oldPath?: string;
  added?: number;
  deleted?: number;
  binary?: boolean;
}

export interface ThreadSkippedLargeFile {
  path: string;
  bytes: number;
}

export interface ThreadIsolationDiffSummary {
  hasChanges: boolean;
  changedFiles: number;
  addedLines: number;
  deletedLines: number;
  hasUntracked: boolean;
  dependencyManifests: string[];
  files: ThreadIsolationDiffFile[];
  skippedLargeFiles?: ThreadSkippedLargeFile[];
}

export interface ThreadIsolation {
  mode: 'worktree';
  state: 'active' | 'pending_review' | 'conflicted' | 'removed' | string;
  repoRoot: string;
  repoSubDir?: string;
  slotPath: string;
  baseCommit: string | null;
  baseRef: string | null;
  createdAt?: string | null;
  ports?: { start: number; end: number } | null;
  linkedDirs?: string[];
  lastDiff?: ThreadIsolationDiffSummary | null;
  conflicts?: string[];
  warnings?: string[];
}

export interface ThreadDiffResponse extends ThreadIsolationDiffSummary {
  thread: string;
  topic: string | null;
  active: boolean;
  state: string;
  slotPath: string;
  repoRoot: string;
  baseCommit: string | null;
  baseRef?: string | null;
  ports?: { start: number; end: number } | null;
  linkedDirs?: string[];
  patch: string;
  patchTruncated: boolean;
  dependencyNotice?: string;
}

export interface ThreadAbsorbResponse {
  ok: boolean;
  thread: string;
  topic: string | null;
  absorbed: boolean;
  changed: boolean;
  conflicted: boolean;
  conflicts: string[];
  conflictMessages?: string[];
  tornDown: boolean;
  slotPath?: string;
  skippedLargeFiles?: ThreadSkippedLargeFile[];
  warnings?: string[];
  diff?: ThreadIsolationDiffSummary | null;
  dependencySyncRequired?: boolean;
  dependencyManifests?: string[];
  dependencyNotice?: string;
  hint?: string;
}

export interface ThreadDiscardResponse {
  ok: boolean;
  thread: string;
  topic: string | null;
  discarded: boolean;
  tornDown: boolean;
  slotPath?: string;
  skippedLargeFiles?: ThreadSkippedLargeFile[];
  warnings?: string[];
}

export interface ThreadItem {
  key: string;
  id: string;
  workspaceId: string;
  workspaceRoot: string;
  workspaceLabel: string;
  topic: string | null;
  title?: string | null;
  ephemeral: boolean;
  type: string;
  dir: string;
  cwd: string;
  role: string | null;
  model: string | null;
  preferModel: string | null;
  effort?: string | null;
  activeEffort?: string | null;
  provider?: { id: string; model: string } | null;
  providerDetached?: { providerId: string; model?: string | null; reason?: string; at?: string } | null;
  sessionId: string | null;
  createdAt?: string;
  lastActiveAt?: string;
  alive: boolean;
  busy: boolean;
  activity?: ThreadActivity | null;
  waiting: number;
  waitingJobs?: { jobId: string; text: string; at: number; priority?: boolean }[];
  unstable?: boolean;
  lastError?: string | null;
  interrupted?: { jobId: string; startedAt: string; prompt: string | null } | null;
  context?: Context | null;
  isolation?: ThreadIsolation | null;
}

export interface WorkspaceGroup {
  id: string;
  root: string;
  label: string;
  updatedAt?: string;
  threads: ThreadItem[];
}

export interface Limits {
  alive: number;
  maxProcesses: number;
  idleMinutes: number;
}

export interface CliAvailability {
  type: string;
  label: string;
  installed: boolean;
  missing?: string[];
  authHint: string | null;
  service?: boolean;
  serviceStatus?: { state: 'unconfigured' | 'online' | 'offline'; detail: string; version?: string };
}

export interface ThreadsResponse {
  workspaces: WorkspaceGroup[];
  threads: ThreadItem[];
  types: string[];
  clis?: CliAvailability[];
  limits: Limits;
}

export interface EndpointInfo {
  mode: 'official' | 'custom';
  baseUrl?: string;
  models?: Record<string, string>;
}

export interface ModelOption {
  value: string;
  name?: string;
}

export interface ModelCatalog {
  models: ModelOption[];
  default: string | null;
  current?: string | null;
  effort?: { id: string; current: string | null; options: { value: string; name: string }[] } | null;
  endpoint?: EndpointInfo;
}

export interface TranscriptEntry {
  seq: number;
  ts?: string;
  jobId?: string;
  attempt?: number;
  role: 'user' | 'assistant' | 'thought' | 'tool' | 'error';
  text?: string;
  error?: string;
  interrupted?: boolean;
  chars?: number;
  title?: string;
  kind?: string;
  status?: string;
  input?: string;
  output?: string;
  toolCallId?: string;
  startedAt?: string;
  durationMs?: number;
  piece?: boolean;
}

export type Item =
  | { id: string; kind: 'user' | 'assistant' | 'error'; text: string; who?: string; note?: string; live?: boolean; at?: number; ack?: boolean; tookMs?: number; tookLabel?: string; transient?: boolean; jobId?: string; retryPrompt?: string }
  | { id: string; kind: 'thought'; text: string; chars?: number; live?: boolean }
  | { id: string; kind: 'tool'; name: string; detail: string; result: boolean; state?: 'run' | 'done' | 'fail'; startedAt?: number; endedAt?: number; status?: string; input?: string; output?: string; toolCallId?: string };

export interface Turn {
  startedAt: number;
  phase: string;
}

export interface TokenTotals {
  input: number;
  output: number;
  cached: number;
  total: number;
  measuredRuns?: number;
}

export interface StatsBucket {
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  timeout: number;
  interrupted: number;
  successRate: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  totalDurationMs: number;
  toolCalls: number;
  tokens: TokenTotals;
}

export interface CliStatsRow extends StatsBucket {
  cli: string;
}

export interface ModelStatsRow extends StatsBucket {
  model: string;
  cli: string;
}

export interface WorkspaceStatsRow extends StatsBucket {
  workspaceId: string;
  label: string;
}

export interface DailyStatsRow {
  date: string;
  total: number;
  done: number;
  failed: number;
  durationMs: number;
  tokens: number;
}

export interface ReceiptStatsItem {
  ts: string | null;
  jobId: string | null;
  workspaceId: string;
  workspaceLabel: string;
  agent: string;
  topic: string;
  title?: string | null;
  cli: string;
  model: string | null;
  status: string;
  durationMs: number | null;
  toolCalls: number;
  tokens: TokenTotals | null;
  caller: string;
  prompt: string | null;
}

export interface StatsReport {
  window: {
    days: number | null;
    workspace: string | null;
    generatedAt: string;
  };
  summary: StatsBucket;
  byCli: CliStatsRow[];
  byModel: ModelStatsRow[];
  byWorkspace: WorkspaceStatsRow[];
  daily: DailyStatsRow[];
  recent: ReceiptStatsItem[];
}
