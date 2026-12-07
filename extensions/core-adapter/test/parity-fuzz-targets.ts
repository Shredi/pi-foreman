// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// Empty today: a port step adds its function here, next to the module's parity test.

export interface FuzzTarget {
  /** Name for --target. */
  name: string;
  /** The Python module, relative to the repository root (also the module `scripts/parity_cov.mjs` credits the inputs to). */
  file: string;
  /** A function of one string argument that returns a JSON-able value or raises. */
  func: string;
  /** The ported function: returns the same value, or throws an error whose class name is the Python exception's name. */
  ts: (input: string) => unknown;
  /** Alphabet classes to draw from (default: all). */
  classes?: readonly import("./_fuzz-gen.ts").FuzzClass[];
  /** The function works on path text; for port steps that pick classes, not read by the runner. */
  touchesPaths?: boolean;
}

export const TARGETS: FuzzTarget[] = [];
