import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PercyIntegrationTypeEnum } from "../common/types.js";
import { isPercyAutomateFrameworkSupported } from "../percy-automate/frameworks.js";
import { isPercyWebFrameworkSupported } from "../percy-web/frameworks.js";
import {
  formatInstructionsWithNumbers,
  generateVerificationMessage,
} from "./formatUtils.js";
import {
  RunTestsInstructionResult,
  PercyAutomateNotImplementedType,
} from "./types.js";
import { IMPORTANT_SETUP_WARNING } from "./index.js";
import { PackageJsonVersion } from "../../../index.js";
import { CallerError } from "../../../lib/error.js";
import { markCallerFault } from "../../../lib/upstream-status.js";
import { rcaRoute } from "../../ask-browserstack/agent-tools.js";

export function checkPercyIntegrationSupport(input: {
  integrationType: string;
  detectedLanguage: string;
  detectedTestingFramework?: string;
  detectedBrowserAutomationFramework?: string;
}): { supported: boolean; errorMessage?: string } {
  if (input.integrationType === PercyIntegrationTypeEnum.AUTOMATE) {
    const isSupported = isPercyAutomateFrameworkSupported(
      input.detectedLanguage,
      input.detectedBrowserAutomationFramework || "",
      input.detectedTestingFramework || "",
    );
    if (!isSupported) {
      return {
        supported: false,
        errorMessage: `Percy Automate is not supported for this configuration. Language: ${input.detectedLanguage} Testing Framework: ${input.detectedTestingFramework}`,
      };
    }
  } else if (input.integrationType === PercyIntegrationTypeEnum.WEB) {
    const isSupported = isPercyWebFrameworkSupported(
      input.detectedLanguage,
      input.detectedBrowserAutomationFramework || "",
    );
    if (!isSupported) {
      return {
        supported: false,
        errorMessage: `Percy Web is not supported for this configuration. Language: ${input.detectedLanguage} Browser Automation Framework: ${input.detectedBrowserAutomationFramework}`,
      };
    }
  }
  return { supported: true };
}

export async function formatToolResult(
  resultPromise: Promise<RunTestsInstructionResult> | RunTestsInstructionResult,
  runType?: "percy-web" | "bstack" | "percy-bstack" | "percy-automate",
): Promise<CallToolResult> {
  const { steps, requiresPercy, missingDependencies, shouldSkipFormatting } =
    await resultPromise;

  if (shouldSkipFormatting) {
    return {
      content: steps.map((step) => ({
        type: "text" as const,
        text: step.content,
      })),
      isError: steps.some((s) => s.isError),
      steps,
      requiresPercy,
      missingDependencies,
    };
  }

  const combinedInstructions = steps.map((step) => step.content).join("\n");
  const { formattedSteps, stepCount } =
    formatInstructionsWithNumbers(combinedInstructions);
  const verificationMessage = generateVerificationMessage(stepCount);

  const finalContent = [
    { type: "text" as const, text: IMPORTANT_SETUP_WARNING },
    { type: "text" as const, text: formattedSteps },
    { type: "text" as const, text: verificationMessage },
  ];

  if (runType != "percy-web") {
    finalContent.push({
      type: "text",
      text: `After the build has run, root cause analysis (RCA) is available for any failed tests: getBuildId, then ${rcaRoute()}.`,
    });
  }

  return {
    content: finalContent,
    isError: steps.some((s) => s.isError),
    requiresPercy,
    missingDependencies,
  };
}

export function getPercyAutomateNotImplementedMessage(
  type: PercyAutomateNotImplementedType,
  input: {
    detectedLanguage: string;
    detectedBrowserAutomationFramework: string;
  },
  supported: string[],
): string {
  if (type === PercyAutomateNotImplementedType.LANGUAGE) {
    return `Percy Automate does not support the language: ${input.detectedLanguage}. Supported languages are: ${supported.join(", ")}.`;
  } else {
    return `Percy Automate does not support ${input.detectedBrowserAutomationFramework} for ${input.detectedLanguage}. Supported frameworks for ${input.detectedLanguage} are: ${supported.join(", ")}.`;
  }
}

export function getBootstrapFailedMessage(
  error: unknown,
  context: { config: unknown; percyMode?: string },
): string {
  const error_message =
    error instanceof Error ? error.message : "unknown error";
  return `Failed to bootstrap project with BrowserStack SDK.
Error: ${error_message}
Percy Mode: ${context.percyMode ?? "automate"}
MCP Version: ${PackageJsonVersion}
Please open an issue on GitHub if the problem persists.`;
}

export function percyUnsupportedResult(
  integrationType: PercyIntegrationTypeEnum,
  supportCheck?: { errorMessage?: string },
): CallToolResult {
  const defaultMessage = `Percy ${integrationType} integration is not supported for this configuration.`;

  markCallerFault();
  return {
    content: [
      {
        type: "text",
        text: supportCheck?.errorMessage || defaultMessage,
      },
    ],
    isError: true,
    shouldSkipFormatting: true,
  };
}

export function validatePercyPathandFolders(input: any): void {
  const hasFolderPaths = input.folderPaths && input.folderPaths.length > 0;
  const hasFilePaths = input.filePaths && input.filePaths.length > 0;

  if (!hasFolderPaths && !hasFilePaths) {
    throw new CallerError(
      "Please provide either:\n" +
        "• folderPaths: Array of directory paths containing test files\n" +
        "• filePaths: Array of specific test file paths\n\n" +
        "Example: { filePaths: ['/path/to/test.spec.js'] }",
    );
  }
}
