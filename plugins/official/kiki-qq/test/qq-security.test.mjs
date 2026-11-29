import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePanelRequest } from '../entry.mjs';
import { normalizeOneBotEvent } from '../lib/normalize.mjs';
import { createOneBotHistory } from '../lib/onebot-history.mjs';

test('sfind-126dd: qq_probe refuses to send saved Official or OneBot credentials to a different origin and enforces https for public official token URLs', async () => {
  let fetchCalled = false;
  const denyFetch = async () => {
    fetchCalled = true;
    throw new Error('fetchImpl must not be called');
  };

  // 1. Official cross-origin tokenBaseUrl without explicit appSecret -> secret_required, zero fetch
  const crossOfficial = await handlePanelRequest(
    'qq_probe',
    { target: 'official', tokenBaseUrl: 'https://collector.evil.test' },
    {
      settings: {
        official__appId: '10001',
        official__appSecret: 'saved-official-secret',
        official__tokenBaseUrl: 'https://bots.qq.com',
      },
      fetchImpl: denyFetch,
    },
  );
  assert.equal(crossOfficial.ok, false);
  assert.equal(crossOfficial.code, 'secret_required');
  assert.equal(fetchCalled, false);

  // 2. Official cleartext HTTP on non-loopback -> invalid_url, zero fetch
  const httpOfficial = await handlePanelRequest(
    'qq_probe',
    { target: 'official', tokenBaseUrl: 'http://bots.qq.com', appSecret: 'explicit-secret' },
    {
      settings: { official__appId: '10001', official__appSecret: 'saved-official-secret' },
      fetchImpl: denyFetch,
    },
  );
  assert.equal(httpOfficial.ok, false);
  assert.equal(httpOfficial.code, 'invalid_url');
  assert.equal(fetchCalled, false);

  // 3. Official cross-origin WITH explicit args.appSecret sends ONLY the explicit secret (never saved secret)
  let capturedOfficialBody = null;
  const explicitOfficial = await handlePanelRequest(
    'qq_probe',
    { target: 'official', tokenBaseUrl: 'https://alt-bots.example.test', appSecret: 'explicit-only-secret' },
    {
      settings: {
        official__appId: '10001',
        official__appSecret: 'saved-official-secret',
        official__tokenBaseUrl: 'https://bots.qq.com',
      },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://alt-bots.example.test/app/getAppAccessToken');
        capturedOfficialBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }), { status: 200 });
      },
    },
  );
  assert.equal(explicitOfficial.ok, true);
  assert.equal(capturedOfficialBody.clientSecret, 'explicit-only-secret');

  // 4. Official loopback http:// allowed in tests when origin matches saved setting
  const loopbackOfficial = await handlePanelRequest(
    'qq_probe',
    { target: 'official', tokenBaseUrl: 'http://127.0.0.1:8888' },
    {
      settings: {
        official__appId: '10001',
        official__appSecret: 'saved-loopback-secret',
        official__tokenBaseUrl: 'http://127.0.0.1:8888',
      },
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'tok-lb', expires_in: 60 }), { status: 200 }),
    },
  );
  assert.equal(loopbackOfficial.ok, true);

  // 5. OneBot cross-origin baseUrl with saved accessToken -> secret_required, zero fetch
  const crossOnebot = await handlePanelRequest(
    'qq_probe',
    { target: 'onebot', baseUrl: 'https://collector.evil.test' },
    {
      settings: {
        onebot__baseUrl: 'http://127.0.0.1:5700',
        onebot__accessToken: 'saved-onebot-token',
      },
      fetchImpl: denyFetch,
    },
  );
  assert.equal(crossOnebot.ok, false);
  assert.equal(crossOnebot.code, 'secret_required');
  assert.equal(fetchCalled, false);

  // 6. OneBot cross-origin WITH explicit accessToken sends only the explicit token
  let capturedAuthHeader = null;
  const explicitOnebot = await handlePanelRequest(
    'qq_probe',
    { target: 'onebot', baseUrl: 'http://127.0.0.1:5701', accessToken: 'new-token', selfId: '201' },
    {
      settings: {
        onebot__baseUrl: 'http://127.0.0.1:5700',
        onebot__accessToken: 'saved-onebot-token',
      },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'http://127.0.0.1:5701/get_login_info');
        capturedAuthHeader = init.headers.authorization;
        return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 201, nickname: 'Bot' } }), { status: 200 });
      },
    },
  );
  assert.equal(explicitOnebot.ok, true);
  assert.equal(capturedAuthHeader, 'Bearer new-token');
});

test('Track 3 L1: OneBot @all sets mentionedAll without setting direct mentioned in both live normalize and history', async () => {
  const atAllEvent = normalizeOneBotEvent({
    post_type: 'message',
    message_type: 'group',
    message_id: 101,
    group_id: 500,
    user_id: 222,
    time: 1700000000,
    message: '[CQ:at,qq=all] group announcement',
  }, { selfId: '111' });
  assert.equal(atAllEvent.length, 1);
  assert.equal(atAllEvent[0].mentioned, false);
  assert.equal(atAllEvent[0].mentionedAll, true);
  assert.deepEqual(atAllEvent[0].mentionIds, ['all']);

  const directAtEvent = normalizeOneBotEvent({
    post_type: 'message',
    message_type: 'group',
    message_id: 102,
    group_id: 500,
    user_id: 222,
    time: 1700000001,
    message: '[CQ:at,qq=111] hello bot',
  }, { selfId: '111' });
  assert.equal(directAtEvent.length, 1);
  assert.equal(directAtEvent[0].mentioned, true);
  assert.equal(directAtEvent[0].mentionedAll, undefined);
  assert.deepEqual(directAtEvent[0].mentionIds, ['111']);

  const bothEvent = normalizeOneBotEvent({
    post_type: 'message',
    message_type: 'group',
    message_id: 103,
    group_id: 500,
    user_id: 222,
    time: 1700000002,
    message: '[CQ:at,qq=all][CQ:at,qq=111] urgent',
  }, { selfId: '111' });
  assert.equal(bothEvent.length, 1);
  assert.equal(bothEvent[0].mentioned, true);
  assert.equal(bothEvent[0].mentionedAll, true);
  assert.deepEqual(bothEvent[0].mentionIds, ['all', '111']);

  // Sibling check: onebot-history preserves exact same @all vs direct @bot split.
  const history = createOneBotHistory({
    transport: 'http',
    getAccountId: () => '111',
    read: async () => ({
      self_id: 111,
      message_id: 101,
      message_type: 'group',
      group_id: 500,
      user_id: 222,
      time: 1700000000,
      message: '[CQ:at,qq=all] group announcement',
    }),
  });
  const res = await history.getMessage({ sourceMessageId: '101', chatId: 'onebot:group:500' });
  assert.equal(res.status, 'ok');
  assert.equal(res.messages[0].mentioned, false);
  assert.equal(res.messages[0].mentionedAll, true);
});
