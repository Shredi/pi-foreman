import { basename, join } from "node:path";

export function artifactPath(directory: string, name: string): string | null {
  if (name === "" || name === "." || name === ".." || basename(name) !== name || /[\\/:]/.test(name)) {
    return null;
  }
  return join(directory, name);
}
