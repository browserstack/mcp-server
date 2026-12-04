export enum TestStatus {
  PASSED = "passed",
  FAILED = "failed",
  PENDING = "pending",
  SKIPPED = "skipped",
}

export interface TestDetails {
  status: TestStatus;
  details: any;
  children?: TestDetails[];
  display_name?: string;
}

export interface TestRun {
  hierarchy: TestDetails[];
  pagination?: {
    has_next: boolean;
    next_page: string | null;
  };
}

// Trimmed per-test failure signature for downstream clustering.
// Never carries full stack traces: error_summary is the error message plus one stack frame.
export interface TestFailureSignature {
  category?: string;
  error_summary?: string;
  file_path?: string;
  is_flaky?: boolean;
  is_always_failing?: boolean;
  is_new_failure?: boolean;
}

export type SmartTag = "flaky" | "always_failing" | "new_failure";

export interface FailedTestInfo {
  test_id: number;
  test_name: string;
  // The test's own status (passed/failed/pending/skipped). listTestIds returns
  // ALL tests by default, so consumers rely on this to filter/group.
  status?: TestStatus;
  // Present only when listTestIds is called with includeFailureDetail=true
  // (only failed tests carry a signature).
  failure?: TestFailureSignature;
  // Smart tags that are set on this test, for ANY status: a flaky test that passed
  // or was skipped this run still carries "flaky". Absent when none is set.
  tags?: SmartTag[];
  // BrowserStack session id, when the test listing reports one. Feed straight
  // to getFailureLogs — no build-id lookup needed for Automate.
  session_id?: string;
}

export enum RCAState {
  PENDING = "pending",
  FETCHING_LOGS = "fetching_logs",
  GENERATING_RCA = "generating_rca",
  GENERATED_RCA = "generated_rca",
  COMPLETED = "completed",
  FAILED = "failed",
  LLM_SERVICE_ERROR = "LLM_SERVICE_ERROR",
  LOG_FETCH_ERROR = "LOG_FETCH_ERROR",
  UNKNOWN_ERROR = "UNKNOWN_ERROR",
  TIMEOUT = "TIMEOUT",
}

export interface RCATestCase {
  id: number;
  testRunId: number;
  state: RCAState;
  rcaData?: any;
}

export interface RCAResponse {
  testCases: RCATestCase[];
}

export interface BuildIdArgs {
  browserStackProjectName?: string;
  browserStackBuildName?: string;
  buildNumber?: number;
  buildUrl?: string;
}
