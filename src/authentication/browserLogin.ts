import { access } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  API_PATH_SUFFIX,
  AUTHENTICATION_ERROR_CODES,
  AuthenticationTimings,
  BROWSER_INSTALLATION_COMPLETE_MARKER_FILE_NAME,
  CHROMIUM_INSTALL_ARGUMENTS,
  CHROMIUM_SANDBOX_DISABLED_MESSAGE,
  CLOSE_EVENT,
  CURRENT_USER_API_PATH,
  DISABLE_CHROMIUM_SANDBOX_VALUE,
  DISABLE_CHROMIUM_SANDBOX_VARIABLE,
  LOGIN_PAGE_PATH,
  LOGIN_PAGE_WAIT_CONDITION,
  LOGIN_WAITING_LOG_INTERVAL_MILLISECONDS,
  MISSING_BROWSER_EXECUTABLE_MARKER,
  MISSING_SANDBOX_MARKERS,
  MISSING_SYSTEM_DEPENDENCIES_MARKER,
  PINNED_PLAYWRIGHT_VERSION,
  PLAYWRIGHT_BROWSERS_PATH_VARIABLE,
  PLAYWRIGHT_NPX_PACKAGE,
  PROFILE_IN_USE_MARKERS,
  SERVER_PACKAGE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_URL_PATH,
  SYSTEM_DEPENDENCIES_INSTALL_ARGUMENTS,
  TRAILING_SLASHES_PATTERN,
} from './constants.js';
import {
  AuthenticationLogger,
  Clock,
  MattermostAuthenticationError,
  getErrorFirstLine,
  systemClock,
  toSeconds,
} from './runtime.js';
import { StatePaths, ensurePrivateDirectory, ensureStateDirectory } from './stateFiles.js';

const PARENT_DIRECTORY_SEGMENT = '..';
const DOMAIN_COOKIE_PREFIX = '.';

export function deriveSiteUrl(mattermostApiUrl: string): string {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(mattermostApiUrl);
  } catch {
    throw new Error(`Invalid MATTERMOST_URL: ${mattermostApiUrl}`);
  }
  let path = parsedUrl.pathname.replace(TRAILING_SLASHES_PATTERN, '');
  if (path.endsWith(API_PATH_SUFFIX)) {
    path = path.slice(0, -API_PATH_SUFFIX.length);
  }
  path = path.replace(TRAILING_SLASHES_PATTERN, '');
  return `${parsedUrl.origin}${path}`;
}

export function buildLoginPageUrl(siteUrl: string): string {
  return `${siteUrl}${LOGIN_PAGE_PATH}`;
}

/** The cookie path is compared via pathname.startsWith(cookie.path), so the address ends with / */
function buildSessionCookieUrl(siteUrl: string): string {
  return `${siteUrl}${SESSION_COOKIE_URL_PATH}`;
}

export interface LoginBrowserCookie {
  name: string;
  value: string;
  /** For a cookie with the Domain attribute Playwright returns the domain with a leading dot */
  domain: string;
}

export interface LoginBrowserPage {
  goto(url: string, options: { waitUntil: typeof LOGIN_PAGE_WAIT_CONDITION; timeout: number }): Promise<unknown>;
}

export interface LoginBrowserContext {
  pages(): LoginBrowserPage[];
  newPage(): Promise<LoginBrowserPage>;
  cookies(urls: string[]): Promise<LoginBrowserCookie[]>;
  on(event: typeof CLOSE_EVENT, listener: () => void): unknown;
  close(): Promise<void>;
}

export type BrowserInstallationState =
  | { kind: 'installed'; executablePath: string }
  | { kind: 'missing'; executablePath: string };

export interface LoginBrowserLauncher {
  /** Check without creating folders and without downloading; called only by the login.lock holder */
  inspectInstallation(): Promise<BrowserInstallationState>;
  launch(profileDirectory: string): Promise<LoginBrowserContext>;
}

type PlaywrightSignalHandlerOption = 'handleSIGINT' | 'handleSIGTERM' | 'handleSIGHUP';

/** Playwright signal handlers are disabled: the server handles signals, and Chromium is killed by the Playwright exit handler */
export interface ChromiumLaunchOptions extends Record<PlaywrightSignalHandlerOption, false> {
  headless: false;
  timeout: number;
  /** By default Playwright launches Chromium with --no-sandbox, and the window shows Mattermost participants' content */
  chromiumSandbox: boolean;
}

