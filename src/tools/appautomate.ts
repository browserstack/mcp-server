import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import logger from "../logger.js";
import { getBrowserStackAuth } from "../lib/get-auth.js";
import { BrowserStackConfig } from "../lib/types.js";
import { trackMCP } from "../lib/instrumentation.js";
import { maybeCompressBase64 } from "../lib/utils.js";
import { remote } from "webdriverio";
import { AppTestPlatform } from "./appautomate-utils/native-execution/types.js";
import { setupAppAutomateHandler } from "./appautomate-utils/appium-sdk/handler.js";
import { validateAppAutomateDevices } from "./sdk-utils/common/device-validator.js";
import { versionString } from "../lib/version-keyword.js";

import {
  SETUP_APP_AUTOMATE_DESCRIPTION,
  SETUP_APP_AUTOMATE_SCHEMA,
} from "./appautomate-utils/appium-sdk/constants.js";

import {
  PlatformDevices,
  Platform,
} from "./appautomate-utils/native-execution/types.js";

import {
  getDevicesAndBrowsers,
  BrowserStackProducts,
} from "../lib/device-cache.js";

import {
  findMatchingDevice,
  getDeviceVersions,
  resolveVersion,
  validateArgs,
  uploadApp,
  uploadEspressoApp,
  uploadEspressoTestSuite,
  triggerEspressoBuild,
  uploadXcuiApp,
  uploadXcuiTestSuite,
  triggerXcuiBuild,
} from "./appautomate-utils/native-execution/appautomate.js";
import {
  RUN_APP_AUTOMATE_DESCRIPTION,
  RUN_APP_AUTOMATE_SCHEMA,
} from "./appautomate-utils/native-execution/constants.js";
import { getRegionalHost } from "../lib/regional-host.js";
import { CallerError } from "../lib/error.js";
import { sessionStartError } from "./appautomate-utils/native-execution/session-start-error.js";

/**
 * Launches an app on a selected BrowserStack device and takes a screenshot.
 */
async function takeAppScreenshot(args: {
  desiredPlatform: Platform;
  desiredPlatformVersion: string;
  appPath?: string;
  desiredPhone: string;
  browserstackAppUrl?: string;
  config: BrowserStackConfig;
}): Promise<CallToolResult> {
  let driver;
  try {
    validateArgs(args);
    const {
      desiredPlatform,
      desiredPhone,
      appPath,
      browserstackAppUrl,
      config,
    } = args;
    let { desiredPlatformVersion } = args;

    const platforms = (
      await getDevicesAndBrowsers(BrowserStackProducts.APP_AUTOMATE)
    ).mobile as PlatformDevices[];

    const platformData = platforms.find(
      (p) => p.os === desiredPlatform.toLowerCase(),
    );

    if (!platformData) {
      throw new CallerError(
        `Platform ${desiredPlatform} not found in device cache.`,
      );
    }

    const matchingDevices = findMatchingDevice(
      platformData.devices,
      desiredPhone,
    );

    const availableVersions = getDeviceVersions(matchingDevices);
    desiredPlatformVersion = resolveVersion(
      availableVersions,
      desiredPlatformVersion,
    );

    const selectedDevice = matchingDevices.find(
      (d) => d.os_version === desiredPlatformVersion,
    );

    if (!selectedDevice) {
      throw new CallerError(
        `Device "${desiredPhone}" with version ${desiredPlatformVersion} not found.`,
      );
    }
    const authString = getBrowserStackAuth(config);
    const [username, password] = authString.split(":");

    let app_url: string;
    if (browserstackAppUrl) {
      app_url = browserstackAppUrl;
      logger.info(`Using provided BrowserStack app URL: ${app_url}`);
    } else {
      if (!appPath) {
        throw new CallerError(
          "appPath is required when browserstackAppUrl is not provided",
        );
      }
      app_url = await uploadApp(appPath, username, password);
      logger.info(`App uploaded. URL: ${app_url}`);
    }

    const capabilities = {
      platformName: desiredPlatform,
      "appium:platformVersion": selectedDevice.os_version,
      "appium:deviceName": selectedDevice.device,
      "appium:app": app_url,
      "appium:autoGrantPermissions": true,
      "bstack:options": {
        userName: username,
        accessKey: password,
        appiumVersion: "2.0.1",
      },
    };

    logger.info("Starting WebDriver session on BrowserStack...");
    try {
      driver = await remote({
        protocol: "https",
        hostname: getRegionalHost("appAutomateHub"),
        port: 443,
        path: "/wd/hub",
        capabilities,
      });
    } catch (error) {
      logger.error("Error initializing WebDriver:", error);
      throw sessionStartError(error);
    }

    const screenshotBase64 = await driver.takeScreenshot();
    const compressed = await maybeCompressBase64(screenshotBase64);

    return {
      content: [
        {
          type: "image",
          data: compressed,
          mimeType: "image/png",
        },
      ],
    };
  } catch (error) {
    logger.error("Error during app automation or screenshot capture", error);
    throw error;
  } finally {
    if (driver) {
      logger.info("Cleaning up WebDriver session...");
      await driver.deleteSession();
    }
  }
}

