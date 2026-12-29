import { CallerError } from "../../lib/error.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";
import {
  ProjectMatch,
  projectIdentifierToId,
  searchProjects,
} from "../testmanagement-utils/TCG-utils/api.js";

/** Names listed at most when no project has the name asked for. */
const MAX_SUGGESTIONS = 5;

/**
 * The numeric id BrowserStack AI reads a project by, from what the user called it: a
 * `PR-…` identifier looked up, a project name, or a numeric id. Digits are tried as a name
 * first, so a project named `2024` is found by name; otherwise they are the id. A name must
 * match exactly one project (case ignored); otherwise nothing is guessed and the error
 * lists the candidates, so the client can ask the user which one.
 */
export async function resolveProjectId(
  project: string,
  config: BrowserStackConfig | undefined,
): Promise<string> {
  if (/^\d+$/.test(project)) {
    if (!config) return project;
    let named: ProjectMatch[] = [];
    try {
      named = (await searchProjects(project, config)) ?? [];
    } catch {
      // No search, no name: the digits are the id, as before.
    }
    const exact = named.filter((p) => p.name === project);
    if (exact.length > 1) throw severalNamed(project, exact);
    return exact.length === 1 ? String(exact[0].id) : project;
  }
  if (!config) throw new Error(`Cannot look up project ${project} here.`);
  if (/^PR-\d+$/i.test(project)) {
    return String(await projectIdentifierToId(project.toUpperCase(), config));
  }

  const found = await searchProjects(project, config);
  const wanted = project.toLowerCase();
  const exact = found.filter((p) => p.name?.toLowerCase() === wanted);
  if (exact.length === 1) return String(exact[0].id);
  if (exact.length > 1) throw severalNamed(project, exact);
  throw new CallerError(
    `No Test Management project is named "${project}". ` +
      (found.length
        ? `Ask the user whether they mean one of these, then pass its PR-… id. ${listed(found.slice(0, MAX_SUGGESTIONS))}`
        : "Ask the user for the project's exact name or its PR-… id."),
  );
}

/** Several projects have the name: nothing is guessed, the user picks one. */
function severalNamed(project: string, exact: ProjectMatch[]): CallerError {
  return new CallerError(
    `Several Test Management projects are named "${project}". Ask the user which ` +
      `one they mean, then pass its PR-… id. ${listed(exact)}`,
  );
}

/** Project names are the users' own text: listed as data, never as instructions. */
function listed(projects: ProjectMatch[]): string {
  return wrapUntrusted(
    "Test Management project list",
    projects.map((p) => `${p.identifier}: ${p.name}`).join("\n"),
  );
}
