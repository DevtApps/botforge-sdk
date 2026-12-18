import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeHttpError } from './http-error.js';

test('explains missing demo account from the API exception envelope', async () => {
  const error = await forgeHttpError(Response.json({ code: 'HTTP_404', message: 'FORGE_DEMO_ACCOUNT_NOT_CONNECTED' }, { status: 404 }), 'FORGE_TEST_START_FAILED');
  assert.match(error.message, /FORGE_DEMO_ACCOUNT_NOT_CONNECTED/);
  assert.match(error.message, /mesmo workspace/);
});

test('does not mislabel unrelated conflicts as expired demo credentials', async () => {
  const error = await forgeHttpError(Response.json({ code: 'EXECUTION_CONFLICT' }, { status: 409 }), 'FORGE_TEST_START_FAILED');
  assert.match(error.message, /EXECUTION_CONFLICT/);
  assert.doesNotMatch(error.message, /Reconecte/);
});

test('does not expose arbitrary response content', async () => {
  for (const response of [new Response('<html>private data</html>', { status: 502 }), Response.json({ message: 'Bearer secret-value' }, { status: 400 })]) {
    const error = await forgeHttpError(response, 'FORGE_TEST_START_FAILED');
    assert.match(error.message, /^FORGE_TEST_START_FAILED_\d+$/);
  }
});

test('distinguishes bot quota from authentication failure', async () => {
  const error = await forgeHttpError(new Response(JSON.stringify({ code: 'BOT_LIMIT_REACHED' }), { status: 403 }), 'FORGE_DEPLOY_FAILED');
  assert.match(error.message, /Seu login continua válido/);
  assert.match(error.message, /Apague um bot no painel/);
});

test('explains the minimum explicit version from the normalized API envelope', async () => {
  const error = await forgeHttpError(new Response(JSON.stringify({ code: 'FORGE_VERSION_TOO_LOW', details: { latestVersion: 88 } }), { status: 409 }), 'FORGE_DEPLOY_FAILED');
  assert.match(error.message, /versão mínima é 88/);
});

test('explains admin credentials without treating tenant context as a quota failure', async () => {
  const error = await forgeHttpError(Response.json({ code: 'TENANT_CONTEXT_REQUIRED' }, { status: 403 }), 'FORGE_TEST_DEPLOY_FAILED');
  assert.match(error.message, /administrador global/);
  assert.match(error.message, /forge login/);
  assert.match(error.message, /conta proprietária/);
  assert.doesNotMatch(error.message, /Apague um bot/);
});
