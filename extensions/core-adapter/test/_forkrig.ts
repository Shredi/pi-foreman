// A stand-in for the GitHub API of one fork: me/fork of them/source.
import type { Get, GitHubAnswer } from "../forksource.ts";

export const PIN = "0123456789abcdef0123456789abcdef01234567";

export interface Fake {
  parent?: string;
  branch?: string;
  /** `ahead_by` by branch or tag name. */
  ahead?: Record<string, number>;
  releases?: Record<string, unknown>[];
  /** A release list given as it is. */
  raw?: unknown;
  /** Replaces one answer: by "repo", "releases" or "compare:<ref>"; "throw" is a transport error. */
  fail?: Record<string, Partial<GitHubAnswer> | "throw">;
}

export function github(fake: Fake = {}): { get: Get; paths: string[] } {
  const paths: string[] = [];
  const get: Get = async (path) => {
    paths.push(path);
    const ref = /\/compare\/[^:]+:[^:]+:([^?]+)\?/.exec(path)?.[1];
    const call = ref !== undefined ? `compare:${decodeURIComponent(ref)}` : path.includes("/releases?") ? "releases" : "repo";
    const fail = fake.fail?.[call];
    if (fail === "throw") throw new TypeError("fetch failed");
    const doc = ref !== undefined ? { ahead_by: fake.ahead?.[decodeURIComponent(ref)] ?? 0 }
      : call === "releases" ? fake.raw ?? (fake.releases ?? []).map((r) => ({ draft: false, prerelease: false, ...r }))
        : { fork: true, parent: { full_name: fake.parent ?? "them/source", default_branch: fake.branch ?? "main" } };
    return { status: 200, remaining: "59", body: JSON.stringify(doc), ...fail };
  };
  return { get, paths };
}
