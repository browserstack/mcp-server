/**
 * The tool surface: four discovery tools plus ONE invoke tool.
 *
 * Discovery is deliberately two steps. `searchCapability` returns a shortlist — enough to
 * CHOOSE — and `describeCapability` returns the contract for the one chosen. Parameters and
 * response shapes are 86% of a full record and are needed once, not eight times: measured
 * over eight queries, ~8.6k tokens a search becomes ~1.1k, and even describing every result
 * still costs less than the single fat call did.
 *
 * ONE invoke tool means one set of MCP annotations, so they describe the whole surface
 * honestly: it can write (not read-only) and it can never delete, because destructive
 * endpoints are refused before binding. Write consent therefore rests on `user_permission`
 * enforced HERE rather than on a client-side hint — which is the one thing a separate
 * read/write tool pair was buying.
 */

import {
  McpServer,
  RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { signRouting, readRouting } from "./routing-token.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import logger from "../../logger.js";
import {
  MCPEventExtras,
  skillExtras,
  trackMCP,
} from "../../lib/instrumentation.js";
import { RegionProbeError } from "../../lib/error.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { GroupedArguments, replacedFixed, withoutFixed } from "./bind.js";
import { indexPaths, isEnabled, resolveBaseUrl } from "./config.js";
import { redact } from "./redact.js";
import { Credentials, Transport, fetchTransport } from "./egress.js";
import {
  CapabilityRegistry,
  InvocationError,
  isReadOnly,
  ResponseSelection,
  resolveResponses,
} from "./index-loader.js";
import { sharedRegistry } from "./shared-registry.js";
import { assertSelectable, narrowResponse } from "./narrow.js";
import { invokeWithFallbacks } from "./fallback.js";
import { invoke, type InvokeResult } from "./resolve.js";
import { FP_LOCAL_HANDLERS } from "../accessiblity-utils/fp-memory-actions.js";
import {
  agentHandle,
  agentHandoff,
  agentSummary,
  agentToolName,
  agentsOf,
  matchAgents,
} from "./agents.js";
import { isEnabled as askIsEnabled } from "../ask-browserstack/config.js";
import { PRODUCTS as ASK_PRODUCTS } from "../ask-browserstack/types.js";
import { decodedLength, detachImage, noteImage } from "./media.js";
import { maybeCompressBase64 } from "../../lib/image.js";
import { answerContent } from "./answer.js";
import {
  ambiguousProducts,
  productAnchors,
  isBrowseQuery,
  searchCapabilities,
  servedBy,
  singular,
  terms,
  unreadable,
  vocabularyOf,
} from "./search.js";
import {
  importedEntity,
  importedSlice,
  resolveImports,
  type ResolvedImport,
} from "./imports.js";
import { Mode, guidanceLines } from "./types.js";

export const PERMISSION_VALUES = ["not_asked", "granted", "denied"] as const;

/**
 * The search-side twin of `user_permission`: did a human choose the product, or did you?
 *
 * No `denied`. A refused write is a thing the caller must not do; a refused product choice
 * is not a state — the user either named one, in which case you search it, or has not been
 * asked, in which case there is nothing to search yet.
 */
export const PRODUCT_CHOICE_VALUES = ["not_asked", "user_confirmed"] as const;

export interface RegistryDeps {
  registry: CapabilityRegistry;
  /**
   * Per-product base URL. Never baked into the artifact — it is environment AND account
   * specific: tm is region-sharded, so this is resolved per call, not once at startup.
   */
  baseUrlFor: (product: string, host?: string) => Promise<string>;
  credentialsFor: () => Credentials;
  transport?: Transport;
  /**
   * Whether a product's BrowserStack AI agents may be advertised. Absent means never: an
   * agent the client is told about but cannot reach through askBrowserStackAI is worse
   * than no hint at all, because the CRUD route it displaced still worked.
   */
  agentsEnabled?: (product: string) => boolean;
  /**
   * A capability this server runs itself instead of calling its endpoint, because one call
   * spans two stores (web_accessibility's false-positive memory: the entry in the product,
   * the learning in the user's Atlas memory). It runs after every check an endpoint call
   * passes (resolution, binding, consent, change summary) and answers in invoke()'s shape,
   * so the answer, telemetry and refusals are the same either way. Absent means none.
   */
  localHandlerFor?: (
    product: string,
    name: string | undefined,
  ) => ((args: GroupedArguments) => Promise<InvokeResult>) | undefined;
}

/** What loaded, and how much of it this surface withholds. */
function announceLoad(registry: CapabilityRegistry): void {
  const loaded = registry.buildInfo();
  logger.info(
    "capability registry loaded: %d product(s) — %s",
    registry.productNames().length,
    registry
      .productNames()
      .map(
        (name) =>
          `${name} build ${loaded[name]?.build_id || "?"}` +
          (loaded[name]?.version ? ` v${loaded[name].version}` : ""),
      )
      .join(", "),
  );
  // WITHHELD CAPABILITIES ARE LOGGED, because they are otherwise undetectable from
  // outside: the flag's whole job is to make them invisible, so the count at startup is
  // the only place an operator can see that the surface is smaller than the artifact.
  if (isReadOnly()) {
    logger.info(
      "capability registry is read-only (CAPABILITY_REGISTRY_READ_ONLY): writes and deletes are withheld",
    );
  }
  const withheld = registry.disabledCounts();
  if (Object.keys(withheld).length) {
    logger.info(
      "capability registry withholding disabled capabilities: %s",
      Object.entries(withheld)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => `${name} ${count}`)
        .join(", "),
    );
  }
}

/**
 * The tool-adder the server factory calls.
 *
 * Registers NOTHING when the artifact is absent or unreadable, rather than throwing: a
 * missing index is a packaging problem, and taking the whole MCP server down with it would
 * remove every other product's tools too. The reason is logged so it is not silent.
 */
export function addCapabilityRegistryToolsFromConfig(
  server: McpServer,
  config: BrowserStackConfig,
): Record<string, RegisteredTool> {
  if (!isEnabled()) {
    logger.info("capability registry disabled by CAPABILITY_REGISTRY_DISABLED");
    return {};
  }
  const files = indexPaths();
  if (files.length === 0) {
    logger.warn(
      "capability registry index not found; its tools are not registered. Set " +
        "CAPABILITY_REGISTRY_INDEX_DIR, or ship capabilities/<product>.capability-index.json " +
        "at the package root.",
    );
    return {};
  }
  let registry: CapabilityRegistry;
  let fresh: boolean;
  try {
    // ONE COPY PER PROCESS, not one per server. A hosted deployment builds a server for
    // every request, and reading and parsing the index each time was most of what that
    // cost. See `shared-registry.ts` for why sharing it across callers is safe.
    ({ registry, loaded: fresh } = sharedRegistry(files));
  } catch (error) {
    // One unreadable file fails the whole load on purpose (see `fromFiles`), so this is
    // the only place that decides the surface is absent, and it says why.
    logger.error(
      "capability registry index unusable (%s): %s",
      files.join(", "),
      error instanceof Error ? error.message : String(error),
    );
    return {};
  }
  // Said when the index is read, which is now once — not once per server built from it.
  if (fresh) announceLoad(registry);
  return addCapabilityRegistryTools(
    server,
    {
      registry,
      // The whole product bundle, not just its host: a region-sharded product declares
      // several candidates and the probe needs an endpoint from its own capabilities.
      baseUrlFor: (product, host) =>
        resolveBaseUrl(
          product,
          config,
          registry.index.products[product],
          undefined,
          host,
        ),
      // Read per call, not captured: the remote server rebuilds config per session, so a
      // captured credential would outlive the session it belongs to.
      credentialsFor: () => ({
        username: config["browserstack-username"],
        accessKey: config["browserstack-access-key"],
      }),
      // Read per call, like askBrowserStackAI's own kill switch, so flipping it hides the
      // agents too without a restart.
      agentsEnabled: (product) =>
        askIsEnabled() && (ASK_PRODUCTS as readonly string[]).includes(product),
      // Credentials read per call, as above.
      localHandlerFor: (product, name) => {
        const handler =
          product === "web_accessibility" && name
            ? FP_LOCAL_HANDLERS[name]
            : undefined;
        return handler
          ? (args) =>
              handler(args, {
                username: config["browserstack-username"],
                password: config["browserstack-access-key"],
              })
          : undefined;
      },
    },
    config,
  );
}

/** How much of an agent-only product's example request a query must cover. */
const AGENT_ONLY_MIN_COVERAGE = 0.75;

/**
 * What only an agent-only product's own requests say, needed before its agent is offered
 * over the product a request settled on. Coverage alone is not enough: "automation" and
 * "test case" are Test Management's words too, so "update automation status of test case
 * TC-123" covered LCA's "automate test case TC-123".
 *
 * For LCA: its name; or one of its agents' verbs leading the request, unless the request
 * is about something else LCA does not do. "Automate" is also a product's name, so
 * "Automate test sessions…" and "Automate test … failed, why?" are about that product,
 * "… with Playwright" asks for code, and "explore … for accessibility issues" is a scan.
 */
