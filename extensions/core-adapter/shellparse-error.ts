/** V8 reports stack overflow as a RangeError or, in the regexp engine, a SyntaxError. */
export const isStackOverflow = (e: unknown): boolean => e instanceof RangeError || (e instanceof SyntaxError && /Stack overflow/.test(e.message));

/** A parser nesting limit means the shell text is unread, not that it fails to run. */
export const nestingCut = (script?: { errors?: readonly { message?: string }[] }): boolean =>
  script?.errors?.some((e) => /nesting depth exceeded/.test(e.message ?? "")) === true;

export const markTooDeep = (out: object[]): void => {
  Object.defineProperty(out[out.length - 1], "tooDeep", { value: true, enumerable: false });
};
