import { apiClient } from "../../../lib/apiClient.js";
import {
  TCG_TRIGGER_URL,
  TCG_POLL_URL,
  FETCH_DETAILS_URL,
  FORM_FIELDS_URL,
  BULK_CREATE_URL,
  TC_DETAILS_MAX_BATCH,
  TCG_POLL_INTERVAL_MS,
  TCG_POLL_MAX_WAIT_MS,
} from "./config.js";
import {
  DefaultFieldMaps,
  Scenario,
  CreateTestCasesFromFileArgs,
} from "./types.js";
import { createTestCasePayload } from "./helpers.js";
import { getBrowserStackAuth } from "../../../lib/get-auth.js";
import { BrowserStackConfig } from "../../../lib/types.js";
import { getTMBaseURL } from "../../../lib/tm-base-url.js";
import { CallerError } from "../../../lib/error.js";

/**
 * Fetch default and custom form fields for a project.
 */
export async function fetchFormFields(
  projectId: string,
  config: BrowserStackConfig,
): Promise<{ default_fields: any; custom_fields: any }> {
  const tmBaseUrl = await getTMBaseURL(config);
  const res = await apiClient.get({
    url: FORM_FIELDS_URL(tmBaseUrl, projectId),
    headers: {
      "API-TOKEN": getBrowserStackAuth(config),
    },
  });
  return res.data;
}

/**
 * Resolve a default-field input (priority/case_type) to the form's display or
 * internal name, matching case-insensitively. Returns undefined if no match.
 */
export function normalizeDefaultFieldValue(
  fieldValues: Array<{
    internal_name?: string | null;
    name?: string;
    value: any;
  }>,
  input: string,
  emit: "name" | "internal_name",
): string | undefined {
  const normalized = input.toLowerCase().trim();
  const match = fieldValues.find(
    (v) =>
      (v.internal_name ?? "").toLowerCase() === normalized ||
      (v.name ?? "").toLowerCase() === normalized,
  );
  if (!match) return undefined;
  if (emit === "name") return match.name;
  return match.internal_name ?? match.name;
}

export interface DefaultFieldInputs {
  priority?: string;
  case_type?: string;
  automation_status?: string;
}

/**
 * Normalize priority/case_type/automation_status against a project's already
 * fetched `default_fields`. priority and case_type resolve to the display name
 * (the create/update endpoints reject lowercase internal names); on no match
 * the raw value passes through. automation_status is special: its values carry
 * a null internal_name and hold the internal name in `value`, so it matches on
 * name-or-value and emits `value`. Callers own the fetch and its error path.
 */
export function normalizeDefaultFields(
  defaultFields: any,
  inputs: DefaultFieldInputs,
): DefaultFieldInputs {
  const out: DefaultFieldInputs = {};

  if (inputs.priority !== undefined) {
    out.priority =
      normalizeDefaultFieldValue(
        defaultFields?.priority?.values ?? [],
        inputs.priority,
        "name",
      ) ?? inputs.priority;
  }
  if (inputs.case_type !== undefined) {
    out.case_type =
      normalizeDefaultFieldValue(
        defaultFields?.case_type?.values ?? [],
        inputs.case_type,
        "name",
      ) ?? inputs.case_type;
  }
  if (inputs.automation_status !== undefined) {
    const values =
      (defaultFields?.automation_status?.values as Array<{
        name?: string;
        value?: string;
      }>) ?? [];
    const input = inputs.automation_status.toLowerCase().trim();
    const match = values.find(
      (v) =>
        (v.value ?? "").toLowerCase() === input ||
        (v.name ?? "").toLowerCase() === input,
    );
    out.automation_status = match?.value ?? inputs.automation_status;
  }

  return out;
}

/**
 * Trigger AI-based test case generation for a document.
 */
export async function triggerTestCaseGeneration(
  document: string,
  documentId: number,
  folderId: string,
  projectId: string,
  source: string,
  config: BrowserStackConfig,
  mimeType?: string,
): Promise<string> {
  const tmBaseUrl = await getTMBaseURL(config);
  const res = await apiClient.post({
    url: TCG_TRIGGER_URL(tmBaseUrl),
    headers: {
      "API-TOKEN": getBrowserStackAuth(config),
      "Content-Type": "application/json",
      "request-source": source,
    },
    body: {
      document,
      documentId,
      mimeType,
      folderId,
      projectId,
      source,
      webhookUrl: `${tmBaseUrl}/api/v1/projects/${projectId}/folder/${folderId}/webhooks/tcg`,
    },
  });
  if (res.status !== 200) {
    throw new Error(`Trigger failed: ${res.statusText || res.status}`);
  }
  return res.data["x-bstack-traceRequestId"];
}

