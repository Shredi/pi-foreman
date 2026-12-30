// Shared by the adapter and the installer (which runs without TypeScript support).
export const THINKING = /** @type {const} */ (["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** @typedef {(typeof THINKING)[number]} Thinking */

/** @param {string} model @returns {{base: string, level: Thinking | null}} */
export function splitLevel(model) {
  const i = model.lastIndexOf(":");
  const suffix = /** @type {Thinking} */ (model.slice(i + 1));
  if (i >= 0 && THINKING.includes(suffix)) return { base: model.slice(0, i), level: suffix };
  return { base: model, level: null };
}

/** Trim, split thinking, and qualify a bare model with the provider of the map that names it.
 * @param {string} ref @param {string} mapProvider
 */
export function modelRef(ref, mapProvider) {
  const { base, level } = splitLevel(ref.trim());
  const slash = base.indexOf("/");
  const provider = slash > 0 ? base.slice(0, slash) : mapProvider;
  const id = slash > 0 ? base.slice(slash + 1) : base;
  const qualified = provider ? `${provider}/${id}` : id;
  return { provider, id, base: qualified, level, rung: level ? `${qualified}:${level}` : qualified };
}

/** A role-map ref permits surrounding spaces, not internal whitespace or any control/format character.
 * @param {unknown} ref @returns {ref is string}
 */
export function validModelRef(ref) {
  return typeof ref === "string" && !/[\p{Cc}\p{Cf}]/u.test(ref) && !/\s/u.test(ref.trim()) &&
    !!modelRef(ref, "").id && !ref.trimStart().startsWith("/");
}
