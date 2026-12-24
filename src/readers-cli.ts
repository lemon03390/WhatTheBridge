// The command of the image for the reading places of whats_new:
//
//   node dist/readers-cli.js list
//   node dist/readers-cli.js forget <link> [<reader>]
//
// ./setup.sh readers runs it (quickstart/). See readers.ts.

import { runReaders } from "./readers.js";

process.exitCode = await runReaders(process.argv.slice(2), process.env, {
  out: line => { process.stdout.write(`${line}\n`); },
  err: line => { process.stderr.write(`${line}\n`); }
});
