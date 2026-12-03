/**
 * Inter-process login lock via the files login.lock and login.lock.break.
 *
 * Record age is computed only from createdAtMilliseconds and the process clock, without file system time.
 *
 * Residual risk: login.lock.break can be evicted as abandoned from any holder that has held
 * it longer than lockBreakStaleAgeMilliseconds (laptop sleep, SIGSTOP). A second path to the same race:
 * removal of an abandoned login.lock.break goes as "re-read, then delete", and between these actions
 * another process may delete it itself and write a fresh one, which the first then deletes. A third path:
 * renew() replaces login.lock via rename unconditionally, and a holder that fell asleep between the nonce check
 * and the rename will overwrite the record of a process that managed to release the lock. In these cases two processes
 * may consider themselves holders, and the last defense against a second login remains the Chromium profile
 * singleton lock.
 *
 * A login.lock record from the future is not considered abandoned: for a dead holder the PID check removes it, and for a live one
 * such a rule would take the lock away after a clock jump backwards. A login.lock.break from the future beyond the threshold
 * is considered abandoned: it is held for milliseconds, and without the rule a crashed holder would block login until the clock
 * catches up with its time.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { constants, link, open, rename, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import {
  AuthenticationTimings,
  EXCLUSIVE_CREATE_FLAG,
  FILE_SYSTEM_ERROR_CODES,
  MILLISECONDS_PER_SECOND,
  PRIVATE_FILE_MODE,
  PROCESS_EXIT_EVENT,
  SYMBOLIC_LINK_LOOP_ERROR_CODE,
  TEMPORARY_FILE_EXTENSION,
  TEXT_FILE_ENCODING,
  UNKNOWN_ERROR_CODE,
} from './constants.js';
import { AuthenticationLogger, Clock, getErrorCode, isProcessAlive, systemClock } from './runtime.js';
import { StatePaths, ensureStateDirectory } from './stateFiles.js';

export { isProcessAlive };

export interface LoginLockRecord {
  processId: number;
  createdAtMilliseconds: number;
  nonce: string;
}

export type LoginLockRenewalResult = 'renewed' | 'lost' | 'busy';

export interface HeldLoginLock {
  readonly record: LoginLockRecord;
  /** Updates createdAtMilliseconds of its own record while Chromium is being installed */
  renew(): Promise<LoginLockRenewalResult>;
  release(): Promise<void>;
}

export type LoginLockState =
  | { kind: 'vacant' }
  | { kind: 'live'; record: LoginLockRecord }
  | { kind: 'stale'; rawContent: string; reason: string }
  | { kind: 'breaking' };

export type LockRaceStage =
  | 'before-link'
  | 'after-link'
  | 'before-break-verification'
  | 'after-stale-unlink'
  | 'before-renew-rename';

export interface LoginLockOptions {
  paths: StatePaths;
  timings: Pick<
    AuthenticationTimings,
    'lockStaleAgeMilliseconds' | 'lockBreakStaleAgeMilliseconds' | 'lockPollIntervalMilliseconds' | 'lockReleaseTimeoutMilliseconds'
  >;
  logger: AuthenticationLogger;
  clock?: Clock;
  isProcessAlive?: (processId: number) => boolean;
  /** Seam for deterministic race tests only */
  raceHook?: (stage: LockRaceStage) => Promise<void>;
}

interface LockOwnership {
  record: LoginLockRecord;
  exitHandler: () => void;
  released: boolean;
}

/* process.kill accepts only a signed 32-bit PID; for a larger one it throws something other than ESRCH, and the process would look alive */
const MAXIMUM_PROCESS_ID = 0x7fffffff;
const LOCK_FILE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/* An empty string is not parsed as a record */
const UNREADABLE_LOCK_FILE_CONTENT = '';

/* The set is shared by all instances in the process, otherwise another instance would consider its own live record abandoned */
const ownedLockNonces = new Set<string>();

