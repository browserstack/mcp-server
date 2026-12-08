import dotenv from "dotenv";

/**
 * Load environment variables from a dotenv file only when one is named explicitly
 * through `DOTENV_CONFIG_PATH`.
 *
 * The stdio server is routinely launched with its working directory set to whatever
 * project the host happens to have open, so its configuration is taken from the process
 * environment the host provides rather than from a file that merely sits in that
 * directory. An operator who wants to keep settings in a file points at it explicitly
 * with `DOTENV_CONFIG_PATH`.
 *
 * This runs as an import side effect (see `index.ts`) so that it completes before any
 * module reads `process.env` at evaluation time (e.g. `config.ts`).
 *
 * `quiet: true` keeps dotenv from writing its load banner to stdout: the stdio
 * transport uses stdout as the JSON-RPC channel, so any non-protocol line emitted
 * before the handshake would corrupt it.
 */
export function loadEnv(env: NodeJS.ProcessEnv = process.env): void {
  const configPath = env.DOTENV_CONFIG_PATH?.trim();
  if (configPath) {
    const result = dotenv.config({
      path: configPath,
      processEnv: env,
      quiet: true,
    });
    if (result.error) {
      // Surface an unreadable file on stderr so the operator is not left chasing
      // the later "… is required" error. Never stdout: that is the stdio
      // transport's JSON-RPC channel.
      console.error(
        `DOTENV_CONFIG_PATH=${configPath} could not be read: ${result.error.message}`,
      );
    }
  }
}

loadEnv();
