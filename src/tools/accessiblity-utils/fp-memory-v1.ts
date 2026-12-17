import { apiClient } from "../../lib/apiClient.js";
import { getRegionalHost } from "../../lib/regional-host.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";
import logger from "../../logger.js";
import type { Auth } from "./fp-atlas.js";
import type { IssueLike, MemoryView } from "./fp-memory.js";

/**
 * The first version of the false-positive memory, for accounts the second is not released to.
 *
 * The accessibility API releases v2 per account and answers 403 "not enabled" without it. Those
 * accounts keep the v1 memory they had: entries teammates may see too, each with a root cause
 * and a pattern the agent compares issues with. fp-memory.ts and fp-memory-actions.ts use v2
 * first and come here only on that answer; delete this file once v2 is released to everyone.
 */

const SUBMIT_CAPABILITY = "submit_false_positive_feedback";
const READ_CAPABILITY = "get_false_positive_memory";
const REVOKE_CAPABILITY = "revoke_false_positive_feedback";

/** The most entries one v1 read returns. */
export const V1_PAGE_SIZE = 200;

/**
 * Whether an answer is v2's "not released to this account", and nothing else: a role or an
 * entry's author can be refused with a 403 too, and v1 must never be a way around those.
 */
export function v2NotEnabled(status: number, body: unknown): boolean {
  if (status !== 403) return false;
  const error = (body as { error?: unknown } | undefined)?.error;
  return [error]
    .flat()
    .some((e) => /not enabled for this account/i.test(String(e)));
}

/** How much of an answer the memory may take; a rule's oldest entries go first. */
const MEMORY_CHARACTERS = 24_000;
const SNIPPET_CHARACTERS = 200;

/**
 * How much of a first page the marked issues of later pages may take, listed short. Past
 * it they are counted by rule and page instead: a broad entry can cover most of a report,
 * and the first page must still fit a client's limit on a tool's result.
 */
const LATER_CHARACTERS = 10_000;
const LATER_SNIPPET_CHARACTERS = 120;

interface FpV1Entry {
  id: string;
  site: string;
  global: boolean;
  verdict: string;
  scope: string;
  rootCause: string;
  pattern: Record<string, unknown>;
  evidence?: Record<string, unknown> | null;
  counterExamples?: unknown[] | null;
  userStatement: string;
  pageUrl?: string;
  component?: string;
  htmlSnippet?: string;
}

interface FpV1Rule {
  ruleCode: string;
  docsUrl: string;
  entryCount: number;
  entries: FpV1Entry[];
}

export interface FpV1Memory {
  rules: FpV1Rule[];
  /** Set when the account holds more entries for these rules than one read returns. */
  nextCursor: string | null;
}

/**
 * The v1 memory for the rules of the issues being answered with. Undefined when the account has
 * no v1 memory either, or it cannot be read in time: the issues are then answered without it.
 */
