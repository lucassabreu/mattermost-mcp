import { ChildProcessByStdio, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  ABORT_EVENT,
  ASCII_BOX_CHARACTERS_PATTERN,
  ASCII_BOX_LINE_PATTERN,
  AUTHENTICATION_ERROR_CODES,
  AuthenticationTimings,
  CHROMIUM_INSTALL_ARGUMENTS,
  CLOSE_EVENT,
  DATA_EVENT,
  DOWNLOAD_COMPONENT_NAMES_BY_BUILD_NAME,
  END_EVENT,
  ERROR_EVENT,
  ERROR_HEADER_LINE_PATTERN,
  INSPECTED_ERROR_CODE_LINE_PATTERN,
  INSPECTED_OBJECT_BRACKET_LINE_PATTERN,
  INSPECTED_PROPERTY_LINE_PATTERN,
  INSTALLATION_ABORT_REASONS,
  INSTALLATION_DOWNLOAD_BUILD_NAME_PATTERN,
  INSTALLATION_DOWNLOAD_START_PATTERN,
  INSTALLATION_FAILURE_MARKER,
  INSTALLATION_FAILURE_REASON_MAX_LENGTH,
  INSTALLATION_OUTPUT_LINE_LIMIT,
  INSTALLATION_PENDING_OUTPUT_CHARACTER_LIMIT,
  INSTALLATION_PROGRESS_PATTERN,
  INSTALLATION_TEMPORARY_DIRECTORY_PREFIX,
  INSTALLER_KILL_SIGNAL,
  INSTALLER_TERMINATION_SIGNAL,
  PINNED_PLAYWRIGHT_VERSION,
  PLAYWRIGHT_BROWSERS_PATH_VARIABLE,
  PLAYWRIGHT_CLI_FILE_NAME,
  PLAYWRIGHT_CORE_PACKAGE_JSON_SPECIFIER,
  PLAYWRIGHT_PACKAGE_JSON_SPECIFIER,
  PRIVATE_DIRECTORY_MODE,
  PROCESS_EXIT_EVENT,
  PROXY_ENVIRONMENT_VARIABLES,
  REDACTED_URL_CREDENTIALS,
  REDACTED_USER_INFORMATION,
  SERVER_PACKAGE_NAME,
  SPAWN_SYSTEM_CALL_PATTERN,
  STACK_TRACE_LINE_PATTERN,
  TEMPORARY_DIRECTORY_VARIABLE,
  TEXT_FILE_ENCODING,
  UNKNOWN_DOWNLOAD_COMPONENT_NAME,
  UNKNOWN_ERROR_CODE,
  URL_CREDENTIALS_PATTERN,
  URL_SCHEME_PREFIX_PATTERN,
  USER_INFORMATION_SEPARATOR,
  WHITESPACE_RUN_PATTERN,
} from './constants.js';
import { buildChromiumInstallCommand } from './browserLogin.js';
import {
  AuthenticationLogger,
  Clock,
  MattermostAuthenticationError,
  getErrorCode,
  getErrorFirstLine,
  systemClock,
  toSeconds,
} from './runtime.js';
import { ensurePrivateDirectory } from './stateFiles.js';

export interface BrowserInstallationProgress {
  /** The archive being downloaded now: Chromium, FFmpeg or Browser component */
  componentName: string;
  percent: number;
  totalSizeDescription: string;
}

export function parseInstallationProgressLine(
  line: string,
): Pick<BrowserInstallationProgress, 'percent' | 'totalSizeDescription'> | undefined {
  const match = INSTALLATION_PROGRESS_PATTERN.exec(line);
  if (match === null) {
    return undefined;
  }
  return { percent: Number(match[1]), totalSizeDescription: match[2] };
}

/** Archive name from a download start line, or undefined for other output */
export function parseDownloadComponentName(line: string): string | undefined {
  if (!INSTALLATION_DOWNLOAD_START_PATTERN.test(line)) {
    return undefined;
  }
  const buildName = INSTALLATION_DOWNLOAD_BUILD_NAME_PATTERN.exec(line)?.[1] ?? '';
  return DOWNLOAD_COMPONENT_NAMES_BY_BUILD_NAME.get(buildName) ?? UNKNOWN_DOWNLOAD_COMPONENT_NAME;
}

export type ResolveModulePath = (specifier: string, fromPath: string) => string;

const resolveModulePathWithRequire: ResolveModulePath = (specifier, fromPath) =>
  createRequire(fromPath).resolve(specifier);

