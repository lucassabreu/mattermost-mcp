import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_AUTHENTICATION_TIMINGS, PROCESS_EXIT_EVENT } from '../../src/authentication/constants.js';
import { LoginLock } from '../../src/authentication/loginLock.js';
import {
  createStderrAuthenticationLogger,
  installProcessShutdownHandlers,
  systemClock,
} from '../../src/authentication/runtime.js';
import { resolveStatePaths } from '../../src/authentication/stateFiles.js';
import {
  EXIT_HANDLER_FIXTURE_MODES,
  FIXTURE_OUTPUT_LINES,
  MAKE_FIFO_COMMAND,
  OUTPUT_LINE_SEPARATOR,
} from './fixtureConstants.js';

const [homeDirectory, markerPath, mode] = process.argv.slice(2);
const paths = resolveStatePaths(homeDirectory);

const loginLock = new LoginLock({
  paths,
  timings: DEFAULT_AUTHENTICATION_TIMINGS,
  logger: createStderrAuthenticationLogger(),
  clock: systemClock,
});

const heldLock = await loginLock.tryAcquire();
if (heldLock === undefined) {
  process.stderr.write('exit handler fixture could not acquire the lock\n');
  process.exit(1);
}

installProcessShutdownHandlers(() => {});

/* The handler is registered after the lock handler, like Playwright's handler when it launches the browser */
process.on(PROCESS_EXIT_EVENT, () => {
  writeFileSync(markerPath, 'later exit handler ran');
});

process.stdout.write(`${FIXTURE_OUTPUT_LINES.READY}${OUTPUT_LINE_SEPARATOR}`, () => {
  if (mode === EXIT_HANDLER_FIXTURE_MODES.REMOVE_STATE_DIRECTORY) {
    setInterval(() => undefined, 1_000_000);
  } else if (mode === EXIT_HANDLER_FIXTURE_MODES.REMOVE_LOCK_FILE) {
    unlinkSync(paths.loginLockPath);
    process.exit(0);
  } else if (mode === EXIT_HANDLER_FIXTURE_MODES.OWN_BREAK) {
    writeFileSync(
      paths.loginLockBreakPath,
      JSON.stringify({ processId: process.pid, createdAtMilliseconds: Date.now(), nonce: randomUUID() }),
    );
    process.exit(0);
  } else if (mode === EXIT_HANDLER_FIXTURE_MODES.FIFO_BREAK) {
    /* Without O_NONBLOCK, reading the FIFO in a synchronous exit handler would wait for a writer forever */
    execFileSync(MAKE_FIFO_COMMAND, [paths.loginLockBreakPath]);
    process.exit(0);
  } else {
    process.stderr.write(`unknown exit handler fixture mode ${mode}\n`);
    process.exit(1);
  }
});
