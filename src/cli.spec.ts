import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

async function run(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
  child.stderr.on('data', (data: Buffer) => { output += data.toString(); });
  await new Promise<void>((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? done() : reject(new Error(output)));
  });
}

test('init resolves the SDK from any directory and deploy works inside the generated bot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-cli-'));
  let submitted: Record<string, unknown> | undefined;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/v1/forge/bots/deploy');
    assert.equal(request.headers.authorization, 'Bearer test-only-token');
    let body = '';
    request.on('data', (data: Buffer) => { body += data.toString(); });
    request.on('end', () => {
      submitted = JSON.parse(body) as Record<string, unknown>;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ botId: 'test-bot', version: 1, sourceSha256: 'test-hash' }));
    });
  });
  try {
    await run(['init', 'meu-bot'], root);
    const directory = join(root, 'meu-bot');
    const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; scripts: Record<string, string> };
    assert.equal(await realpath(resolve(directory, pkg.dependencies['@botforge/sdk']!.slice('file:'.length))), await realpath(fileURLToPath(new URL('../../', import.meta.url))));
    assert.equal(pkg.scripts['deploy'], 'forge deploy');
    assert.equal(pkg.scripts['test'], 'forge test');
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(['deploy'], directory, { FORGE_API_URL: `http://127.0.0.1:${address.port}`, FORGE_API_KEY: 'test-only-token' });
    assert.equal(submitted?.['id'], 'meu-bot');
    assert.equal(submitted?.['version'], 1);
    const configPath = join(directory, 'forge.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    assert.equal(config['marketCategory'], 'synthetic_index');
    config['marketCategory'] = 'crypto';
    await writeFile(configPath, JSON.stringify(config));
    await assert.rejects(run(['deploy'], directory), /FORGE_CONFIG_INVALID/);
    config['marketCategory'] = 'forex';
    config['version'] = 12;
    await writeFile(configPath, JSON.stringify(config));
    await run(['deploy'], directory, { FORGE_API_URL: `http://127.0.0.1:${address.port}`, FORGE_API_KEY: 'test-only-token' });
    assert.equal(submitted?.['version'], 12);
    assert.equal((submitted?.['manifest'] as Record<string, unknown>).marketCategory, 'forex');
    config['version'] = 0;
    await writeFile(configPath, JSON.stringify(config));
    await assert.rejects(run(['deploy'], directory), /FORGE_CONFIG_INVALID/);
    assert.match(String(submitted?.['source']), /defineBot/);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
    await rm(root, { recursive: true, force: true });
  }
});