/** The path to cli.js is only computed: the playwright-core module is not imported in the server process */
export function resolvePlaywrightCliPath(resolveModulePath: ResolveModulePath = resolveModulePathWithRequire): string {
  const playwrightPackageJsonPath = resolveModulePath(PLAYWRIGHT_PACKAGE_JSON_SPECIFIER, import.meta.url);
  /* Resolution from the playwright package finds playwright-core even with a nested node_modules installation */
  const corePackageJsonPath = resolveModulePath(PLAYWRIGHT_CORE_PACKAGE_JSON_SPECIFIER, playwrightPackageJsonPath);
  return join(dirname(corePackageJsonPath), PLAYWRIGHT_CLI_FILE_NAME);
}

export function buildInstallationEnvironment(
  browsersDirectory: string,
  temporaryDirectory: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  /* os.tmpdir() on POSIX reads TMPDIR first, so a partial archive stays inside the state folder */
  return {
    ...environment,
    [PLAYWRIGHT_BROWSERS_PATH_VARIABLE]: browsersDirectory,
    [TEMPORARY_DIRECTORY_VARIABLE]: temporaryDirectory,
  };
}

export function redactUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS_PATTERN, REDACTED_URL_CREDENTIALS);
}

/**
 * Strips proxy userinfo from the installer environment: in the output the proxy address may lack a scheme or contain characters
 * on which the regex fails. The userinfo is replaced together with @, so a short name does not corrupt the rest of the text
 */
export function redactProxyCredentials(text: string, environment: NodeJS.ProcessEnv): string {
  let redactedText = text;
  for (const variableName of PROXY_ENVIRONMENT_VARIABLES) {
    const proxyAddress = environment[variableName]?.replace(URL_SCHEME_PREFIX_PATTERN, '');
    const separatorIndex = proxyAddress?.lastIndexOf(USER_INFORMATION_SEPARATOR) ?? -1;
    if (proxyAddress === undefined || separatorIndex <= 0) {
      continue;
    }
    const userInformation = proxyAddress.slice(0, separatorIndex + USER_INFORMATION_SEPARATOR.length);
    redactedText = redactedText.replaceAll(userInformation, `${REDACTED_USER_INFORMATION}${USER_INFORMATION_SEPARATOR}`);
  }
  return redactedText;
}

export interface InstallationOutput {
  stdoutLines: readonly string[];
  stderrLines: readonly string[];
  exitDescription: string;
}

function findLastLineIndex(lines: readonly string[], predicate: (line: string) => boolean): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (predicate(lines[index])) {
      return index;
    }
  }
  return -1;
}

function cleanOutputLines(lines: readonly string[]): string {
  return lines
    .filter((line) => !STACK_TRACE_LINE_PATTERN.test(line))
    .map((line) => line.replace(ASCII_BOX_CHARACTERS_PATTERN, ' '))
    .join(' ')
    .replace(WHITESPACE_RUN_PATTERN, ' ')
    .trim();
}

function isDetailLine(line: string): boolean {
  return (
    line.trim().length > 0 &&
    !STACK_TRACE_LINE_PATTERN.test(line) &&
    !ASCII_BOX_LINE_PATTERN.test(line) &&
    !INSPECTED_OBJECT_BRACKET_LINE_PATTERN.test(line) &&
    !INSPECTED_PROPERTY_LINE_PATTERN.test(line)
  );
}

/** Code from the util.inspect property block that follows the error header line up to the next error */
function findInspectedErrorCode(lines: readonly string[], errorHeaderIndex: number): string | undefined {
  for (let index = errorHeaderIndex + 1; index < lines.length; index += 1) {
    if (ERROR_HEADER_LINE_PATTERN.test(lines[index])) {
      return undefined;
    }
    const match = INSPECTED_ERROR_CODE_LINE_PATTERN.exec(lines[index]);
    if (match !== null) {
      return match[1];
    }
  }
  return undefined;
}

