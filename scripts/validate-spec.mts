/**
 * Validate the `x-agents` blocks of an OpenAPI spec before building a capability index from it.
 *
 * Reads a PLAIN LOCAL FILE, the same bundled spec `gen:capability` reads, and prints one line
 * per finding. It fetches and clones nothing.
 *
 *   npm run validate:spec -- --spec <path> [--product <key>]
 *   npm run validate:spec -- --list-checks
 *
 *   --spec         path to the bundled OpenAPI spec (required unless --list-checks)
 *   --product      the product key the spec is expected to carry (a mismatch is a warning)
 *   --list-checks  print every check id, its level and what it checks, then exit
 *
 * Exit code: 0 when no check fails (warnings do not fail), 1 when at least one error is found,
 * 2 when the spec cannot be read or parsed at all, or the arguments are wrong.
 *
 * A spec that exits 0 here is one `gen:capability` builds a non-empty index from.
 */
import { runCli } from "./lib/x-agents-validate.js";

// Set the exit code and let the process end on its own, so a long report is never cut short.
process.exitCode = runCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
