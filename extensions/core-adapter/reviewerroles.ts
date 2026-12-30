import type { MergedConfig } from "./config.ts";
import { listOf, writtenModel } from "./modellist.ts";
import { configFingerprint, ReloadingConfig } from "./openprs.ts";
import { reviewerModels } from "./reviewerpick.ts";
import { childRoleIds, type RoleResolution } from "./roles.ts";

/** A successful provider switch already paid for this load; it can also serve the live list. */
export type SnapshotRoles = RoleResolution & { loaded?: MergedConfig };

/** The reviewer fields alone are live. Each provider keeps its own last accepted list. */
export class LiveReviewerRoles {
  private readonly byProvider = new Map<string | undefined, ReloadingConfig<MergedConfig>>();
  private errors: ReadonlySet<string>;
  private rejected: string | undefined;
  private notice: string | undefined;
  private list: string;
  private readonly agentDir: string;
  private readonly load: (provider: string | undefined) => Promise<MergedConfig>;
  private readonly listChanged: () => void;

  constructor(agentDir: string, provider: string | undefined, initial: MergedConfig, load: (provider: string | undefined) => Promise<MergedConfig>, listChanged: () => void) {
    this.agentDir = agentDir;
    this.load = load;
    this.listChanged = listChanged;
    this.errors = new Set(initial.errors);
    this.byProvider.set(provider, this.cache(provider, initial));
    this.list = JSON.stringify(reviewerModels(initial.roles.reviewer?.model));
  }

  private accept(next: MergedConfig, cached: boolean): boolean {
    if (next.source !== "cli" || next.errors.some((e) => !this.errors.has(e))) {
      const print = configFingerprint(this.agentDir);
      if (print !== this.rejected) {
        this.rejected = print;
        this.notice = `pi-foreman: reviewer config reload rejected; using ${cached ? "the last good reviewer list" : "reviewer settings from the readable layers"}. Fix foreman.json or the overlay and retry.`;
      }
      return false;
    }
    this.errors = new Set(next.errors);
    return true;
  }

  private cache(provider: string | undefined, config: MergedConfig): ReloadingConfig<MergedConfig> {
    return new ReloadingConfig(this.agentDir, { ...config }, () => this.load(provider), (next) => this.accept(next, true));
  }

  async read(mapped: SnapshotRoles): Promise<RoleResolution> {
    if (mapped.source !== "cli") return mapped;
    const { provider, loaded } = mapped;
    let cfg = this.byProvider.get(provider);
    if (cfg) await cfg.refresh(loaded && (() => Promise.resolve(loaded)));
    else {
      const next = loaded ?? await this.load(provider);
      if (this.accept(next, false)) this.byProvider.set(provider, cfg = this.cache(provider, next));
    }
    const { model, thinking } = (cfg?.current().roles ?? mapped.roles).reviewer ?? {};
    const list = JSON.stringify(reviewerModels(model));
    if (this.list !== list) {
      this.list = list;
      this.listChanged();
    }
    return { ...mapped, roles: { ...mapped.roles, reviewer: { ...mapped.roles.reviewer, model, thinking } } };
  }

  childListsChanged(previous: RoleResolution["roles"], next: RoleResolution["roles"]): void {
    const signature = (roles: RoleResolution["roles"]) => JSON.stringify(childRoleIds(roles).sort().flatMap((role) => {
      const entries = role === "reviewer" ? [] : listOf(roles[role]).map(writtenModel);
      return entries.length > 0 ? [[role, entries]] : [];
    }));
    if (signature(previous) !== signature(next)) this.listChanged();
  }

  takeNotice(notes: string[]): void {
    if (this.notice) notes.push(this.notice);
    this.notice = undefined;
  }
}
