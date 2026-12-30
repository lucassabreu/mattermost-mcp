import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StaticTokenProvider } from '../../src/authentication/session.js';
import { MattermostClient } from '../../src/client.js';
import type { Config } from '../../src/config.js';
import { MAX_HISTORY_POSTS, handleGetChannelHistory } from '../../src/tools/channels.js';
import {
  handleAddReaction,
  handleGetThreadReplies,
  handlePostMessage,
  handleReplyToThread,
} from '../../src/tools/messages.js';
import { INVALID_EMOJI_NAME_MESSAGE, createInvalidIdMessage } from '../../src/tools/mattermostId.js';
import { handleDownloadProfilePictures, handleGetChannelUsers, handleGetUserProfile } from '../../src/tools/users.js';
import { FakeHttp } from '../fixtures/fakeHttp.js';

const MATTERMOST_URL = 'https://chat.example.test/api/v4';
const CONFIG: Config = { mattermostUrl: MATTERMOST_URL, token: 'static-secret-token-0001', teamId: 'team-test' };
const VALID_ID = 'abcdefghijklmnopqrstuvwxyz';
const INJECTED_IDS = ['../../users/me/sessions', 'me/tokens', `${VALID_ID}?per_page=1`, `${VALID_ID}#x`, VALID_ID.toUpperCase(), ''];

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function createClient(http: FakeHttp): MattermostClient {
  return new MattermostClient({ config: CONFIG, tokenProvider: new StaticTokenProvider(CONFIG.token), fetchImplementation: http.fetch });
}

function errorOf(result: ToolResult): string {
  assert.equal(result.isError, true);
  return JSON.parse(result.content[0].text ?? '').error;
}

test('V1: every tool rejects an injected id before any HTTP request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: {} }));
  const client = createClient(http);

  for (const injected of INJECTED_IDS) {
    const cases: Array<{ call: () => Promise<ToolResult>; field: string }> = [
      { call: () => handleGetChannelHistory(client, { channel_id: injected }), field: 'channel_id' },
      { call: () => handleGetChannelHistory(client, { channel_id: VALID_ID, before_post_id: injected || 'x' }), field: 'before_post_id' },
      { call: () => handleGetChannelHistory(client, { channel_id: VALID_ID, after_post_id: injected || 'x' }), field: 'after_post_id' },
      { call: () => handlePostMessage(client, { channel_id: injected, message: 'hi' }), field: 'channel_id' },
      { call: () => handleReplyToThread(client, { channel_id: injected, post_id: VALID_ID, message: 'hi' }), field: 'channel_id' },
      { call: () => handleReplyToThread(client, { channel_id: VALID_ID, post_id: injected, message: 'hi' }), field: 'post_id' },
      { call: () => handleAddReaction(client, { channel_id: VALID_ID, post_id: injected, emoji_name: 'smile' }), field: 'post_id' },
      { call: () => handleGetThreadReplies(client, { channel_id: VALID_ID, post_id: injected }), field: 'post_id' },
      { call: () => handleGetUserProfile(client, { user_id: injected }), field: 'user_id' },
      { call: () => handleGetChannelUsers(client, { channel_id: injected }), field: 'channel_id' },
    ];
    for (const { call, field } of cases) {
      assert.equal(errorOf(await call()), createInvalidIdMessage(field), `${field}=${injected}`);
    }
    assert.match(errorOf(await handleDownloadProfilePictures(client, { user_ids: [VALID_ID, injected] })), /Invalid user_ids/, injected);
  }
  assert.equal(http.records.length, 0);
});

test('V2: emoji names, messages, limit and page are validated before any HTTP request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: {} }));
  const client = createClient(http);

  for (const emojiName of [':smile:', '../x', 'Smile', '', 'a'.repeat(65)]) {
    assert.equal(
      errorOf(await handleAddReaction(client, { channel_id: VALID_ID, post_id: VALID_ID, emoji_name: emojiName })),
      INVALID_EMOJI_NAME_MESSAGE,
      emojiName,
    );
  }
  assert.match(errorOf(await handlePostMessage(client, { channel_id: VALID_ID, message: 42 as unknown as string })), /Invalid message/);
  assert.match(errorOf(await handleGetChannelHistory(client, { channel_id: VALID_ID, limit: -1 })), /Invalid limit/);
  assert.match(errorOf(await handleGetChannelHistory(client, { channel_id: VALID_ID, limit: 1.5 })), /Invalid limit/);
  assert.match(errorOf(await handleGetChannelHistory(client, { channel_id: VALID_ID, limit: 10, page: -1 })), /Invalid page/);
  assert.equal(http.records.length, 0);
});

test('V3: channel history without limit stops at MAX_HISTORY_POSTS', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  let counter = 0;
  const http = new FakeHttp(() => {
    const order = Array.from({ length: 200 }, () => `p${String(counter++).padStart(25, '0')}`);
    const posts = Object.fromEntries(order.map((id) => [id, { id, user_id: 'u', message: 'm', create_at: 1, root_id: '' }]));
    return { status: 200, body: { order, posts } };
  });

  const result: ToolResult = await handleGetChannelHistory(createClient(http), { channel_id: VALID_ID });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text ?? '').total_posts, MAX_HISTORY_POSTS);
  assert.equal(http.records.length, MAX_HISTORY_POSTS / 200);
});