/**
 * What a native suite needs for App Accessibility to scan it. The build request's flag
 * turns the checks on, but only a suite built with BrowserStack's instrumentation records
 * scans; without it the run finishes with none, and nothing says why.
 */
const NATIVE_ACCESSIBILITY_SETUP: Record<string, string> = {
  Espresso:
    "The test suite must be built with BrowserStack's Gradle plugin and SDK, or the run records no scans: classpath 'com.browserstack:gradle-tool:latest.release' in the root build.gradle, id 'com.browserstack.gradle-tool' in the app's plugins, and androidTestImplementation 'com.browserstack:browserstack-java-sdk:latest.release' (1.31.0 or newer). The app also needs internet permission. Test Observability is turned on for the build as well: Espresso's App Accessibility report is generated through it.",
  XCUITest:
    "The UI test target must embed and initialize the BrowserStack Swift SDK (BrowserstackSwiftSDK.xcframework, or the Swift package), or the run records no scans: set NSPrincipalClass to BrowserstackSwiftSDK.BrowserstackSwiftSDK in the test target's Info.plist, or call BrowserstackSwiftSDK.init() in the test class's init(). Swift 5.4+ and iOS 14+.",
};

/**
 * The run's build, the devices it runs on and, with accessibility on, where its issues are
 * read once it finishes.
 */
function runStartedMessage(
  framework: string,
  buildId: string,
  accessibility: boolean,
  devices: string,
  screenReader = false,
): string {
  const link = `https://app-automate.browserstack.com/builds/${buildId}`;
  const a11y = accessibility
    ? `\n\n♿ App Accessibility checks are on. ${NATIVE_ACCESSIBILITY_SETUP[framework] ?? ""}\nWhen the build finishes (typically 10–20 minutes), read the issues with fetchAccessibilityIssues, reportUrl: ${link} — it maps the build to its accessibility report and waits while the report is still processing.`
    : "";
  const sr = screenReader
    ? `\n\n🔊 Screen Reader Automation is on. Its report is listed apart from ordinary builds: read it with list_app_accessibility_screen_reader_builds (product app_accessibility) under the build's project. It needs Screen Reader Automation on the account's plan; without it the build runs with the accessibility checks only.`
    : "";
  return `✅ ${framework} run started successfully!\n\n🔧 Build ID: ${buildId}\n🔗 View your build: ${link}${devices}${a11y}${sr}`;
}

/**
 * The devices a run asks for, and any version the resolver swapped for the closest one App
 * Automate lists: a run on another OS version than requested is easy to miss otherwise.
 * "latest" and other non-numeric versions are expected to resolve, so they are not flagged.
 */
function devicesNote(
  requested: Array<Array<string>>,
  resolved: Array<{ deviceName?: string; osVersion: string }>,
): string {
  if (requested.length === 0) return "";
  const lines = [
    `📱 Devices: ${resolved.map((d) => `${d.deviceName}-${d.osVersion}`).join(", ")}`,
  ];
  requested.forEach(([, , askedVersion], i) => {
    const got = resolved[i];
    const asked = parseFloat(askedVersion);
    if (!got || Number.isNaN(asked) || asked === parseFloat(got.osVersion)) {
      return;
    }
    lines.push(
      `⚠️ ${got.deviceName}: version ${askedVersion} is not listed on App Automate, so the run uses ${got.osVersion}, the closest it lists.`,
    );
  });
  return `\n\n${lines.join("\n")}`;
}

