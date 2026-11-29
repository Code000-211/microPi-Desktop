export interface DaemonInfo {
  hostname: string;
  agentDir: string;
  microPiVersion: string;
  pigVersion: string;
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
}

export interface UIPrefs {
  theme?: 'system' | 'dark' | 'light';
  fontSize?: number;
  notifications?: boolean;
  sidebarHidden?: boolean;
  rightPanelOpen?: boolean;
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
  objective?: string;
  orchestratorId?: string;
  heartbeatSec?: number;
  stallSec?: number;
  restarts?: number;
  lastHeartbeat?: string;
  tasks?: TeamTaskSnapshot[];
  artifactPath?: string;
}

export interface WorkflowSnapshot {
  activeMode?: '' | 'grill' | 'plan' | 'goal' | 'teamwork' | string;
  deepReasoning: boolean;
  deepPhase?: string;
  plan?: PlanSnapshot;
  goal?: GoalSnapshot;
  teamwork?: TeamworkSnapshot;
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
  statuses: Record<string, string>;
  widgets: Record<string, UIWidgetState>;
  pending: UIRequest[];
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface AgentMessage {
  role?: string;
  content?: string | ContentBlock[];
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  customType?: string;
  // Tagged Go union fallback when serialized directly from agent.AgentMessage
  User?: { role: string; content: string | ContentBlock[]; timestamp?: number };
  Assistant?: { role: string; content: ContentBlock[]; timestamp?: number };
  ToolResult?: {
    role: string;
    toolCallId: string;
    toolName: string;
    content: ContentBlock[];
    isError?: boolean;
    timestamp?: number;
  };
  Custom?: Record<string, unknown>;
}

export interface SessionDetail {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  readOnly: boolean;
  running: boolean;
  hydrating?: boolean;
  messages?: AgentMessage[];
  stats?: SessionStats;
  contextUsage?: ContextUsage;
  thinkingLevel?: string;
  availableThinkingLevels?: string[];
  model?: ModelRef;
  jobs?: JobSnapshot[];
  workflow?: WorkflowSnapshot;
  checksEnabled?: boolean;
  checksBusy?: boolean;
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
  configured: boolean;
  kind?: string;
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

export type RightTab = 'diff' | 'files' | 'jobs' | 'workflow' | 'terminal';
export type SettingsTab = 'general' | 'models' | 'prompt' | 'extensions' | 'agent' | 'ssh';
export type Screen = 'hero' | 'chat';