export function buildChromiumLaunchOptions(
  timings: Pick<AuthenticationTimings, 'browserLaunchTimeoutMilliseconds'>,
  environment: NodeJS.ProcessEnv,
  logger: AuthenticationLogger,
): ChromiumLaunchOptions {
  const chromiumSandbox = environment[DISABLE_CHROMIUM_SANDBOX_VARIABLE] !== DISABLE_CHROMIUM_SANDBOX_VALUE;
  if (!chromiumSandbox) {
    logger(CHROMIUM_SANDBOX_DISABLED_MESSAGE);
  }
  return {
    headless: false,
    timeout: timings.browserLaunchTimeoutMilliseconds,
    chromiumSandbox,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  };
}

function quoteForShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildChromiumInstallCommand(browsersDirectory: string): string {
  return [
    `${PLAYWRIGHT_BROWSERS_PATH_VARIABLE}=${quoteForShell(browsersDirectory)}`,
    'npx',
    PLAYWRIGHT_NPX_PACKAGE,
    ...CHROMIUM_INSTALL_ARGUMENTS,
  ].join(' ');
}

function buildSystemDependenciesInstallCommand(): string {
  return ['sudo', 'npx', PLAYWRIGHT_NPX_PACKAGE, ...SYSTEM_DEPENDENCIES_INSTALL_ARGUMENTS].join(' ');
}

export interface PlaywrightChromium {
  executablePath(): string;
  launchPersistentContext(userDataDirectory: string, options: ChromiumLaunchOptions): Promise<LoginBrowserContext>;
}

export type LoadPlaywright = () => Promise<{ chromium: PlaywrightChromium }>;

const importPlaywright: LoadPlaywright = () => import('playwright');

export async function loadChromium(
  browsersDirectory: string,
  loadPlaywright: LoadPlaywright = importPlaywright,
): Promise<PlaywrightChromium> {
  /* Playwright computes the builds folder once at import, so the variable is set before it */
  process.env[PLAYWRIGHT_BROWSERS_PATH_VARIABLE] = browsersDirectory;
  try {
    const playwright = await loadPlaywright();
    return playwright.chromium;
  } catch (error) {
    throw new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.BROWSER_NOT_INSTALLED,
      `Playwright ${PINNED_PLAYWRIGHT_VERSION} could not be loaded (${getErrorFirstLine(error)}). Reinstall ${SERVER_PACKAGE_NAME} and retry.`,
    );
  }
}

export interface PlaywrightChromiumLauncherOptions {
  paths: StatePaths;
  timings: AuthenticationTimings;
  logger: AuthenticationLogger;
  loadPlaywright?: LoadPlaywright;
  /** process.env by default */
  environment?: NodeJS.ProcessEnv;
}

