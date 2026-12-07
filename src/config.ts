import { existsSync } from 'node:fs';

export interface Config {
  port: number;
  baseUrl: string;
  dbPath: string;
  secret: string;
  demo: boolean;
  morningAt: string;
  eveningAt: string;
  workEnd: string;
  lunch: [string, string] | null;
  wipLimit: number;
  fillRatio: number;
  maxPlanItems: number;
  detectEveryMin: number;
  /** Linear の見積ポイント1あたりの分数 */
  pointMin: number;
  /** started 種別のうち「待ち」列に対応づけるステータス名 */
  reviewStatePattern: RegExp;
  staleRequestHours: number;
  staleTaskDays: number;
  model: string;
  llmEnabled: boolean;
  linearApiKey: string | null;
  linearWebhookSecret: string | null;
  slackBotToken: string | null;
  slackSigningSecret: string | null;
  slackClientId: string | null;
  slackClientSecret: string | null;
  slackWorkspaceUrl: string | null;
  slackAddEmoji: string;
  googleClientId: string | null;
  googleClientSecret: string | null;
  /** 設定すると、この Google Workspace ドメインのアカウントでしかログインできない */
  allowedDomain: string | null;
  gmailLabel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync('.env')) process.loadEnvFile('.env');
  const s = (k: string): string | null => (env[k]?.trim() ? env[k]!.trim() : null);
  const n = (k: string, d: number): number => (s(k) === null ? d : Number(s(k)));
  const demo = s('CHUKAN_DEMO') === '1';
  const secret = s('CHUKAN_SECRET') ?? (demo ? 'demo-secret-not-for-production' : null);
  if (!secret) throw new Error('CHUKAN_SECRET が未設定です(.env.example を参照)。試すだけなら npm run demo を使ってください。');
  const port = n('PORT', 8787);
  const allowedDomain = s('ALLOWED_DOMAIN')?.toLowerCase().replace(/^@/, '') ?? null;
  if (allowedDomain && !(s('GOOGLE_CLIENT_ID') && s('GOOGLE_CLIENT_SECRET'))) {
    throw new Error('ALLOWED_DOMAIN を使うには GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET が必要です。');
  }
  const lunch = s('LUNCH') ?? '12:00-13:00';
  return {
    port,
    baseUrl: s('BASE_URL') ?? `http://localhost:${port}`,
    dbPath: s('DB_PATH') ?? (demo ? ':memory:' : 'data/chukan.db'),
    secret,
    demo,
    morningAt: s('MORNING_AT') ?? '09:00',
    eveningAt: s('EVENING_AT') ?? '17:30',
    workEnd: s('WORK_END') ?? '18:30',
    lunch: lunch === 'none' ? null : (lunch.split('-') as [string, string]),
    wipLimit: n('WIP_LIMIT', 2),
    fillRatio: n('FILL_RATIO', 0.7),
    maxPlanItems: n('MAX_PLAN_ITEMS', 5),
    detectEveryMin: n('DETECT_EVERY_MIN', 90),
    pointMin: n('LINEAR_POINT_MIN', 60),
    reviewStatePattern: new RegExp(s('REVIEW_STATE_PATTERN') ?? 'review|レビュー', 'i'),
    staleRequestHours: n('STALE_REQUEST_HOURS', 24),
    staleTaskDays: n('STALE_TASK_DAYS', 3),
    model: s('CHUKAN_MODEL') ?? 'claude-opus-5-5',
    llmEnabled: s('CHUKAN_LLM') !== 'off' && !demo,
    linearApiKey: s('LINEAR_API_KEY'),
    linearWebhookSecret: s('LINEAR_WEBHOOK_SECRET'),
    slackBotToken: s('SLACK_BOT_TOKEN'),
    slackSigningSecret: s('SLACK_SIGNING_SECRET'),
    slackClientId: s('SLACK_CLIENT_ID'),
    slackClientSecret: s('SLACK_CLIENT_SECRET'),
    slackWorkspaceUrl: s('SLACK_WORKSPACE_URL'),
    slackAddEmoji: s('SLACK_ADD_EMOJI') ?? 'chukan',
    googleClientId: s('GOOGLE_CLIENT_ID'),
    googleClientSecret: s('GOOGLE_CLIENT_SECRET'),
    allowedDomain: demo ? null : allowedDomain,
    gmailLabel: s('GMAIL_LABEL') ?? 'chukan',
  };
}
