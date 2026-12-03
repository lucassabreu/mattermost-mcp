import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StaticTokenProvider } from '../../src/authentication/session.js';
import { MattermostClient, MattermostReadOnlyError } from '../../src/client.js';
import type { Config } from '../../src/config.js';
import { WRITE_TOOL_NAMES, createReadOnlyToolMessage, executeTool, getTools, tools } from '../../src/tools/index.js';
import { FakeHttp } from '../fixtures/fakeHttp.js';

const MATTERMOST_URL = 'https://chat.example.test/api/v4';
const BASE_CONFIG: Config = { mattermostUrl: MATTERMOST_URL, token: 'static-secret-token-0001', teamId: 'team-test' };
const VALID_ID = 'abcdefghijklmnopqrstuvwxyz';
const EXPECTED_WRITE_TOOLS = [
  'mattermost_post_message',
  'mattermost_reply_to_thread',
  'mattermost_add_reaction',
  'mattermost_edit_post',
  'mattermost_run_monitoring',
];

function createClient(http: FakeHttp, readOnly: boolean): MattermostClient {
  const config = { ...BASE_CONFIG, readOnly };
  return new MattermostClient({ config, tokenProvider: new StaticTokenProvider(config.token), fetchImplementation: http.fetch });
}

test('R1: read-only mode leaves the write tools out of the tool list and keeps every read tool', () => {
  assert.deepEqual([...WRITE_TOOL_NAMES].sort(), [...EXPECTED_WRITE_TOOLS].sort());
  assert.deepEqual(getTools(false), tools);
  const readOnlyNames = getTools(true).map((tool) => tool.name);
  for (const name of EXPECTED_WRITE_TOOLS) {
    assert.equal(readOnlyNames.includes(name), false, name);
  }
  assert.deepEqual(
    readOnlyNames,
    tools.map((tool) => tool.name).filter((name) => !EXPECTED_WRITE_TOOLS.includes(name)),
  );
  assert.ok(readOnlyNames.includes('mattermost_download_file'));
  assert.ok(readOnlyNames.includes('mattermost_get_channel_history'));
});

test('R2: calling a hidden write tool by name in read-only mode is refused without any HTTP request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: {} }));
  const client = createClient(http, true);
  const argumentsByTool: Record<string, unknown> = {
    mattermost_post_message: { channel_id: VALID_ID, message: 'hi' },
    mattermost_reply_to_thread: { channel_id: VALID_ID, post_id: VALID_ID, message: 'hi' },
    mattermost_add_reaction: { channel_id: VALID_ID, post_id: VALID_ID, emoji_name: 'smile' },
    mattermost_edit_post: { post_id: VALID_ID, message: 'hi' },
    mattermost_run_monitoring: {},
  };

  for (const toolName of EXPECTED_WRITE_TOOLS) {
    const result = await executeTool(client, toolName, argumentsByTool[toolName]);
    assert.equal(result.isError, true, toolName);
    assert.deepEqual(JSON.parse(result.content[0].text), { error: createReadOnlyToolMessage(toolName) });
  }
  assert.equal(http.records.length, 0);
});

test('R3: the read-only client refuses write requests but still sends reads', async () => {
  const http = new FakeHttp(() => ({ status: 200, body: { id: VALID_ID } }));
  const client = createClient(http, true);

  await assert.rejects(client.createPost(VALID_ID, 'hi'), MattermostReadOnlyError);
  await assert.rejects(client.patchPost(VALID_ID, 'hi'), MattermostReadOnlyError);
  await assert.rejects(client.addReaction(VALID_ID, 'smile'), MattermostReadOnlyError);
  assert.equal(http.records.length, 0);

  await client.getPost(VALID_ID);
  assert.deepEqual(http.records.map(({ method }) => method), ['GET']);
});

test('R4: without read-only mode write tools stay listed and callable', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: { id: VALID_ID, channel_id: VALID_ID, message: 'hi', create_at: 1 } }));
  const result = await executeTool(createClient(http, false), 'mattermost_post_message', { channel_id: VALID_ID, message: 'hi' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(http.records.map(({ method }) => method), ['POST']);
});
