import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test, type TestContext } from 'node:test';
import { AUTHENTICATION_ERROR_CODES } from '../../src/authentication/constants.js';
import { MattermostAuthenticationError } from '../../src/authentication/runtime.js';
import { StaticTokenProvider } from '../../src/authentication/session.js';
import { MattermostClient } from '../../src/client.js';
import type { Config } from '../../src/config.js';
import { INLINE_IMAGE_MAX_BYTES, INLINE_SKIPPED_SIZE_REASON } from '../../src/tools/files.js';
import { getTools } from '../../src/tools/index.js';
import { MAX_PROFILE_PICTURE_USERS, handleDownloadProfilePictures } from '../../src/tools/users.js';
import { FakeHttp, FakeHttpReply } from '../fixtures/fakeHttp.js';
import { removeDirectories } from '../fixtures/runProcess.js';

const MATTERMOST_URL = 'https://chat.example.test/api/v4';
const CONFIG: Config = { mattermostUrl: MATTERMOST_URL, token: 'static-secret-token-0001', teamId: 'team-test' };
const FIRST_ID = 'abcdefghijklmnopqrstuvwxyz';
const SECOND_ID = '0123456789abcdefghijklmnop';
const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

const temporaryDirectories: string[] = [];

after(() => removeDirectories(temporaryDirectories));

async function createDownloadDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mattermost-mcp-avatars-'));
  temporaryDirectories.push(directory);
  return join(directory, 'downloads');
}

const imageUrl = (userId: string) => `${MATTERMOST_URL}/users/${userId}/image`;

function createHttp(replies: Record<string, FakeHttpReply> = {}): FakeHttp {
  return new FakeHttp((_token, record) => replies[record.url] ?? { status: 200, body: PICTURE });
}

function createClient(http: FakeHttp): MattermostClient {
  return new MattermostClient({ config: CONFIG, tokenProvider: new StaticTokenProvider(CONFIG.token), fetchImplementation: http.fetch });
}

async function download(http: FakeHttp, args: unknown, downloadDirectory: string) {
  const result = await handleDownloadProfilePictures(createClient(http), args as { user_ids: string[] }, { downloadDirectory });
  return { isError: result.isError, content: result.content, body: JSON.parse((result.content[0] as { text: string }).text) };
}

const silenceErrors = (t: TestContext) => t.mock.method(console, 'error', () => undefined);

test('P1: saves each picture once as {user_id}_avatar.png and replaces an earlier download', async () => {
  const directory = await createDownloadDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${FIRST_ID}_avatar.png`), 'old');
  const http = createHttp();

  const { isError, content, body } = await download(http, { user_ids: [FIRST_ID, SECOND_ID, FIRST_ID] }, directory);

  assert.equal(isError, undefined);
  assert.equal(content.length, 1);
  assert.deepEqual(http.records.map(({ method, url }) => [method, url]), [
    ['GET', imageUrl(FIRST_ID)],
    ['GET', imageUrl(SECOND_ID)],
  ]);
  assert.deepEqual(body.pictures.map((picture: { user_id: string; size: number }) => [picture.user_id, picture.size]), [
    [FIRST_ID, PICTURE.byteLength],
    [SECOND_ID, PICTURE.byteLength],
  ]);
  for (const picture of body.pictures) {
    assert.ok(picture.path.endsWith(`${picture.user_id}_avatar.png`));
    assert.deepEqual(await readFile(picture.path), PICTURE);
  }
  assert.equal((await readdir(directory)).length, 2);
});

test('P2: invalid user_ids are rejected before any request', async () => {
  const directory = await createDownloadDirectory();
  const http = createHttp();
  const tooMany = Array.from({ length: MAX_PROFILE_PICTURE_USERS + 1 }, (_, index) => String(index).padStart(26, 'a'));

  for (const user_ids of [undefined, [], FIRST_ID, [FIRST_ID, '../me'], [42], tooMany]) {
    const { isError, body } = await download(http, { user_ids }, directory);
    assert.equal(isError, true, JSON.stringify(user_ids));
    assert.match(body.error, /Invalid user_ids/);
  }
  assert.equal(http.records.length, 0);
});

test('P3: one failed user does not stop the others, and the call fails only if all failed', async (t) => {
  silenceErrors(t);
  const directory = await createDownloadDirectory();
  const http = createHttp({ [imageUrl(FIRST_ID)]: { status: 404 } });

  const partial = await download(http, { user_ids: [FIRST_ID, SECOND_ID] }, directory);

  assert.equal(partial.isError, undefined);
  assert.deepEqual(partial.body.pictures[0], { user_id: FIRST_ID, error: 'Failed to get user image: 404 Not Found' });
  assert.equal(partial.body.pictures[1].user_id, SECOND_ID);
  assert.deepEqual(await readdir(directory), [`${SECOND_ID}_avatar.png`]);

  const total = await download(http, { user_ids: [FIRST_ID] }, directory);
  assert.equal(total.isError, true);
  assert.equal(total.body.pictures.length, 1);
});

test('P4: an authentication error aborts the whole call', async (t) => {
  silenceErrors(t);
  const directory = await createDownloadDirectory();
  const client = createClient(createHttp());
  const getUserImage = t.mock.method(client, 'getUserImage', async () => {
    throw new MattermostAuthenticationError(AUTHENTICATION_ERROR_CODES.REQUEST_CANCELLED, 'cancelled');
  });

  const result = await handleDownloadProfilePictures(client, { user_ids: [FIRST_ID, SECOND_ID] }, { downloadDirectory: directory });

  assert.equal(result.isError, true);
  assert.match((result.content[0] as { text: string }).text, /REQUEST_CANCELLED/);
  assert.equal(getUserImage.mock.callCount(), 1);
});

test('P5: a stream failing in the middle leaves no partial file', async (t) => {
  silenceErrors(t);
  const directory = await createDownloadDirectory();
  const bodyStream = Readable.from(
    (async function* () {
      yield PICTURE.subarray(0, 4);
      throw new Error('connection reset');
    })(),
  );
  const http = createHttp({ [imageUrl(FIRST_ID)]: { status: 200, bodyStream } });

  const { body } = await download(http, { user_ids: [FIRST_ID] }, directory);

  assert.deepEqual(body.pictures, [{ user_id: FIRST_ID, error: 'connection reset' }]);
  assert.deepEqual(await readdir(directory), []);
});

test('P6: inline adds image blocks after the text, skipping pictures over 1 MB', async () => {
  const directory = await createDownloadDirectory();
  const http = createHttp({ [imageUrl(SECOND_ID)]: { status: 200, body: Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 1) } });

  const { content, body } = await download(http, { user_ids: [FIRST_ID, SECOND_ID], inline: true }, directory);

  assert.deepEqual(content.slice(1), [{ type: 'image', data: PICTURE.toString('base64'), mimeType: 'image/png' }]);
  assert.equal(body.pictures[0].inline_skipped_reason, undefined);
  assert.equal(body.pictures[1].inline_skipped_reason, INLINE_SKIPPED_SIZE_REASON);
});

test('P7: the tool is listed in read-only mode', () => {
  assert.ok(getTools(true).some((tool) => tool.name === 'mattermost_download_profile_pictures'));
});
