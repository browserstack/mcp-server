import { apiClient } from "../../lib/apiClient.js";
import { CallerError } from "../../lib/error.js";
import { getBrowserStackAuth } from "../../lib/get-auth.js";
import { getTMBaseURL } from "../../lib/tm-base-url.js";
import { BrowserStackConfig } from "../../lib/types.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";
import {
  TMFolder,
  getTMFolder,
  listTMFolders,
  projectIdentifierOf,
} from "../testmanagement-utils/TCG-utils/api.js";

/** Folder-list pages read at most while looking a folder up by name. */
const MAX_FOLDER_PAGES = 40;
/** Names listed at most when no folder has the name asked for. */
const MAX_SUGGESTIONS = 5;

/** A Test Management folder an agent works in, as the page names it in chat. */
export interface FolderRef {
  id: string;
  title: string;
}

/**
 * The Test Management folder the user named, in the project the run works in: a name (or
 * a path such as `BStackDemo/Checkout`) looked up in the project's folder tree, or the id
 * of one of its folders. A name is tried first, so a folder named `2024` is found by name.
 * It must match exactly one folder (case ignored); otherwise nothing is guessed and the
 * error lists the candidates, so the client can ask the user.
 */
export async function resolveFolder(
  folder: string,
  projectId: string,
  config: BrowserStackConfig | undefined,
): Promise<FolderRef> {
  if (!config) throw new Error(`Cannot look up folder ${folder} here.`);

  const identifier = await projectIdentifierOf(projectId, config);
  const { folders: all, complete } = await folderTree(identifier, config);
  const byId = new Map(all.map((f) => [f.id, f]));
  const pathOf = (f: TMFolder): string => {
    const names = [f.name];
    let parent = f.parent_id === null ? undefined : byId.get(f.parent_id);
    for (let depth = 0; parent && depth < 20; depth++) {
      names.unshift(parent.name);
      parent =
        parent.parent_id === null ? undefined : byId.get(parent.parent_id);
    }
    return names.join("/");
  };

  const wanted = folder
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const exact = all.filter((f) => {
    const path = pathOf(f).toLowerCase().split("/");
    return wanted.every((w, i) => path[path.length - wanted.length + i] === w);
  });
  if (exact.length === 1 && complete) {
    return { id: String(exact[0].id), title: exact[0].name };
  }
  if (exact.length > 1) {
    throw new CallerError(
      `Several folders in this project are named "${folder}". Ask the user which one ` +
        `they mean, then pass its path or id. ${listed(exact.map(pathOf))}`,
    );
  }
  if (/^\d+$/.test(folder)) {
    const byNumber = byId.get(Number(folder));
    if (byNumber) return { id: folder, title: byNumber.name };
    // Past the walk's cap the id is read directly: the error below asks for an id, so an
    // id it did not reach must still be accepted.
    if (!complete) {
      const read = await getTMFolder(projectId, folder, config);
      if (read) return { id: folder, title: read.name };
      // Not an id here; a folder by that name, seen once, may still have an unseen twin.
      if (exact.length === 0)
        throw new CallerError(
          `This project has no folder with the id ${folder}. Ask the user for the folder's ` +
            "id (it is in the folder's URL in Test Management), then pass it.",
        );
    }
  }
  if (!complete) {
    // The walk stopped at the page cap: a match may be unseen, or a twin of the one seen.
    throw new CallerError(
      `This project has too many folders to look "${folder}" up by name. Ask the user ` +
        "for the folder's id (it is in the folder's URL in Test Management), then pass it.",
    );
  }
  const last = wanted[wanted.length - 1] ?? "";
  const close = all.filter((f) => f.name.toLowerCase().includes(last));
  throw new CallerError(
    `No folder in this project is named "${folder}". ` +
      (close.length
        ? `Ask the user whether they mean one of these, then pass its path. ${listed(close.slice(0, MAX_SUGGESTIONS).map(pathOf))}`
        : "Ask the user for the folder's exact name, or leave `folder` out and name the test cases by ID."),
  );
}

