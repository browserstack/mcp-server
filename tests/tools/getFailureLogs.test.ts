import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getFailureLogs } from '../../src/tools/get-failure-logs';
import * as automate from '../../src/tools/failurelogs-utils/automate';
import * as appAutomate from '../../src/tools/failurelogs-utils/app-automate';
import { readAppAutomateSession } from '../../src/tools/failurelogs-utils/resolve-app-build-id';
import { retrieveSessionVideo } from '../../src/tools/failurelogs-utils/video';
import { detectSession } from '../../src/tools/automate-utils/resolve-hashed-build-id';
import { LogsNotFoundError } from '../../src/tools/failurelogs-utils/utils';

vi.mock('../../src/config', () => ({
  __esModule: true,
  default: {
    browserstackUsername: 'fake-user',
    browserstackAccessKey: 'fake-key',
  },
}));

vi.mock('../../src/lib/instrumentation', () => ({
  trackMCP: vi.fn()
}));

vi.mock('../../src/tools/failurelogs-utils/resolve-app-build-id', () => ({
  readAppAutomateSession: vi.fn(),
}));

vi.mock('../../src/tools/automate-utils/resolve-hashed-build-id', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  detectSession: vi.fn(),
}));

vi.mock('../../src/tools/failurelogs-utils/video', () => ({
  retrieveSessionVideo: vi.fn(),
}));

// Mock the utility functions with implementations
vi.mock('../../src/tools/failurelogs-utils/automate', () => ({
  retrieveNetworkFailures: vi.fn(),
  retrieveSessionFailures: vi.fn(),
  retrieveConsoleFailures: vi.fn(),
  filterSessionFailures: vi.fn((text: string) => {
    const lines = text.split('\n');
    return lines.filter((line: string) => 
      line.includes('ERROR') || 
      line.includes('EXCEPTION') || 
      line.includes('FATAL')
    );
  }),
  filterConsoleFailures: vi.fn((text: string) => {
    const lines = text.split('\n');
    return lines.filter((line: string) => 
      line.includes('Failed to load resource') || 
      line.includes('Uncaught TypeError')
    );
  }),
}));