function createBrowserNotInstalledError(browsersDirectory: string): MattermostAuthenticationError {
  return new MattermostAuthenticationError(
    AUTHENTICATION_ERROR_CODES.BROWSER_NOT_INSTALLED,
    `Chromium for Playwright ${PINNED_PLAYWRIGHT_VERSION} is not installed in ${browsersDirectory}. Run: ${buildChromiumInstallCommand(browsersDirectory)}`,
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function inspectChromiumFiles(
  chromium: PlaywrightChromium,
  browsersDirectory: string,
): Promise<BrowserInstallationState> {
  let executablePath: string;
  try {
    executablePath = chromium.executablePath();
  } catch (error) {
    throw new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.BROWSER_NOT_INSTALLED,
      `Chromium for Playwright ${PINNED_PLAYWRIGHT_VERSION} is not supported on this platform (${getErrorFirstLine(error)}). Downloading it will not help.`,
    );
  }

  const pathInsideBrowsersDirectory = relative(browsersDirectory, executablePath);
  const [revisionDirectoryName] = pathInsideBrowsersDirectory.split(sep);
  if (
    isAbsolute(pathInsideBrowsersDirectory) ||
    revisionDirectoryName === undefined ||
    revisionDirectoryName === '' ||
    revisionDirectoryName === PARENT_DIRECTORY_SEGMENT
  ) {
    return { kind: 'missing', executablePath };
  }

  /* Playwright writes the marker last, so a half-unpacked build is considered missing */
  const markerPath = join(browsersDirectory, revisionDirectoryName, BROWSER_INSTALLATION_COMPLETE_MARKER_FILE_NAME);
  const [executableExists, markerExists] = await Promise.all([fileExists(executablePath), fileExists(markerPath)]);
  return executableExists && markerExists ? { kind: 'installed', executablePath } : { kind: 'missing', executablePath };
}

export function createPlaywrightChromiumLauncher(options: PlaywrightChromiumLauncherOptions): LoginBrowserLauncher {
  const { paths, timings, logger, loadPlaywright, environment = process.env } = options;

  const loadAndInspect = async () => {
    const chromium = await loadChromium(paths.browsersDirectory, loadPlaywright);
    const state = await inspectChromiumFiles(chromium, paths.browsersDirectory);
    return { chromium, state };
  };

  return {
    inspectInstallation: async () => (await loadAndInspect()).state,
    launch: async (profileDirectory) => {
      const { chromium, state } = await loadAndInspect();
      if (state.kind === 'missing') {
        throw createBrowserNotInstalledError(paths.browsersDirectory);
      }
      await ensureStateDirectory(paths);
      await ensurePrivateDirectory(profileDirectory);
      try {
        return await chromium.launchPersistentContext(
          profileDirectory,
          buildChromiumLaunchOptions(timings, environment, logger),
        );
      } catch (error) {
        throw translateBrowserLaunchError(error, paths);
      }
    },
  };
}

export function translateBrowserLaunchError(error: unknown, paths: StatePaths): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(MISSING_BROWSER_EXECUTABLE_MARKER)) {
    return createBrowserNotInstalledError(paths.browsersDirectory);
  }
  if (message.includes(MISSING_SYSTEM_DEPENDENCIES_MARKER)) {
    return new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.BROWSER_SYSTEM_DEPENDENCIES_MISSING,
      `Chromium cannot start because system libraries are missing. Run: ${buildSystemDependenciesInstallCommand()}`,
    );
  }
  if (MISSING_SANDBOX_MARKERS.some((marker) => message.includes(marker))) {
    return new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.BROWSER_SANDBOX_UNAVAILABLE,
      `Chromium cannot start because the operating system sandbox is unavailable, for example unprivileged user namespaces are disabled. Enable the sandbox for this user, or only if that is not possible set ${DISABLE_CHROMIUM_SANDBOX_VARIABLE}=${DISABLE_CHROMIUM_SANDBOX_VALUE} for the server and retry.`,
    );
  }
  if (PROFILE_IN_USE_MARKERS.some((marker) => message.includes(marker))) {
    return new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.LOGIN_PROFILE_BUSY,
      `Browser profile ${paths.profileDirectory} is already in use by another Chromium window. Close the other Mattermost sign-in window and retry.`,
    );
  }
  return new Error(`Failed to launch Chromium: ${getErrorFirstLine(error)}`);
}

export interface TokenValidationResult {
  kind: 'valid' | 'rejected' | 'unavailable';
  statusDescription: string;
}

export interface BrowserLoginRequest {
  siteUrl: string;
  profileDirectory: string;
  rejectedToken: string | undefined;
  deadlineMilliseconds: number;
  validateToken(candidateToken: string): Promise<TokenValidationResult>;
}

export type PerformBrowserLogin = (request: BrowserLoginRequest) => Promise<string>;

export interface BrowserLoginDependencies {
  launcher: LoginBrowserLauncher;
  timings: AuthenticationTimings;
  logger: AuthenticationLogger;
  clock?: Clock;
}

type RaceOutcome<T> = { kind: 'settled'; value: T } | { kind: 'failed'; error: unknown } | { kind: 'timed-out' };

/** Race of an operation against the clock; the wait is cleared right after the outcome so as not to hold the timer */
async function raceWithClock<T>(operation: Promise<T>, milliseconds: number, clock: Clock): Promise<RaceOutcome<T>> {
  const sleepController = new AbortController();
  try {
    return await Promise.race<RaceOutcome<T>>([
      operation.then(
        (value): RaceOutcome<T> => ({ kind: 'settled', value }),
        (error: unknown): RaceOutcome<T> => ({ kind: 'failed', error }),
      ),
      clock.sleep(milliseconds, sleepController.signal).then((): RaceOutcome<T> => ({ kind: 'timed-out' })),
    ]);
  } finally {
    sleepController.abort();
  }
}