/**
 * Initiate a fetch for test-case details; returns the traceRequestId for polling.
 */
export async function fetchTestCaseDetails(
  documentId: number,
  folderId: string,
  projectId: string,
  testCaseIds: string[],
  source: string,
  config: BrowserStackConfig,
): Promise<string> {
  if (testCaseIds.length === 0) {
    throw new CallerError("No testCaseIds provided to fetchTestCaseDetails");
  }
  const tmBaseUrl = await getTMBaseURL(config);
  const res = await apiClient.post({
    url: FETCH_DETAILS_URL(tmBaseUrl),
    headers: {
      "API-TOKEN": getBrowserStackAuth(config),
      "request-source": source,
      "Content-Type": "application/json",
    },
    body: {
      document_id: documentId,
      folder_id: folderId,
      project_id: projectId,
      test_case_ids: testCaseIds,
    },
  });
  // TCG accepted the request and reports failure in its body: the product's answer, not
  // the caller's input, so it stays untagged.
  if (res.data.data.success !== true) {
    throw new Error(`Fetch details failed: ${res.data.data.message}`);
  }
  return res.data.request_trace_id;
}

/**
 * Poll for a given traceRequestId until all test-case details are returned.
 */
export async function pollTestCaseDetails(
  traceRequestId: string,
  config: BrowserStackConfig,
): Promise<Record<string, any>> {
  const detailMap: Record<string, any> = {};
  let done = false;
  const tmBaseUrl = await getTMBaseURL(config);
  const TCG_POLL_URL_VALUE = TCG_POLL_URL(tmBaseUrl);
  const deadline = Date.now() + TCG_POLL_MAX_WAIT_MS;

  while (!done) {
    // Bail out if the backend never sends a "termination" message, so a stuck
    // job cannot keep this loop (and its callers) alive forever.
    if (Date.now() > deadline) {
      throw new Error(
        `TCG test-case detail polling timed out after ${TCG_POLL_MAX_WAIT_MS}ms (trace ${traceRequestId})`,
      );
    }

    // add a bit of jitter to avoid synchronized polling storms
    await new Promise((r) =>
      setTimeout(r, TCG_POLL_INTERVAL_MS + Math.random() * 5000),
    );

    const poll = await apiClient.post({
      url: `${TCG_POLL_URL_VALUE}?x-bstack-traceRequestId=${encodeURIComponent(traceRequestId)}`,
      headers: {
        "API-TOKEN": getBrowserStackAuth(config),
      },
      body: {},
    });

    if (!poll.data.data.success) {
      throw new Error(`Polling failed: ${poll.data.data.message}`);
    }

    for (const msg of poll.data.data.message) {
      if (msg.type === "termination") {
        done = true;
      }
      if (msg.type === "testcase_details") {
        for (const test of msg.data.testcase_details) {
          detailMap[test.id] = {
            steps: test.steps,
            preconditions: test.preconditions,
          };
        }
      }
    }
  }

  return detailMap;
}

/**
 * Poll for scenarios & testcases, trigger detail fetches, then poll all details in parallel.
 */