vi.mock('../../src/tools/failurelogs-utils/app-automate', () => ({
  retrieveDeviceLogs: vi.fn(),
  retrieveAppiumLogs: vi.fn(),
  retrieveCrashLogs: vi.fn(),
  retrievePageSource: vi.fn(),
  retrieveAppNetworkLogs: vi.fn(),
  filterDeviceFailures: vi.fn(() => []),
  summarizeAppiumFailures: vi.fn(() => ({ failures: [], totalLines: 0, omitted: 0 })),
  filterCrashFailures: vi.fn(() => []),
}));

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('BrowserStack Failure Logs', () => {
  const mockSessionId = 'test-session-id';
  const mockBuildId = 'test-build-id';

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockClear();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('getFailureLogs - Input Validation', () => {
    it('should throw error if sessionId is not provided', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      await expect(getFailureLogs({
        sessionId: '',
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer)).rejects.toThrow('Session ID is required');
    });

    it('should throw when the session is on neither product', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue(undefined);
      (detectSession as any).mockResolvedValue(undefined);
      await expect(getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate'
      }, mockServer)).rejects.toThrow('was not found on Automate or App Automate');
    });

    it('switches to automate when an "app-automate" session is really Automate', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue(undefined);
      (detectSession as any).mockResolvedValue({ sessionType: 'automate', hashedBuildId: 'h' });
      vi.mocked(automate.retrieveSessionFailures).mockResolvedValue('session failures');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['appiumLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(result.isError).toBeFalsy();
      expect(automate.retrieveSessionFailures).toHaveBeenCalledWith('test-session', mockServer);
      const texts = result.content.map((c: any) => c.text).join('\n');
      expect(texts).toContain('ran on automate, not app-automate');
      expect(texts).toContain("fetched 'sessionLogs' instead");
      expect(result.content[0].text).toContain('ran on automate');
    });

    it('ignores a TRA build id passed as the App Automate build id', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue({ buildId: 'hashed-app-build' });
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

      await getFailureLogs({
        sessionId: 'test-session',
        buildId: 'zz00000000000000000000000000000000000003',
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith('test-session', 'hashed-app-build', mockServer, { throwOnNotFound: true });
    });

    it('should resolve buildId from the session when not provided', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue({ buildId: 'resolved-build-id' });
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(readAppAutomateSession).toHaveBeenCalledWith('test-session', mockServer);
      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith(
        'test-session',
        'resolved-build-id',
        mockServer,
        { throwOnNotFound: true },
      );
      expect(result.isError).toBeFalsy();
    });

    it('keeps the build id the caller supplies', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue({ buildId: 'session-build-id' });
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

      await getFailureLogs({
        sessionId: 'test-session',
        buildId: 'explicit-build-id',
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith(
        'test-session',
        'explicit-build-id',
        mockServer,
        { throwOnNotFound: true },
      );
    });

    describe('app under test', () => {
      const app = {
        id: 'com.browserstack.Sample-iOS',
        version: '1.0',
        filename: 'BStackSampleApp.ipa',
      };
      const appLine =
        'App under test: com.browserstack.Sample-iOS (bundle id on iOS, package name on Android), version 1.0, uploaded as BStackSampleApp.ipa.';

      it('names the app before the logs, from the same session read that finds the build', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        (readAppAutomateSession as any).mockResolvedValue({ buildId: 'b1', app });
        vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');

        const result = await getFailureLogs({
          sessionId: 'test-session',
          logTypes: ['appiumLogs'],
          sessionType: 'app-automate'
        }, mockServer);

        expect(readAppAutomateSession).toHaveBeenCalledTimes(1);
        expect(result.content.map((c: any) => c.text)).toEqual([appLine, 'appium logs']);
      });

      it('reads the session once for the app when the caller supplies the build id', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        (readAppAutomateSession as any).mockResolvedValue({ buildId: 'b1', app });
        vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');

        const result = await getFailureLogs({
          sessionId: 'test-session',
          buildId: 'explicit-build-id',
          logTypes: ['appiumLogs'],
          sessionType: 'app-automate'
        }, mockServer);

        expect(readAppAutomateSession).toHaveBeenCalledTimes(1);
        expect(appAutomate.retrieveAppiumLogs).toHaveBeenCalledWith('test-session', 'explicit-build-id', mockServer, { throwOnNotFound: true });
        expect(result.content[0].text).toBe(appLine);
      });

      it('fetches the logs without waiting for the app read', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        let finishRead: (value: unknown) => void = () => {};
        (readAppAutomateSession as any).mockReturnValue(new Promise((resolve) => { finishRead = resolve; }));
        vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');

        const pending = getFailureLogs({
          sessionId: 'test-session',
          buildId: 'explicit-build-id',
          logTypes: ['appiumLogs'],
          sessionType: 'app-automate'
        }, mockServer);
        await vi.waitFor(() => expect(appAutomate.retrieveAppiumLogs).toHaveBeenCalled());
        finishRead({ buildId: 'b1', app });

        expect((await pending).content.map((c: any) => c.text)).toEqual([appLine, 'appium logs']);
      });

      it('takes the app from session detection without reading the session again', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'app-build', app });
        vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

        const result = await getFailureLogs({
          sessionId: 'test-session',
          logTypes: ['deviceLogs'],
          sessionType: 'automate'
        }, mockServer);

        expect(readAppAutomateSession).not.toHaveBeenCalled();
        expect(result.content[0].text).toContain(appLine);
      });

      it('returns the logs without the app when the session read fails', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        (readAppAutomateSession as any).mockRejectedValue(new Error('503'));
        vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');

        const result = await getFailureLogs({
          sessionId: 'test-session',
          buildId: 'explicit-build-id',
          logTypes: ['appiumLogs'],
          sessionType: 'app-automate'
        }, mockServer);

        expect(result.isError).toBeFalsy();
        expect(result.content.map((c: any) => c.text)).toEqual(['appium logs']);
      });

      it('does not read the session for an Automate session', async () => {
        const mockServer = { server: { getClientVersion: () => "test-version" } };
        vi.mocked(automate.retrieveSessionFailures).mockResolvedValue('session failures');

        await getFailureLogs({
          sessionId: 'test-session',
          logTypes: ['sessionLogs'],
          sessionType: 'automate'
        }, mockServer);

        expect(readAppAutomateSession).not.toHaveBeenCalled();
      });
    });

    it('should return error for invalid log types', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['invalidLogType'] as any,
        sessionType: 'automate'
      }, mockServer);

      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.type).toBe('text');
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Invalid log type');
      }
    });

    it('follows the session to app-automate when app log types are asked of "automate"', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'app-build' });
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['deviceLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(result.isError).toBeFalsy();
      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith('test-session', 'app-build', mockServer, { throwOnNotFound: true });
    });

    it('fetches appiumLogs for sessionLogs and reports consoleLogs as unavailable on an app session', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'app-build' });
      vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue('device logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['sessionLogs', 'consoleLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(result.isError).toBeFalsy();
      expect(appAutomate.retrieveAppiumLogs).toHaveBeenCalledWith('test-session', 'app-build', mockServer, { throwOnNotFound: true });
      expect(appAutomate.retrieveDeviceLogs).not.toHaveBeenCalled();
      expect(automate.retrieveSessionFailures).not.toHaveBeenCalled();
      const texts = result.content.map((c: any) => c.text).join('\n');
      expect(texts).toContain("'consoleLogs' is not available for app-automate sessions.");
    });

    it('reports a swapped or unavailable log type before the logs', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'app-build' });
      vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('appium logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['sessionLogs', 'consoleLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      const texts = result.content.map((c: any) => c.text);
      expect(texts).toHaveLength(2);
      expect(texts[0]).toContain("'sessionLogs' is not available for app-automate sessions; fetched 'appiumLogs' instead.");
      expect(texts[0]).toContain("'consoleLogs' is not available for app-automate sessions.");
      expect(texts[1]).toBe('appium logs');
    });

    it('reads networkLogs for an App Automate session from App Automate', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      vi.mocked(appAutomate.retrieveAppNetworkLogs).mockResolvedValue('app network logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        buildId: 'app-build',
        logTypes: ['networkLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(result.isError).toBeFalsy();
      expect(appAutomate.retrieveAppNetworkLogs).toHaveBeenCalledWith('test-session', 'app-build', mockServer, { throwOnNotFound: true });
      expect(automate.retrieveNetworkFailures).not.toHaveBeenCalled();
      expect(result.content.map((c: any) => c.text)).toContain('app network logs');
    });

    it('still reads networkLogs for an Automate session from Automate', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      vi.mocked(automate.retrieveNetworkFailures).mockResolvedValue('automate network logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(automate.retrieveNetworkFailures).toHaveBeenCalledWith('test-session', mockServer, { throwOnNotFound: true });
      expect(appAutomate.retrieveAppNetworkLogs).not.toHaveBeenCalled();
      expect(result.content.map((c: any) => c.text)).toContain('automate network logs');
    });

    it('reads networkLogs from App Automate when an App Automate session is passed as automate', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      vi.mocked(automate.retrieveNetworkFailures).mockRejectedValue(
        new LogsNotFoundError('No network logs available for this session'),
      );
      (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'app-build' });
      vi.mocked(appAutomate.retrieveAppNetworkLogs).mockResolvedValue('app network logs');

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(detectSession).toHaveBeenCalledWith('test-session', 'automate', mockServer);
      expect(appAutomate.retrieveAppNetworkLogs).toHaveBeenCalledWith('test-session', 'app-build', mockServer, { throwOnNotFound: true });
      const texts = result.content.map((c: any) => c.text);
      expect(texts).toContain('app network logs');
      expect(texts.join('\n')).toContain('This is an App Automate session');
    });

    it('keeps the not-available text when an Automate session has no network logs', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      vi.mocked(automate.retrieveNetworkFailures).mockRejectedValue(
        new LogsNotFoundError('No network logs available for this session'),
      );
      (detectSession as any).mockResolvedValue({ sessionType: 'automate', hashedBuildId: 'h' });

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(appAutomate.retrieveAppNetworkLogs).not.toHaveBeenCalled();
      expect(result.content.map((c: any) => c.text)).toContain('No network logs available for this session');
    });

    it('keeps the logs already fetched when the session lookup fails', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      vi.mocked(automate.retrieveSessionFailures).mockResolvedValue('session failures');
      vi.mocked(automate.retrieveNetworkFailures).mockRejectedValue(
        new LogsNotFoundError('No network logs available for this session'),
      );
      (detectSession as any).mockRejectedValue(new Error('Failed to read automate session'));

      const result = await getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['sessionLogs', 'networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      const texts = result.content.map((c: any) => c.text);
      expect(texts).toContain('session failures');
      expect(texts).toContain('No network logs available for this session');
    });

    it('throws when mismatched log types name a session neither product knows', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (detectSession as any).mockResolvedValue(undefined);
      await expect(getFailureLogs({
        sessionId: 'test-session',
        logTypes: ['deviceLogs'],
        sessionType: 'automate'
      }, mockServer)).rejects.toThrow('was not found on Automate or App Automate');
    });
  });

  describe('Automate Session Logs', () => {
    const mockNetworkFailures =
      'Network Failures (1 found):\n' +
      JSON.stringify([
        {
          startedDateTime: '2024-03-20T10:00:00Z',
          request: { method: 'GET', url: 'https://test.com' },
          response: { status: 404, statusText: 'Not Found' },
          serverIPAddress: undefined,
          time: undefined,
        },
      ], null, 2);

    beforeEach(() => {
      // Reset all mocks
      vi.clearAllMocks();
      // Setup mock implementations with string return values
      vi.mocked(automate.retrieveNetworkFailures).mockResolvedValue(mockNetworkFailures);
      vi.mocked(automate.retrieveSessionFailures).mockResolvedValue(
        'Session Failures (1 found):\n' + JSON.stringify(['[ERROR] Test failed'], null, 2)
      );
      vi.mocked(automate.retrieveConsoleFailures).mockResolvedValue(
        'Console Failures (1 found):\n' + JSON.stringify(['Uncaught TypeError'], null, 2)
      );
    });

    it('should fetch network logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(automate.retrieveNetworkFailures).toHaveBeenCalledWith(mockSessionId, expect.anything(), { throwOnNotFound: true });
      expect(result.content?.[0]?.type).toBe('text');
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Network Failures (1 found)');
      }
    });

    it('should fetch session logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        logTypes: ['sessionLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(automate.retrieveSessionFailures).toHaveBeenCalledWith(mockSessionId, expect.anything());
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Session Failures (1 found)');
        expect(result.content[0].text).toContain('[ERROR] Test failed');
      }
    });

    it('should fetch console logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        logTypes: ['consoleLogs'],
        sessionType: 'automate'
      }, mockServer);

      expect(automate.retrieveConsoleFailures).toHaveBeenCalledWith(mockSessionId, expect.anything());
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Console Failures (1 found)');
        expect(result.content[0].text).toContain('Uncaught TypeError');
      }
    });
  });

  describe('App-Automate Session Logs', () => {
    beforeEach(() => {
      vi.mocked(appAutomate.retrieveDeviceLogs).mockResolvedValue(
        'Device Failures (1 found):\n' + JSON.stringify(['Fatal Exception: NullPointerException'], null, 2)
      );
      vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue(
        'Appium Failures (1 found):\n' + JSON.stringify(['Error: Element not found'], null, 2)
      );
      vi.mocked(appAutomate.retrieveCrashLogs).mockResolvedValue(
        'Crash Failures (1 found):\n' + JSON.stringify(['Application crashed due to signal 11'], null, 2)
      );
    });

    it('should fetch device logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        buildId: mockBuildId,
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith(mockSessionId, mockBuildId, expect.anything(), { throwOnNotFound: true });
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Device Failures (1 found)');
        expect(result.content[0].text).toContain('Fatal Exception');
      }
    });

    it('forwards deviceLogFilter in the options passed to retrieveDeviceLogs', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      await getFailureLogs({
        sessionId: mockSessionId,
        buildId: mockBuildId,
        logTypes: ['deviceLogs'],
        sessionType: 'app-automate',
        deviceLogFilter: 'analyticsInterceptor'
      }, mockServer);

      expect(appAutomate.retrieveDeviceLogs).toHaveBeenCalledWith(mockSessionId, mockBuildId, mockServer, { throwOnNotFound: true, filter: 'analyticsInterceptor' });
    });

    it('should fetch appium logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        buildId: mockBuildId,
        logTypes: ['appiumLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(appAutomate.retrieveAppiumLogs).toHaveBeenCalledWith(mockSessionId, mockBuildId, expect.anything(), { throwOnNotFound: true });
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Appium Failures (1 found)');
        expect(result.content[0].text).toContain('Element not found');
      }
    });

    it('should fetch crash logs successfully', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        buildId: mockBuildId,
        logTypes: ['crashLogs'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(appAutomate.retrieveCrashLogs).toHaveBeenCalledWith(mockSessionId, mockBuildId, expect.anything(), { throwOnNotFound: true });
      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toContain('Crash Failures (1 found)');
        expect(result.content[0].text).toContain('signal 11');
      }
    });

    it('fetches the page source from the text logs', async () => {
      vi.mocked(appAutomate.retrievePageSource).mockResolvedValue('Page source captured at 7:0:42');
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        buildId: mockBuildId,
        logTypes: ['pageSource'],
        sessionType: 'app-automate'
      }, {} as any);

      expect(appAutomate.retrievePageSource).toHaveBeenCalledWith(mockSessionId, mockBuildId, expect.anything(), { throwOnNotFound: true });
      expect(result.content.map((c: any) => c.text).join('\n')).toContain('Page source captured');
    });

    it('follows an Automate-labelled session to App Automate for pageSource', async () => {
      (detectSession as any).mockResolvedValue({ sessionType: 'app-automate', hashedBuildId: 'resolved-build' });
      vi.mocked(appAutomate.retrievePageSource).mockResolvedValue('Page source captured');
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        logTypes: ['pageSource'],
        sessionType: 'automate'
      }, {} as any);

      expect(appAutomate.retrievePageSource).toHaveBeenCalledWith(mockSessionId, 'resolved-build', expect.anything(), { throwOnNotFound: true });
      expect(result.isError).toBeUndefined();
    });
  });

  describe('Error Handling', () => {
    it('should handle empty log responses', async () => {
      vi.mocked(automate.retrieveNetworkFailures).mockResolvedValue('No network failures found');

      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: mockSessionId,
        logTypes: ['networkLogs'],
        sessionType: 'automate'
      }, mockServer);

      if (result.content?.[0]?.type === 'text') {
        expect(result.content[0].text).toBe('No network failures found');
      }
    });
  });

  describe('Log Filtering', () => {
    beforeEach(() => {
      // Reset mock implementations before each test
      vi.mocked(automate.filterSessionFailures).mockImplementation((text: string) => {
        const lines = text.split('\n');
        return lines.filter((line: string) => 
          line.includes('ERROR') || 
          line.includes('EXCEPTION') || 
          line.includes('FATAL')
        );
      });
      
      vi.mocked(automate.filterConsoleFailures).mockImplementation((text: string) => {
        const lines = text.split('\n');
        return lines.filter((line: string) => 
          line.includes('Failed to load resource') || 
          line.includes('Uncaught TypeError')
        );
      });

      vi.mocked(appAutomate.filterDeviceFailures).mockReturnValue([]);
      vi.mocked(appAutomate.filterCrashFailures).mockReturnValue([]);
    });

    it('should filter session logs correctly', () => {
      const logText = `
[INFO] Starting test
[ERROR] Test failed
[INFO] Continuing
[EXCEPTION] NullPointerException
[FATAL] Process crashed
[INFO] Test completed
`;

      const result = vi.mocked(automate.filterSessionFailures)(logText);
      expect(result).toEqual([
        '[ERROR] Test failed',
        '[EXCEPTION] NullPointerException',
        '[FATAL] Process crashed'
      ]);
    });

    it('should filter console logs correctly', () => {
      const logText = `
console.log('Starting test')
console.error('Failed to load resource')
console.info('Test progress')
console.error('Uncaught TypeError')
`;

      const result = vi.mocked(automate.filterConsoleFailures)(logText);
      expect(result).toEqual([
        "console.error('Failed to load resource')",
        "console.error('Uncaught TypeError')"
      ]);
    });

    it('should handle empty inputs in filters', () => {
      const emptyResult: string[] = [];
      vi.mocked(automate.filterSessionFailures).mockReturnValue(emptyResult);
      vi.mocked(automate.filterConsoleFailures).mockReturnValue(emptyResult);
      vi.mocked(appAutomate.filterDeviceFailures).mockReturnValue(emptyResult);
      vi.mocked(appAutomate.filterCrashFailures).mockReturnValue(emptyResult);

      expect(automate.filterSessionFailures('')).toEqual([]);
      expect(automate.filterConsoleFailures('')).toEqual([]);
      expect(appAutomate.filterDeviceFailures('')).toEqual([]);
      expect(appAutomate.filterCrashFailures('')).toEqual([]);
    });
  });

  describe('Session video', () => {
    beforeEach(() => {
      vi.mocked(retrieveSessionVideo).mockResolvedValue('Session video: https://v/1');
      vi.mocked(appAutomate.retrieveAppiumLogs).mockResolvedValue('Appium Failures (1 found)');
    });

    it('fetches the video for an automate session', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: 'sess-1',
        logTypes: ['video'],
        sessionType: 'automate'
      }, mockServer);

      expect(retrieveSessionVideo).toHaveBeenCalledWith('sess-1', 'automate', mockServer);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('Session video: https://v/1');
    });

    it('does not require or resolve a build id when only the video is requested for app-automate', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      const result = await getFailureLogs({
        sessionId: 'sess-2',
        logTypes: ['video'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(readAppAutomateSession).not.toHaveBeenCalled();
      expect(retrieveSessionVideo).toHaveBeenCalledWith('sess-2', 'app-automate', mockServer);
      expect(result.isError).toBeFalsy();
    });

    it('resolves the build id once when video is mixed with a build-scoped log type', async () => {
      const mockServer = { server: { getClientVersion: () => "test-version" } };
      (readAppAutomateSession as any).mockResolvedValue({ buildId: 'resolved-build' });

      const result = await getFailureLogs({
        sessionId: 'sess-3',
        logTypes: ['appiumLogs', 'video'],
        sessionType: 'app-automate'
      }, mockServer);

      expect(readAppAutomateSession).toHaveBeenCalledTimes(1);
      expect(appAutomate.retrieveAppiumLogs).toHaveBeenCalledWith('sess-3', 'resolved-build', mockServer, { throwOnNotFound: true });
      expect(retrieveSessionVideo).toHaveBeenCalledWith('sess-3', 'app-automate', mockServer);
      expect(result.content.map((c: any) => c.text)).toEqual([
        'Appium Failures (1 found)',
        'Session video: https://v/1',
      ]);
    });
  });
});
