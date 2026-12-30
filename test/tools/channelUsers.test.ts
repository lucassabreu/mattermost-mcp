import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StaticTokenProvider } from '../../src/authentication/session.js';
import { MattermostClient } from '../../src/client.js';
import type { Config } from '../../src/config.js';
import { executeTool, getTools } from '../../src/tools/index.js';
import { FakeHttp } from '../fixtures/fakeHttp.js';

const CONFIG: Config = { mattermostUrl: 'https://chat.example.test/api/v4', token: 'static-secret-token-0001', teamId: 'team-test' };
const VALID_ID = 'abcdefghijklmnopqrstuvwxyz';
const TOOL_NAME = 'mattermost_get_channel_users';

function createClient(http: FakeHttp, readOnly = false): MattermostClient {
  const config = { ...CONFIG, readOnly };
  return new MattermostClient({ config, tokenProvider: new StaticTokenProvider(config.token), fetchImplementation: http.fetch });
}

function createUsers(count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: `u${index}`, username: `user${index}`, delete_at: 0 }));
}

async function call(http: FakeHttp, args: Record<string, unknown>) {
  const result = await executeTool(createClient(http), TOOL_NAME, args);
  return { isError: result.isError, body: JSON.parse(result.content[0].text) };
}

test('C1: requests the channel members with default pagination and formats them', async () => {
  const user = {
    id: 'u1', username: 'ana', email: 'ana@example.test', first_name: 'Ana', last_name: 'Silva', nickname: 'aninha',
    position: 'dev', roles: 'system_user', is_bot: false, delete_at: 0, notify_props: { secret: true },
  };
  const http = new FakeHttp(() => ({ status: 200, body: [user, { ...user, id: 'u2', delete_at: 1700000000000 }] }));

  const { isError, body } = await call(http, { channel_id: VALID_ID });

  assert.equal(isError, undefined);
  assert.deepEqual(http.records.map(({ method, url }) => [method, url]), [
    ['GET', `${CONFIG.mattermostUrl}/users?in_channel=${VALID_ID}&page=0&per_page=100`],
  ]);
  const { delete_at, notify_props, ...publicFields } = user;
  assert.deepEqual(body, {
    users: [
      { ...publicFields, is_deactivated: false },
      { ...publicFields, id: 'u2', is_deactivated: true },
    ],
    page: 0,
    per_page: 100,
    has_more: false,
  });
});

test('C2: has_more is true only for a full page, and limit is capped at 200', async () => {
  const http = new FakeHttp(() => ({ status: 200, body: createUsers(200) }));

  const capped = await call(http, { channel_id: VALID_ID, limit: 500, page: 3 });

  assert.equal(http.records[0].url, `${CONFIG.mattermostUrl}/users?in_channel=${VALID_ID}&page=3&per_page=200`);
  assert.equal(capped.body.per_page, 200);
  assert.equal(capped.body.has_more, true);

  http.setScenario(() => ({ status: 200, body: createUsers(1) }));
  assert.equal((await call(http, { channel_id: VALID_ID, limit: 2 })).body.has_more, false);
});

test('C3: invalid channel_id, limit or page is rejected before any request', async () => {
  const http = new FakeHttp(() => ({ status: 200, body: [] }));
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /Invalid channel_id/],
    [{ channel_id: '../../users/me' }, /Invalid channel_id/],
    [{ channel_id: VALID_ID, limit: -1 }, /Invalid limit/],
    [{ channel_id: VALID_ID, limit: 1.5 }, /Invalid limit/],
    [{ channel_id: VALID_ID, page: -1 }, /Invalid page/],
    [{ channel_id: VALID_ID, page: '1' }, /Invalid page/],
  ];
  for (const [args, message] of cases) {
    const { isError, body } = await call(http, args);
    assert.equal(isError, true, JSON.stringify(args));
    assert.match(body.error, message);
  }
  assert.equal(http.records.length, 0);
});

test('C4: a failed request is reported as a tool error', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 403, body: {} }));

  const { isError, body } = await call(http, { channel_id: VALID_ID });

  assert.equal(isError, true);
  assert.equal(body.error, 'Failed to get channel users: 403 Forbidden');
});

test('C5: the tool is listed in read-only mode', () => {
  assert.ok(getTools(true).some((tool) => tool.name === TOOL_NAME));
});
