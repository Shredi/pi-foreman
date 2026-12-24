type Cleanup = () => unknown;
type Env = Record<string, string | undefined>;
type Hook = { after(fn: () => void | Promise<void>): void };
type Steps = (restoreEnv: Cleanup) => Cleanup[];
type EnvEntries = Iterable<[string, string | undefined]>;
type Batch = { pending: Cleanup[]; original: Map<string, string | undefined>; errors: unknown[] };
const batches = new WeakMap<Hook, Batch>();

export function restoreRigEnv(entries: EnvEntries): void {
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export async function runRigCleanup(steps: Steps, env: EnvEntries, errors: unknown[]): Promise<void> {
  for (const step of steps(() => restoreRigEnv(env))) {
    try { await step(); } catch (error) { errors.push(error); }
  }
}

export function reportRigErrors(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join("\n"));
}

/** Keep one hook per rig, preserving the position of hooks registered by the test. */
export function rigTeardown(t: Hook, saved: Env, steps: Steps): void {
  // The pending list also lets the final hook run earlier cleanups if the caller only kept that hook.
  const batch: Batch = batches.get(t) ?? { pending: [], original: new Map(), errors: [] };
  batches.set(t, batch);
  for (const [key, value] of Object.entries(saved)) if (!batch.original.has(key)) batch.original.set(key, value);
  // Intermediate hooks see the old FIFO restores. After the last rig, restore the
  // first saved value of each key, not the environment left by an earlier rig.
  const cleanup = () => runRigCleanup(steps, batch.pending.length === 0 ? batch.original : Object.entries(saved), batch.errors);
  batch.pending.push(cleanup);
  t.after(async () => {
    const index = batch.pending.indexOf(cleanup);
    if (index < 0) return;
    for (let i = 0; i <= index; i++) await batch.pending.shift()?.();
    // Node skips later after hooks if one throws. Report only after every rig has finished.
    if (batch.pending.length) return;
    batches.delete(t);
    reportRigErrors(batch.errors);
  });
}