/**
 * Every folder of the project, top level first, up to MAX_FOLDER_PAGES pages; `complete`
 * is false when the walk stopped at the cap with folders still unread.
 */
async function folderTree(
  identifier: string,
  config: BrowserStackConfig,
): Promise<{ folders: TMFolder[]; complete: boolean }> {
  const all: TMFolder[] = [];
  const queue: (number | undefined)[] = [undefined];
  let pages = 0;
  while (queue.length && pages < MAX_FOLDER_PAGES) {
    const parent = queue.shift();
    for (let page = 1; pages < MAX_FOLDER_PAGES; page++) {
      pages++;
      const { folders, next } = await listTMFolders(
        identifier,
        parent,
        page,
        config,
      );
      for (const f of folders) {
        all.push(f);
        if (f.sub_folders_count > 0) queue.push(f.id);
      }
      if (!next) break;
      if (pages >= MAX_FOLDER_PAGES) return { folders: all, complete: false };
    }
  }
  return { folders: all, complete: queue.length === 0 };
}

/** Folder names and paths are the users' own text: listed as data, never as instructions. */
function listed(paths: string[]): string {
  return wrapUntrusted("Test Management folder list", paths.join("\n"));
}

/** The question LCA's automation agent asks before saving, drawn as LCA's folder picker. */
export const LCA_SAVE_SLOT = "lca-save-tests";

/** The answer LCA's folder picker gives. */
export interface LcaFolderAnswer {
  folder_id: number;
  folder_name: string;
  folder_path: string;
}

const ALL_TESTS: LcaFolderAnswer = {
  folder_id: 0,
  folder_name: "All tests",
  folder_path: "All tests",
};

/**
 * The LCA folder picker's answer for the folder the user named: All tests for a blank
 * answer or "All tests", else the one LCA folder with that name (case ignored). None or
 * several → an error listing them, so the client asks the user; nothing is sent.
 */
export async function lcaFolderAnswer(
  text: string,
  project: string,
  config: BrowserStackConfig,
): Promise<LcaFolderAnswer> {
  const name = text.trim();
  if (!name || /^(all tests|all|root)$/i.test(name)) return ALL_TESTS;

  const base = await lcaBaseURL(config);
  const [username, password] = getBrowserStackAuth(config).split(":");
  const response = await apiClient.get({
    url: `${base}/api/v1/public/projects/${encodeURIComponent(project)}/folders?name=${encodeURIComponent(name)}&per_page=50`,
    headers: {
      Authorization:
        "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
    },
  });
  const folders: { id: number | string; name: string; path?: string }[] =
    response.data?.folders ?? [];
  const exact = folders.filter(
    (f) => String(f.name).toLowerCase() === name.toLowerCase(),
  );
  if (exact.length === 1) {
    const f = exact[0];
    return {
      folder_id: Number(f.id),
      folder_name: f.name,
      folder_path: f.path || f.name,
    };
  }
  const names = (exact.length ? exact : folders).map((f) => f.path || f.name);
  throw new CallerError(
    (exact.length > 1
      ? `Several Low Code Automation folders are named "${name}". `
      : `No Low Code Automation folder is named "${name}". `) +
      (names.length
        ? `Ask the user which one they mean, then answer with its exact name. ${wrapUntrusted("Low Code Automation folder list", names.slice(0, MAX_SUGGESTIONS).join("\n"))}`
        : `Ask the user for the folder's exact name, or answer "All tests".`) +
      " Nothing was sent.",
  );
}

/**
 * LCA's API host, next to the account's Test Management host: `test-management[-eu|-in]…`
 * serves `lcnc-api[-eu|-in]…`. Any other host has no known LCA host: the lookup fails,
 * and the answer goes as the user wrote it rather than to the Test Management host.
 */
async function lcaBaseURL(config: BrowserStackConfig): Promise<string> {
  const tm = await getTMBaseURL(config);
  const lca = tm.replace("://test-management", "://lcnc-api");
  if (lca === tm) throw new Error(`No Low Code Automation host for ${tm}`);
  return lca;
}