export function extractInstallationFailureReason(
  output: InstallationOutput,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const failureMarkerIndex = findLastLineIndex(output.stdoutLines, (line) => line.includes(INSTALLATION_FAILURE_MARKER));
  const summary = failureMarkerIndex === -1 ? '' : cleanOutputLines(output.stdoutLines.slice(failureMarkerIndex + 1));

  /*
   * The installer's grandchild writes the detailed network or unpacking error to stderr via console.error:
   * the property block { errno, code, syscall } follows the stack, so the error header matters more than the last line.
   * The npx WARNING frame is skipped.
   */
  const errorHeaderIndex = findLastLineIndex(output.stderrLines, (line) => ERROR_HEADER_LINE_PATTERN.test(line));
  const detailIndex = errorHeaderIndex === -1 ? findLastLineIndex(output.stderrLines, isDetailLine) : errorHeaderIndex;
  let detail = detailIndex === -1 ? '' : cleanOutputLines([output.stderrLines[detailIndex]]);
  const errorCode = errorHeaderIndex === -1 ? undefined : findInspectedErrorCode(output.stderrLines, errorHeaderIndex);
  if (errorCode !== undefined && !detail.includes(errorCode)) {
    detail = `${detail} (${errorCode})`;
  }

  let reason: string;
  if (summary !== '' && detail !== '' && summary !== detail) {
    reason = `${summary}; ${detail}`;
  } else {
    reason = summary || detail || output.exitDescription;
  }
  return redactUrlCredentials(redactProxyCredentials(reason, environment)).slice(0, INSTALLATION_FAILURE_REASON_MAX_LENGTH);
}

export interface InstallationChildProcess {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  /** on, not once: error may arrive again, for example after a failed kill */
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

export interface InstallationSpawnOptions {
  env: NodeJS.ProcessEnv;
  stdio: ['ignore', 'pipe', 'pipe'];
}

export type SpawnInstallationProcess = (
  command: string,
  commandArguments: readonly string[],
  options: InstallationSpawnOptions,
) => InstallationChildProcess;

export interface BrowserInstallationRequest {
  browsersDirectory: string;
  /** StatePaths.installationTemporaryDirectory */
  temporaryRootDirectory: string;
  /** reason of the signal: INSTALLATION_ABORT_REASONS.CANCELLED or LOCK_LOST */
  cancellationSignal: AbortSignal;
  onProgress(progress: BrowserInstallationProgress): void;
}

export type InstallBrowser = (request: BrowserInstallationRequest) => Promise<void>;

export interface BrowserInstallerDependencies {
  timings: Pick<AuthenticationTimings, 'browserInstallationTimeoutMilliseconds' | 'installationTerminationGraceMilliseconds'>;
  logger: AuthenticationLogger;
  clock?: Clock;
  /** By default an adapter over child_process.spawn */
  spawnProcess?: SpawnInstallationProcess;
  resolveCliPath?: () => string;
  environment?: NodeJS.ProcessEnv;
  nodeExecutablePath?: string;
  processEvents?: Pick<NodeJS.Process, 'on' | 'removeListener'>;
}

type InstallationChildProcessEvent = typeof PROCESS_EXIT_EVENT | typeof CLOSE_EVENT;
type InstallationChildProcessEndListener = (code: number | null, signal: NodeJS.Signals | null) => void;

/** Explicit adapter: ChildProcess declares the pid field as optional, while the installer interface requires a field of type number | undefined */
class SpawnedInstallationProcess implements InstallationChildProcess {
  constructor(private readonly child: ChildProcessByStdio<null, Readable, Readable>) {}

  get pid(): number | undefined {
    return this.child.pid;
  }

  get stdout(): NodeJS.ReadableStream {
    return this.child.stdout;
  }

  get stderr(): NodeJS.ReadableStream {
    return this.child.stderr;
  }

  kill(signal: NodeJS.Signals): boolean {
    return this.child.kill(signal);
  }

  once(event: InstallationChildProcessEvent, listener: InstallationChildProcessEndListener): unknown {
    return this.child.once(event, listener);
  }

  on(event: typeof ERROR_EVENT, listener: (error: Error) => void): unknown {
    return this.child.on(event, listener);
  }

  removeListener(event: typeof ERROR_EVENT, listener: (error: Error) => void): unknown {
    return this.child.removeListener(event, listener);
  }
}

const spawnWithChildProcess: SpawnInstallationProcess = (command, commandArguments, options) =>
  new SpawnedInstallationProcess(spawn(command, commandArguments, { env: options.env, stdio: options.stdio }));

type InstallerOutcome =
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'start-failed'; errorCode: string }
  | { kind: 'termination-expired' };

class OutputLineBuffer {
  readonly lines: string[] = [];
  private pendingText = '';

  constructor(private readonly onLine: (line: string) => void) {}