const SESSION_COOKIE_NOT_FOUND_DESCRIPTION = 'session cookie not found';
const SESSION_COOKIE_ALREADY_REJECTED_DESCRIPTION = 'session cookie was already rejected';
const LOGIN_NOT_STARTED_DESCRIPTION = 'sign-in window was not opened';

export function createBrowserLogin(dependencies: BrowserLoginDependencies): PerformBrowserLogin {
  const { launcher, timings, logger, clock = systemClock } = dependencies;
  const loginTimeoutSeconds = toSeconds(timings.loginTimeoutMilliseconds);

  const createLoginTimeoutError = (lastCheckDescription: string) =>
    new MattermostAuthenticationError(
      AUTHENTICATION_ERROR_CODES.LOGIN_TIMEOUT,
      `Mattermost sign-in did not complete within ${loginTimeoutSeconds} s (last check: ${lastCheckDescription}). Complete the sign-in in the browser window and retry the tool call.`,
    );

  return async (request) => {
    const { siteUrl, profileDirectory, rejectedToken, deadlineMilliseconds, validateToken } = request;
    if (clock.now() >= deadlineMilliseconds) {
      throw createLoginTimeoutError(LOGIN_NOT_STARTED_DESCRIPTION);
    }

    const context = await launcher.launch(profileDirectory);
    let contextClosed = false;
    context.on(CLOSE_EVENT, () => {
      contextClosed = true;
    });

    const sessionCookieUrls = [buildSessionCookieUrl(siteUrl)];
    const siteHostname = new URL(siteUrl).hostname;
    const acceptedCookieDomains = new Set([siteHostname, `${DOMAIN_COOKIE_PREFIX}${siteHostname}`]);
    const rejectedCandidates = new Set<string>();
    let lastCheckDescription = SESSION_COOKIE_NOT_FOUND_DESCRIPTION;
    let lastCookies: LoginBrowserCookie[] = [];

    const readCookies = async (): Promise<LoginBrowserCookie[] | undefined> => {
      const outcome = await raceWithClock(
        context.cookies(sessionCookieUrls),
        timings.cookieReadTimeoutMilliseconds,
        clock,
      );
      if (outcome.kind === 'settled') {
        lastCookies = outcome.value;
        return outcome.value;
      }
      lastCheckDescription =
        outcome.kind === 'timed-out'
          ? `cookie read timed out after ${toSeconds(timings.cookieReadTimeoutMilliseconds)} s`
          : `cookie read failed (${getErrorFirstLine(outcome.error)})`;
      return undefined;
    };

    const findCandidate = (cookies: LoginBrowserCookie[]): string | undefined => {
      /*
       * cookies(url) also returns the parent domain cookie, which a neighboring site could have set, so the domain
       * must match the Mattermost host. httpOnly is not required: a proxy in front of Mattermost may strip it
       */
      const sessionCookies = cookies.filter(
        (cookie) =>
          cookie.name === SESSION_COOKIE_NAME && cookie.value.length > 0 && acceptedCookieDomains.has(cookie.domain),
      );
      if (sessionCookies.length === 0) {
        lastCheckDescription = SESSION_COOKIE_NOT_FOUND_DESCRIPTION;
        return undefined;
      }
      /* There may be several cookies with this name, for example for different paths, and a rejected one may come first */
      const candidateCookie = sessionCookies.find(
        (cookie) => cookie.value !== rejectedToken && !rejectedCandidates.has(cookie.value),
      );
      if (candidateCookie === undefined) {
        lastCheckDescription = SESSION_COOKIE_ALREADY_REJECTED_DESCRIPTION;
        return undefined;
      }
      return candidateCookie.value;
    };

    const isCandidateAccepted = async (candidate: string): Promise<boolean> => {
      const outcome = await raceWithClock(validateToken(candidate), timings.tokenValidationTimeoutMilliseconds, clock);
      let result: TokenValidationResult;
      if (outcome.kind === 'settled') {
        result = outcome.value;
      } else if (outcome.kind === 'timed-out') {
        result = {
          kind: 'unavailable',
          statusDescription: `token validation timed out after ${toSeconds(timings.tokenValidationTimeoutMilliseconds)} s`,
        };
      } else {
        result = { kind: 'unavailable', statusDescription: `token validation failed (${getErrorFirstLine(outcome.error)})` };
      }
      lastCheckDescription = result.statusDescription;
      if (result.kind === 'valid') {
        return true;
      }
      if (result.kind === 'rejected') {
        rejectedCandidates.add(candidate);
        logger(`session cookie rejected by ${CURRENT_USER_API_PATH} (${result.statusDescription}), waiting for sign-in`);
      }
      return false;
    };

    try {
      let page = context.pages()[0];
      if (page === undefined) {
        const newPageOutcome = await raceWithClock(
          context.newPage(),
          timings.loginPageNavigationTimeoutMilliseconds,
          clock,
        );
        if (newPageOutcome.kind !== 'settled') {
          const failureDescription =
            newPageOutcome.kind === 'timed-out'
              ? `did not open within ${toSeconds(timings.loginPageNavigationTimeoutMilliseconds)} s`
              : `could not be opened (${getErrorFirstLine(newPageOutcome.error)})`;
          logger(`sign-in page ${failureDescription}`);
          throw new MattermostAuthenticationError(
            AUTHENTICATION_ERROR_CODES.LOGIN_WINDOW_CLOSED,
            `The Mattermost sign-in page ${failureDescription}. Retry the tool call to open it again.`,
          );
        }
        page = newPageOutcome.value;
      }
      /* Login is detected by the cookie, so a navigation error or timeout does not interrupt the wait */
      await raceWithClock(
        page.goto(buildLoginPageUrl(siteUrl), {
          waitUntil: LOGIN_PAGE_WAIT_CONDITION,
          timeout: timings.loginPageNavigationTimeoutMilliseconds,
        }),
        timings.loginPageNavigationTimeoutMilliseconds,
        clock,
      );

      let nextWaitingLogElapsedMilliseconds = LOGIN_WAITING_LOG_INTERVAL_MILLISECONDS;
      while (true) {
        if (contextClosed || context.pages().length === 0) {
          /* On macOS closing the last window does not terminate Chromium, so the cookie can still be read */
          const finalCookies = contextClosed ? lastCookies : ((await readCookies()) ?? lastCookies);
          const finalCandidate = findCandidate(finalCookies);
          if (finalCandidate !== undefined && (await isCandidateAccepted(finalCandidate))) {
            return finalCandidate;
          }
          logger('browser window closed before sign-in');
          throw new MattermostAuthenticationError(
            AUTHENTICATION_ERROR_CODES.LOGIN_WINDOW_CLOSED,
            'The Mattermost sign-in window was closed before sign-in completed. Retry the tool call to open it again.',
          );
        }

        const cookies = await readCookies();
        const candidate = cookies === undefined ? undefined : findCandidate(cookies);
        if (candidate !== undefined && (await isCandidateAccepted(candidate))) {
          return candidate;
        }

        const now = clock.now();
        if (now >= deadlineMilliseconds) {
          logger(`sign-in timed out after ${loginTimeoutSeconds} s (last check: ${lastCheckDescription})`);
          throw createLoginTimeoutError(lastCheckDescription);
        }

        const elapsedMilliseconds = timings.loginTimeoutMilliseconds - (deadlineMilliseconds - now);
        if (elapsedMilliseconds >= nextWaitingLogElapsedMilliseconds) {
          logger(`still waiting for sign-in (${toSeconds(elapsedMilliseconds)} s of ${loginTimeoutSeconds} s)`);
          nextWaitingLogElapsedMilliseconds =
            (Math.floor(elapsedMilliseconds / LOGIN_WAITING_LOG_INTERVAL_MILLISECONDS) + 1) *
            LOGIN_WAITING_LOG_INTERVAL_MILLISECONDS;
        }

        await clock.sleep(timings.cookiePollIntervalMilliseconds);
      }
    } finally {
      const closeOutcome = await raceWithClock(context.close(), timings.browserCloseTimeoutMilliseconds, clock);
      if (closeOutcome.kind === 'timed-out') {
        logger(`browser window did not close within ${toSeconds(timings.browserCloseTimeoutMilliseconds)} s`);
      }
    }
  };
}
