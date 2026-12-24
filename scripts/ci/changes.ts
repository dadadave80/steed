// SPDX-License-Identifier: GPL-3.0-only
// Compare the trees CI actually tests. A rename affects both owners.
type Event = {
  before?: string;
  deleted?: boolean;
  pull_request?: { base: { sha: string } };
  merge_group?: { base_sha: string };
  repository?: { default_branch: string };
};

export function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { stderr: "pipe" });
  if (!result.success) throw new Error(`git ${args[0]} failed`);
  return result.stdout.toString();
}

export function changes(event: string, payload: Event, read = git): string[] | null {
  if (event === "workflow_dispatch") return null;
  if (event === "push" && payload.deleted) return [];
  try {
    let base = payload.pull_request?.base.sha ?? payload.merge_group?.base_sha ?? payload.before;
    // A first branch push has no "before". Compare to its fork point, never
    // just HEAD^ (the push can contain many commits).
    if (event === "push" && base === "0".repeat(40)) {
      const branch = payload.repository?.default_branch;
      if (!branch) return null;
      base = read("merge-base", "--all", "HEAD", `refs/remotes/origin/${branch}`).trim();
      if (base === read("rev-parse", "HEAD").trim()) return null;
    }
    if (!base || !/^[a-f0-9]{40}$/.test(base)) return null;
    return read("diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--")
      .split("\0")
      .filter(Boolean);
  } catch {
    // The old tip of a force-push may no longer be reachable from a ref.
    console.warn("Comparison base unavailable. Selecting every check.");
    return null;
  }
}