export async function pollScenariosTestDetails(
  args: CreateTestCasesFromFileArgs,
  traceId: string,
  context: any,
  documentId: number,
  source: string,
  config: BrowserStackConfig,
): Promise<Record<string, Scenario>> {
  const { folderId, projectReferenceId } = args;
  const scenariosMap: Record<string, Scenario> = {};
  const detailPromises: Promise<Record<string, any>>[] = [];
  let iteratorCount = 0;
  const tmBaseUrl = await getTMBaseURL(config);
  const TCG_POLL_URL_VALUE = TCG_POLL_URL(tmBaseUrl);

  // Promisify interval-style polling using a wrapper
  await new Promise<void>((resolve, reject) => {
    const timers: {
      interval?: ReturnType<typeof setInterval>;
      timeout?: ReturnType<typeof setTimeout>;
    } = {};
    const stop = () => {
      if (timers.interval) clearInterval(timers.interval);
      if (timers.timeout) clearTimeout(timers.timeout);
    };

    // Hard wall-clock deadline: if the backend never sends a "termination"
    // message, reject instead of letting the interval fire forever.
    timers.timeout = setTimeout(() => {
      stop();
      reject(
        new Error(
          `TCG scenario polling timed out after ${TCG_POLL_MAX_WAIT_MS}ms (trace ${traceId})`,
        ),
      );
    }, TCG_POLL_MAX_WAIT_MS);

    timers.interval = setInterval(async () => {
      try {
        const poll = await apiClient.post({
          url: `${TCG_POLL_URL_VALUE}?x-bstack-traceRequestId=${encodeURIComponent(traceId)}`,
          headers: {
            "API-TOKEN": getBrowserStackAuth(config),
          },
          body: {},
        });

        if (poll.status !== 200) {
          stop();
          reject(new Error(`Polling error: ${poll.statusText || poll.status}`));
          return;
        }

        for (const msg of poll.data.data.message) {
          if (msg.type === "scenario") {
            msg.data.scenarios.forEach((sc: any) => {
              scenariosMap[sc.id] = { id: sc.id, name: sc.name, testcases: [] };
            });
            const count = Object.keys(scenariosMap).length;
            await context.sendNotification({
              method: "notifications/progress",
              params: {
                progressToken: context._meta?.progressToken ?? traceId,
                progress: count,
                total: count,
                message: `Generated ${count} scenarios`,
              },
            });
          }

          if (msg.type === "testcase") {
            const sc = msg.data.scenario;
            if (sc) {
              const array = (
                Array.isArray(msg.data.testcases)
                  ? msg.data.testcases
                  : msg.data.testcases
                    ? [msg.data.testcases]
                    : []
              ).slice(0, TC_DETAILS_MAX_BATCH);
              const ids = array.map((tc: any) => tc.id || tc.test_case_id);

              const reqId = await fetchTestCaseDetails(
                documentId,
                folderId,
                projectReferenceId,
                ids,
                source,
                config,
              );
              detailPromises.push(pollTestCaseDetails(reqId, config));

              scenariosMap[sc.id] ||= {
                id: sc.id,
                name: sc.name,
                testcases: [],
                traceId,
              };
              scenariosMap[sc.id].testcases.push(...array);
              iteratorCount++;
              const total = Object.keys(scenariosMap).length;
              await context.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken: context._meta?.progressToken ?? traceId,
                  progress: iteratorCount,
                  total,
                  message: `Generated ${array.length} test cases for scenario ${iteratorCount} out of ${total}`,
                },
              });
            }
          }

          if (msg.type === "termination") {
            stop();
            resolve();
          }
        }
      } catch (err) {
        stop();
        reject(err);
      }
    }, TCG_POLL_INTERVAL_MS);
  });

  // once all detail fetches are triggered, wait for them to complete
  const detailsList = await Promise.all(detailPromises);
  const allDetails = detailsList.reduce((acc, cur) => ({ ...acc, ...cur }), {});

  // attach the fetched detail objects back to each testcase
  for (const scenario of Object.values(scenariosMap)) {
    scenario.testcases = scenario.testcases.map((tc: any) => ({
      ...tc,
      ...(allDetails[tc.id || tc.test_case_id] ?? {}),
    }));
  }

  return scenariosMap;
}

/**
 * Bulk-create generated test cases in BrowserStack.
 */