function serializeRecord(record: LoginLockRecord): string {
  return JSON.stringify(record);
}

function parseRecord(rawContent: string): LoginLockRecord | undefined {
  let parsedContent: unknown;
  try {
    parsedContent = JSON.parse(rawContent);
  } catch {
    return undefined;
  }
  if (typeof parsedContent !== 'object' || parsedContent === null) {
    return undefined;
  }
  const { processId, createdAtMilliseconds, nonce } = parsedContent as Record<string, unknown>;
  if (
    typeof processId !== 'number' ||
    !Number.isInteger(processId) ||
    processId <= 0 ||
    processId > MAXIMUM_PROCESS_ID ||
    typeof createdAtMilliseconds !== 'number' ||
    !Number.isFinite(createdAtMilliseconds) ||
    typeof nonce !== 'string' ||
    nonce.length === 0
  ) {
    return undefined;
  }
  return { processId, createdAtMilliseconds, nonce };
}

function describeErrorCode(error: unknown): string {
  return getErrorCode(error) ?? UNKNOWN_ERROR_CODE;
}

/**
 * A FIFO, symlink or folder in place of the lock file is read as an unreadable record: such a login.lock is removed as
 * stale, and such a login.lock.break as abandoned. O_NONBLOCK keeps opening a FIFO from hanging the call
 */
async function readOptionalFile(filePath: string): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, LOCK_FILE_OPEN_FLAGS);
  } catch (error) {
    const errorCode = getErrorCode(error);
    if (errorCode === FILE_SYSTEM_ERROR_CODES.NOT_FOUND) {
      return undefined;
    }
    if (errorCode === SYMBOLIC_LINK_LOOP_ERROR_CODE) {
      return UNREADABLE_LOCK_FILE_CONTENT;
    }
    throw error;
  }
  try {
    return (await handle.stat()).isFile() ? await handle.readFile(TEXT_FILE_ENCODING) : UNREADABLE_LOCK_FILE_CONTENT;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Synchronous variant of readOptionalFile for the exit handler; a missing file and a symlink throw an exception */
function readLockFileSync(filePath: string): string {
  const descriptor = openSync(filePath, LOCK_FILE_OPEN_FLAGS);
  try {
    return fstatSync(descriptor).isFile() ? readFileSync(descriptor, TEXT_FILE_ENCODING) : UNREADABLE_LOCK_FILE_CONTENT;
  } finally {
    closeSync(descriptor);
  }
}

async function unlinkIgnoringMissing(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (getErrorCode(error) === FILE_SYSTEM_ERROR_CODES.NOT_FOUND) {
      return false;
    }
    throw error;
  }
}

/**
 * Writes the record to a temporary file and publishes it via link, so the lock file is never incomplete
 * @returns false if the target file already exists
 */
