#!/usr/bin/env node
/**
 * Delivery check: the package is built, packed, installed into an empty directory as an outsider
 * user, and answers tools/list.
 *
 * Why it works this way. A published package breaks not at the build but at the seams: a forgotten
 * file in `files`, an extra file in the tarball, a lost shebang, a binary without execute
 * permission, a tool that exists in the code but is not served by the server. A local
 * `npm test` does not see these seams, it works with the sources and the developer's
 * node_modules. So the check goes through a real tarball and a separate install directory.
 *
 * The server starts in browser mode: without MATTERMOST_TOKEN, with an address on a closed
 * loopback port, and with HOME in a temporary folder. The login window does not open and no network is needed,
 * because login starts lazily, on the first tool call, and the check calls
 * only initialize and tools/list. The absence of ~/.config/mattermost-mcp in the temporary
 * HOME after shutdown confirms that starting the server writes nothing to disk.
 *
 * The reference tool list is the tools array from build/tools/index.js of the installed
 * package. A mismatch between the reference and the live tools/list response means that a
 * tool is declared but not served by the server (or vice versa), and this fails with code 1.
 *
 * SDK 0.7.0 does not expose the transport's child process, but the check needs the pid and raw stdout.
 * So the process is taken from the private field `_process` right after the transport
 * starts. When the SDK is upgraded, this spot must be reviewed first.
 */
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), '..');
const BINARY_NAME = 'mattermost-mcp';
const STARTUP_TIMEOUT_MILLISECONDS = 30_000;
const SHUTDOWN_TIMEOUT_MILLISECONDS = 5_000;
const TEMPORARY_DIRECTORY_PREFIX = 'mattermost-mcp-verify-';
const TEXT_ENCODING = 'utf8';

/* Closed loopback port: even a stray API request fails immediately instead of going to the network */
const UNREACHABLE_MATTERMOST_URL = 'http://127.0.0.1:9/api/v4';
const VERIFICATION_TEAM_ID = 'verify-package';
const CLIENT_INFORMATION = { name: 'verify-package', version: '1.0.0' };
const EXPECTED_AUTHENTICATION_MODE_LINE = 'Auth mode: browser';
const STATE_DIRECTORY_SEGMENTS = ['.config', 'mattermost-mcp'];

const EXPECTED_SHEBANG = '#!/usr/bin/env node';
const BUILD_DIRECTORY_PREFIX = 'build/';
const ALLOWED_ROOT_FILES = new Set(['README.md', 'package.json', 'CHANGELOG.md']);
const EXECUTABLE_PERMISSION_BITS = 0o111;
const BINARY_TARGET_SEGMENTS = ['build', 'index.js'];
const TOOLS_MODULE_SEGMENTS = ['build', 'tools', 'index.js'];

const JSON_RPC_VERSION = '2.0';
const LINE_SEPARATOR = '\n';
const LINE_PREVIEW_LENGTH = 200;
const DATA_EVENT = 'data';
const EXIT_EVENT = 'exit';
const FORCED_KILL_SIGNAL = 'SIGKILL';
const SUSPICIOUS_STANDARD_ERROR_PATTERN = /error|fatal|failed|unauthori[sz]ed|ECONNREFUSED|ENOTFOUND|\[auth\]/i;

/** Directories created by the check: removed in finally, even if the check failed */
const temporaryDirectories = [];

function makeTemporaryDirectory(purpose) {
  const directory = mkdtempSync(join(tmpdir(), `${TEMPORARY_DIRECTORY_PREFIX}${purpose}-`));
  temporaryDirectories.push(directory);
  return directory;
}