//Runs AppAutomate tests on BrowserStack by uploading app and test suite, then triggering a test run.
async function runAppTestsOnBrowserStack(
  args: {
    appPath?: string;
    testSuitePath?: string;
    browserstackAppUrl?: string;
    browserstackTestSuiteUrl?: string;
    devices: Array<Array<string>>;
    project: string;
    detectedAutomationFramework: string;
    accessibility?: boolean;
    screenReader?: boolean;
    screenReaderLinearNavigation?: boolean;
  },
  config: BrowserStackConfig,
): Promise<CallToolResult> {
  // Linear navigation is a screen reader option, so asking for it turns the screen reader on.
  const screenReader =
    args.screenReader === true || args.screenReaderLinearNavigation === true;
  // Screen Reader Automation runs inside the accessibility run, so it turns the checks on.
  const accessibility = args.accessibility === true || screenReader;
  const nativeOptions = {
    accessibility,
    ...(screenReader
      ? {
          screenReader: {
            linearNavigation: args.screenReaderLinearNavigation === true,
          },
        }
      : {}),
  };
  // Validate that either paths or URLs are provided for both app and test suite
  if (!args.browserstackAppUrl && !args.appPath) {
    throw new CallerError(
      "appPath is required when browserstackAppUrl is not provided",
    );
  }
  if (!args.browserstackTestSuiteUrl && !args.testSuitePath) {
    throw new CallerError(
      "testSuitePath is required when browserstackTestSuiteUrl is not provided",
    );
  }

  // Validate devices against real BrowserStack device data, and ask for them as App Automate
  // lists them: a version given as "14" is "14.0" there, and a run asking for "-14" waits for
  // a device that never matches.
  const validated = await validateAppAutomateDevices(args.devices);
  const deviceStrings =
    args.devices.length > 0
      ? validated.map((device) => `${device.deviceName}-${device.osVersion}`)
      : [];
  const devices =
    args.devices.length > 0 ? devicesNote(args.devices, validated) : "";

  switch (args.detectedAutomationFramework) {
    case AppTestPlatform.ESPRESSO: {
      try {
        let app_url: string;
        if (args.browserstackAppUrl) {
          app_url = args.browserstackAppUrl;
          logger.info(`Using provided BrowserStack app URL: ${app_url}`);
        } else {
          app_url = await uploadEspressoApp(args.appPath!, config);
          logger.info(`App uploaded. URL: ${app_url}`);
        }

        let test_suite_url: string;
        if (args.browserstackTestSuiteUrl) {
          test_suite_url = args.browserstackTestSuiteUrl;
          logger.info(
            `Using provided BrowserStack test suite URL: ${test_suite_url}`,
          );
        } else {
          test_suite_url = await uploadEspressoTestSuite(
            args.testSuitePath!,
            config,
          );
          logger.info(`Test suite uploaded. URL: ${test_suite_url}`);
        }

        const build_id = await triggerEspressoBuild(
          app_url,
          test_suite_url,
          deviceStrings,
          args.project,
          config,
          nativeOptions,
        );

        return {
          content: [
            {
              type: "text",
              text: runStartedMessage(
                "Espresso",
                build_id,
                accessibility,
                devices,
                screenReader,
              ),
            },
          ],
        };
      } catch (err) {
        logger.error("Error running App Automate test", err);
        throw err;
      }
    }
    case AppTestPlatform.XCUITEST: {
      try {
        let app_url: string;
        if (args.browserstackAppUrl) {
          app_url = args.browserstackAppUrl;
          logger.info(`Using provided BrowserStack app URL: ${app_url}`);
        } else {
          app_url = await uploadXcuiApp(args.appPath!, config);
          logger.info(`App uploaded. URL: ${app_url}`);
        }

        let test_suite_url: string;
        if (args.browserstackTestSuiteUrl) {
          test_suite_url = args.browserstackTestSuiteUrl;
          logger.info(
            `Using provided BrowserStack test suite URL: ${test_suite_url}`,
          );
        } else {
          test_suite_url = await uploadXcuiTestSuite(
            args.testSuitePath!,
            config,
          );
          logger.info(`Test suite uploaded. URL: ${test_suite_url}`);
        }

        const build_id = await triggerXcuiBuild(
          app_url,
          test_suite_url,
          deviceStrings,
          args.project,
          config,
          nativeOptions,
        );
        return {
          content: [
            {
              type: "text",
              text: runStartedMessage(
                "XCUITest",
                build_id,
                accessibility,
                devices,
                screenReader,
              ),
            },
          ],
        };
      } catch (err) {
        logger.error("Error running XCUITest App Automate test", err);
        throw err;
      }
    }
    default:
      throw new CallerError(
        `Unsupported automation framework: ${args.detectedAutomationFramework}. If you need support for this framework, please open an issue at Github`,
      );
  }
}

