// Types matching the Rust backend

export type AuthMode = "api_key" | "chat_g_p_t";
export type DockDisplayMode = "show_in_dock" | "menu_bar_only";

export interface AccountInfo {
  id: string;
  name: string;
  email: string | null;
  plan_type: string | null;
  subscription_expires_at: string | null;
  auth_mode: AuthMode;
  is_active: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface AntigravityAccountInfo {
  can_warm_inactive: boolean;
  id: string;
  name: string;
  email: string | null;
  is_active: boolean;
  agy_cli: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface ClaudeAccountInfo {
  last_five_hour_reset: number | null;
  usage?: ClaudeUsage | null;
  id: string;
  name: string;
  email: string | null;
  plan: string | null;
  is_selected: boolean;
  matches_login: boolean;
  needs_login: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface ClaudeUsageWindow {
  used_percent: number;
  resets_at: number;
}

export interface ClaudeUsage {
  observed_at: number;
  stale: boolean;
  five_hour: ClaudeUsageWindow | null;
  seven_day: ClaudeUsageWindow | null;
}

export interface ClaudeState {
  accounts: ClaudeAccountInfo[];
  current_email: string | null;
  config_directory: string;
  warning: string | null;
  usage_tracking_enabled: boolean;
  usage: ClaudeUsage | null;
}

export interface AntigravityModelUsage {
  label: string;
  model_id: string;
  remaining_percent: number;
  reset_at: string | null;
}

export interface AgyQuotaWindow {
  remaining_percent: number;
  reset_at: string | null;
}

export interface AgyQuotaGroup {
  weekly: AgyQuotaWindow | null;
  five_hour: AgyQuotaWindow | null;
}

export interface AgyUsageInfo {
  email: string | null;
  gemini: AgyQuotaGroup | null;
  claude_and_gpt: AgyQuotaGroup | null;
}

export interface AntigravityUsageInfo {
  plan_name: string | null;
  prompt_credits_available: number | null;
  prompt_credits_monthly: number | null;
  flow_credits_available: number | null;
  flow_credits_monthly: number | null;
  models: AntigravityModelUsage[];
}

export interface UsageInfo {
  account_id: string;
  plan_type: string | null;
  primary_used_percent: number | null;
  primary_window_minutes: number | null;
  primary_resets_at: number | null;
  secondary_used_percent: number | null;
  secondary_window_minutes: number | null;
  secondary_resets_at: number | null;
  has_credits: boolean | null;
  unlimited_credits: boolean | null;
  credits_balance: string | null;
  error: string | null;
}

export interface AccountUsageSummary {
  lifetime_tokens: number | null;
  peak_daily_tokens: number | null;
  longest_task_seconds: number | null;
  current_streak_days: number | null;
  longest_streak_days: number | null;
}

export interface AccountUsageActivity {
  fast_mode_percent: number | null;
  reasoning_effort: string | null;
  reasoning_effort_percent: number | null;
  skills_explored: number | null;
  total_skills_used: number | null;
  total_threads: number | null;
}

export interface AccountDailyUsage {
  date: string;
  tokens: number;
}

export interface AccountTopInvocation {
  kind: string;
  display_name: string;
  usage_count: number;
  plugin_id: string | null;
  plugin_name: string | null;
  skill_id: string | null;
  skill_name: string | null;
}

export interface AccountResetCredit {
  id: string;
  reset_type: string;
  status: string;
  granted_at: string | null;
  expires_at: string | null;
  redeem_started_at: string | null;
  redeemed_at: string | null;
  title: string | null;
  description: string | null;
}

export interface AccountResetCredits {
  available_count: number;
  next_expires_at: string | null;
  credits: AccountResetCredit[];
}

export interface AccountUsageStats {
  account_id: string;
  available: boolean;
  source: string;
  generated_at: string | null;
  stats_as_of: string | null;
  summary: AccountUsageSummary;
  activity: AccountUsageActivity;
  daily: AccountDailyUsage[];
  top_invocations: AccountTopInvocation[];
  reset_credits: AccountResetCredits | null;
  error: string | null;
}

export interface OAuthLoginInfo {
  auth_url: string;
  callback_port: number;
}

export interface AccountWithUsage extends AccountInfo {
  usage?: UsageInfo;
  usageLoading?: boolean;
}

export interface CodexProcessInfo {
  count: number;
  background_count: number;
  can_switch: boolean;
  pids: number[];
}

export interface WarmupSummary {
  total_accounts: number;
  warmed_accounts: number;
  failed_account_ids: string[];
}

export interface ImportAccountsSummary {
  total_in_payload: number;
  imported_count: number;
  skipped_count: number;
}