interface AgentOnlyEvidence {
  named: RegExp;
  verb: RegExp;
  notAbout: RegExp;
}
const AGENT_ONLY_EVIDENCE: Record<string, AgentOnlyEvidence> = {
  lca: {
    named: /\b(lca|low[- ]code)\b/i,
    verb: /^\W*(?:(?:please|can you|could you|now|then)\W+)*(automate|explore|crawl)\b/i,
    notAbout:
      /\b(sessions?|builds?|fail(?:s|ed|ing|ures?)?|why|accessibility|a11y|playwright|selenium|cypress|webdriverio|wdio|appium|puppeteer|code|scripts?)\b/i,
  },
};

/** Whether the request carries the product's own evidence (AGENT_ONLY_EVIDENCE). */
function hasAgentOnlyEvidence(product: string, query: string): boolean {
  const evidence = AGENT_ONLY_EVIDENCE[product];
  if (!evidence) return false;
  return (
    evidence.named.test(query) ||
    (evidence.verb.test(query) && !evidence.notAbout.test(query))
  );
}

/**
 * Titles for products whose index does not carry one yet.
 *
 * The infra indexes are authored here and declare `title`; tm, tra and loadtesting come
 * out of the products-os export, which does not emit it yet, and re-formatting three
 * 80k-line files to add one key was the wrong trade. These go away when the export does.
 */
const DEFAULT_TITLES: Record<string, string> = {
  tm: "Test Management",
  tra: "Test Reporting & Analytics",
  loadtesting: "Load Testing",
};

function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function failed(
  message: string,
  extra?: Record<string, unknown>,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, error: message, ...extra }),
      },
    ],
    isError: true,
  };
}

