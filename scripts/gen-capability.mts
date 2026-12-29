/**
 * Build an MCP capability index from an `x-agents` OpenAPI spec.
 *
 * Reads a PLAIN LOCAL FILE (the bundled spec that still carries `x-agents`) and writes the
 * capability-index JSON the server loads. It fetches and clones nothing — obtaining the spec
 * is CI's job, not this tool's.
 *
 *   npm run gen:capability -- --spec <path> [--product <key>] [--out <file>] \
 *                             [--version <v>] [--build-id <id>]
 *
 *   --spec      path to the bundled OpenAPI spec (required)
 *   --product   override the product key (default: root x-agents.product)
 *   --out       write the index here (default: stdout)
 *   --version   envelope version string (default: 0.1-xagents)
 *   --build-id  envelope build_id (default: xagents_<utc>)
 *
 * Local dev loop:
 *   npm run gen:capability -- --spec path/to/openapi.yaml --product tm \
 *       --out .local-capability/tm.capability-index.json
 *   CAPABILITY_REGISTRY_INDEX_DIR=./.local-capability npm run dev
 */
import { writeFileSync } from "node:fs";
import { buildIndex, regionalHostReport, TransformError } from "./lib/mcp-transform.js";
import { loadSpecFile, rootBlock, isDict } from "./lib/x-agents.js";

interface Args {
  spec?: string;
  product?: string;
  out?: string;
  version?: string;
  buildId?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  const map: Record<string, keyof Args> = {
    "--spec": "spec",
    "--product": "product",
    "--out": "out",
    "--version": "version",
    "--build-id": "buildId",
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const key = map[flag];
    if (!key) throw new TransformError(`unknown argument ${JSON.stringify(token)}`);
    const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (value === undefined) throw new TransformError(`${flag} needs a value`);
    args[key] = value;
  }
  return args;
}

function main(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`error: ${(err as Error).message}\n`);
    return 2;
  }
  if (!args.spec) {
    process.stderr.write("error: --spec <path> is required\n");
    return 2;
  }

  const spec = loadSpecFile(args.spec);
  let index;
  try {
    index = buildIndex(spec, {
      product: args.product,
      buildId: args.buildId,
      version: args.version ?? "0.1-xagents",
    });
  } catch (err) {
    if (err instanceof TransformError) {
      process.stderr.write(`error: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  const text = JSON.stringify(index, null, 2);
  if (args.out) writeFileSync(args.out, text + "\n");
  else process.stdout.write(text + "\n");

  const root = rootBlock(spec);
  const productKey =
    args.product ?? (isDict(root) && typeof root["product"] === "string" ? root["product"] : "");
  const product = (index as Record<string, unknown>)[productKey] as
    | { capabilities?: unknown[]; entities?: Record<string, unknown> }
    | undefined;
  const caps = product?.capabilities?.length ?? 0;
  const entities = product ? Object.keys(product.entities ?? {}).length : 0;
  process.stderr.write(
    `[gen:capability] ${caps} capabilities, ${entities} entities for product ${JSON.stringify(productKey)}\n`,
  );
  for (const line of regionalHostReport(spec)) {
    process.stderr.write(`[gen:capability] note: ${line}\n`);
  }
  return 0;
}

process.exit(main(process.argv.slice(2)));
