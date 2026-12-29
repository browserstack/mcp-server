/**
 * Cross-product imports: one product's slice of another, resolved.
 *
 * A consumer product declares, per owner product, which of the owner's entities its users
 * reach as part of the consumer (`ProductIndex.imports`). This file turns one declaration
 * into the slice it grants. Routing (`search.ts`), the product listing and the search
 * handler (`register.ts`) and handle lookup (`index-loader.ts`) all read the slice from
 * here, so they narrow together.
 *
 * THE CLOSURE, in order:
 *
 *   1. entities  the owner's entities the import names
 *   2. grant     every capability the owner files under one of them
 *   3. subtract  `deny`: by capability name, and by mode
 *   4. agents    the owner's agents the import names, and no others
 *   5. STOP      nothing the owner imports comes with it. One import is one hop.
 *
 * It can only narrow. `products` is the index the registry serves, so a capability this
 * surface withholds from the owner is already absent and cannot be granted back.
 *
 * FAIL CLOSED. An owner or entity that does not exist is dropped and reported in `dropped`:
 * it grants less, and a typo in one product's file must not take the registry down. An
 * import that grants no capability resolves to nothing at all, so an empty slice can never
 * be read as an unrestricted one.
 */
import { Capability, ProductImport, ProductIndex } from "./types.js";

export interface ResolvedImport {
  /** The owner product's key. */
  from: string;
  /** The consumer product's key. */
  into: string;
  /** The import's own summary of the slice. */
  summary: string;
  /** The owner's entities that were granted, in the order declared. */
  entities: string[];
  /** The owner's capabilities in the slice. The owner's own objects, not copies. */
  capabilities: Capability[];
  /** The owner's agents the import names, by `name`. Empty unless the import names some. */
  agents: string[];
  /** Names the import asked for that the owner does not have. */
  dropped: string[];
}

/** Narrow `spec.from` to what `consumer` imports, or nothing when it grants nothing. */
export function resolveImport(
  products: Record<string, ProductIndex>,
  consumer: string,
  spec: ProductImport,
): ResolvedImport | undefined {
  const owner = products[spec?.from];
  // A product that imports itself would hand its own requests to itself.
  if (!owner || spec.from === consumer) return undefined;

  const dropped: string[] = [];
  const entities: string[] = [];
  for (const name of spec.entities ?? []) {
    if (entities.includes(name)) continue;
    if (owner.entities?.[name]) entities.push(name);
    else dropped.push(`entity '${name}'`);
  }

  const deniedNames = new Set(spec.deny?.capabilities ?? []);
  const deniedModes = new Set<string>(spec.deny?.modes ?? []);
  const known = new Set(
    owner.capabilities.map((capability) => capability.name),
  );
  for (const name of deniedNames)
    if (!known.has(name)) dropped.push(`deny capability '${name}'`);

  const granted = new Set(entities);
  const capabilities = owner.capabilities.filter(
    (capability) =>
      granted.has(capability.entity) &&
      !(capability.name && deniedNames.has(capability.name)) &&
      !deniedModes.has(capability.mode),
  );
  if (capabilities.length === 0) return undefined;

  // Agents are granted by name and only by name: nothing above brings one in.
  const ownerAgents = new Set(
    (Array.isArray(owner.agents) ? owner.agents : []).map(
      (agent) => agent?.name,
    ),
  );
  const agents: string[] = [];
  for (const name of spec.agents ?? []) {
    if (agents.includes(name)) continue;
    if (ownerAgents.has(name)) agents.push(name);
    else dropped.push(`agent '${name}'`);
  }

  return {
    from: spec.from,
    into: consumer,
    summary: (spec.summary ?? "").trim(),
    // An entity whose every capability was denied is not part of the slice.
    entities: entities.filter((name) =>
      capabilities.some((capability) => capability.entity === name),
    ),
    capabilities,
    agents,
    dropped,
  };
}

/**
 * Resolved once per registry. The products object is built once and never changed, and
 * routing asks for the same slices on every call.
 */
const RESOLVED = new WeakMap<
  Record<string, ProductIndex>,
  Map<string, ResolvedImport[]>
>();

/** Every slice `consumer` imports. One per owner: a second import of an owner is ignored. */
export function resolveImports(
  products: Record<string, ProductIndex>,
  consumer: string,
): ResolvedImport[] {
  let byConsumer = RESOLVED.get(products);
  if (!byConsumer) RESOLVED.set(products, (byConsumer = new Map()));
  const cached = byConsumer.get(consumer);
  if (cached) return cached;

  const out: ResolvedImport[] = [];
  const declared = products[consumer]?.imports;
  for (const spec of Array.isArray(declared) ? declared : []) {
    if (out.some((slice) => slice.from === spec?.from)) continue;
    const slice = resolveImport(products, consumer, spec);
    if (slice) out.push(slice);
  }
  byConsumer.set(consumer, out);
  return out;
}

/** The slice `consumer` imports from `owner`, if it imports one. */
export function importedSlice(
  products: Record<string, ProductIndex>,
  consumer: string,
  owner: string | undefined,
): ResolvedImport | undefined {
  return owner
    ? resolveImports(products, consumer).find((slice) => slice.from === owner)
    : undefined;
}

/**
 * A capability `consumer` reaches through an import, with the product that owns it.
 *
 * `pick` is asked once per owner, in the order the imports are declared. Only a capability
 * inside the slice counts: the import is the grant, and a name the owner has outside it is
 * not the consumer's.
 */
export function importedCapability(
  products: Record<string, ProductIndex>,
  consumer: string,
  pick: (capability: Capability) => boolean,
): { product: string; capability: Capability } | undefined {
  for (const slice of resolveImports(products, consumer)) {
    const capability = slice.capabilities.find(pick);
    if (capability) return { product: slice.from, capability };
  }
  return undefined;
}

/** The owner entity `consumer` reaches through an import, with the product that owns it. */
export function importedEntity(
  products: Record<string, ProductIndex>,
  consumer: string,
  entity: string,
): { product: string; slice: ResolvedImport } | undefined {
  const slice = resolveImports(products, consumer).find((candidate) =>
    candidate.entities.includes(entity),
  );
  return slice ? { product: slice.from, slice } : undefined;
}