  append(chunk: string | Buffer): void {
    this.pendingText += typeof chunk === 'string' ? chunk : chunk.toString(TEXT_FILE_ENCODING);
    const parts = this.pendingText.split('\n');
    this.pendingText = parts.pop() ?? '';
    if (this.pendingText.length > INSTALLATION_PENDING_OUTPUT_CHARACTER_LIMIT) {
      /* The end of the line matters for progress and the error reason */
      this.pendingText = this.pendingText.slice(-INSTALLATION_PENDING_OUTPUT_CHARACTER_LIMIT);
    }
    for (const part of parts) {
      this.addLine(part);
    }
  }

  flush(): void {
    if (this.pendingText !== '') {
      const lastLine = this.pendingText;
      this.pendingText = '';
      this.addLine(lastLine);
    }
  }

  private addLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    this.lines.push(line);
    if (this.lines.length > INSTALLATION_OUTPUT_LINE_LIMIT) {
      this.lines.shift();
    }
    this.onLine(line);
  }
}

function readLines(stream: NodeJS.ReadableStream, buffer: OutputLineBuffer): void {
  stream.setEncoding(TEXT_FILE_ENCODING);
  stream.on(DATA_EVENT, (chunk: string | Buffer) => buffer.append(chunk));
  stream.on(END_EVENT, () => buffer.flush());
}

/** For a Node spawn error, syscall equals spawn plus the file name, for example spawn /usr/bin/node */
function isSpawnError(error: Error): boolean {
  return 'syscall' in error && typeof error.syscall === 'string' && SPAWN_SYSTEM_CALL_PATTERN.test(error.syscall);
}

function describeAbortReason(signal: AbortSignal): string {
  return typeof signal.reason === 'string' ? signal.reason : INSTALLATION_ABORT_REASONS.CANCELLED;
}