function run(command, commandArguments, options = {}) {
  return execFileSync(command, commandArguments, {
    encoding: TEXT_ENCODING,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

function log(message) {
  process.stdout.write(`${message}${LINE_SEPARATOR}`);
}

function preview(line) {
  return line.length > LINE_PREVIEW_LENGTH ? `${line.slice(0, LINE_PREVIEW_LENGTH)}...` : line;
}

/**
 * Timeout for a step tied to a child process: a hung server must fail
 * the check rather than hold it forever.
 */
function withTimeout(promise, milliseconds, label) {
  let timer;
  const guard = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${milliseconds} ms: ${label}`)), milliseconds);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function readPackageName() {
  const packageJson = JSON.parse(readFileSync(join(ROOT_DIRECTORY, 'package.json'), TEXT_ENCODING));
  return packageJson.name;
}

/** Packs the project and returns the tarball path and the file list with modes from the npm pack report */
function packTarball(packDirectory) {
  const rawOutput = run('npm', ['pack', '--json', '--pack-destination', packDirectory], { cwd: ROOT_DIRECTORY });
  /* npm may append service lines to stdout, JSON starts at the first array bracket */
  const jsonStart = rawOutput.indexOf('[');
  if (jsonStart < 0) {
    throw new Error(`npm pack did not return JSON: ${rawOutput}`);
  }
  const [report] = JSON.parse(rawOutput.slice(jsonStart));
  if (typeof report?.filename !== 'string' || !Array.isArray(report.files)) {
    throw new Error('npm pack did not report the tarball name or file list');
  }
  return { tarball: join(packDirectory, report.filename), files: report.files };
}

/** Tarball contents: only build, README.md, package.json and CHANGELOG.md if it appeared */
function findTarballProblems(files) {
  const problems = [];
  const unexpectedFiles = files
    .map((file) => file.path)
    .filter((path) => !path.startsWith(BUILD_DIRECTORY_PREFIX) && !ALLOWED_ROOT_FILES.has(path));
  if (unexpectedFiles.length > 0) {
    problems.push(`unexpected files in the tarball: ${unexpectedFiles.join(', ')}`);
  }

  const binaryTargetPath = BINARY_TARGET_SEGMENTS.join('/');
  const binaryTarget = files.find((file) => file.path === binaryTargetPath);
  if (binaryTarget === undefined) {
    problems.push(`${binaryTargetPath} is missing from the tarball`);
  } else if ((binaryTarget.mode & EXECUTABLE_PERMISSION_BITS) === 0) {
    problems.push(`${binaryTargetPath} in the tarball is not executable (mode ${binaryTarget.mode.toString(8)})`);
  }
  return problems;
}

function installTarball(installDirectory, tarball) {
  run('npm', ['init', '-y'], { cwd: installDirectory });
  run('npm', ['install', '--no-audit', '--no-fund', tarball], {
    cwd: installDirectory,
    env: {
      ...process.env,
      /*
       * Right now playwright has no install script, but Chromium weighs hundreds of megabytes, and
       * the delivery check does not need it under any future update.
       */
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    },
  });
}

/** Binary from node_modules/.bin: shebang and execute permission on the file it points to */
function findBinaryProblems(binary) {
  if (!existsSync(binary)) {
    return [`binary did not appear after installation: ${binary}`];
  }
  const problems = [];
  const binaryTarget = realpathSync(binary);
  const firstLine = readFileSync(binaryTarget, TEXT_ENCODING).split(LINE_SEPARATOR, 1)[0];
  if (firstLine !== EXPECTED_SHEBANG) {
    problems.push(`first line of ${binaryTarget} is not a shebang: ${preview(firstLine)}`);
  }
  try {
    accessSync(binaryTarget, constants.X_OK);
  } catch {
    problems.push(`${binaryTarget} is not executable`);
  }
  return problems;
}

/**
 * Every completed stdout line must be a JSON-RPC message, and there must be no tail without a
 * newline: any console.log to stdout breaks the protocol on the client side.
 */
function findStandardOutputProblems(standardOutputText) {
  const lines = standardOutputText.split(LINE_SEPARATOR);
  const trailingText = lines.pop();
  const problems = [];
  for (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      message = undefined;
    }
    if (message?.jsonrpc !== JSON_RPC_VERSION) {
      problems.push(`not a JSON-RPC line: ${preview(line)}`);
    }
  }
  if (trailingText !== '') {
    problems.push(`trailing text without a newline: ${preview(trailingText)}`);
  }
  return problems;
}

function waitForExit(childProcess) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => childProcess.once(EXIT_EVENT, () => resolve()));
}

async function listToolsFromInstalledBinary(binary, installDirectory, homeDirectory) {
  const transport = new StdioClientTransport({
    command: binary,
    cwd: installDirectory,
    env: {
      ...getDefaultEnvironment(),
      /* Substituted home: the check touches neither the user's profile, nor token, nor Chromium */
      HOME: homeDirectory,
      MATTERMOST_URL: UNREACHABLE_MATTERMOST_URL,
      MATTERMOST_TEAM_ID: VERIFICATION_TEAM_ID,
    },
    stderr: 'pipe',
  });

  const standardOutputChunks = [];
  const standardErrorChunks = [];
  let childProcess = null;

  const startTransport = transport.start.bind(transport);
  transport.start = async () => {
    await startTransport();
    childProcess = transport._process;
    /* The listener is attached before the client's first request, so the initialize response is captured here too */
    childProcess.stdout.on(DATA_EVENT, (chunk) => standardOutputChunks.push(chunk));
    childProcess.stderr.on(DATA_EVENT, (chunk) => standardErrorChunks.push(chunk));
  };

  const client = new Client(CLIENT_INFORMATION, { capabilities: {} });
  let toolNames;
  try {
    await withTimeout(client.connect(transport), STARTUP_TIMEOUT_MILLISECONDS, 'connecting to the server');
    const listed = await withTimeout(client.listTools(), STARTUP_TIMEOUT_MILLISECONDS, 'tools/list request');
    toolNames = listed.tools.map((tool) => tool.name);
  } finally {
    /* close in SDK 0.7.0 aborts the process via AbortSignal, i.e. sends SIGTERM to its child process */
    await client.close();
    if (childProcess !== null) {
      try {
        /* The exit event, not a PID probe: the number of a finished process may already belong to someone else */
        await withTimeout(waitForExit(childProcess), SHUTDOWN_TIMEOUT_MILLISECONDS, 'server shutdown after close');
      } catch (error) {
        /* Leftover garbage in the system is worse than a failed check: a hung child process is killed, and the check fails */
        childProcess.kill(FORCED_KILL_SIGNAL);
        throw error;
      }
    }
  }

  return {
    toolNames,
    processId: childProcess.pid,
    standardOutputText: Buffer.concat(standardOutputChunks).toString(TEXT_ENCODING),
    standardErrorText: Buffer.concat(standardErrorChunks).toString(TEXT_ENCODING),
  };
}

function reportResult(problems) {
  log('');
  if (problems.length > 0) {
    for (const problem of problems) {
      log(`PROBLEM: ${problem}`);
    }
    log('PACKAGE VERIFICATION FAILED');
    process.exitCode = 1;
    return;
  }
  log('PACKAGE VERIFICATION PASSED');
}

async function main() {
  log('packing the package');
  run('npm', ['run', 'build'], { cwd: ROOT_DIRECTORY });

  const packDirectory = makeTemporaryDirectory('pack');
  const installDirectory = makeTemporaryDirectory('install');
  const homeDirectory = makeTemporaryDirectory('home');

  const { tarball, files } = packTarball(packDirectory);
  log(`tarball: ${tarball}, files: ${files.length}`);
  const problems = findTarballProblems(files);

  log('clean install of the tarball');
  installTarball(installDirectory, tarball);
  const installedPackageDirectory = join(installDirectory, 'node_modules', ...readPackageName().split('/'));
  const binary = join(installDirectory, 'node_modules', '.bin', BINARY_NAME);
  const binaryProblems = findBinaryProblems(binary);
  if (binaryProblems.length > 0) {
    /* Without a shebang or execute permission the launch fails with ENOEXEC and hides the real cause */
    reportResult([...problems, ...binaryProblems]);
    return;
  }

  log('starting the installed binary over stdio and requesting tools/list');
  const { toolNames, processId, standardOutputText, standardErrorText } = await listToolsFromInstalledBinary(
    binary,
    installDirectory,
    homeDirectory,
  );

  /* The reference comes from the installed package, not from the sources: we compare what actually shipped to the user */
  const toolsModuleUrl = pathToFileURL(join(installedPackageDirectory, ...TOOLS_MODULE_SEGMENTS)).href;
  const { tools } = await import(toolsModuleUrl);
  const expected = new Set(tools.map((tool) => tool.name));
  const actual = new Set(toolNames);
  const missing = [...expected].filter((name) => !actual.has(name));
  const extra = [...actual].filter((name) => !expected.has(name));
  if (missing.length > 0) {
    problems.push(`missing from tools/list but present in build/tools/index.js: ${missing.join(', ')}`);
  }
  if (extra.length > 0) {
    problems.push(`present in tools/list but missing from build/tools/index.js: ${extra.join(', ')}`);
  }
  if (toolNames.length !== actual.size) {
    problems.push(`duplicate names in tools/list: ${toolNames.join(', ')}`);
  }

  problems.push(...findStandardOutputProblems(standardOutputText).map((problem) => `server stdout: ${problem}`));

  const standardErrorLines = standardErrorText.split(LINE_SEPARATOR).filter((line) => line.trim().length > 0);
  if (!standardErrorLines.some((line) => line.startsWith(EXPECTED_AUTHENTICATION_MODE_LINE))) {
    problems.push(`server did not start in browser mode: stderr has no line "${EXPECTED_AUTHENTICATION_MODE_LINE}"`);
  }
  /* A start without a token must pass quietly as far as errors go: network and login are not brought up here */
  for (const line of standardErrorLines.filter((line) => SUSPICIOUS_STANDARD_ERROR_PATTERN.test(line))) {
    problems.push(`suspicious server stderr line: ${preview(line)}`);
  }

  const stateDirectory = join(homeDirectory, ...STATE_DIRECTORY_SEGMENTS);
  if (existsSync(stateDirectory)) {
    problems.push(`server created the state directory without any tool call: ${stateDirectory}`);
  }

  log('');
  log(`tools in response: ${actual.size}, expected: ${expected.size}`);
  log(`tools returned: ${[...actual].join(', ')}`);
  log(`server stdout lines: ${standardOutputText.split(LINE_SEPARATOR).length - 1}`);
  log(`server stderr:${LINE_SEPARATOR}${standardErrorLines.map((line) => `  ${line}`).join(LINE_SEPARATOR)}`);
  log(`server process ${processId} exited`);

  reportResult(problems);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`package verification crashed: ${error instanceof Error ? error.stack : String(error)}${LINE_SEPARATOR}`);
  process.exitCode = 1;
} finally {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
}
