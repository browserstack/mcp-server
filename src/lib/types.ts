export type BrowserStackConfig = {
  "browserstack-username": string;
  "browserstack-access-key": string;
  /** Set by a host that wraps this server: "plugin" for calls from the BrowserStack plugin. Telemetry only. */
  "mcp-source"?: string;
  /** The plugin release that made the call, when `mcp-source` is "plugin". Telemetry only. */
  "plugin-version"?: string;
};