export async function bulkCreateTestCases(
  scenariosMap: Record<string, Scenario>,
  projectId: string,
  folderId: string,
  fieldMaps: DefaultFieldMaps,
  booleanFieldId: number | undefined,
  traceId: string,
  context: any,
  documentId: number,
  source: string,
  config: BrowserStackConfig,
): Promise<string> {
  const results: Record<string, any> = {};
  const total = Object.keys(scenariosMap).length;
  let doneCount = 0;
  let testCaseCount = 0;
  const tmBaseUrl = await getTMBaseURL(config);
  const BULK_CREATE_URL_VALUE = BULK_CREATE_URL(tmBaseUrl, projectId, folderId);

  for (const { id, testcases } of Object.values(scenariosMap)) {
    const cappedTestcases = testcases.slice(0, TC_DETAILS_MAX_BATCH);
    const testCaseLength = cappedTestcases.length;
    testCaseCount += testCaseLength;
    if (testCaseLength === 0) continue;
    const payload = {
      test_cases: cappedTestcases.map((tc) =>
        createTestCasePayload(
          tc,
          id,
          folderId,
          fieldMaps,
          documentId,
          booleanFieldId,
          traceId,
        ),
      ),
    };

    try {
      const resp = await apiClient.post({
        url: BULK_CREATE_URL_VALUE,
        headers: {
          "API-TOKEN": getBrowserStackAuth(config),
          "Content-Type": "application/json",
          "request-source": source,
        },
        body: payload,
      });
      results[id] = resp.data;
      await context.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: context._meta?.progressToken ?? "bulk-create",
          message: `Saving and creating test cases...`,
          total,
          progress: doneCount,
        },
      });
    } catch (error) {
      //send notification
      await context.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: context._meta?.progressToken ?? traceId,
          message: `Creation failed for scenario ${id}: ${error instanceof Error ? error.message : "Unknown error"}`,
          total,
          progress: doneCount,
        },
      });
      //continue to next scenario
      continue;
    }
    doneCount++;
  }
  const resultString = `Total of ${testCaseCount} test cases created in ${total} scenarios.`;
  return resultString;
}

export async function projectIdentifierToId(
  projectId: string,
  config: BrowserStackConfig,
): Promise<string> {
  const tmBaseUrl = await getTMBaseURL(config);
  const url = `${tmBaseUrl}/api/v1/projects/?q=${projectId}`;

  const response = await apiClient.get({
    url,
    headers: {
      "API-TOKEN": getBrowserStackAuth(config),
      accept: "application/json, text/plain, */*",
    },
  });
  // The list itself could not be read: the product's answer, not the identifier's fault.
  if (response.data.success !== true) {
    throw new Error(
      `Failed to fetch project ID: ${response.statusText || response.status}`,
    );
  }
  for (const project of response.data.projects) {
    if (project.identifier === projectId) {
      return project.id;
    }
  }
  throw new CallerError(`Project with identifier ${projectId} not found.`);
}

/** A Test Management project as its search lists it. */
export interface ProjectMatch {
  id: number;
  identifier: string;
  name: string;
}

/** Pages read at most: a search for a name rarely fills one page of 30. */
const MAX_PROJECT_PAGES = 10;

/**
 * The projects Test Management's search returns for `query` (a part of the name, case
 * ignored), every page up to MAX_PROJECT_PAGES.
 */
export async function searchProjects(
  query: string,
  config: BrowserStackConfig,
): Promise<ProjectMatch[]> {
  const tmBaseUrl = await getTMBaseURL(config);
  const found: ProjectMatch[] = [];
  for (let page = 1; page <= MAX_PROJECT_PAGES; page++) {
    const response = await apiClient.get({
      url: `${tmBaseUrl}/api/v1/projects/?q=${encodeURIComponent(query)}&page=${page}`,
      headers: {
        "API-TOKEN": getBrowserStackAuth(config),
        accept: "application/json, text/plain, */*",
      },
    });
    if (response.data?.success !== true) {
      throw new Error(
        `Failed to search projects: ${response.statusText || response.status}`,
      );
    }
    for (const p of response.data.projects ?? []) {
      found.push({ id: p.id, identifier: p.identifier, name: p.name });
    }
    if (!response.data.info?.next) break;
  }
  return found;
}

/** A Test Management folder as its folder list gives it. */
export interface TMFolder {
  id: number;
  name: string;
  parent_id: number | null;
  sub_folders_count: number;
}

/**
 * One folder of the project, read by id, or undefined when the project has no folder with
 * that id (404). The folder is under `self`; its sub-folders are not read.
 */
export async function getTMFolder(
  projectId: string,
  folderId: string,
  config: BrowserStackConfig,
): Promise<TMFolder | undefined> {
  const tmBaseUrl = await getTMBaseURL(config);
  let response;
  try {
    response = await apiClient.get({
      url: `${tmBaseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/folder/${encodeURIComponent(folderId)}`,
      headers: { "API-TOKEN": getBrowserStackAuth(config) },
    });
  } catch (error: any) {
    if (error?.response?.status === 404) return undefined;
    throw error;
  }
  const self = response.data?.self;
  if (!self || typeof self.name !== "string") {
    throw new Error(`Failed to read folder ${folderId}`);
  }
  return {
    id: Number(self.id ?? folderId),
    name: self.name,
    parent_id: self.parent_id ?? null,
    sub_folders_count: self.sub_folders_count ?? 0,
  };
}