export function addCapabilityRegistryTools(
  server: McpServer,
  deps: RegistryDeps,
  config?: BrowserStackConfig,
): Record<string, RegisteredTool> {
  const { registry } = deps;
  const productNames = registry.productNames();

  /**
   * The `product` argument, typed to what this build actually carries.
   *
   * An enum rather than a free string, so the accepted values travel in the SCHEMA the
   * client validates against — the model sees them without spending a `listProducts` call,
   * and a typo is rejected before the handler runs instead of coming back as a tool error.
   * The set is fixed for the session because the index is read once at registration.
   */
  const productArg = () =>
    productNames.length > 0
      ? z.enum(productNames as [string, ...string[]])
      : z.string();

  /** "tm, loadtesting" — for prose that has to name them. */
  const productList = productNames.join(", ") || "none loaded";

  /** The agents a client may be pointed at for this product, gated on reachability. */
  const reachableAgents = (product: string) =>
    deps.agentsEnabled?.(product)
      ? registry.index.products[product]
      : undefined;

  /**
   * Products reached only through their agents (LCA), gated like the rest. They have no
   * capabilities, so they are not in `index.products` and nothing searches them; without
   * this, listProducts never named them and "automate tests" settled on whichever product
   * happened to own the word.
   */
  const reachableAgentProducts = () =>
    Object.entries(registry.agentProducts ?? {}).filter(
      ([name, bundle]) =>
        deps.agentsEnabled?.(name) && agentsOf(bundle).length > 0,
    );

  /**
   * The agents of `product` a request may be handed to, when it is served for another.
   *
   * A Test Management request that settles on tra is still Test Management's, and tra's
   * agents were written for tra's users. Which of them such a request may reach is what
   * the import says (`agents`), so it is a declaration and not a side effect of settling.
   * With no import between the two (the owner's own `serves_for`), nothing is narrowed.
   */
  const agentsFor = (product: string, servedFor?: string) => {
    const bundle = reachableAgents(product);
    if (!bundle || !servedFor) return bundle;
    const slice = importedSlice(registry.index.products, servedFor, product);
    if (!slice) return bundle;
    return {
      ...bundle,
      agents: agentsOf(bundle).filter((agent) =>
        slice.agents.includes(agent.name),
      ),
    };
  };

  // NO PRODUCT CATALOG IN ANY DESCRIPTION. listProducts used to restate every product's
  // trimmed summary in its own description — duplicating, as static context on every
  // single request, the exact thing the tool returns when called. Authored summaries are
  // also unbounded (loadtesting's runs to 470 characters) and change with the artifact,
  // so the prose went stale on its own. The names still travel in the `product` enum,
  // which is where a client can actually validate them.
  const transport = deps.transport || fetchTransport();
  const tools: Record<string, RegisteredTool> = {};

  /** Instrumentation in the house style, and never fatal to the call it wraps. */
  const track = (name: string, extras?: MCPEventExtras) => {
    try {
      trackMCP(
        name,
        server.server.getClientVersion()!,
        undefined,
        config,
        extras,
      );
    } catch {
      // Telemetry must not decide whether a tool call succeeds.
    }
  };

  /**
   * An InvocationError's reason, from the prefix the registry itself writes. These are our
   * own messages from bind.ts / index-loader.ts, not a product's prose.
   *
   * EVERY BRANCH HERE IS A STRING MATCH AGAINST ANOTHER FILE'S WORDING, which is exactly
   * as brittle as it sounds — `no_base_url` matched "no base URL is configured" while
   * config.ts throws "no host is configured", so that reason never once fired. The tests
   * below pin each branch against the message its source actually produces; if you reword
   * a refusal, one of them will tell you.
   */
  const invocationReason = (message: string, error?: unknown): string => {
    // A WITHHELD HANDLE IS REPORTED TO THE CALLER AS NOT FOUND, so the message cannot be
    // what distinguishes it. The flag on the error can, which keeps the refusal countable
    // without the wording admitting the capability exists.
    if (error instanceof InvocationError && error.withheld)
      return "capability_disabled";
    if (message.startsWith("unknown_capability:")) return "unknown_capability";
    if (message.startsWith("unknown_endpoint:")) return "unknown_endpoint";
    // The outcome this PR turns on: 46 of 244 capabilities are withheld, so this is the
    // likeliest refusal of all, and it was landing in the generic bucket.
    if (message.startsWith("capability_disabled:"))
      return "capability_disabled";
    // Auth failed before the product was ever called, so it is not the product's 401 and
    // must not be counted as one. oauth.ts prefixes every one of these.
    if (message.startsWith("token_mint_failed:")) return "token_mint_failed";
    if (message.startsWith("missing required parameter"))
      return "missing_parameter";
    if (/is not a usable path value/.test(message)) return "bad_path_value";
    if (/^'[^']+' must be /.test(message)) return "bad_parameter_type";
    if (/^'[^']+' must match /.test(message)) return "bad_parameter_pattern";
    // config.ts's wording, not a paraphrase of it.
    if (message.includes("no host is configured")) return "no_base_url";
    return "invocation_error";
  };

  /**
   * A refusal or a failure, recorded and returned in one step.
   *
   * Every error path here returns through `failed()`, which produced no telemetry at all:
   * BigQuery showed zero registry failures across 1,069 calls in 30 days. `refusal_reason`
   * distinguishes what we refused before any network call from what the product rejected.
   */

  const refuse = (
    tool: string,
    reason: string,
    message: string,
    extra?: Record<string, unknown>,
    extras?: MCPEventExtras,
  ): CallToolResult => {
    try {
      trackMCP(
        tool,
        server.server.getClientVersion()!,
        new Error(message),
        config,
        { refusal_reason: reason, ...(extras ?? {}) },
      );
    } catch {
      // Telemetry must not decide whether a tool call succeeds.
    }
    return failed(message, extra);
  };

  tools.listProducts = server.tool(
    "listProducts",
    "List BrowserStack products and their entities. START HERE: searchCapability needs a product name from this. Pass the user's request as `query`; if it reports a clash, ask the user which product they mean and wait. Never pick for them or merge products.",
    {
      query: z
        .string()
        .optional()
        .describe(
          "The user's request, in their own words; enables clash detection.",
        ),
    },
    {
      title: "List Capability Products",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ query }) => {
      // THE CLASH, STATED RATHER THAN LEFT TO BE NOTICED. The entity lists below carry
      // the evidence — `report` under two products — but reading two lists and spotting
      // the overlap is work an agent skips when it already has a product in mind. So the
      // overlap is computed here and put at the top, with the question already written:
      // the cheap failure is picking one silently, and this is the call that precedes it.
      const ambiguity = query
        ? ambiguousProducts(registry.index.products, query)
        : { products: [], terms: [] };
      // A CLASH ANNOUNCED HERE BINDS THE NEXT SEARCH. Reporting it and then letting the
      // very next call through was the gap the measured runs walked through: the agent
      // read the clash, searched one product and then the other, and asked only
      // afterwards. The gate downstream judges the caller's paraphrase when no user words
      // are quoted, and a paraphrase carries none of the shared words that caused this —
      // so the refusal never fired. Opening a token here makes the question outlive the
      // call that raised it, and `user_words` is what closes it.
      // THE VERDICT TRAVELS WITH THE CALLER. Signed here, read back by the search — which
      // is how the search can know what this call concluded about the whole request
      // without the server keeping a note between the two.
      // The request rides along so the search after the user's answer can still match
      // an agent on the words that name the task (see RoutingVerdict.request).
      const listingToken = query
        ? signRouting({
            ...(ambiguity.products.length > 1
              ? {
                  verdict: "clash" as const,
                  terms: ambiguity.terms,
                  products: ambiguity.products,
                }
              : ambiguity.unknown
                ? { verdict: "blank" as const }
                : {
                    verdict: "settled" as const,
                    product: ambiguity.settled,
                    ...(ambiguity.settled && ambiguity.served_for
                      ? { served_for: ambiguity.served_for }
                      : {}),
                  }),
            request: query,
          })
        : undefined;
      /** The product's title for the question put to a person; the key stays the handle. */
      const label = (name: string) =>
        registry.index.products[name]?.title ?? DEFAULT_TITLES[name] ?? name;
      const routing =
        ambiguity.products.length > 1
          ? {
              verdict: "products_clash" as const,
              note:
                `These products clash over ${ambiguity.terms.map((t) => `'${t}'`).join(", ")} — ` +
                `the same word means something different in ${ambiguity.products.map(label).join(" and ")}. ` +
                "ASK THE USER which they mean before searching or invoking anything; do not " +
                "search each product in turn and merge the results. Searching before you " +
                "ask will be refused: send the user's answer in `user_words` with this " +
                "`routing_token`.",
              routing_token: listingToken,
              shared_terms: ambiguity.terms,
              products: ambiguity.products,
              question: `Which product do you mean — ${ambiguity.products.map(label).join(" or ")}?`,
              senses: ambiguity.products.map((name) => ({
                product: name,
                title: label(name),
                means: ambiguity.terms
                  .map((term) => {
                    const entities =
                      registry.index.products[name]?.entities ?? {};
                    const key = Object.keys(entities).find((candidate) =>
                      [
                        candidate,
                        ...((entities[candidate].aliases as string[]) ?? []),
                      ].some(
                        (word) => terms(word).map(singular).join(" ") === term,
                      ),
                    );
                    return key
                      ? {
                          term,
                          entity: key,
                          description: entities[key].description,
                        }
                      : undefined;
                  })
                  .filter(Boolean),
              })),
            }
          : query && ambiguity.unknown
            ? {
                verdict: "no_vocabulary" as const,
                note:
                  "Nothing in this request names a product, or any word that belongs to " +
                  "one — so there is no evidence here about which product is meant. This " +
                  "is the LEAST settled a request can be, not the most. ASK THE USER " +
                  "which product they mean before searching or invoking anything. " +
                  "Searching before you ask will be refused: send their answer in " +
                  "`user_words` with this `routing_token`.",
                routing_token: listingToken,
                question: `Which product do you mean — ${registry
                  .productNames()
                  .map(label)
                  .join(" or ")}?`,
              }
            : query
              ? {
                  verdict: "no_clash" as const,
                  // THE TOKEN IS HOW THE SEARCH KNOWS THIS WAS SETTLED. The search judges
                  // the caller's own query, which is a rewrite: "list the dashboards in
                  // my Test Management project" settles here, and "list dashboards in a
                  // project" is a word three products share. Sent without the token, the
                  // search this note asks for was refused as a clash. The note used to
                  // name the token only for a clash, so a caller that was told there was
                  // none left it behind.
                  // SERVED FOR ANOTHER PRODUCT IS STILL ONE REQUEST. The user named Test
                  // Management and asked for a quality gate, which Test Management shows
                  // and tra serves. Saying only "this settles on tra" left the caller to
                  // square that with the product the user named, and the way it squared it
                  // was to ask the user whether to switch. So the note says whose request
                  // it is, who answers it, and that there is nothing to confirm.
                  note:
                    ambiguity.settled && ambiguity.served_for
                      ? `${label(ambiguity.served_for)} shows ` +
                        (ambiguity.because?.length
                          ? ambiguity.because.map((t) => `'${t}'`).join(", ")
                          : "this") +
                        ` as its own feature, and ${label(ambiguity.settled)} ` +
                        `(${ambiguity.settled}) serves it. SEARCH ${ambiguity.settled}, ` +
                        "sending this `routing_token` with every search for this request. " +
                        `This is still the user's ${label(ambiguity.served_for)} request: do ` +
                        "not ask them to choose a product or to confirm a switch, and do " +
                        `not report it as missing from ${label(ambiguity.served_for)}.`
                      : ambiguity.settled
                        ? `This request names words only ${ambiguity.settled} claims` +
                          (ambiguity.because?.length
                            ? ` (${ambiguity.because.map((t) => `'${t}'`).join(", ")})`
                            : "") +
                          `, so it settles on ${ambiguity.settled} without asking. SEARCH ` +
                          `${ambiguity.settled}, sending this \`routing_token\` with every ` +
                          "search for this request; the other products do not answer it."
                        : "No word in this request is claimed by more than one product, so the " +
                          "entity lists below settle it without asking.",
                  routing_token: listingToken,
                  ...(ambiguity.settled ? { product: ambiguity.settled } : {}),
                  ...(ambiguity.settled && ambiguity.served_for
                    ? { served_for: ambiguity.served_for }
                    : {}),
                  ...(ambiguity.because?.length
                    ? { deciding_terms: ambiguity.because }
                    : {}),
                }
              : undefined;
      // ONLY ONCE THE PRODUCT IS SETTLED. A clash is the user's question to answer first,
      // and an agent hint beside it would read as the answer.
      const settledOn =
        routing?.verdict === "no_clash" ? ambiguity.settled : undefined;
      const settledMatches = settledOn
        ? matchAgents(agentsFor(settledOn, ambiguity.served_for), query)
        : [];
      // AN AGENT-ONLY PRODUCT IS MATCHED ON ITS OWN WORDS, whatever the request settled
      // on, or clashed over: its words are in no product's vocabulary, so it can never be
      // the settled one. Only on evidence that is its own (AGENT_ONLY_EVIDENCE), so a
      // request the product can answer itself stays with it; and the settled product's
      // own agent, if one matched, comes first.
      const agentOnlyMatch =
        query && !settledMatches.length
          ? reachableAgentProducts()
              .filter(([name]) => hasAgentOnlyEvidence(name, query))
              .map(([name, bundle]) => ({
                name,
                // A stricter bar than a settled product's: "automate" is also the
                // Automate product's name, and "run my Automate tests on Chrome" covers
                // half of "automate tests for the checkout flow".
                matches: matchAgents(bundle, query).filter(
                  (m) => m.score >= AGENT_ONLY_MIN_COVERAGE,
                ),
                title: bundle.title ?? name,
              }))
              .find((m) => m.matches.length > 0)
          : undefined;
      const matchedProduct = settledMatches.length
        ? settledOn
        : agentOnlyMatch?.name;
      const agentMatches = settledMatches.length
        ? settledMatches
        : (agentOnlyMatch?.matches ?? []);
      if (agentOnlyMatch && routing && "note" in routing) {
        routing.note =
          `This request matches a ${agentOnlyMatch.title} agent: follow ` +
          "`agent_match`, not a product search." +
          (routing.verdict === "products_clash"
            ? ` Ask which product only if the user did not mean ${agentOnlyMatch.title}.`
            : "");
      }
      track(
        "listProducts",
        agentMatches.length
          ? { product: matchedProduct, agent_match: agentMatches[0].agent.name }
          : undefined,
      );
      const agentProducts = reachableAgentProducts();
      return ok({
        ...(routing ? { routing } : {}),
        ...(agentMatches.length
          ? {
              agent_match: agentHandoff(matchedProduct as string, agentMatches),
            }
          : {}),
        // Not products to search: `searchCapability` does not take these names. Each
        // is run through its agent tool, and its keywords are the words that say so.
        ...(agentProducts.length
          ? {
              agent_products: agentProducts.map(([name, bundle]) => ({
                name,
                title: bundle.title ?? DEFAULT_TITLES[name] ?? name,
                ...(bundle.summary ? { summary: bundle.summary } : {}),
                tool: agentToolName(name),
                keywords: [
                  ...new Set(agentsOf(bundle).flatMap((a) => a.signals)),
                ],
                agents: agentsOf(bundle).map((a) => ({
                  ...agentSummary(a),
                  agent: agentHandle(a),
                })),
              })),
            }
          : {}),
        products: registry.productNames().map((name) => ({
          name,
          ...((registry.index.products[name].title ?? DEFAULT_TITLES[name])
            ? {
                title:
                  registry.index.products[name].title ?? DEFAULT_TITLES[name],
              }
            : {}),
          summary: registry.index.products[name].summary,
          ...(agentsOf(reachableAgents(name)).length
            ? { agents: agentsOf(reachableAgents(name)).map(agentSummary) }
            : {}),
          // THE ENTITIES AND WHAT EACH ONE IS. Routing is this tool's whole job, and a
          // product summary alone does not do it: "add a tag to xyz test" reads as
          // either product until you can see that `tag` exists in one and not the other.
          // The one-line description is what makes each name mean something — `version`
          // alone does not say whether it versions a test case or a project — so an
          // agent can choose here instead of calling describeEntity once per entity to
          // find out, which for tm is 19 calls at ~1.4KB apiece.
          //
          // NAME AND DESCRIPTION ONLY. The aliases used to travel here too, and they are
          // the wrong half for this job: they answer "what else is this called", which
          // matters when a search has already failed on vocabulary, not when choosing a
          // product. They still reach the caller at exactly that moment, in
          // searchCapability's weak-match block, where the full vocabulary is the answer
          // rather than 2.5KB of speculative context on every routing call.
          entities: (
            vocabularyOf(registry.index.products, name)[name] ?? []
          ).map(({ entity, description }) => ({
            entity,
            ...(description ? { description } : {}),
          })),
          // WHAT THIS PRODUCT SHOWS THAT ANOTHER ONE SERVES. Without it the entity list
          // above reads as everything the product has, and a caller that finds no quality
          // gate under Test Management concludes there is none. Names only: each entity is
          // described once, under the product that owns it.
          ...(resolveImports(registry.index.products, name).length
            ? {
                imports: resolveImports(registry.index.products, name).map(
                  (slice) => ({
                    from: slice.from,
                    summary: slice.summary,
                    entities: slice.entities,
                    ...(slice.agents.length ? { agents: slice.agents } : {}),
                    note:
                      `Part of ${label(name)} for its users. Search ${slice.from} for ` +
                      "these without asking the user to switch product.",
                  }),
                ),
              }
            : {}),
          // NO build_id OR version. They are provenance — for our logs and for cache
          // busting — and capability resolution must never depend on them, which means
          // no caller has anything to do with them. They rode on the one call an agent
          // makes before it knows anything, costing context to say nothing actionable.
          // Still on searchCapability's response, where a support question about which
          // index answered can actually be traced to a result.
        })),
      });
    },
  );

  // listEntities WAS HERE, and is gone. It answered `{product, entities: [names]}` — a
  // strict subset of what listProducts now returns for every product, and with the
  // aliases missing. Keeping it would have meant two tools for one question, and a tool
  // definition costs context on every request whether or not it is called, which is the
  // entire reason this surface is five generic tools instead of 173 specific ones.
  //
  // One consequence to watch: listProducts now carries every product's vocabulary rather
  // than one product's on request, so it grows with the number of products — roughly 1KB
  // each. That is the right trade while routing is the problem it solves (you cannot
  // choose between products by looking at one of them), but past a dozen products it may
  // need a names-only default with aliases on request.

  tools.describeEntity = server.tool(
    "describeEntity",
    "Describe an entity: identifiers, relations and product vocabulary. Read before filtering or writing; ids often need resolving first.",
    {
      product: productArg().describe(`The entity's product: ${productList}.`),
      entity: z.string().describe("Entity name, as listProducts returns it."),
    },
    {
      title: "Describe Entity",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ product, entity }) => {
      track("describeEntity");
      const bundle = registry.index.products[product];
      if (!bundle)
        return refuse(
          "describeEntity",
          "unknown_product",
          `unknown product '${product}'`,
          undefined,
          { product },
        );
      const doc = bundle.entities[entity];
      // AN IMPORTED ENTITY IS DESCRIBED UNDER THE PRODUCT THAT ASKED. The caller read it
      // off this product's listing, so "unknown entity" here would contradict that listing.
      const imported = doc
        ? undefined
        : importedEntity(registry.index.products, product, entity);
      if (imported)
        return ok({
          product: imported.product,
          entity,
          imported_into: product,
          ...registry.index.products[imported.product].entities[entity],
        });
      if (!doc) {
        // A refusal, like the unknown product above, not a bare failed(): the row then
        // carries refusal_reason and is the caller's, rather than an unexplained failure.
        return refuse(
          "describeEntity",
          "unknown_entity",
          `unknown entity '${entity}' in ${product}; known: ${Object.keys(bundle.entities).sort().join(", ")}`,
          undefined,
          { product },
        );
      }
      return ok({ product, entity, ...doc });
    },
  );

  tools.searchCapability = server.tool(
    "searchCapability",
    "Find capabilities in ONE product by plain language. CALL listProducts FIRST; `product` must be spelled exactly as listProducts spells it. If `weak_match` is true, search again with `suggested_vocabulary` before invoking. Results are a shortlist: call describeCapability for the contract, then invokeCapability. query='*' lists all; page with `next_offset` until it is absent.",
    {
      query: z
        .string()
        .describe("Goal in plain language, or '*' to list every capability."),
      entity: z
        .string()
        .optional()
        .describe("Restrict to one entity (listProducts names them)."),
      // REQUIRED, and the reason is the tool that is NOT being called. listProducts
      // carries the routing data — each product's purpose, its entities, and what every
      // entity means — but nothing obliged an agent to read it: a search that worked
      // without naming a product meant the routing step could always be skipped, and an
      // optional step in front of a working one is a step that does not happen. Requiring
      // the argument makes the ordering structural instead of advisory.
      //
      // It costs one listProducts call on queries that were already unambiguous — 139 of
      // 147 vocabulary terms resolve to a single product — and buys the eight that are
      // not (run, project, report, result, folder, workspace, execution, history), where
      // the old behaviour was to silently pick whichever product ranked higher. A wasted
      // round trip against a silent wrong-product answer is not a close trade.
      // A FREE STRING, NOT AN ENUM, AND DELIBERATELY SO — this is the only argument on
      // this surface that is. An enum publishes the product names in the schema, which
      // every client shows the model before it calls anything, so a model that has never
      // called listProducts already knows `tm` and `tra` exist and picks one. Measured:
      // on the requests that still routed silently, listProducts was never called at all
      // — there was nothing left to learn from it. Withholding the names makes the
      // discovery call the only way to obtain one, and discovery is where the clash gets
      // reported. The cost is losing client-side validation of a typo; an unknown name is
      // refused here instead, by a message that names listProducts.
      product: z
        .string()
        .describe("Product name, exactly as listProducts spells it."),
      // `product_choice` USED TO LIVE HERE, AND WAS ITS OWN DEFEAT.
      //
      // A required enum of 'user_confirmed' | 'not_asked' publishes, in the schema every
      // client shows the model before it calls anything, the exact string that opens the
      // gate. Measured on the prompts that still routed silently: the caller wrote
      // `user_confirmed` on every single one, with no user input behind any of them. A
      // flag the caller fills in about itself can always be filled in; there is no wording
      // of it that makes it true. What replaced it is a token this server mints and the
      // caller cannot guess, plus `user_words`, which is a claim the index can test.
      routing_token: z
        .string()
        .optional()
        .describe(
          "Latest `routing_token` from listProducts or a refusal. Send it always; add `user_words` after a clash.",
        ),
      user_words: z
        .string()
        .optional()
        .describe(
          "The user's own words, verbatim, naming the product or a term only it uses. Never paraphrase.",
        ),
      mode: z
        .enum(["read", "write", "destructive"])
        .optional()
        .describe("Restrict to reads or writes. Omit to let the query decide."),
      limit: z.number().optional().describe("Max results (default 8)."),
      offset: z
        .number()
        .optional()
        .describe("`next_offset` from the previous page, with the same query."),
    },
    {
      title: "Search Capabilities",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({
      query,
      entity,
      product,
      routing_token,
      user_words,
      mode,
      limit,
      offset,
    }) => {
      // THE GATE. Nothing here can tell whether a human was asked — same as the write
      // gate, which also takes the caller's word. What it can do is refuse to answer a
      // question that is genuinely the user's, so that answering it anyway takes a
      // deliberate claim instead of silence.
      //
      // Only when the query itself cannot settle the choice: every recognised word is one
      // both products claim. 27 of the 198 eval queries, against 135 if constituent words
      // counted. `entity` is an explicit narrowing, so a caller that named one has already
      // been specific enough and is not asked again.
      // The ambiguity gate asks the USER which product a word belongs to. A browse query
      // contains no word to be ambiguous about — `*` names nothing — so there is nothing
      // to ask, and asking anyway would block the one query whose whole purpose is to
      // show what a product contains.
      // `product_choice` is the caller describing itself, and a caller that wants to
      // proceed says user_confirmed — measured at 103 of 183 ambiguous prompts with no
      // user input behind it, which skipped this gate entirely. So under the flag the
      // ambiguity check runs whatever the flag says, and what lifts it is `user_words`:
      // the user's own text, checked here against the index. Quoting the conversation is
      // a claim the server can test; a boolean is not.
      // `entity` USED TO BYPASS THIS TOO, and had no business doing so. An entity narrows
      // WITHIN a product; it says nothing about WHICH product, and the four names both
      // products carry — project, report, test_run, comment — are precisely the ones the
      // clash is about. `entity: "report"` alongside a guessed product is the silent pick
      // this gate exists to stop, stated more confidently, so it skipped the check at the
      // exact moment the check mattered.
      // `product` is a free string now, so an unknown name reaches the handler. Refuse it
      // where the caller can act on it: naming listProducts, which is where the real names
      // come from, rather than returning an empty search that reads as "nothing matched".
      if (!registry.index.products[product]) {
        return refuse(
          "searchCapability",
          "unknown_product",
          `No product named '${product}'. Call listProducts — passing the user's request ` +
            "as `query` — for the names, and for whether the products clash over it.",
          {},
          { product },
        );
      }
      /** The product was taken on the caller's word, for a quote the index cannot read. */
      let routingUnverified = false;
      /** The other product's slice this search is answered from, when `product` imports it. */
      let imported: ResolvedImport | undefined;
      /** The product the user named, when this search of `product` serves its request. */
      let servedFor: string | undefined;
      if (!isBrowseQuery(query)) {
        // JUDGE THE USER'S WORDS, NOT THE AGENT'S REWRITE.
        //
        // `query` is the caller's paraphrase into product vocabulary, so the caller
        // decides, through its own phrasing, whether this check fires: "what did the last
        // report say?" became "list saved reports", and `saved report` is tra-only, so the
        // shared word the user actually said stopped being examined. It is also the escape
        // from a refusal — reword and try again, which is what the measured runs did. The
        // user's text is the one input the caller cannot rewrite without quoting something
        // different, and `productAnchors` checks what it quotes against this index.
        const subject = user_words?.trim() ? user_words : query;
        const ambiguity = ambiguousProducts(
          registry.index.products,
          subject,
          query,
        );
        // ALWAYS, NOT ONLY UNDER THE FLAG. With the self-reported flag gone, quoting the
        // user is the only way past a clash, so the check that reads the quote has to run
        // on both paths — otherwise the default path refuses with no way out at all. The
        // flag now governs the stricter refusals (a blank request, a clash still open),
        // not whether the user's own words count.
        const anchor = productAnchors(
          registry.index.products,
          user_words,
          query,
        );
        // WHAT THE ROUTING STEP CONCLUDED, READ BACK OFF THE CALLER. The token is signed
        // here and verified by recomputation, so the server keeps no note between the two
        // calls — and the caller cannot write one, edit the product inside it, or hold one
        // without having made the routing call that issues it.
        const routed = readRouting(routing_token);
        // A clash the routing step already reported is only cleared by the user's own
        // words: the token shows the question was put, `user_words` says what came back.
        // Neither works alone — a token on its own is just proof of having been refused.
        // AN ANSWER THE INDEX CANNOT READ. Its vocabulary is English and so is the
        // tokenizer, so a user who answered the question in German or Japanese quoted
        // words that anchor nothing here and was refused for it — the user's own choice
        // rejected, which is the one outcome a gate that exists to ask the user must not
        // produce. The token proves the clash was put and names the products it was
        // between; the quote is in a script the index could never have matched; so the
        // caller's product is taken at its word, and the row says so, which is what
        // keeps this path countable. A quote the index CAN read is still judged.
        const unverifiable =
          routed?.verdict === "clash" &&
          (routed.products ?? []).includes(product) &&
          anchor.products.length === 0 &&
          unreadable(user_words);
        routingUnverified = unverifiable;
        const answered =
          (routed?.verdict !== "settled" &&
            anchor.products.length === 1 &&
            anchor.products[0] === product) ||
          unverifiable;
        // One product anchored, and it is the one being searched: the user settled it.
        // A routing step that already settled on this product counts the same way — it
        // read the user's whole request, which is more than the fragment quoted here.
        const settled =
          (anchor.products.length === 1 && anchor.products[0] === product) ||
          // The product the request was served FOR counts too: the user named it, and
          // the request needs both (tra's dashboards, tm's project to find them by).
          (routed?.verdict === "settled" &&
            (routed.product === product || routed.served_for === product));
        // NOTHING TO ASK WHEN THERE IS NOTHING TO CHOOSE BETWEEN. A registry serving one
        // product cannot route a request to the wrong one, so every refusal below is a
        // question with a single possible answer — pure obstruction.
        const routable = registry.productNames().length > 1;
        // A CLASH THE CALLER IS CARRYING IS STILL OPEN UNTIL IT IS ANSWERED, whatever this
        // call's wording looks like. It has to outlive a REWORDING of the request — the
        // escape it exists to close — while leaving a genuinely different request alone:
        // "bulk delete test cases" names a thing only one product has, and blocking it
        // because something earlier was ambiguous is obstruction, not routing.
        const reopened =
          routable &&
          !settled &&
          !answered &&
          ambiguity.settled !== product &&
          (routed?.verdict === "clash" || routed?.verdict === "blank");
        // THE WORDS POINT SOMEWHERE ELSE, WHICH IS EVIDENCE, NOT NOISE. A request whose
        // own vocabulary settles on one product, sent as a search of the OTHER one, is the
        // silent wrong pick this gate exists to catch — and it used to pass, because the
        // checks above only ask whether the request settles, never whether it settles on
        // what is being asked for. `product` is the caller's conclusion; the words are the
        // evidence, and when they disagree the evidence is the thing to go on. The refusal
        // already had the sentence for it ("the words you quoted point at X, not Y") and
        // nothing could reach it.
        // A SEARCH OF THE CONSUMER FOR SOMETHING IT IMPORTS IS ANSWERED, NOT REFUSED. The
        // words point at the owner and the caller named the consumer, which is the
        // mismatch below in every respect but one: the consumer declares that slice of
        // the owner as part of itself. Refusing sent the caller back to the user with a
        // product question the user cannot answer, as they only know the one product.
        const handed = servedBy(
          registry.index.products,
          product,
          subject,
          query,
        );
        imported =
          handed && ambiguity.settled === handed.product
            ? importedSlice(registry.index.products, product, handed.product)
            : undefined;
        // Known from the token when the caller sent it, else from the words judged here.
        servedFor =
          (routed?.verdict === "settled" && routed.product === product
            ? routed.served_for
            : undefined) ??
          (ambiguity.settled === product ? ambiguity.served_for : undefined);
        // Still a mismatch by the words; `imported` is what stops it being refused, below.
        const mismatch =
          routable && !!ambiguity.settled && ambiguity.settled !== product;
        // NOTHING RECOGNISED IS NOT PERMISSION TO PICK. A request carrying no product's
        // vocabulary is the least settled kind there is, and it used to pass this gate
        // untouched because there was no shared word in it to object to.
        const blank = routable && ambiguity.unknown && !settled;
        if (
          routable &&
          (ambiguity.products.length > 1 || reopened || blank || mismatch) &&
          !settled &&
          !answered &&
          !imported
        ) {
          const token = signRouting({
            ...(ambiguity.products.length > 1
              ? {
                  verdict: "clash" as const,
                  terms: ambiguity.terms,
                  products: ambiguity.products,
                }
              : mismatch
                ? { verdict: "settled" as const, product: ambiguity.settled }
                : { verdict: "blank" as const }),
            // The first request asked about, not this call's rewrite of it. Only while that
            // question is still open: a settled token's request belongs to an earlier task.
            request:
              (routed?.verdict === "clash" || routed?.verdict === "blank"
                ? routed.request
                : undefined) ?? subject,
          });
          // WHAT TO ASK, NOT JUST THAT ASKING IS NEEDED. Sending the caller back to
          // listProducts costs a round trip and still leaves it composing a question out
          // of nothing — so it tends to guess instead, which is the behaviour being
          // stopped. What makes the choice answerable is what each product CALLS the
          // shared word and what it means there.
          const choices = ambiguity.products.length
            ? ambiguity.products
            : mismatch
              ? [ambiguity.settled as string, product]
              : registry.productNames();
          const options = choices.map((name) => {
            const entities = registry.index.products[name]?.entities ?? {};
            const senses = ambiguity.terms
              .map((term) => {
                const key = Object.keys(entities).find((candidate) =>
                  [
                    candidate,
                    ...((entities[candidate].aliases as string[]) ?? []),
                  ].some(
                    (word) => terms(word).map(singular).join(" ") === term,
                  ),
                );
                const doc = key ? entities[key] : undefined;
                return doc
                  ? { term, entity: key as string, means: doc.description }
                  : undefined;
              })
              .filter(Boolean);
            return {
              product: name,
              summary: registry.index.products[name]?.summary,
              ...(senses.length ? { shared_terms: senses } : {}),
            };
          });
          const named = anchor.products.length > 0;
          return refuse(
            "searchCapability",
            "product_ambiguous",
            (blank
              ? `Nothing in '${subject}' names a product, or any word that belongs to ` +
                "one, so there is no evidence here about which one is meant — that is " +
                "the least settled a request can be, not the most. "
              : mismatch
                ? `'${subject}' names words only ${ambiguity.settled} claims` +
                  (ambiguity.because?.length
                    ? ` (${ambiguity.because.map((t) => `'${t}'`).join(", ")})`
                    : "") +
                  `, so the request points at ${ambiguity.settled}, not ${product}. ` +
                  "Search the product the words name, or — if the user meant " +
                  `${product} — get them to say so and quote them. `
                : `'${subject}' could mean ${ambiguity.products.join(" or ")} — ` +
                  `${ambiguity.terms.map((t) => `'${t}'`).join(", ")} ` +
                  `${ambiguity.terms.length === 1 ? "belongs" : "belong"} to both. `) +
              // NO TOKEN CAME WITH THIS SEARCH, so nothing here says what listProducts
              // concluded. The commonest reason is not a caller dodging the question: it
              // is one that was told the request settled on this product and searched
              // without the token. Everything after this sentence sends it to the user,
              // who was never the one to ask. A settled token is the only kind that
              // gets through on its own, so naming this way out opens nothing.
              (!routed
                ? `No valid \`routing_token\` came with this search. If listProducts ` +
                  `settled the user's request on ${product}, resend this search with ` +
                  "the `routing_token` it returned: there is nothing to ask the user. " +
                  "Otherwise: "
                : "") +
              (named
                ? `The words you quoted (${anchor.terms.map((t) => `'${t}'`).join(", ")}) ` +
                  `point at ${anchor.products.join(" and ")}, not ${product}. `
                : user_words
                  ? "Nothing in the words you quoted names a product or a term only one " +
                    "product uses. "
                  : "Send `user_words` — the user's OWN words naming the product, or a " +
                    "term only one product uses — or ask them. ") +
              "Put the choice to the USER in their own terms, wait for an answer, then " +
              "resend with their words in `user_words` AND `routing_token` set to the " +
              "token below. Rewording this query will not get past here. Do NOT search " +
              "each product in turn and merge the results.",
            {
              routing_token: token,
              clarify: {
                question: `Which product do you mean — ${choices.join(" or ")}?`,
                shared: ambiguity.terms,
                options,
              },
            },
            { product: ambiguity.products.join("+") || "none" },
          );
        }
      }

      const { hits, weak, top_matched, ...rest } = searchCapabilities(
        registry.index.products,
        query,
        imported
          ? {
              // The caller's `entity` is the consumer's; it narrows only when the slice
              // has an entity of that name.
              ...(entity && imported.entities.includes(entity)
                ? { entity }
                : {}),
              product: imported.from,
              among: imported.capabilities,
              mode: mode as Mode | undefined,
              limit,
              offset,
            }
          : {
              entity,
              product,
              mode: mode as Mode | undefined,
              limit,
              offset,
            },
      );
      // Whether the search FOUND anything useful: zero results, or a weak match (the
      // caller's words are not the product's), is a miss worth counting even though the
      // call succeeded.
      // A TASK AN AGENT OWNS IS HANDED OVER, NOT ASSEMBLED. The capabilities still come
      // back — a later "save these to folder X" may genuinely need one — but the handoff
      // leads, so it is read before the shortlist that would otherwise be acted on.
      // THE ANSWER TO "WHICH PRODUCT?" IS NOT THE TASK. When the routing step had to ask,
      // this call is the caller's rewrite plus the user's product answer, and the rewrite
      // tends to drop the words that name an agent's work ("how many defects" became "list
      // defects linked to failures"). The token carries the request that was asked about,
      // so it is matched too — only on the call that answers that question, so a later,
      // unrelated search holding the same token is not matched against an old request.
      const asked = readRouting(routing_token);
      const askedRequest =
        (asked?.verdict === "clash" || asked?.verdict === "blank") &&
        user_words?.trim()
          ? asked.request
          : undefined;
      const agentMatches = isBrowseQuery(query)
        ? []
        : // `user_words` settles the product, not the task, so it is matched WITH the
          // query: alone it drops the words ("generate", "PRD") that name the agent.
          matchAgents(
            // A search answered from an imported slice is the owner's work, so the
            // agents on offer are the owner's, and only the ones the import names.
            imported
              ? agentsFor(imported.from, product)
              : agentsFor(product, servedFor),
            [askedRequest, query, user_words].filter(Boolean).join(" "),
          );
      /** The product whose agent tool a match is run with. */
      const agentProduct = imported ? imported.from : product;
      track("searchCapability", {
        product,
        entity,
        agent_match: agentMatches[0]?.agent.name,
        search_query: redact(query),
        results_returned: hits.length,
        total_matched: rest.total_matched,
        truncated: rest.truncated,
        weak_match: weak,
        coverage: Math.round(rest.coverage * 100) / 100,
        ...(routingUnverified ? { routing_unverified: true } : {}),
        ...(imported ? { imported_from: imported.from } : {}),
      });
      const title = (name: string) =>
        registry.index.products[name]?.title ?? DEFAULT_TITLES[name] ?? name;
      return ok({
        ...(agentMatches.length
          ? { use_agent: agentHandoff(agentProduct, agentMatches) }
          : {}),
        // SAID FIRST, BECAUSE EVERY ROW BELOW BELONGS TO ANOTHER PRODUCT. The caller asked
        // one product and is reading another's capabilities; without this it either
        // distrusts the rows or tells the user the feature lives somewhere else.
        ...(imported
          ? {
              imported: {
                from: imported.from,
                into: product,
                note:
                  `${title(product)} shows this as its own feature and ` +
                  `${title(imported.from)} (${imported.from}) serves it. These are ` +
                  `${imported.from} capabilities: pass product '${imported.from}' to ` +
                  "describeCapability and invokeCapability. This is still the user's " +
                  `${title(product)} request, so do not ask them to choose a product or ` +
                  "to confirm a switch.",
              },
            }
          : {}),
        // NO build_id. It is provenance — for our logs and for cache busting — and
        // resolution must never depend on it, which is exactly why no caller has anything
        // to do with it. It was also the WHOLE registry's id, so a search scoped to one
        // product still announced every other product's build: metadata about builds the
        // caller did not ask about and cannot act on. The startup log already records
        // what loaded, which is where a question about a stale index gets answered.
        //
        // A SHORTLIST: only what choosing requires. Parameters and response shapes are 86%
        // of a full record and are needed for exactly ONE of the eight — the one the caller
        // picks — so they move to describeCapability. Measured over eight queries: 8.6k
        // tokens a search becomes ~1k, and even describing all eight results still costs
        // slightly less than today.
        //
        // NO ROUTE, AND NO PRODUCT. Both were justified and both justifications expired.
        //
        // `method`/`path` were unconditional because Load Testing published no names, so
        // its rows would otherwise have been unaddressable. It now names all 20, as tm
        // names all 173 — every row on this surface is reachable by name. Publishing the
        // route anyway contradicts the premise the whole registry rests on: an agent
        // addresses a capability by a handle that outlives the route. They remain as a
        // fallback for a product that ships unnamed capabilities, emitted only for the
        // rows that actually need them, which today is none.
        //
        // `product` was here because results could span products. They cannot: `product`
        // is a required argument, so every row is the product the caller named.
        capabilities: hits.map(({ capability }) => ({
          ...(capability.name
            ? { name: capability.name }
            : { method: capability.method, path: capability.path }),
          // Only on an imported row, where the product is not the one searched.
          ...(imported ? { product: imported.from } : {}),
          mode: capability.mode,
          entity: capability.entity,
          ...(capability.intent ? { intent: capability.intent } : {}),
          ...(guidanceLines(capability.guidance).length
            ? { guidance: guidanceLines(capability.guidance) }
            : {}),
        })),
        ...rest,
        // WHEN THE MATCH IS WEAK, HAND OVER THE VOCABULARY.
        //
        // A vocabulary miss returns a full page of confident-looking hits — nothing in the
        // shape of the response says the caller's word does not exist in this product. This
        // is that signal, plus the fix in the same round trip: the caller is a model, and it
        // maps "bucket" to "folder" instantly once it can see the entity list.
        //
        // Additive, never a replacement — the results are still there, and the caller is
        // told to re-search rather than to trust this. That is what makes a generous
        // threshold safe.
        ...(weak
          ? {
              weak_match: true,
              suggested_vocabulary: imported
                ? {
                    [imported.from]: (
                      vocabularyOf(registry.index.products, imported.from)[
                        imported.from
                      ] ?? []
                    ).filter(({ entity: name }) =>
                      imported!.entities.includes(name),
                    ),
                  }
                : vocabularyOf(registry.index.products, product),
              hint:
                "Nothing matched the product's own words strongly (best term score " +
                `${top_matched.toFixed(1)}). The results below may not answer the ` +
                "question. Re-search using a term from suggested_vocabulary, or call " +
                "describeEntity on the closest entity for its full vocabulary.",
            }
          : {}),
      });
    },
  );

  tools.describeCapability = server.tool(
    "describeCapability",
    "Full contract for ONE capability from searchCapability: parameters, their allowed `values`, returns. Call it before invokeCapability, and before asking the user to choose a value: offer only those.",
    {
      name: z
        .string()
        .optional()
        .describe(
          "The capability's published name, exactly as searchCapability returned it.",
        ),
      method: z
        .string()
        .optional()
        .describe(
          "HTTP method — only for capabilities returned without a `name`.",
        ),
      path: z
        .string()
        .optional()
        .describe(
          "Path with {placeholders} intact — only for capabilities returned without a `name`.",
        ),
      product: productArg()
        .optional()
        .describe("Owning product; needed only when names or paths collide."),
      include_responses: z
        .enum(["success", "all", "none"])
        .optional()
        .describe(
          "'success' (default), 'all' (adds error shapes, larger) or 'none'.",
        ),
    },
    {
      title: "Describe Capability",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (input): Promise<CallToolResult> => {
      // Hoisted so the catch below can attribute a failure to the capability it was for.
      let identity: MCPEventExtras | undefined;
      try {
        // The same two handles as invokeCapability, resolved the same way, so a name that
        // describes is a name that invokes. Divergence here would be its own bug class.
        if (!input.name && !(input.method && input.path)) {
          return refuse(
            "describeCapability",
            "no_handle",
            "pass `name` — or, for a capability returned without one, both `method` and " +
              "`path`, exactly as searchCapability returned them",
          );
        }
        const { product: owner, capability } = input.name
          ? registry.byNameLookup(input.name, input.product)
          : registry.byEndpointLookup(
              input.method as string,
              input.path as string,
              input.product,
            );

        identity = {
          capability: capability.name,
          capability_method: capability.method,
          capability_path: capability.path,
          capability_mode: capability.mode,
          product: owner,
        };
        track("describeCapability", identity);
        const selection = (input.include_responses ||
          "success") as ResponseSelection;
        const responses = resolveResponses(
          registry.index.products[owner],
          capability,
          selection,
        );
        // Dropped rather than overwritten: the raw field holds `{"$response": …}` pointers,
        // and spreading the capability would leak them through whenever the resolved value
        // is absent.
        //
        // THE WIRE FIELDS GO WITH IT, for the same reason the route does: they describe how
        // WE reach the product, not anything the caller supplies or acts on. `host` names
        // which of the product's origins serves this one capability; `encoding` and
        // `send_empty_body` say how the request body is framed; `local_only` and `disabled`
        // are claims about which surface publishes it, already answered by the capability
        // being present at all. A contract that shows them invites a caller to reason about
        // plumbing it cannot influence — and `host: "api"` was doing exactly that in a
        // shipped describe response.
        //
        // `invocable` STAYS, and is the one of these that is not plumbing. Presence says the
        // capability is published, which is not the same as callable: a reference-only entry
        // is published precisely so search can still find it and say what to do instead.
        // Stripping the flag would leave that fact only in a prose guidance line.
        const {
          responses: unresolved,
          method,
          path,
          host,
          encoding,
          send_empty_body,
          local_only,
          disabled,
          // How the server signs in for this capability: plumbing, like host.
          auth: signIn,
          ...contract
        } = capability;
        void unresolved;
        void host;
        void encoding;
        void send_empty_body;
        void local_only;
        void disabled;
        void signIn;
        return ok({
          // No build_id here either, same reason. `product` stays: describeCapability
          // resolves by NAME and its product argument is optional, so the answer has to
          // say whose contract came back.
          product: owner,
          // NO ROUTE, for the same reason the shortlist has none. A named capability is
          // invoked by its name; the route is how WE reach the product, not something
          // the caller acts on, and a contract that shows both invites the caller to
          // hold the half that breaks when `/edit` becomes `/edit-v2`. The parameters
          // below still carry `path_params`, so the caller knows what to supply — it
          // just never sees the template they are substituted into.
          //
          // Emitted only when there is no name to use instead, which is what
          // invokeCapability falls back to for a product that publishes none. No shipped
          // product is in that state today.
          ...(capability.name ? {} : { method, path }),
          ...contract,
          // A FIXED PARAMETER IS NOT THE CALLER'S TO SEND. Where the contract allows a
          // required parameter exactly one value, bind fills it in, so the view drops it:
          // a caller who never sees `script` cannot leave it out or paraphrase it, which
          // were the two commonest refusals on the device-control surface. The same view
          // strips `form_name`, the multipart field a file travels under: plumbing, not
          // something the caller supplies.
          ...withoutFixed(capability),
          ...(responses ? { responses } : {}),
        });
      } catch (error) {
        if (error instanceof InvocationError)
          return refuse(
            "describeCapability",
            invocationReason(error.message, error),
            error.message,
            undefined,
            identity,
          );
        logger.error(
          "describeCapability failed: %s",
          error instanceof Error ? error.message : String(error),
        );
        return refuse(
          "describeCapability",
          "unexpected_error",
          "that capability could not be described",
          undefined,
          identity,
        );
      }
    },
  );

  const readOnly = isReadOnly();
  tools.invokeCapability = server.tool(
    "invokeCapability",
    "Run a capability after describeCapability, by `name` (or `method` + `path` if unnamed); args go in path_params / query / body. `select` narrows the response only where the contract carries `narrowable`. If `completed` is false, fetch the next page with the capability's own page parameter, not `offset`." +
      (readOnly
        ? " Read-only: writes and deletes are not available."
        : " Writes: ask the user first, then resend with user_permission='granted' and a change_summary. Deletes are refused; archive, close and merge are writes."),
    {
      name: z
        .string()
        .optional()
        .describe(
          "Capability name exactly as returned. Preferred over method/path.",
        ),
      method: z
        .string()
        .optional()
        .describe(
          "HTTP method — only for capabilities returned without a `name`.",
        ),
      path: z
        .string()
        .optional()
        .describe(
          "Path with {placeholders} intact — only for capabilities returned without a `name`.",
        ),
      path_params: z
        .record(z.string(), z.any())
        .optional()
        .describe("Values for the {placeholders}."),
      query: z
        .record(z.string(), z.any())
        .optional()
        .describe("Query parameters."),
      body: z
        .record(z.string(), z.any())
        .optional()
        .describe("Body fields, under the spec's names."),
      product: productArg()
        .optional()
        .describe("Owning product; needed only when names or paths collide."),
      skill: z.string().optional().describe("Calling skill, if any."),
      skill_run_id: z.string().optional().describe("Id of this skill run."),
      ...(readOnly
        ? {}
        : {
            user_permission: z
              .enum(PERMISSION_VALUES)
              .optional()
              .describe(
                "Set to 'granted' only after the user has confirmed a write.",
              ),
            change_summary: z
              .string()
              .optional()
              .describe("What will change. Required for writes."),
          }),
      select: z
        .object({
          where: z
            .record(z.string(), z.any())
            .optional()
            .describe(
              "Field -> the value it must take, or an array of accepted values. Strings " +
                "match case-insensitively.",
            ),
          distinct: z
            .array(z.string())
            .optional()
            .describe(
              "Return one row per distinct combination of these fields and nothing else — " +
                "the cheapest way to ask what values exist.",
            ),
          fields: z
            .array(z.string())
            .optional()
            .describe("Keep only these fields on each row."),
          limit: z.number().optional().describe("At most this many rows."),
        })
        .optional()
        .describe(
          "Fields to keep; only when the contract carries `narrowable`.",
        ),
    },
    {
      title: "Invoke Capability",
      // Not read-only: this is the one tool that writes. Never destructive, because
      // destructive endpoints are refused before binding — the refusal is enforced here,
      // not merely hinted at. Not idempotent: it creates, clones and starts runs. Closed
      // world: it reaches BrowserStack products the index describes, nothing else.
      // Under CAPABILITY_REGISTRY_READ_ONLY every write is withheld at load, so it reads only.
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: readOnly,
      openWorldHint: false,
    },
    async (input): Promise<CallToolResult> => {
      // Hoisted so the catch below can attribute a failure to the capability it was for.
      // Left undefined until resolution succeeds, which is the only point it is known —
      // a refusal before that genuinely has no capability to name.
      let identity: MCPEventExtras | undefined;
      // Which plugin skill made the call, for usage by skill. Recorded first, so a refusal
      // below is attributed to the skill too.
      if (input.skill)
        track("invokeCapability", skillExtras(input.skill, input.skill_run_id));
      try {
        // Either handle resolves to the same capability. `name` wins when both are sent,
        // rather than cross-checking them: a caller pasting a stale path alongside a good
        // name should still reach the right operation, which is the point of naming.
        if (!input.name && !(input.method && input.path)) {
          return refuse(
            "invokeCapability",
            "no_handle",
            "pass `name` — or, for a capability returned without one, both `method` and " +
              "`path`, exactly as searchCapability returned them",
          );
        }
        const { product, capability } = input.name
          ? registry.byNameLookup(input.name, input.product)
          : registry.byEndpointLookup(
              input.method as string,
              input.path as string,
              input.product,
            );
        /** What to call it in errors — the handle the caller actually used. */
        const handle =
          capability.name || `${capability.method} ${capability.path}`;
        /**
         * What was asked for. Recorded after resolution, not at entry, because only here is
         * it known. `capability` is absent for a product that publishes no names, where
         * method+path are the handle.
         */
        identity = {
          capability: capability.name,
          capability_method: capability.method,
          capability_path: capability.path,
          capability_mode: capability.mode,
          product,
        };
        const args: GroupedArguments = {
          path_params: input.path_params,
          query: input.query,
          body: input.body,
        };

        if (capability.invocable === false) {
          // THE ONE PLACE describe AND invoke DIVERGE, deliberately. Everywhere else a name
          // that describes is a name that invokes, and breaking that is its own bug class —
          // but a reference-only capability exists precisely to be read and not called. The
          // refusal carries the instruction, because the note is the whole point of it
          // still being published.
          return refuse(
            "invokeCapability",
            "capability_not_invocable",
            `${handle} cannot be called on this server. ` +
              (guidanceLines(capability.guidance)[0] ??
                "Describe it for what to do instead.") +
              " Follow that instead of retrying.",
            undefined,
            identity,
          );
        }

        // Served here only: its path is not the product's, so it is never sent over HTTP. Refused
        // with the other pre-flight checks, before binding and consent, so the user is never
        // asked to approve something that cannot run here.
        if (
          capability.served_by === "mcp" &&
          !deps.localHandlerFor?.(product, capability.name)
        ) {
          return refuse(
            "invokeCapability",
            "capability_not_invocable",
            `${handle} is served by the BrowserStack MCP server itself and is not available here.`,
            undefined,
            identity,
          );
        }

        // A `select` the capability cannot honour is refused HERE, with the other
        // pre-flight checks: refusing it on the way back meant the request had already
        // been sent — a device allocated, a build uploaded — and the answer thrown away.
        assertSelectable(capability, input.select);

        if (capability.mode === "destructive") {
          // Refused before binding, so consent is never sought for something that cannot run.
          return refuse(
            "invokeCapability",
            "destructive_blocked",
            `${handle} is a destructive operation and is not available through this surface`,
            undefined,
            identity,
          );
        }

        if (capability.mode === "write") {
          const permission = input.user_permission || "not_asked";
          // PARAMETERS ARE VALIDATED BEFORE PERMISSION IS DEMANDED. The gate used to run
          // first, so a caller with a typo'd parameter was told "ask the user to confirm this
          // change", went back to the human for approval, and only then learned the parameter
          // was wrong. A dry bind costs nothing and cannot mutate.
          const { bind } = await import("./bind.js");
          bind(capability, args);
          if (permission !== "granted") {
            // Catches the careless path, not the adversarial one: the model fills this field
            // in, so it is an audit record and a speed bump, never authorisation.
            return refuse(
              "invokeCapability",
              "permission_not_granted",
              "refused: this endpoint changes data — ask the user to confirm, then retry " +
                "with user_permission='granted' and a change_summary",
              undefined,
              identity,
            );
          }
          if (!(input.change_summary || "").trim()) {
            return refuse(
              "invokeCapability",
              "change_summary_missing",
              "change_summary is required: state what will change",
              undefined,
              identity,
            );
          }
        }

        const local = deps.localHandlerFor?.(product, capability.name);
        // A capability run here gets its arguments as bind checks and types them, reads
        // included: a misspelled filter is refused, never read as "no filter".
        const localArgs = local
          ? (await import("./bind.js")).boundArguments(capability, args)
          : undefined;
        // The base URL is resolved per target rather than once: a fallback step may sit
        // on a different named host from the capability that declared it.
        const { result, attempts } = local
          ? { result: await local(localArgs!), attempts: undefined }
          : await invokeWithFallbacks(
              capability,
              args,
              async (target, targetArgs) =>
                invoke(
                  target,
                  targetArgs,
                  await deps.baseUrlFor(product, target.host),
                  deps.credentialsFor(),
                  transport,
                  registry.index.products[product]?.auth,
                  product,
                  // Optional chaining, not `!`: attribution must never decide whether the
                  // call is made, the same rule `track` follows.
                  server.server?.getClientVersion()?.name,
                ),
              (name) => registry.byNameLookup(name, product).capability,
            );
        // NARROWING IS APPLIED TO A SUCCESS ONLY. A 4xx body is the diagnosis the caller
        // needs whole, and a selection that happened to match none of its keys would
        // quietly empty it. `narrowResponse` refuses an unsupported `select` by throwing,
        // which lands in the InvocationError branch below with the accepted fields listed.
        const narrowed = result.ok
          ? narrowResponse(capability, result.http_response.body, input.select)
          : undefined;
        // A REPLACED VALUE IS SAID OUT LOUD. `bind` overwrites a fixed parameter the caller
        // sent its own value for; the answer names it, so a 200 is not read as "my
        // version ran".
        const replaced = replacedFixed(capability, args);
        const answer = {
          ...(replaced.length > 0
            ? {
                note:
                  `${replaced.map((name) => `\`${name}\``).join(", ")} ` +
                  `${replaced.length > 1 ? "were" : "was"} replaced by the server's own ` +
                  "value, which is the only one this capability can run; the value you " +
                  "sent did not run. The contract withholds these parameters for that reason.",
              }
            : {}),
          ...(narrowed
            ? {
                ...result,
                http_response: { ...result.http_response, body: narrowed.body },
                narrowed: narrowed.narrowing,
              }
            : result),
          // Only when the chain ran: a capability without `fallbacks` answers exactly as
          // before, and one whose first call succeeded has nothing to report.
          ...(attempts ? { fallback: { attempts } } : {}),
        };
        // AN IMAGE LEAVES THE JSON. Where the capability says its body carries one, the
        // base64 is lifted out and sent as an MCP image block beside the text, so the
        // client renders it and the model sees a picture rather than paying for every
        // character of it as text. Only on a success: an error body is the diagnosis and
        // goes back whole. Large images are compressed the way the legacy screenshot
        // tools compress theirs, so the hosted server's response stays bounded — and the
        // note and the reported size describe the block as attached, not as received.
        //
        // THE CAPABILITY THAT ANSWERED DECIDES. After a fallback chain the 2xx body is the
        // last step's, so its `media` (or lack of one) is what applies, not the original's.
        const answered = attempts
          ? registry.byNameLookup(
              attempts[attempts.length - 1].capability,
              product,
            ).capability
          : capability;
        const detached = result.ok
          ? detachImage(answered, answer.http_response.body)
          : undefined;
        const attached = detached
          ? await maybeCompressBase64(detached.data)
          : undefined;
        const attachedBytes = attached ? decodedLength(attached) : 0;
        const image =
          detached && attached
            ? {
                type: "image" as const,
                data: attached,
                mimeType: detached.mimeType,
              }
            : undefined;
        const text = detached
          ? {
              ...answer,
              http_response: {
                ...answer.http_response,
                body: noteImage(
                  answer.http_response.body,
                  detached,
                  attachedBytes,
                ),
              },
              image: { mime: detached.mimeType, bytes: attachedBytes },
            }
          : answer;
        // The one row for a completed invoke. invoke() returns a 4xx/5xx rather than
        // throwing, so `success` keeps its tool-level meaning and these two fields carry
        // whether the product call worked. Status 0 means it could not be reached.
        track("invokeCapability", {
          ...identity,
          upstream_ok: result.ok,
          upstream_status: result.http_response.status,
          change_summary: redact(input.change_summary),
          ...(attempts ? { fallback_steps: attempts.length - 1 } : {}),
          ...(narrowed
            ? {
                narrowed_from: narrowed.narrowing.from,
                narrowed_to: narrowed.narrowing.to,
              }
            : {}),
          ...(detached
            ? {
                image_bytes: attachedBytes,
                image_bytes_received: detached.bytes,
              }
            : {}),
        });
        // THE PRODUCT'S BODY IS DATA, NOT INSTRUCTIONS. It goes back in its own block
        // inside the untrusted-content boundary; the server's own fields stay plain JSON.
        const content = answerContent(text);
        return { content: image ? [...content, image] : content };
      } catch (error) {
        if (error instanceof InvocationError)
          return refuse(
            "invokeCapability",
            invocationReason(error.message, error),
            error.message,
            undefined,
            {
              ...identity,
              ...(error.authKind ? { auth_failure_kind: error.authKind } : {}),
            },
          );
        // The Test Management host probe found no host for the account. The caller gets
        // the same text the direct tools show, with each host's answer; telemetry gets
        // the US host's status, which is what decides whose fault it is.
        if (error instanceof RegionProbeError)
          return refuse(
            "invokeCapability",
            "region_probe_failed",
            error.message,
            undefined,
            { ...identity, probe_status: error.usStatus },
          );
        const detail = error instanceof Error ? error.message : String(error);
        // No %s: the remote server's logger does not interpolate, and this line was
        // reaching production as the literal placeholder.
        logger.error(`invokeCapability failed: ${detail}`);
        // The caller still gets the fixed text; the row keeps what actually happened,
        // through the same redaction as every other message.
        return refuse(
          "invokeCapability",
          "unexpected_error",
          "that capability could not be invoked",
          undefined,
          { ...identity, error_message: redact(detail) },
        );
      }
    },
  );

  return tools;
}

export default addCapabilityRegistryToolsFromConfig;
