// The start of the Gateway. The environment is checked first, with
// nothing else loaded: the other files read their settings when they
// are loaded, and a fault found there would come out as a stack trace.
import {
  ConfigError,
  loadConfig,
  unknownVariables
} from "./settings.js";
import { refuseStart } from "./start.js";

const unknown = unknownVariables(process.env);

if (unknown.length > 0) {
  // Names only: a value can be anything.
  refuseStart("unknown_variables", { variables: unknown });
}

try {
  loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;

  // The variable and the rule it broke, never the value.
  refuseStart("invalid_setting", { setting: error.message });
}

await import("./main.js");