export async function memoryForReportV1(
  auth: Auth,
  ruleCodes: string[],
  hosts: string[],
  timeout: number,
): Promise<FpV1Memory | undefined> {
  const query = new URLSearchParams({
    ruleCodes: ruleCodes.join(","),
    limit: String(V1_PAGE_SIZE),
  });
  // v1 reads one site or all: with several, applyMemoryV1 keeps each issue to its own site.
  if (hosts.length === 1) query.set("site", hosts[0]);
  try {
    const resp = await apiClient.get({
      url: `${getRegionalHost("accessibilityApi")}/api/fp-memory/v1/memory?${query}`,
      headers: { Authorization: basicAuth(auth) },
      timeout,
      raise_error: false,
    });
    if (resp.status === 403) return undefined;
    const memory = resp.data?.data;
    if (!resp.ok || !resp.data?.success || !Array.isArray(memory?.rules)) {
      logger.warn(`False-positive memory (v1) not read: HTTP ${resp.status}`);
      return undefined;
    }
    return {
      nextCursor: memory.nextCursor ?? null,
      rules: memory.rules.map((rule: FpV1Rule) => ({
        ...rule,
        entries: Array.isArray(rule.entries) ? rule.entries : [],
      })),
    };
  } catch (error) {
    logger.warn(
      `False-positive memory (v1) not read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function basicAuth(auth: Auth): string {
  return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
}

function compactEntry(entry: FpV1Entry) {
  const snippet = entry.htmlSnippet ?? "";
  return {
    id: entry.id,
    site: entry.global ? "all sites" : entry.site,
    verdict: entry.verdict,
    scope: entry.scope,
    root_cause: entry.rootCause,
    pattern: entry.pattern,
    ...(entry.counterExamples?.length
      ? { counter_examples: entry.counterExamples }
      : {}),
    ...(entry.evidence ? { evidence: entry.evidence } : {}),
    user_statement: entry.userStatement,
    seed_issue: {
      page: entry.pageUrl,
      component: entry.component,
      ...(snippet
        ? {
            html:
              snippet.length > SNIPPET_CHARACTERS
                ? `${snippet.slice(0, SNIPPET_CHARACTERS)}…`
                : snippet,
          }
        : {}),
    },
  };
}

/**
 * The memory as an answer carries it, within `budget` characters: each rule with its docs
 * link and its entries, newest first. When it does not fit, the oldest entries of the
 * fullest rule are left out first, and counted, so the agent knows to read the rest.
 */
function memoryPayload(
  memory: FpV1Memory,
  budget = MEMORY_CHARACTERS,
): { json: string; omitted: { rule: string; count: number }[] } {
  const rules = memory.rules.map((rule) => ({
    rule: rule.ruleCode,
    docs: rule.docsUrl,
    entries: rule.entries.map(compactEntry),
  }));
  const omitted = new Map<string, number>();
  let json = JSON.stringify(rules);
  while (json.length > budget) {
    const fullest = rules.reduce((a, b) =>
      b.entries.length > a.entries.length ? b : a,
    );
    if (fullest.entries.length <= 1) break;
    fullest.entries.pop();
    omitted.set(fullest.rule, (omitted.get(fullest.rule) ?? 0) + 1);
    json = JSON.stringify(rules);
  }
  return {
    json,
    omitted: [...omitted].map(([rule, count]) => ({ rule, count })),
  };
}

export const FP_V1_APPLY_NOTE =
  "How to apply the false-positive memory: an issue marked saved_fp_entries has false positives saved for its rule (issue_type) on its site; compare it with those entries only. Match on an entry's pattern and root_cause, never on selector or exact HTML: ids, selectors and labels differ per page and language. Remove it when the entry covers it within the entry's scope (element: that element; component: the same component; component_family: any component its pattern.predicate describes; site_predicate: anything on the site the predicate describes), and do not ask the user about it again. Never remove a counter_example. A marked issue that looks like the same pattern but falls outside the scope is a likely false positive: ask the user once per group, and if they agree save it at the wider scope. An issue without saved_fp_entries is not covered by the memory. Each rule's docs link explains what the rule checks.";

/** How to save on a v1 account, in the save capability's own fields (toV1Entry converts them). */
export const FP_V1_FILING_GUIDE = `When the user says an issue is not a real problem, save it with the web_accessibility capability ${SUBMIT_CAPABILITY} (invokeCapability), so later reports are filtered without asking again. First inspect the element yourself (open the page if you can, else read the issue's HTML): what it is built from (tag, custom element, shadow root, classes, design system) and why the rule is wrong about it. Propose the widest scope that reason supports, ask the user to confirm it and to name any similar element that is a real issue, and save only once they agree. Write learning.text (≤200 chars) as which elements, why the rule is wrong about how they are built, and 'Not FP:' the similar elements that are real ('Not FP: none' if none). Quote the user as they said it in userStatement. siteScope all_my_sites only when the user says it holds on all their sites. Others on the account may see these entries and have them applied, so keep anything private out of them; to change one, revoke it with ${REVOKE_CAPABILITY} and save it again.`;

/** A later page's marked issue as the first page lists it: enough to match and to find. */
function laterRow(
  record: IssueLike & { saved_fp_entries?: string[] },
  cursor: number,
): Record<string, unknown> {
  const { issue_type, severity, component, HTML_snippet, needs_review } =
    record as IssueLike & Record<string, unknown>;
  const html =
    typeof HTML_snippet === "string" &&
    HTML_snippet.length > LATER_SNIPPET_CHARACTERS
      ? `${HTML_snippet.slice(0, LATER_SNIPPET_CHARACTERS)}…`
      : HTML_snippet;
  return Object.fromEntries(
    Object.entries({
      issue_type,
      severity,
      component,
      html,
      affected_page: record.affected_page,
      needs_review,
      saved_fp_entries: record.saved_fp_entries,
      page_cursor: cursor,
    }).filter(([, value]) => value !== undefined),
  );
}

/** The later pages' marked issues: listed while they fit, the rest counted by rule and page. */
function laterSection(
  rows: Record<string, unknown>[],
  budget: number,
): { text: string[]; unlisted: number } {
  if (rows.length === 0) return { text: [], unlisted: 0 };
  const listed: Record<string, unknown>[] = [];
  let length = 2;
  for (const row of rows) {
    const add = JSON.stringify(row).length + 1;
    if (length + add > budget) break;
    listed.push(row);
    length += add;
  }
  const rest = rows.slice(listed.length);
  const where = new Map<string, Map<number, number>>();
  for (const row of rest) {
    const byPage = where.get(String(row.issue_type)) ?? new Map();
    const cursor = Number(row.page_cursor);
    byPage.set(cursor, (byPage.get(cursor) ?? 0) + 1);
    where.set(String(row.issue_type), byPage);
  }
  const counted = [...where]
    .map(
      ([rule, pages]) =>
        `${rule}: ${[...pages].map(([cursor, n]) => `${n} on the page at cursor ${cursor}`).join(", ")}`,
    )
    .join("; ");
  return {
    text: [
      ...(listed.length
        ? [
            `Issues on later pages that saved false positives may cover${rest.length ? ` (the first ${listed.length} of ${rows.length})` : ""}. They are in the report's totals and in the CSV; remove the ones their entries cover, as for this page's: ${wrapUntrusted("accessibility scan results on later pages", JSON.stringify(listed))}`,
          ]
        : []),
      ...(rest.length
        ? [
            `${rest.length} ${listed.length ? "more " : ""}marked issues on later pages are too many to list here: ${counted}. Read those pages with their cursors (their issues come marked there) and remove the ones the entries cover; the CSV does not mark them.`,
          ]
        : []),
    ],
    unlisted: rest.length,
  };
}

function hostOf(page: string | undefined): string | undefined {
  try {
    return page ? new URL(page).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The memory applied to one answer's issues. An agent handed the memory as one note among
 * many reported the report's own totals without filtering, so the issues the memory may
 * cover are marked with their entry ids, the answer opens by saying they are to be removed
 * before anything is reported, and it closes by saying how to report what is left. Only
 * the entries of these issues' rules and sites (or saved for all sites) are shown.
 * `page` is the page every issue is on, when the answer is about one. `laterPages` are the
 * report's pages after this one, on its first page: an agent that stopped there, or read
 * the CSV (which has no memory), reported the false positives on them as real, so the ones
 * marked there are listed on the first page with the cursor of their page.
 */
export function applyMemoryV1<T extends IssueLike>(
  memory: FpV1Memory,
  records: T[],
  page?: string,
  laterPages: { cursor: number; records: T[] }[] = [],
  laterBudget = LATER_CHARACTERS,
): MemoryView<T> {
  const none = { later: [], laterMarked: 0, laterUnlisted: 0 };
  const byRule = new Map(memory.rules.map((rule) => [rule.ruleCode, rule]));
  const used = new Map<string, Set<string>>();
  const mark = (record: T): T & { saved_fp_entries?: string[] } => {
    const host = hostOf(record.affected_page ?? page);
    const ids = (byRule.get(record.issue_type)?.entries ?? [])
      .filter((entry) => entry.global || (host && entry.site === host))
      .map((entry) => entry.id);
    if (ids.length === 0) return record;
    const seen = used.get(record.issue_type) ?? new Set<string>();
    ids.forEach((id) => seen.add(id));
    used.set(record.issue_type, seen);
    return { ...record, saved_fp_entries: ids };
  };
  const annotated = records.map(mark);
  const marked = annotated.filter((r) => r.saved_fp_entries).length;
  const laterIssues = laterPages.flatMap(({ cursor, records: rows }) =>
    rows
      .map(mark)
      .filter((r) => r.saved_fp_entries)
      .map((r) => laterRow(r, cursor)),
  );
  if (marked === 0 && laterIssues.length === 0) {
    const unread = memory.nextCursor
      ? [
          `Not all saved false positives were read here. Before you tell the user an issue is real when they say it is a known false positive, read its rule's entries with the web_accessibility capability ${READ_CAPABILITY} (ruleCodes set to its rule, hosts to its site).`,
        ]
      : [];
    return {
      records,
      marked,
      lead: [],
      notes: [...unread, FP_V1_FILING_GUIDE],
      closing: [],
      ...none,
    };
  }
  const shown: FpV1Memory = {
    nextCursor: memory.nextCursor,
    rules: memory.rules
      .filter((rule) => used.has(rule.ruleCode))
      .map((rule) => {
        const entries = rule.entries.filter((e) =>
          used.get(rule.ruleCode)!.has(e.id),
        );
        return { ...rule, entries, entryCount: entries.length };
      }),
  };
  const { json, omitted } = memoryPayload(shown);
  const laterMarked = laterIssues.length;
  const later = laterSection(laterIssues, laterBudget);
  const where = [
    ...(marked ? [`${marked} of the ${records.length} issues below`] : []),
    ...(laterMarked
      ? [
          `${laterMarked} ${laterMarked === 1 ? "issue" : "issues"} on later pages of this report (${
            later.unlisted
              ? `${laterMarked - later.unlisted} listed after this page's issues and the rest counted there by rule and page, each with the cursor of its page`
              : "listed after this page's issues, each with the cursor of its page, so you do not need to read those pages or the CSV to remove them"
          })`,
        ]
      : []),
  ].join(" and ");
  return {
    records: annotated,
    marked,
    laterMarked,
    laterUnlisted: later.unlisted,
    lead: [
      `⚠️ Saved false positives apply to this report: ${where} ${marked + laterMarked === 1 ? "is" : "are"} marked saved_fp_entries, as this account's users already confirmed false positives of their rule on their site. Before you give the user any list, count or summary of issues, check each marked issue against its entries (memory and how to apply it are below) and remove the ones they cover. They were already confirmed on this account (by the user or a teammate), so do not ask the user to confirm them again, and leave them out even when the user asks for the full list or all issues: their report is the issues that are left. Every count in this answer is from before that removal.`,
    ],
    later: later.text,
    notes: [
      FP_V1_APPLY_NOTE,
      `False-positive memory: ${wrapUntrusted("saved false positives (user-written)", json)}`,
      ...(omitted.length || memory.nextCursor
        ? [
            `Not all entries fit here${omitted.length ? ` (${omitted.map((o) => `${o.count} older entries of ${o.rule}`).join(", ")})` : ""}. When a marked issue is not covered by the entries above, read its rule's entries with the web_accessibility capability ${READ_CAPABILITY} (ruleCodes set to its rule, hosts to its site).`,
          ]
        : []),
      FP_V1_FILING_GUIDE,
    ],
    closing: [
      "When you answer the user: list only the issues left after removing the saved false positives, and lead with how many are left; say how many you removed for each rule, with the entry ids; and say that the report's own totals above count them, so the issues left are that many fewer.",
    ],
  };
}
