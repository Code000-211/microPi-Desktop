export interface DaemonInfo {
  hostname: string;
  agentDir: string;
  desktopVersion?: string;
  microPiVersion: string;
  pigVersion: string;
}

export interface AppUpdateStatus {
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  canUpdate: boolean;
  canRestart?: boolean;
  reason?: string;
  releaseUrl?: string;
  notes?: string;
  assetName?: string;
  installedVersion?: string;
  restartRequired: boolean;
  checkedAt: string;
}

export interface AppUpdateApplyResult {
  ok: boolean;
  previousVersion: string;
  installedVersion: string;
  exePath: string;
  restartRequired: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  addedAt: string;
  lastUsed: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface WorktreeLink {
  workspaceId: string;
  branch: string;
  baseBranch?: string;
  path: string;
  createdAt: string;
  detached?: boolean;
  prunable?: boolean;
  legacy?: boolean;
}

export interface WorktreeTombstone {
  workspaceId: string;
  branch: string;
  path: string;
  deletedAt: string;
}

export interface UIPrefs {
  theme?: 'system' | 'dark' | 'light';
  fontSize?: number;
  chatWidth?: 'compact' | 'wide' | 'xwide' | 'full';
  notifications?: boolean;
  sidebarHidden?: boolean;
  rightPanelOpen?: boolean;
  rightPanelWidth?: number;
  terminalOpen?: boolean;
  terminalHeight?: number;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  relativeTime: string;
}

export interface GitBranchSummary {
  name: string;
  current: boolean;
  checkedOutWorktree?: string;
}

export type WSConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface ImagePayload {
  data: string;
  mimeType: string;
}

export interface ImageAttachment extends ImagePayload {
  id: string;
  name: string;
  previewUrl: string;
}

export interface FileAttachment {
  id: string;
  name: string;
  size: number;
  content: string;
}

export interface FSDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isGit?: boolean;
}

export interface FSListResponse {
  path: string;
  parent: string;
  home: string;
  entries: FSDirEntry[];
}

export interface CheckDiagnostic {
  checker: string;
  file: string;
  line: number;
  column: number;
  severity: string;
  code?: string;
  message: string;
}

export interface ChecksSnapshot {
  enabled: boolean;
  busy: boolean;
  updatedAt?: string;
  diagnostics: CheckDiagnostic[];
}

export interface ReloadSummary {
  reloaded: number;
  skipped: number;
  errors?: string[];
}

export interface SessionSummary {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  firstMessage?: string;
  messageCount: number;
  created: string;
  modified: string;
  active: boolean;
  running: boolean;
  readOnly: boolean;
  readOnlyReason?: 'cli_locked' | 'cwd_missing';
  cwdMissing?: boolean;
  pinned?: boolean;
  archived?: boolean;
}

export interface SessionStats {
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  totalMessages?: number;
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  cost?: number;
}

export interface ContextUsage {
  tokens?: number;
  contextWindow?: number;
  percent?: number;
}

export interface ModelRef {
  provider: string;
  id: string;
  name: string;
}

export interface ModelSummary extends ModelRef {
  available: boolean;
  reasoning: boolean;
  contextWindow?: number;
}

export interface JobSnapshot {
  id: string;
  kind?: 'bash' | 'subagent' | string;
  parentId?: string;
  role?: string;
  agentType?: string;
  model?: string;
  thinkingLevel?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  transcriptPath?: string;
  stateDetail?: string;
  lastMessage?: string;
  command: string;
  cwd: string;
  pid: number;
  startedAt: string;
  backgroundedAt: string;
  status: string;
  exitCode?: number;
  endedAt?: string;
  tail?: string;
  outputFile?: string;
}

export interface TranscriptEntry {
  role: string;
  text: string;
  toolName?: string;
  isError?: boolean;
  timestamp: string;
}

export interface HubMessage {
  id: string;
  seq: number;
  from: string;
  to: string;
  body: string;
  createdAt: string;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: string;
}

export interface AskQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskQuestionItem {
  id?: string;
  question: string;
  options: AskQuestionOption[];
  multiSelect?: boolean;
  allowWriteIn?: boolean;
}

export interface AskQuestionAnswer {
  id?: string;
  question?: string;
  selected?: string[];
  writeIn?: string;
  skipped?: boolean;
}

export interface PlanStepSnapshot {
  step: number;
  text: string;
  completed: boolean;
}

export interface PlanSnapshot {
  active: boolean;
  executing: boolean;
  awaitApprove: boolean;
  title?: string;
  markdown?: string;
  artifactPath?: string;
  steps?: PlanStepSnapshot[];
}

export interface GoalCriterionSnapshot {
  id: string;
  text: string;
  done: boolean;
}

