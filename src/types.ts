/**
 * Pika Agent - Shared types, interfaces, and enums.
 * Philosophy: Absolute safety in strong types. No `any`. No implicit casts.
 */

/** Token used when review finds no issues. Use in submit_review and scrubReview. */
export const PIKA_CLEAN = '[PIKA_CLEAN]';

/** Pika command types parsed from comment body */
export enum PikaCommandType {
  Code = 'code',
  Review = 'review',
}

/** Review perspective roles for multi-perspective review */
export enum ReviewRole {
  Security = 'security',
  Performance = 'performance',
  Architect = 'architect',
  Quality = 'quality',
  Test = 'test',
}

/** Parsed #pika command from a comment */
export interface PikaCommand {
  readonly type: PikaCommandType;
  readonly prompt: string;
  /** Populated when type is Review */
  readonly roles?: ReviewRole[];
  /** Set when user specified roles but all were invalid (typos) */
  readonly invalidRoles?: true;
  /** If true, skip injecting the issue description as specification */
  readonly skipSpec?: boolean;
}

/** GitHub API comment (minimal fields we use) */
export interface GitHubComment {
  readonly id: number;
  readonly body: string | null;
  readonly issue_url: string;
  readonly user?: { readonly login?: string | null } | null;
}

/** GitHub user reference */
export interface GitHubAuthorRef {
  readonly login?: string | null;
}

/** GitHub repository reference on PR branch */
export interface GitHubRepoRef {
  readonly full_name?: string | null;
}

/** GitHub branch reference on PR */
export interface GitHubBranchRef {
  readonly ref: string;
  readonly repo?: GitHubRepoRef | null;
}

/** GitHub issue/PR (minimal fields) */
export interface GitHubIssueOrPR {
  readonly title?: string | null;
  readonly body?: string | null;
  readonly user?: GitHubAuthorRef | null;
  readonly pull_request?: { readonly url: string } | null;
  readonly head?: GitHubBranchRef | null;
}

/** GitHub pull request (from pulls API) */
export interface GitHubPullRequest {
  readonly title?: string | null;
  readonly body?: string | null;
  readonly html_url: string;
  readonly user?: GitHubAuthorRef | null;
  readonly head?: GitHubBranchRef | null;
  readonly base?: GitHubBranchRef | null;
}

/** GitHub repo (minimal for default_branch) */
export interface GitHubRepo {
  readonly default_branch?: string | null;
}

/** Pika service subcommand */
export enum PikaServiceCommand {
  Install = 'install',
  Uninstall = 'uninstall',
  Restart = 'restart',
  Update = 'update',
  Reset = 'reset',
}

/** GitHub issue_comment webhook payload (minimal fields we use) */
export interface IssueCommentWebhookPayload {
  readonly action: string;
  readonly comment?: { readonly body: string | null };
  readonly issue?: { readonly number: number; readonly body?: string | null; readonly user?: { readonly login?: string } | null };
  readonly pull_request?: { readonly number: number; readonly body?: string | null; readonly user?: { readonly login?: string } | null };
  readonly repository: { readonly full_name: string };
  readonly sender?: { readonly login?: string; readonly id?: number };
  readonly installation?: { readonly id: number };
}

/** Normalized webhook context for Pika command handling */
export interface PikaWebhookContext {
  readonly bodyText: string | null;
  readonly issueNumber: number;
  readonly repo: string;
  readonly senderLogin: string;
  readonly senderId: number;
  readonly installationId: number;
}