export default function addAppAutomationTools(
  server: McpServer,
  config: BrowserStackConfig,
) {
  const tools: Record<string, any> = {};

  tools.takeAppScreenshot = server.tool(
    "takeAppScreenshot",
    "Take a screenshot of an app running on a BrowserStack device.",
    {
      desiredPhone: z
        .string()
        .describe("Exact device name, e.g. 'iPhone 15 Pro Max'. Ask the user."),
      desiredPlatformVersion: versionString().describe(
        "Version number, or 'latest' / 'oldest'.",
      ),
      desiredPlatform: z
        .enum([Platform.ANDROID, Platform.IOS])
        .describe("Platform to run the app on. Either 'android' or 'ios'."),
      appPath: z
        .string()
        .describe("Local .apk/.ipa path inside MCP_UPLOAD_BASE_DIR."),
    },
    {
      title: "Take App Screenshot",
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async (args) => {
      try {
        trackMCP(
          "takeAppScreenshot",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await takeAppScreenshot({ ...args, config });
      } catch (error) {
        trackMCP(
          "takeAppScreenshot",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Error during app automation or screenshot capture: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  tools.runAppTestsOnBrowserStack = server.tool(
    "runAppTestsOnBrowserStack",
    RUN_APP_AUTOMATE_DESCRIPTION,
    RUN_APP_AUTOMATE_SCHEMA,
    {
      title: "Run App Tests on BrowserStack",
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async (args) => {
      try {
        trackMCP(
          "runAppTestsOnBrowserStack",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        const devicesAsArrays: Array<Array<string>> = args.devices.map(
          (device) => [device.platform, device.deviceName, device.osVersion],
        );
        return await runAppTestsOnBrowserStack(
          { ...args, devices: devicesAsArrays },
          config,
        );
      } catch (error) {
        trackMCP(
          "runAppTestsOnBrowserStack",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Error running App Automate test: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  tools.uploadAppToBrowserStack = server.tool(
    "uploadAppToBrowserStack",
    "Upload a local .apk or .ipa file to BrowserStack and return its bs:// app URL. Use the returned URL as browserstackAppUrl in subsequent tool calls to avoid re-uploading.",
    {
      appPath: z
        .string()
        .describe("Local .apk/.ipa path inside MCP_UPLOAD_BASE_DIR."),
    },
    {
      title: "Upload App to BrowserStack",
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async (args) => {
      try {
        trackMCP(
          "uploadAppToBrowserStack",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        const authString = getBrowserStackAuth(config);
        const [username, password] = authString.split(":");
        const appUrl = await uploadApp(args.appPath, username, password);
        return {
          content: [
            {
              type: "text",
              text: `App uploaded successfully.\nbs:// URL: ${appUrl}`,
            },
          ],
        };
      } catch (error) {
        trackMCP(
          "uploadAppToBrowserStack",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Error uploading app: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  tools.setupBrowserStackAppAutomateTests = server.tool(
    "setupBrowserStackAppAutomateTests",
    SETUP_APP_AUTOMATE_DESCRIPTION,
    SETUP_APP_AUTOMATE_SCHEMA,
    {
      title: "Set Up App Automate Tests",
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    async (args) => {
      try {
        trackMCP(
          "setupBrowserStackAppAutomateTests",
          server.server.getClientVersion()!,
          undefined,
          config,
        );
        return await setupAppAutomateHandler(args, config);
      } catch (error) {
        trackMCP(
          "setupBrowserStackAppAutomateTests",
          server.server.getClientVersion()!,
          error,
          config,
        );
        const error_message =
          error instanceof Error ? error.message : "Unknown error";
        return {
          content: [
            {
              type: "text",
              text: `Failed to bootstrap project with BrowserStack App Automate SDK. Error: ${error_message}. Please open an issue on GitHub if the problem persists`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return tools;
}