export interface GoalSnapshot {
  active: boolean;
  objective?: string;
  round: number;
  maxRounds: number;
  maxDurationMin?: number;
  maxCostUSD?: number;
  elapsedSec?: number;
  verifyCommands?: string[];
  criteria?: GoalCriterionSnapshot[];
  verifierStatus?: string;
  verifierSummary?: string;
  artifactPath?: string;
}

export interface BoardNote {
  id: string;
  kind: 'finding' | 'interface' | 'warning' | 'decision' | 'handoff' | 'user' | string;
  topic: string;
  body: string;
  author: string;
  createdAt: string;
}

export interface TeamTaskSnapshot {
  id: string;
  title: string;
  description?: string;
  status: 'pending' | 'in_progress' | 'review' | 'done' | 'blocked' | string;
  role?: string;
  assignee?: string;
  dependsOn?: string[];
  worktreeBranch?: string;
  notes?: string;
}

export interface TeamworkSnapshot {
  active: boolean;
  originalObjective?: string;
  objective?: string;
  orchestratorId?: string;
  heartbeatSec?: number;
  stallSec?: number;
  restarts?: number;
  lastHeartbeat?: string;
  tasks?: TeamTaskSnapshot[];
  boardNotes?: BoardNote[];
  artifactPath?: string;
}

export interface SwarmUnitSnapshot {
  id: string;
  title: string;
  typeName: string;
  workspace?: string;
  model?: string;
  status: 'pending' | 'running' | 'done' | 'failed' | string;
  workerId?: string;
  worktreeBranch?: string;
  resultPath?: string;
  summary?: string;
  error?: string;
  retries?: number;
  startedAt?: string;
  completedAt?: string;
}

export interface SwarmSnapshot {
  active: boolean;
  originalObjective?: string;
  objective?: string;
  maxConcurrent?: number;
  maxRetries?: number;
  artifactPath?: string;
  synthesisPath?: string;
  synthesisMarkdown?: string;
  units?: SwarmUnitSnapshot[];
  boardNotes?: BoardNote[];
}

