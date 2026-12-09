import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentConfig } from "../config.js";
import { sleep } from "../session-retry.js";
import { runGh, runShell } from "../tools/shell.js";
import {
  gitAddAllExcludingPipelineCheckoutCommand,
  unstagePipelineCheckoutCommand,
} from "./worktree-excludes.js";

async function isMergeInProgress(): Promise<boolean> {
  const mergeHead = await runShell("git rev-parse -q --verify MERGE_HEAD");
  return mergeHead.exitCode === 0;
}

export async function commitAll(message: string): Promise<boolean> {
  const add = await runShell(gitAddAllExcludingPipelineCheckoutCommand());
  if (add.exitCode !== 0) {
    await runShell("git add -A");
    await runShell(unstagePipelineCheckoutCommand());
  }
  const status = await runShell("git diff --cached --quiet");
  const mergeInProgress = await isMergeInProgress();
  if (status.exitCode === 0 && !mergeInProgress) {
    return false;
  }

  const commit = await runShell(`git commit -m ${JSON.stringify(message)}`);
  if (commit.exitCode !== 0) {
    const output = [commit.stderr, commit.stdout].filter(Boolean).join("\n");
    throw new GitCommitError(output);
  }
  return true;
}

export class GitCommitError extends Error {
  /** Raw combined stdout+stderr of the failed `git commit`. */
  readonly commitOutput: string;

  constructor(commitOutput: string) {
    const trimmed = commitOutput.trim();
    super(`git commit failed: ${trimmed}`);
    this.name = "GitCommitError";
    this.commitOutput = commitOutput;
  }
}

const NETWORK_ERROR_PATTERN =
  /unable to access|failed to connect|couldn't connect|could not resolve host|timed out|connection reset|connection refused|network is unreachable/i;

export function getPushMaxAttempts(): number {
  const raw = process.env.AGENT_PUSH_MAX_ATTEMPTS;
  if (!raw) {
    return 3;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10) {
    return 3;
  }
  return parsed;
}

export function getPushRetryBaseDelayMs(): number {
  const raw = process.env.AGENT_PUSH_RETRY_BASE_DELAY_MS;
  if (!raw) {
    return 10_000;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 10_000;
  }
  return parsed;
}

function isNetworkPushError(stderr: string): boolean {
  return NETWORK_ERROR_PATTERN.test(stderr);
}

/**
 * Git versions differ in wording: 2.55+ often uses `(fetch first)` instead of
 * `(non-fast-forward)` in the rejected ref line.
 *
 * Only the ref-rejection wordings that mean "the remote ref is not an ancestor
 * of our tip" are matched. Broader `! [rejected]` / `failed to push some refs`
 * matching would also swallow `(stale info)` and tag clobber rejections.
 */
export function isNonFastForwardPushRejection(stderr: string): boolean {
  return (
    stderr.includes("non-fast-forward") || stderr.includes("(fetch first)")
  );
}

/**
 * Single quoting rule for branch/ref interpolation into `/bin/bash` commands.
 */
function quoteGitRef(ref: string): string {
  return JSON.stringify(ref);
}

async function recoverPushAfterRemoteRejection(
  branch: string,
  pushCommand: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fetch = await runShell(`git fetch origin ${quoteGitRef(branch)}`);
  if (fetch.exitCode !== 0) {
    throw new Error(
      `git fetch origin ${branch} failed before push retry: ${fetch.stderr || fetch.stdout}`,
    );
  }

  // Do not force after fetching: the lease is now fresh, so --force-with-lease
  // would silently drop commits pushed to this branch since our checkout.
  // Integrate the fetched commits instead, then retry a plain push.
  const integrate = await runShell(
    `git merge --no-edit ${quoteGitRef(`origin/${branch}`)}`,
  );
  if (integrate.exitCode !== 0) {
    throw new Error(
      `git push was rejected and origin/${branch} could not be integrated: ${integrate.stderr || integrate.stdout}`,
    );
  }

  return runShell(pushCommand);
}

export async function pushBranch(branch: string): Promise<void> {
  const pushCommand = `git push -u origin ${quoteGitRef(branch)}`;
  const maxAttempts = getPushMaxAttempts();
  const baseDelayMs = getPushRetryBaseDelayMs();

  let push = await runShell(pushCommand);
  let attempts = 1;

  // Retry transient network errors with exponential backoff.
  while (
    attempts < maxAttempts &&
    push.exitCode !== 0 &&
    !isNonFastForwardPushRejection(push.stderr) &&
    isNetworkPushError(push.stderr)
  ) {
    await sleep(baseDelayMs * 2 ** (attempts - 1));
    push = await runShell(pushCommand);
    attempts += 1;
  }

  if (push.exitCode !== 0 && isNonFastForwardPushRejection(push.stderr)) {
    push = await recoverPushAfterRemoteRejection(branch, pushCommand);
    if (push.exitCode !== 0) {
      throw new Error(`git push failed: ${push.stderr}`);
    }
    return;
  }

  if (push.exitCode !== 0) {
    const label = attempts === 1 ? "attempt" : "attempts";
    throw new Error(
      `git push failed after ${attempts} ${label}: ${push.stderr}`,
    );
  }
}

