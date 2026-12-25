import { readFileSync } from "node:fs";

export const readSource = (file: string | URL) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