export interface StepSnapshot {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface WorkflowSnapshot {
  activeMode?: '' | 'grill' | 'plan' | 'goal' | 'teamwork' | 'swarm' | string;
  deepReasoning: boolean;
  deepPhase?: string;
  steps?: StepSnapshot[];
  plan?: PlanSnapshot;
  goal?: GoalSnapshot;
  teamwork?: TeamworkSnapshot;
  swarm?: SwarmSnapshot;
}

export interface UIWidgetState {
  key: string;
  lines: string[];
  placement: 'aboveEditor' | 'belowEditor' | string;
}

export interface UIRequest {
  id: string;
  kind: 'select' | 'confirm' | 'input' | 'editor' | 'ask_questions';
  title: string;
  message?: string;
  options?: string[];
  questions?: AskQuestionItem[];
  placeholder?: string;
  prefill?: string;
  timeoutMs?: number;
}

export interface UIResponse {
  id: string;
  cancelled?: boolean;
  value?: string;
  confirmed?: boolean;
  answers?: AskQuestionAnswer[];
}

export interface UISnapshot {
  title?: string;
  workingMessage?: string | null;
  workingVisible: boolean;
  autoApprove?: boolean;
  statuses: Record<string, string>;
  widgets: Record<string, UIWidgetState>;
  pending: UIRequest[];
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface AgentMessage {
  role?: string;
  content?: string | ContentBlock[];
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  customType?: string;
  details?: Record<string, unknown>;
  // Tagged Go union fallback when serialized directly from agent.AgentMessage
  User?: { role: string; content: string | ContentBlock[]; timestamp?: number };
  Assistant?: {
    role: string;
    content: ContentBlock[];
    timestamp?: number;
    stopReason?: string;
    errorMessage?: string;
  };
  ToolResult?: {
    role: string;
    toolCallId: string;
    toolName: string;
    content: ContentBlock[];
    isError?: boolean;
    timestamp?: number;
  };
  Custom?: {
    role?: string;
    customType?: string;
    content?: string | ContentBlock[];
    display?: boolean;
    details?: Record<string, unknown>;
    timestamp?: number;
    [key: string]: unknown;
  };
}

export interface SessionDetail {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  readOnly: boolean;
  readOnlyReason?: 'cli_locked' | 'cwd_missing';
  cwdMissing?: boolean;
  running: boolean;
  hydrating?: boolean;
  messages?: AgentMessage[];
  stats?: SessionStats;
  contextUsage?: ContextUsage;
  compactionThreshold?: number;
  thinkingLevel?: string;
  availableThinkingLevels?: string[];
  model?: ModelRef;
  jobs?: JobSnapshot[];
  workflow?: WorkflowSnapshot;
  checksEnabled?: boolean;
  checksBusy?: boolean;
  checks?: ChecksSnapshot;
  ui?: UISnapshot;
}

export interface FileNode {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  status?: string;
}

export interface DiffFile {
  path: string;
  status: string;
  added: number;
  removed: number;
  patch: string;
  untracked?: boolean;
  staged?: boolean;
  unstaged?: boolean;
  indexStatus?: string;
  worktreeStatus?: string;
}

export interface ProjectSearchHit {
  path: string;
  lineStart: number;
  lineEnd: number;
  heading?: string;
  text?: string;
  score: number;
  truncated?: boolean;
}

export interface PiCatalogHit {
  name: string;
  version: string;
  description: string;
  kinds: string[];
  weeklyDownloads?: number;
  npm?: string;
  homepage?: string;
  repository?: string;
  date?: string;
}

export interface ConfiguredPackage {
  source: string;
  scope: string;
  filtered: boolean;
  installedPath?: string;
}

export interface PackageUpdate {
  source: string;
  displayName: string;
  type: string;
  scope: string;
}

export interface ProviderAuthStatus {
  provider: string;
  name?: string;
  configured: boolean;
  kind?: string;
  source?: string;
  envConfigured?: boolean;
  oauthSupported?: boolean;
}

export interface OAuthSelectOption {
  id: string;
  label: string;
}

export interface OAuthFlowSnapshot {
  id: string;
  provider: string;
  providerName: string;
  status: 'running' | 'waiting_input' | 'succeeded' | 'failed' | 'cancelled';
  progress?: string;
  error?: string;
  authUrl?: string;
  instructions?: string;
  deviceCode?: string;
  verificationUri?: string;
  pendingKind?: 'select' | 'prompt' | 'manual_code';
  pendingMessage?: string;
  pendingPlaceholder?: string;
  allowEmpty?: boolean;
  options?: OAuthSelectOption[];
}

export interface CustomModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

export interface CustomProviderSummary {
  id: string;
  baseUrl: string;
  api: string;
  hasApiKey: boolean;
  apiKeyHint?: string;
  isLocal: boolean;
  models: CustomModelConfig[];
}

export interface ProviderProbeResult {
  reachable: boolean;
  normalizedBaseUrl: string;
  detectedApi: string;
  models: CustomModelConfig[];
  error?: string;
}

export interface DiscoveredLocalServer {
  presetId: string;
  label: string;
  baseUrl: string;
  api: string;
  alreadyConfigured: boolean;
  models: CustomModelConfig[];
}

export interface SSHHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
}

export interface PromptsPayload {
  scope: string;
  systemPath: string;
  system: string;
  appendPath: string;
  append: string;
  contextFiles: string[];
}

export interface WSEnvelope {
  type: string;
  payload?: unknown;
}

export interface MemorySettings {
  enabled: boolean;
  autoRecall: boolean;
  autoRecallLimit: number;
  autoRecallMaxChars: number;
  reviewIntervalDays: number;
  includeSystemInRecall: boolean;
  checkFileStaleness: boolean;
}

export interface MemoryEvidence {
  id: string;
  source_kind: string;
  body: string;
  file_paths?: string[];
  created_at: string;
}

export interface MemoryRecord {
  id: string;
  scope_key: string;
  scope_label: 'project' | 'system';
  kind: 'fact' | 'decision' | 'lesson' | 'dead_end';
  subject: string;
  predicate: string;
  value: string;
  status: string;
  valid_from: string;
  valid_to?: string;
  recorded_at: string;
  created_by: string;
  approved_by?: string;
  approved_at?: string;
  last_reviewed_at?: string;
  review_interval_days: number;
  review_due: boolean;
  supersedes_id?: string;
  conflict_ids?: string[];
  stale_reason?: string;
  evidence?: MemoryEvidence[];
}

export interface MemoryTombstone {
  id: string;
  scope_label: 'project' | 'system';
  canonical_key: string;
  normalized_value: string;
  reason: string;
  rejected_by: string;
  rejected_at: string;
}

export interface MemoryAuditRecord {
  seq: number;
  ts: string;
  scope_label: 'project' | 'system';
  actor: string;
  action: string;
  target_id: string;
  reason?: string;
}

export interface MemorySnapshot {
  enabled: boolean;
  settings: MemorySettings;
  scope_key: string;
  pending_count: number;
  due_count: number;
  candidates: MemoryRecord[];
  verified: MemoryRecord[];
  due_for_review: MemoryRecord[];
  tombstones: MemoryTombstone[];
  audit: MemoryAuditRecord[];
}

export type HeroTarget =
  | { mode: 'main' }
  | { mode: 'new_worktree'; branch: string }
  | { mode: 'existing_worktree'; path: string };

export type RightTab = 'diff' | 'files' | 'jobs' | 'workflow' | 'memory' | 'terminal';
export type SettingsTab = 'general' | 'models' | 'prompt' | 'extensions' | 'agent' | 'ssh';
export type Screen = 'hero' | 'chat';