export function createBrowserInstaller(dependencies: BrowserInstallerDependencies): InstallBrowser {
  const {
    timings,
    logger,
    clock = systemClock,
    spawnProcess = spawnWithChildProcess,
    resolveCliPath = () => resolvePlaywrightCliPath(),
    processEvents = process,
    environment: installerEnvironment = process.env,
  } = dependencies;

  const createInstallationError = (description: string) =>
    new MattermostAuthenticationError(AUTHENTICATION_ERROR_CODES.BROWSER_INSTALLATION_FAILED, description);

  /* A promise does not catch an exception in a stream or process event handler, and it would crash the server */
  const logFromEventHandler = (message: string): void => {
    try {
      logger(message);
    } catch {
      /* log unavailable, installation continues */
    }
  };

  return async (request) => {
    const { browsersDirectory, temporaryRootDirectory, cancellationSignal, onProgress } = request;
    const manualCommand = buildChromiumInstallCommand(browsersDirectory);

    if (cancellationSignal.aborted) {
      throw createInstallationError(`Chromium installation ${describeAbortReason(cancellationSignal)} before start`);
    }

    let cliPath: string;
    try {
      cliPath = resolveCliPath();
    } catch (error) {
      throw createInstallationError(
        `Playwright ${PINNED_PLAYWRIGHT_VERSION} installer was not found (${getErrorFirstLine(error)}). Reinstall ${SERVER_PACKAGE_NAME} and retry.`,
      );
    }

    let temporaryDirectory: string;
    let preparedDirectoryDescription = `browsers directory ${browsersDirectory}`;
    try {
      /* Playwright creates the builds folder without an explicit mode, and subfolders inside at 0700 are already inaccessible to others */
      await ensurePrivateDirectory(browsersDirectory);
      preparedDirectoryDescription = `installer temporary directory ${temporaryRootDirectory}`;
      await ensurePrivateDirectory(temporaryRootDirectory);
      /* Only the login.lock holder runs the installer at a time, so here there are only leftovers after SIGKILL */
      const leftoverNames = (await readdir(temporaryRootDirectory)).filter((name) =>
        name.startsWith(INSTALLATION_TEMPORARY_DIRECTORY_PREFIX),
      );
      /* An undeletable leftover must not block installation forever: a new folder is unique anyway */
      await Promise.all(
        leftoverNames.map(async (name) => {
          try {
            await rm(join(temporaryRootDirectory, name), { recursive: true, force: true });
          } catch (error) {
            logger(`installer leftover directory ${name} cleanup failed (${getErrorCode(error) ?? UNKNOWN_ERROR_CODE})`);
          }
        }),
      );
      temporaryDirectory = join(temporaryRootDirectory, `${INSTALLATION_TEMPORARY_DIRECTORY_PREFIX}${randomUUID()}`);
      await mkdir(temporaryDirectory, { mode: PRIVATE_DIRECTORY_MODE });
    } catch (error) {
      /* A symlink or a foreign folder is not fixed by a manual installation, so STATE_DIRECTORY_UNSAFE goes as is */
      if (error instanceof MattermostAuthenticationError) {
        throw error;
      }
      throw createInstallationError(
        `could not prepare ${preparedDirectoryDescription} (${getErrorCode(error) ?? UNKNOWN_ERROR_CODE}). Run manually: ${manualCommand}`,
      );
    }

    let deadlineHandle: unknown;
    let terminationReason: string | undefined;
    let exitReceived = false;
    let firstErrorHandled = false;
    const exitController = new AbortController();
    const closeController = new AbortController();
    const removeListeners: Array<() => void> = [];
    /* Needed while the child process is alive: if the exit wait expires, they are removed on its exit event */
    const removeChildLifetimeListeners: Array<() => void> = [];
    let installerOutcome: InstallerOutcome | undefined;

    try {
      if (cancellationSignal.aborted) {
        throw createInstallationError(`Chromium installation ${describeAbortReason(cancellationSignal)} before start`);
      }

      logger(`Chromium installation started (Playwright ${PINNED_PLAYWRIGHT_VERSION}, ${browsersDirectory})`);
      const startedAtMilliseconds = clock.now();
      /* Playwright downloads Chromium and FFmpeg in sequence, and the second archive's progress starts again at 0% */
      let currentComponentName = UNKNOWN_DOWNLOAD_COMPONENT_NAME;
      let lastProgress: BrowserInstallationProgress | undefined;
      const handleStdoutLine = (line: string): void => {
        const componentName = parseDownloadComponentName(line);
        if (componentName !== undefined) {
          currentComponentName = componentName;
          return;
        }
        const parsedProgress = parseInstallationProgressLine(line);
        if (parsedProgress === undefined) {
          return;
        }
        const progress: BrowserInstallationProgress = { componentName: currentComponentName, ...parsedProgress };
        if (
          lastProgress?.componentName === progress.componentName &&
          lastProgress.percent === progress.percent &&
          lastProgress.totalSizeDescription === progress.totalSizeDescription
        ) {
          return;
        }
        lastProgress = progress;
        try {
          onProgress(progress);
        } catch (error) {
          logFromEventHandler(`installation progress handler failed (${getErrorFirstLine(error)})`);
        }
        logFromEventHandler(`${progress.componentName} download ${progress.percent}% of ${progress.totalSizeDescription}`);
      };
      const stdoutBuffer = new OutputLineBuffer(handleStdoutLine);
      const stderrBuffer = new OutputLineBuffer(() => undefined);

      installerOutcome = await new Promise<InstallerOutcome>((resolve) => {
        let finished = false;
        const finish = (result: InstallerOutcome): void => {
          if (!finished) {
            finished = true;
            resolve(result);
          }
        };

        let child: InstallationChildProcess;
        try {
          child = spawnProcess(
            dependencies.nodeExecutablePath ?? process.execPath,
            [cliPath, ...CHROMIUM_INSTALL_ARGUMENTS],
            {
              env: buildInstallationEnvironment(browsersDirectory, temporaryDirectory, installerEnvironment),
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
        } catch (error) {
          finish({ kind: 'start-failed', errorCode: getErrorCode(error) ?? getErrorFirstLine(error) });
          return;
        }

        const killChild = (signal: NodeJS.Signals): void => {
          try {
            child.kill(signal);
          } catch {
            /* process already ended */
          }
        };

        /* Synchronous and never throws: an exception would cancel the following exit handlers, Playwright among them */
        const terminateInstallerOnExit = (): void => killChild(INSTALLER_KILL_SIGNAL);
        processEvents.on(PROCESS_EXIT_EVENT, terminateInstallerOnExit);
        removeChildLifetimeListeners.push(() =>
          processEvents.removeListener(PROCESS_EXIT_EVENT, terminateInstallerOnExit),
        );

        readLines(child.stdout, stdoutBuffer);
        readLines(child.stderr, stderrBuffer);

        const terminate = (reason: string): void => {
          if (terminationReason !== undefined || exitReceived) {
            return;
          }
          terminationReason = reason;
          void (async () => {
            killChild(INSTALLER_TERMINATION_SIGNAL);
            await clock.sleep(timings.installationTerminationGraceMilliseconds, exitController.signal);
            if (exitReceived) {
              return;
            }
            killChild(INSTALLER_KILL_SIGNAL);
            await clock.sleep(timings.installationTerminationGraceMilliseconds, exitController.signal);
            if (!exitReceived) {
              finish({ kind: 'termination-expired' });
            }
          })();
        };

        /* An interval, not a signal-less sleep: an unfinished timer would hold the process after installation */
        deadlineHandle = clock.setInterval(
          () => terminate(`timed out after ${toSeconds(timings.browserInstallationTimeoutMilliseconds)} s`),
          timings.browserInstallationTimeoutMilliseconds,
        );

        const handleAbort = (): void => terminate(describeAbortReason(cancellationSignal));
        cancellationSignal.addEventListener(ABORT_EVENT, handleAbort, { once: true });
        removeListeners.push(() => cancellationSignal.removeEventListener(ABORT_EVENT, handleAbort));

        const handleError = (error: Error): void => {
          const errorCode = getErrorCode(error) ?? UNKNOWN_ERROR_CODE;
          /* An error event also carries a kill error of a running process, it does not cancel the launch */
          if (!firstErrorHandled && !exitReceived && isSpawnError(error)) {
            firstErrorHandled = true;
            finish({ kind: 'start-failed', errorCode });
            return;
          }
          logFromEventHandler(`installer process error (${errorCode})`);
        };
        child.on(ERROR_EVENT, handleError);
        removeChildLifetimeListeners.push(() => child.removeListener(ERROR_EVENT, handleError));

        let exitResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        child.once(PROCESS_EXIT_EVENT, (code, signal) => {
          exitReceived = true;
          exitResult = { code, signal };
          exitController.abort();
          if (installerOutcome?.kind === 'termination-expired') {
            for (const removeListener of removeChildLifetimeListeners) {
              removeListener();
            }
          }
          /* The installer's grandchild may hold the stream, so close is awaited no longer than the termination pause */
          void clock
            .sleep(timings.installationTerminationGraceMilliseconds, closeController.signal)
            .then(() => finish({ kind: 'exited', code, signal }));
        });
        child.once(CLOSE_EVENT, (code, signal) => {
          closeController.abort();
          finish({ kind: 'exited', code: exitResult?.code ?? code, signal: exitResult?.signal ?? signal });
        });
      });

      if (installerOutcome.kind === 'start-failed') {
        throw createInstallationError(
          `could not start installer: ${installerOutcome.errorCode}. Run manually: ${manualCommand}`,
        );
      }
      if (terminationReason !== undefined || installerOutcome.kind === 'termination-expired') {
        logger(`Chromium installation ${terminationReason}, installer terminated`);
        throw createInstallationError(
          `Chromium installation ${terminationReason}, installer terminated. Run manually: ${manualCommand}`,
        );
      }
      if (installerOutcome.code === 0 && installerOutcome.signal === null) {
        logger(`Chromium installation finished in ${toSeconds(clock.now() - startedAtMilliseconds)} s`);
        return;
      }

      const reason = extractInstallationFailureReason(
        {
          stdoutLines: stdoutBuffer.lines,
          stderrLines: stderrBuffer.lines,
          exitDescription:
            installerOutcome.code !== null ? `exit code ${installerOutcome.code}` : `signal ${installerOutcome.signal}`,
        },
        installerEnvironment,
      );
      logger(`Chromium installation failed: ${reason}`);
      throw createInstallationError(`Chromium download failed: ${reason}. Run manually: ${manualCommand}`);
    } finally {
      for (const removeListener of removeListeners) {
        removeListener();
      }
      /* After the exit wait expires the process may be alive: SIGKILL on server exit is still needed */
      if (installerOutcome?.kind !== 'termination-expired') {
        for (const removeListener of removeChildLifetimeListeners) {
          removeListener();
        }
      }
      if (deadlineHandle !== undefined) {
        clock.clearInterval(deadlineHandle);
      }
      exitController.abort();
      closeController.abort();
      try {
        await rm(temporaryDirectory, { recursive: true, force: true });
      } catch (error) {
        logger(`installer temporary directory cleanup failed (${getErrorCode(error) ?? UNKNOWN_ERROR_CODE})`);
      }
    }
  };
}
