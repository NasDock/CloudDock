import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const useAuthSource = readFileSync(
  new URL('../src/hooks/useAuth.ts', import.meta.url),
  'utf8'
);

function loadSetupNasClient({ clientApi, nasClientApi }) {
  const functionBody = useAuthSource.match(
    /const setupNasClient = async \(\) => \{([\s\S]*?)\n  \};/
  );

  assert.ok(functionBody, 'useAuth must define setupNasClient');

  return new Function(
    'clientApi',
    'nasClientApi',
    'serverWsUrl',
    `return async () => {${functionBody[1]}}`
  )(clientApi, nasClientApi, 'ws://server.example/ws/device');
}

test('NAS auto setup keeps the local identity and only updates serverUrl', async () => {
  let defaultClientRequests = 0;
  const configureCalls = [];
  let connectCalls = 0;

  const setupNasClient = loadSetupNasClient({
    clientApi: {
      getDefault: async () => {
        defaultClientRequests += 1;
        return {
          clientKey: 'ck_shared_account_identity',
          name: 'First NAS',
        };
      },
    },
    nasClientApi: {
      configure: async (input) => {
        configureCalls.push(input);
        return { success: true };
      },
      connect: async () => {
        connectCalls += 1;
        return { success: true };
      },
    },
  });

  await setupNasClient();

  assert.equal(defaultClientRequests, 0);
  assert.deepEqual(configureCalls, [
    { serverUrl: 'ws://server.example/ws/device' },
  ]);
  assert.equal(connectCalls, 1);
});

test('NAS auto setup remains non-blocking when the local edge is offline', async () => {
  const setupNasClient = loadSetupNasClient({
    clientApi: {},
    nasClientApi: {
      configure: async () => {
        throw new Error('local edge offline');
      },
      connect: async () => {
        throw new Error('connect must not run after configure fails');
      },
    },
  });

  await assert.doesNotReject(setupNasClient);
});
