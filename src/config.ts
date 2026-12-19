// The settings of this process, read once from its environment. The
// rules are in settings.ts. index.ts checks the environment before
// this file is loaded, so a fault there is reported in one line.
import { loadConfig } from "./settings.js";

export * from "./settings.js";

export const config = loadConfig(process.env);