/** A project's `PR-…` identifier, from its numeric id. */
export async function projectIdentifierOf(
  projectId: string,
  config: BrowserStackConfig,
): Promise<string> {
  const tmBaseUrl = await getTMBaseURL(config);
  const response = await apiClient.get({
    url: `${tmBaseUrl}/api/v1/projects/${encodeURIComponent(projectId)}`,
    headers: { "API-TOKEN": getBrowserStackAuth(config) },
  });
  const identifier = response.data?.data?.project?.identifier;
  if (typeof identifier !== "string" || !identifier) {
    throw new Error(`Failed to read project ${projectId}`);
  }
  return identifier;
}

/**
 * One page of a project's folders: the top level, or the sub-folders of `parentId`. Returns
 * the folders and whether there is a next page.
 */
export async function listTMFolders(
  projectIdentifier: string,
  parentId: number | undefined,
  page: number,
  config: BrowserStackConfig,
): Promise<{ folders: TMFolder[]; next: boolean }> {
  const tmBaseUrl = await getTMBaseURL(config);
  const where =
    parentId === undefined ? "folders" : `folders/${parentId}/sub-folders`;
  const [username, password] = getBrowserStackAuth(config).split(":");
  const response = await apiClient.get({
    url: `${tmBaseUrl}/api/v2/projects/${encodeURIComponent(projectIdentifier)}/${where}?p=${page}`,
    headers: {
      Authorization:
        "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
    },
  });
  // The top level answers { folders, info: { next } }; sub-folders answer
  // { success: true, folders } with every sub-folder on one page.
  if (
    !Array.isArray(response.data?.folders) ||
    response.data?.success === false
  ) {
    throw new Error(
      `Failed to list folders: ${response.data?.error || response.status}`,
    );
  }
  const folders: TMFolder[] = (response.data.folders ?? []).map(
    (f: TMFolder) => ({
      id: f.id,
      name: f.name,
      parent_id: f.parent_id ?? null,
      sub_folders_count: f.sub_folders_count ?? 0,
    }),
  );
  return { folders, next: Boolean(response.data.info?.next) };
}

export async function testCaseIdentifierToDetails(
  projectId: string,
  testCaseIdentifier: string,
  config: BrowserStackConfig,
): Promise<{ testCaseId: string; folderId: string }> {
  const tmBaseUrl = await getTMBaseURL(config);
  const url = `${tmBaseUrl}/api/v1/projects/${projectId}/test-cases/search?q[query]=${testCaseIdentifier}`;

  const response = await apiClient.get({
    url,
    headers: {
      "API-TOKEN": getBrowserStackAuth(config),
      accept: "application/json, text/plain, */*",
    },
  });

  if (response.data.success !== true) {
    throw new Error(
      `Failed to fetch test case details: ${response.statusText || response.status}`,
    );
  }

  // Check if test_cases array exists and has items
  if (
    !response.data.test_cases ||
    !Array.isArray(response.data.test_cases) ||
    response.data.test_cases.length === 0
  ) {
    throw new CallerError(
      `No test cases found in response for identifier ${testCaseIdentifier}`,
    );
  }

  for (const testCase of response.data.test_cases) {
    if (testCase.identifier === testCaseIdentifier) {
      // Extract folder ID from the links.folder URL
      // URL format: "/api/v1/projects/1930314/folder/10193436/test-cases"
      let folderId = "";
      if (testCase.links && testCase.links.folder) {
        const folderMatch = testCase.links.folder.match(/\/folder\/(\d+)\//);
        if (folderMatch && folderMatch[1]) {
          folderId = folderMatch[1];
        }
      }

      if (!folderId) {
        throw new Error(
          `Could not extract folder ID for test case ${testCaseIdentifier}`,
        );
      }

      return {
        testCaseId: testCase.id.toString(),
        folderId: folderId,
      };
    }
  }

  throw new CallerError(
    `Test case with identifier ${testCaseIdentifier} not found.`,
  );
}