export type CommitAndPushResult =
  | { status: "pushed"; commitsAhead: number }
  /**
   * Nothing was committed and nothing is ahead of the probed range.
   * `remoteBranchExists` distinguishes a legitimate re-run whose branch is
   * already pushed (`true`) from a session that produced nothing at all
   * (`false`, i.e. the branch does not exist on the remote either).
   */
  | { status: "noChanges"; remoteBranchExists: boolean };

export async function commitAndPushBranch(
  branch: string,
  message: string,
  options: { baseBranch: string },
): Promise<CommitAndPushResult> {
  const baseBranch = options.baseBranch;

  const committed = await commitAll(message);

  const remoteRef = `origin/${branch}`;
  const remoteRefExists =
    (await runShell(`git rev-parse --verify --quiet ${remoteRef}`)).exitCode ===
    0;
  const range = `${remoteRefExists ? remoteRef : `origin/${baseBranch}`}..HEAD`;

  const aheadResult = await runShell(`git rev-list --count ${range}`);
  if (aheadResult.exitCode !== 0) {
    throw new Error(
      `commitAndPushBranch: git rev-list --count failed for range ${range} (exit ${aheadResult.exitCode}, committed=${committed}): ${aheadResult.stderr.trim()}. ` +
        `Ensure origin/${baseBranch} is fetched (not a shallow clone missing the ref). ` +
        `Aborting before push so the unresolvable range is surfaced; any commit created in this run was not pushed.`,
    );
  }
  // ahead was measured after commitAll, so any commit created in this run is already included in ahead.
  const ahead = parseInt(aheadResult.stdout.trim(), 10) || 0;

  console.log(
    `commitAndPushBranch: committed=${committed} ahead=${ahead} range=${range} remoteExists=${remoteRefExists}`,
  );

  if (committed || ahead > 0) {
    await pushBranch(branch);
    return { status: "pushed", commitsAhead: ahead };
  }

  // Nothing to push from this run. A missing local `origin/<branch>` ref does not
  // prove the branch is absent from the remote — the ref only appears after a
  // fetch of that branch — so ask the remote before reporting "never pushed".
  let remoteBranchExists = remoteRefExists;
  if (!remoteRefExists) {
    const probe = await runShell(
      `git ls-remote --exit-code --heads origin ${JSON.stringify(branch)}`,
    );
    // `ls-remote --exit-code` uses exit code 2 for "no matching refs"; any other
    // non-zero code means the probe itself failed (network/auth/DNS), which is
    // not evidence that the branch is absent.
    remoteBranchExists = probe.exitCode === 0;
    if (probe.exitCode !== 0 && probe.exitCode !== 2) {
      console.warn(
        `commitAndPushBranch: git ls-remote failed for ${branch} (exit ${probe.exitCode}): ${probe.stderr.trim()}. Assuming the branch is not on the remote.`,
      );
    }
  }

  return { status: "noChanges", remoteBranchExists };
}

export async function createPullRequest(
  title: string,
  body: string,
  branch: string,
  base?: string,
): Promise<{ url: string; number: number }> {
  const prTarget = base ?? loadAgentConfig().git.pr_target;
  const tempDir = await mkdtemp(join(tmpdir(), "agent-pr-"));
  const bodyPath = join(tempDir, "body.md");

  try {
    await writeFile(bodyPath, body, "utf8");

    const result = await runGh(
      `gh pr create --title ${JSON.stringify(title)} --body-file ${JSON.stringify(bodyPath)} --head ${branch} --base ${prTarget}`,
    );
    if (result.exitCode !== 0) {
      const existingUrl = result.stderr.match(
        /https:\/\/github\.com\/[^\s]+\/pull\/\d+/,
      )?.[0];
      if (existingUrl) {
        const prNumber = extractPRNumberFromUrl(existingUrl);
        return { url: existingUrl, number: prNumber };
      }
      throw new Error(`gh pr create failed: ${result.stderr}`);
    }

    const url = result.stdout.trim();
    const prNumber = extractPRNumberFromUrl(url);
    return { url, number: prNumber };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function extractPRNumberFromUrl(url: string): number {
  const match = url.match(/\/pull\/(\d+)$/);
  if (!match) {
    throw new Error(`Could not extract PR number from URL: ${url}`);
  }
  return parseInt(match[1], 10);
}

export async function findOpenPullRequestForBranch(
  branch: string,
): Promise<{ url: string; number: number } | null> {
  const result = await runGh(
    `gh pr list --head ${JSON.stringify(branch)} --state open --json number,url --limit 1`,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `findOpenPullRequestForBranch: gh pr list failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
  const trimmed = result.stdout.trim();
  if (!trimmed || trimmed === "[]") {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Array<{
      number: number;
      url: string;
    }>;
    const first = parsed[0];
    if (!first?.url || first.number == null) {
      return null;
    }
    return { url: first.url, number: first.number };
  } catch {
    return null;
  }
}