test('login uses the panel authorization URL and replaces an older account credential', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-login-'));
  const configDirectory = join(root, '.config', 'botforge');
  await mkdir(configDirectory, { recursive: true });
  const credentialFile = join(configDirectory, 'credentials.json');
  await writeFile(credentialFile, JSON.stringify({ accessToken: 'old-admin-token' }));
  let apiUrl = '';
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/platform-auth/cli-configuration') return response.end(JSON.stringify({ authorizationUrl: `${apiUrl}/panel/authorize` }));
    if (request.url === '/v1/auth/oauth2/register') return response.end(JSON.stringify({ client_id: 'test-client' }));
    if (request.url === '/v1/auth/oauth2/token') return response.end(JSON.stringify({ access_token: 'new-owner-token', refresh_token: 'new-refresh-token' }));
    if (request.url === '/v1/forge/identity') {
      assert.equal(request.headers.authorization, 'Bearer new-owner-token');
      return response.end(JSON.stringify({ email: 'owner@example.test', role: 'owner', organizationId: 'tenant-test' }));
    }
    response.statusCode = 404; response.end('{}');
  });
  try {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    apiUrl = `http://127.0.0.1:${address.port}`;
    const child = spawn(process.execPath, [cli, 'login'], { cwd: root, env: { ...process.env, FORGE_CONFIG_DIR: configDirectory, PATH: root, FORGE_API_URL: apiUrl, FORGE_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let authorization: URL | undefined;
    const callbackRequests: Promise<Response>[] = [];
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString();
      if (authorization) return;
      const line = output.split('\n').find(value => value.startsWith(`${apiUrl}/panel/authorize?`));
      if (!line) return;
      authorization = new URL(line);
      const callback = new URL(authorization.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', authorization.searchParams.get('state')!);
      callback.searchParams.set('code', 'test-code');
      callbackRequests.push(fetch(callback));
    });
    child.stderr.on('data', (data: Buffer) => { output += data.toString(); });
    await new Promise<void>((done, reject) => {
      const timeout = setTimeout(() => { child.kill(); reject(new Error('Login test timed out')); }, 10000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', code => { clearTimeout(timeout); code === 0 ? done() : reject(new Error(output)); });
    });
    await Promise.all(callbackRequests);
    assert.ok(authorization);
    const saved = JSON.parse(await readFile(credentialFile, 'utf8')) as Record<string, unknown>;
    assert.equal(saved['accessToken'], 'new-owner-token');
    assert.equal(saved['refreshToken'], 'new-refresh-token');
    assert.match(output, /Conta: owner@example.test · owner/);
    await run(['whoami'], root, { FORGE_CONFIG_DIR: configDirectory, FORGE_API_KEY: '' });
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});


test('login uses production without an API URL override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-default-origin-'));
  try {
    const preload = join(root, 'capture-fetch.mjs');
    await writeFile(preload, "globalThis.fetch = async (url) => { throw new Error('REQUEST_URL:' + String(url)); };\n");
    await assert.rejects(run(['login'], root, {
      FORGE_API_URL: undefined,
      FORGE_API_KEY: undefined,
      NODE_OPTIONS: `--import=${preload}`,
    }), /REQUEST_URL:https:\/\/forge\.appsideinc\.com\.br\/v1\/platform-auth\/cli-configuration/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('test reads the final runtime diagnostic after terminal status', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-final-logs-'));
  let logReads = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/forge/bots/deploy') return response.end(JSON.stringify({ botId: 'bot-test', version: 1 }));
    if (request.url === '/v1/forge/bots/bot-test/executions') return response.end(JSON.stringify({ executionId: 'exec-test', status: 'queued' }));
    if (request.url?.startsWith('/v1/forge/executions/exec-test/runtime-logs')) {
      logReads++;
      return response.end(JSON.stringify(logReads === 1
        ? { items: [], nextSequence: null }
        : { items: [{ sequence: '1', stream: 'stderr', message: 'create_container: RUNNER_IMAGE_NOT_FOUND' }], nextSequence: '1' }));
    }
    if (request.url === '/v1/forge/executions/exec-test') return response.end(JSON.stringify({ status: 'failed', errorCode: 'RUNTIME_FAILURE' }));
    response.statusCode = 404; response.end('{}');
  });
  try {
    await run(['init', 'test-bot'], root);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    await assert.rejects(run(['test'], join(root, 'test-bot'), {
      FORGE_API_URL: `http://127.0.0.1:${address.port}`, FORGE_API_KEY: 'test-only-token',
    }), /\[erro\] create_container: RUNNER_IMAGE_NOT_FOUND[\s\S]*Teste failed: RUNTIME_FAILURE/);
    assert.equal(logReads, 2);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});

test('version commands resolve the selected number and never publish missing versions', async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.method + ' ' + req.url);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ items: [{id:'v_new',version:3},{id:'v_old',version:1}], publishedVersionId:'v_new' }));
  });
  try {
    await new Promise<void>(done => server.listen(0,'127.0.0.1',done));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const env = {FORGE_API_URL:'http://127.0.0.1:' + address.port,FORGE_API_KEY:'test-only-token'};
    for (const args of [['bots'],['versions','fb'],['version','fb','1'],['publish','fb','1']]) await run(args,tmpdir(),env);
    await assert.rejects(run(['publish','fb','2'],tmpdir(),env),/FORGE_VERSION_NOT_FOUND/);
    assert.ok(paths.includes('GET /v1/forge/bots/fb/versions/v_old'));
    assert.deepEqual(paths.filter(path => path.startsWith('POST')),['POST /v1/forge/bots/fb/versions/v_old/publish']);
  } finally { server.closeAllConnections(); server.close(); }
});