async function writeRecordExclusively(targetPath: string, record: LoginLockRecord): Promise<boolean> {
  const temporaryPath = `${targetPath}.${record.nonce}${TEMPORARY_FILE_EXTENSION}`;
  try {
    await writeFile(temporaryPath, serializeRecord(record), { flag: EXCLUSIVE_CREATE_FLAG, mode: PRIVATE_FILE_MODE });
    try {
      await link(temporaryPath, targetPath);
      return true;
    } catch (error) {
      if (getErrorCode(error) === FILE_SYSTEM_ERROR_CODES.ALREADY_EXISTS) {
        return false;
      }
      throw error;
    }
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

export class LoginLock {
  private readonly paths: StatePaths;
  private readonly timings: LoginLockOptions['timings'];
  private readonly logger: AuthenticationLogger;
  private readonly clock: Clock;
  private readonly isProcessAlive: (processId: number) => boolean;
  private readonly raceHook: LoginLockOptions['raceHook'];

  constructor(options: LoginLockOptions) {
    this.paths = options.paths;
    this.timings = options.timings;
    this.logger = options.logger;
    this.clock = options.clock ?? systemClock;
    this.isProcessAlive = options.isProcessAlive ?? isProcessAlive;
    this.raceHook = options.raceHook;
  }

  async inspect(): Promise<LoginLockState> {
    const lockBreakRawContent = await readOptionalFile(this.paths.loginLockBreakPath);
    if (lockBreakRawContent !== undefined) {
      if (!this.isLockBreakStale(lockBreakRawContent)) {
        return { kind: 'breaking' };
      }
      if (!(await this.removeStaleLockBreak(lockBreakRawContent))) {
        return { kind: 'breaking' };
      }
    }

    const lockRawContent = await readOptionalFile(this.paths.loginLockPath);
    if (lockRawContent === undefined) {
      return { kind: 'vacant' };
    }
    const record = parseRecord(lockRawContent);
    if (record === undefined) {
      return { kind: 'stale', rawContent: lockRawContent, reason: 'unreadable record' };
    }
    const reason = this.describeStaleness(record);
    if (reason !== undefined) {
      return { kind: 'stale', rawContent: lockRawContent, reason };
    }
    return { kind: 'live', record };
  }

  async tryAcquire(): Promise<HeldLoginLock | undefined> {
    await ensureStateDirectory(this.paths);
    await this.raceHook?.('before-link');
    return this.publishOwnedLockRecord();
  }

  async tryBreakStale(state: Extract<LoginLockState, { kind: 'stale' }>): Promise<HeldLoginLock | undefined> {
    await ensureStateDirectory(this.paths);
    const lockBreakRecord = this.createRecord();
    if (!(await writeRecordExclusively(this.paths.loginLockBreakPath, lockBreakRecord))) {
      return undefined;
    }
    try {
      await this.raceHook?.('before-break-verification');
      const currentRawContent = await readOptionalFile(this.paths.loginLockPath);
      if (currentRawContent !== state.rawContent) {
        return undefined;
      }
      if (!(await unlinkIgnoringMissing(this.paths.loginLockPath))) {
        return undefined;
      }
      this.logger(`stale login lock removed (${state.reason})`);
      await this.raceHook?.('after-stale-unlink');
      /* If the file already exists, an ordinary acquisition created it, and that process is the sole owner */
      return await this.publishOwnedLockRecord();
    } finally {
      await this.removeOwnLockBreak(serializeRecord(lockBreakRecord));
    }
  }

  private createRecord(): LoginLockRecord {
    return { processId: process.pid, createdAtMilliseconds: this.clock.now(), nonce: randomUUID() };
  }

  /**
   * Publishes its own login.lock record. The nonce goes into the set before link: otherwise another instance in this process
   * would see its own PID with an unknown nonce between link and registration and remove the live record as abandoned
   */
  private async publishOwnedLockRecord(): Promise<HeldLoginLock | undefined> {
    const record = this.createRecord();
    ownedLockNonces.add(record.nonce);
    let published = false;
    try {
      published = await writeRecordExclusively(this.paths.loginLockPath, record);
    } finally {
      if (!published) {
        ownedLockNonces.delete(record.nonce);
      }
    }
    if (!published) {
      return undefined;
    }
    await this.raceHook?.('after-link');
    return this.takeOwnership(record);
  }

  private describeStaleness(record: LoginLockRecord): string | undefined {
    if (!this.isProcessAlive(record.processId)) {
      return `holder process ${record.processId} not running`;
    }
    const ageMilliseconds = this.clock.now() - record.createdAtMilliseconds;
    if (ageMilliseconds > this.timings.lockStaleAgeMilliseconds) {
      return `age ${Math.floor(ageMilliseconds / MILLISECONDS_PER_SECOND)} s`;
    }
    if (record.processId === process.pid && !ownedLockNonces.has(record.nonce)) {
      return 'own process with unknown nonce';
    }
    return undefined;
  }

  private isLockBreakStale(rawContent: string): boolean {
    const record = parseRecord(rawContent);
    if (record === undefined) {
      return true;
    }
    const ageMilliseconds = this.clock.now() - record.createdAtMilliseconds;
    return (
      ageMilliseconds > this.timings.lockBreakStaleAgeMilliseconds ||
      ageMilliseconds < -this.timings.lockBreakStaleAgeMilliseconds
    );
  }

  /** @returns true if the abandoned helper lock is gone */
  private async removeStaleLockBreak(observedRawContent: string): Promise<boolean> {
    const currentRawContent = await readOptionalFile(this.paths.loginLockBreakPath);
    if (currentRawContent === undefined) {
      return true;
    }
    if (currentRawContent !== observedRawContent) {
      return false;
    }
    await unlinkIgnoringMissing(this.paths.loginLockBreakPath);
    this.logger('stale lock break file removed');
    return true;
  }

  /** Never throws: called from finally */
  private async removeOwnLockBreak(ownRawContent: string): Promise<void> {
    try {
      if ((await readOptionalFile(this.paths.loginLockBreakPath)) === ownRawContent) {
        await unlinkIgnoringMissing(this.paths.loginLockBreakPath);
      }
    } catch {
      /* A helper lock without a live owner is removed by age */
    }
  }

  /**
   * Takes login.lock.break for release() and renew()
   * @returns the raw contents of its own record, or undefined if the deadline has passed
   */
  private async acquireLockBreak(deadlineMilliseconds: number): Promise<string | undefined> {
    while (this.clock.now() < deadlineMilliseconds) {
      const lockBreakRecord = this.createRecord();
      if (await writeRecordExclusively(this.paths.loginLockBreakPath, lockBreakRecord)) {
        return serializeRecord(lockBreakRecord);
      }
      const existingRawContent = await readOptionalFile(this.paths.loginLockBreakPath);
      if (existingRawContent === undefined) {
        continue;
      }
      if (this.isLockBreakStale(existingRawContent) && (await this.removeStaleLockBreak(existingRawContent))) {
        continue;
      }
      await this.clock.sleep(this.timings.lockPollIntervalMilliseconds);
    }
    return undefined;
  }

  /** The record's nonce is already registered in publishOwnedLockRecord */
  private takeOwnership(record: LoginLockRecord): HeldLoginLock {
    const ownership: LockOwnership = {
      record,
      exitHandler: () => this.releaseOnExit(ownership),
      released: false,
    };
    process.on(PROCESS_EXIT_EVENT, ownership.exitHandler);
    return {
      get record() {
        return ownership.record;
      },
      renew: () => this.renew(ownership),
      release: () => this.release(ownership),
    };
  }

  private async release(ownership: LockOwnership): Promise<void> {
    ownership.released = true;
    const deadlineMilliseconds = this.clock.now() + this.timings.lockReleaseTimeoutMilliseconds;
    let lockBreakRawContent: string | undefined;
    try {
      lockBreakRawContent = await this.acquireLockBreak(deadlineMilliseconds);
      if (lockBreakRawContent === undefined) {
        this.logger('login lock release skipped, lock break busy');
        return;
      }
      const lockRawContent = await readOptionalFile(this.paths.loginLockPath);
      if (lockRawContent !== undefined && parseRecord(lockRawContent)?.nonce === ownership.record.nonce) {
        await unlinkIgnoringMissing(this.paths.loginLockPath);
      }
    } catch (error) {
      this.logger(`login lock release failed (${describeErrorCode(error)})`);
    } finally {
      if (lockBreakRawContent !== undefined) {
        await this.removeOwnLockBreak(lockBreakRawContent);
      }
      ownedLockNonces.delete(ownership.record.nonce);
      process.removeListener(PROCESS_EXIT_EVENT, ownership.exitHandler);
    }
  }

  /**
   * The record is updated under login.lock.break: the remover compares raw contents under the same lock,
   * so the update is visible to it either before the comparison or after removal, when the nonce is already foreign
   */
  private async renew(ownership: LockOwnership): Promise<LoginLockRenewalResult> {
    /* release() may have left the record while the helper lock was busy, and an update would revive it */
    if (ownership.released) {
      return 'lost';
    }
    const deadlineMilliseconds = this.clock.now() + this.timings.lockReleaseTimeoutMilliseconds;
    let lockBreakRawContent: string | undefined;
    let temporaryPath: string | undefined;
    try {
      lockBreakRawContent = await this.acquireLockBreak(deadlineMilliseconds);
      if (lockBreakRawContent === undefined) {
        this.logger('login lock renewal skipped, lock break busy');
        return 'busy';
      }
      const lockRawContent = await readOptionalFile(this.paths.loginLockPath);
      if (
        ownership.released ||
        lockRawContent === undefined ||
        parseRecord(lockRawContent)?.nonce !== ownership.record.nonce
      ) {
        return 'lost';
      }
      const renewedRecord: LoginLockRecord = { ...ownership.record, createdAtMilliseconds: this.clock.now() };
      temporaryPath = `${this.paths.loginLockPath}.${renewedRecord.nonce}.${randomUUID()}.renew${TEMPORARY_FILE_EXTENSION}`;
      await writeFile(temporaryPath, serializeRecord(renewedRecord), {
        flag: EXCLUSIVE_CREATE_FLAG,
        mode: PRIVATE_FILE_MODE,
      });
      await this.raceHook?.('before-renew-rename');
      await rename(temporaryPath, this.paths.loginLockPath);
      ownership.record = renewedRecord;
      return 'renewed';
    } catch (error) {
      this.logger(`login lock renewal failed (${describeErrorCode(error)})`);
      return 'lost';
    } finally {
      if (temporaryPath !== undefined) {
        await unlink(temporaryPath).catch(() => undefined);
      }
      if (lockBreakRawContent !== undefined) {
        await this.removeOwnLockBreak(lockBreakRawContent);
      }
    }
  }

  /**
   * Synchronous and never throws: if an exit handler throws, Node does not call the following handlers,
   * among them the Playwright handler that kills Chromium
   */
  private releaseOnExit(ownership: LockOwnership): void {
    try {
      const { loginLockPath, loginLockBreakPath } = this.paths;
      const temporaryPath = `${loginLockBreakPath}.${ownership.record.nonce}.exit${TEMPORARY_FILE_EXTENSION}`;
      let ownsLockBreak = false;
      try {
        writeFileSync(temporaryPath, serializeRecord(this.createRecord()), {
          flag: EXCLUSIVE_CREATE_FLAG,
          mode: PRIVATE_FILE_MODE,
        });
        linkSync(temporaryPath, loginLockBreakPath);
        ownsLockBreak = true;
      } catch {
        /* The process may have interrupted its own critical section of removal or release */
        try {
          ownsLockBreak = parseRecord(readLockFileSync(loginLockBreakPath))?.processId === process.pid;
        } catch {
          ownsLockBreak = false;
        }
      } finally {
        try {
          unlinkSync(temporaryPath);
        } catch {
          /* The temporary file may not have been created, and the process exits anyway */
        }
      }
      if (!ownsLockBreak) {
        return;
      }
      try {
        if (parseRecord(readLockFileSync(loginLockPath))?.nonce === ownership.record.nonce) {
          unlinkSync(loginLockPath);
        }
      } catch {
        /* The record or folder is already gone: nothing to remove, and a record with a dead PID will be removed by other processes themselves */
      }
      try {
        unlinkSync(loginLockBreakPath);
      } catch {
        /* A helper lock without a live owner is removed by age */
      }
    } catch {
      /* The exit handler must not throw, otherwise Node does not call the following handlers */
    }
  }
}
