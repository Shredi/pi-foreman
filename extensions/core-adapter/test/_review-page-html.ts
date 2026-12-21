export function scriptBody(html: string, openingTag: string): string | undefined {
  const open = html.indexOf(openingTag);
  if (open === -1) return undefined;
  const start = open + openingTag.length;
  const end = html.indexOf("</script>", start);
  return end === -1 ? undefined : html.slice(start, end);
}
