import { after } from "node:test";

type Cleanup = () => unknown;
type Env = Record<string, string | undefined>;
type Hook = { after(fn: () => void | Promise<void>): void };
type Batch = { pending: Cleanup[]; original: Map<string, string | undefined>; errors: unknown[] };
const batches = new WeakMap<object, Batch>();

/** Keep one hook per rig, preserving the position of hooks registered by the test. */
export function rigTeardown(t: Hook, saved: Env, steps: (restoreEnv: Cleanup) => Cleanup[]): void {
  // Some file-scoped rigs each wrap the same top-level after in a new object.
  const context = t.after === after ? after : t;
  // The pending list also lets the final hook run earlier cleanups if the caller only kept that hook.
  const batch: Batch = batches.get(context) ?? { pending: [], original: new Map(), errors: [] };
  batches.set(context, batch);
  for (const [key, value] of Object.entries(saved)) if (!batch.original.has(key)) batch.original.set(key, value);
  const cleanup = async () => {
    // Intermediate hooks see the old FIFO restores. After the last rig, restore the
    // first saved value of each key, not the environment left by an earlier rig.
    const env = batch.pending.length === 0 ? batch.original : Object.entries(saved);
    for (const step of steps(() => {
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    })) {
      try { await step(); } catch (error) { batch.errors.push(error); }
    }
  };
  batch.pending.push(cleanup);
  t.after(async () => {
    const index = batch.pending.indexOf(cleanup);
    if (index < 0) return;
    for (let i = 0; i <= index; i++) await batch.pending.shift()?.();
    // Node skips later after hooks if one throws. Report only after every rig has finished.
    if (batch.pending.length) return;
    batches.delete(context);
    const { errors } = batch;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join("\n"));
  });
}
