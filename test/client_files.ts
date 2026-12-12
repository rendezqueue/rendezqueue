import { readdirSync } from "node:fs";
import { resolve } from "node:path";

const dir = resolve("dist/src");
export const clientFiles = Object.fromEntries(readdirSync(dir)
  .filter(name => name.endsWith(".js"))
  .map(name => ["/src/" + name, resolve(dir, name)]));
