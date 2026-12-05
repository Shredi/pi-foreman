// Shared test helper for the adapter tests: wait for a state, never for a fixed time. The installer tree (Node 22, no type stripping) cannot import a .ts file; it has its own local until/waitFor helpers.
export async function waitFor(
  predicate: () => unknown,
  { timeoutMs = 10_000, intervalMs = 20, what = "condition" }: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: ${what} not met within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
