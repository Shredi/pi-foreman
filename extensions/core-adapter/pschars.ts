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

export function psTypographicDash(c?: string): boolean {
  const cp = c?.charCodeAt(0) ?? -1;
  return cp >= 0x2013 && cp <= 0x2015;
}
