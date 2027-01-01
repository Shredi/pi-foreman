// PowerShell CharTraits character classes. CR and LF are line ends, not white space.
export function psSingleQuote(c?: string): boolean {
  const cp = c?.charCodeAt(0) ?? -1;
  return cp === 0x27 || (cp >= 0x2018 && cp <= 0x201b);
}

export function psDoubleQuote(c?: string): boolean {
  const cp = c?.charCodeAt(0) ?? -1;
  return cp === 0x22 || (cp >= 0x201c && cp <= 0x201e);
}

export function psWhiteSpace(c?: string): boolean {
  const cp = c?.charCodeAt(0) ?? -1;
  return cp === 0x20 || cp === 0x09 || cp === 0x0b || cp === 0x0c || cp === 0x85 || cp === 0xa0 || cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) || cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000;
}

/** Behind these characters, whether `#` starts a comment depends on PowerShell's parsing mode. */
const gluedComment = (c: string): boolean => ",=+]>".includes(c) || psSingleQuote(c) || psDoubleQuote(c);

/** A comment starts here outside quotes: `<#`, or `#` at a word boundary or after a glued character in the additional reading. */
export function psCommentStart(src: string, i: number, glued = false, word = false): boolean {
  if (src[i] === "<") return src[i + 1] === "#";
  if (src[i] !== "#") return false;
  const before = src[i - 1];
  return i === 0 || (!word && (psWhiteSpace(before) || "\r\n;&|(){}".includes(before))) || (glued && gluedComment(before));
}

/** Use the spaced reading first, and add the glued reading only if the line needs it. */
export function psCommentReadings(line: string): ("spaced" | "glued")[] {
  let i = line.indexOf("#");
  if (i < 0) return [];
  for (; i >= 0; i = line.indexOf("#", i + 1)) if (i > 0 && gluedComment(line[i - 1])) return ["spaced", "glued"];
  return ["spaced"];
}

/** The index behind the comment: the line end, or just after the `#>` of a block comment. */
export function psCommentEnd(src: string, i: number): number {
  if (src[i] === "<") {
    const end = src.indexOf("#>", i + 2);
    return end < 0 ? src.length : end + 2;
  }
  while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
  return i;
}

export function psTypographicDash(c?: string): boolean {
  const cp = c?.charCodeAt(0) ?? -1;
  return cp >= 0x2013 && cp <= 0x2015;
}
