#!/usr/bin/env node

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { forgeHttpError } from './http-error.js';

type Deployment = { botId: string; version: number; sourceSha256: string };
type ForgeTestExecution = { executionId: string; botId: string; status: string };
type ExecutionDetail = { id: string; status: string; errorCode?: string | null; stopReason?: string | null };
type RuntimeLogPage = { items: Array<{ sequence: string; stream: 'stdout' | 'stderr'; message: string }>; nextSequence: string | null };
type Credentials = { accessToken: string; refreshToken?: string; clientId?: string; apiUrl: string };
type ForgeProject = {
  schemaVersion: 1;
  marketCategory?: string;
  version: number;
  id: string;
  name: string;
  entry: string;
  deploy: { mode: 'demo' };
};
const BOTFORGE_API_URL = 'https://forge.appsideinc.com.br';
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const [command, botName] = args;
  if (command === 'bots' || command === 'versions' || command === 'version' || command === 'publish') {
    return manageVersions(command, args.slice(1));
  }
  if (command === 'login') return login();
  if (command === 'whoami') return whoami();
  if (command === 'init') return init(botName);
  if (command !== 'deploy' && command !== 'test') throw new Error('USAGE: forge <login|init|deploy|test> <bot-name>');
  const project = await loadProject(botName);
  let credentials = await credentialsForRequest();
  if (command === 'test') return test(project, credentials);
  const source = await readFile(join(project.directory, project.config.entry), 'utf8');
  let response = await deployRequest(credentials, { id: project.config.id, version: project.config.version, name: project.config.name, source, manifest: { marketCategory: project.config.marketCategory, schemaVersion: project.config.schemaVersion, deploy: project.config.deploy } });
  if (response.status === 401 && credentials.refreshToken && credentials.clientId) {
    credentials = await refreshCredentials(credentials);
    response = await deployRequest(credentials, { id: project.config.id, version: project.config.version, name: project.config.name, source, manifest: { marketCategory: project.config.marketCategory, schemaVersion: project.config.schemaVersion, deploy: project.config.deploy } });
  }
  if (!response.ok) throw await forgeHttpError(response, 'FORGE_DEPLOY_FAILED');
  const result = await response.json() as Deployment;
  process.stdout.write(`Deploy concluído: ${result.botId} v${result.version} (${result.sourceSha256})\n`);
}
async function manageVersions(command: 'bots' | 'versions' | 'version' | 'publish', args: string[]): Promise<void> {
  const [botId, version] = args;
  const count = command === 'bots' ? 0 : command === 'versions' ? 1 : 2;
  if (args.length !== count || (botId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(botId)) ||
      (version !== undefined && !/^[1-9][0-9]*$/.test(version))) {
    throw new Error('USAGE: forge bots | versions <botId> | version <botId> <number> | publish <botId> <number>');
  }
  let credentials = await credentialsForRequest();
  async function request(path: string, method = 'GET'): Promise<unknown> {
    const result = await authenticatedRequest(credentials, active => fetch(new URL(path, active.apiUrl), {
      method, headers: { authorization: 'Bearer ' + active.accessToken }, signal: AbortSignal.timeout(15000),
    }));
    credentials = result.credentials;
    if (!result.response.ok) throw await forgeHttpError(result.response, 'FORGE_VERSION_REQUEST_FAILED');
    return result.response.json();
  }
  const print = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  if (command === 'bots') { print(await request('/v1/forge/bots')); return; }
  const path = '/v1/forge/bots/' + botId + '/versions';
  const page = await request(path) as { items: { id: string; version: number }[]; publishedVersionId: string | null };
  if (!Array.isArray(page?.items)) throw new Error('FORGE_INVALID_VERSION_PAGE');
  if (command === 'versions') {
    print(page.items.map(item => ({ ...item, published: item.id === page.publishedVersionId })));
    return;
  }
  const selected = page.items.find(item => item.version === Number(version));
  if (!selected || typeof selected.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(selected.id)) throw new Error('FORGE_VERSION_NOT_FOUND');
  const detail = path + '/' + selected.id;
  print(command === 'publish' ? await request(detail + '/publish', 'POST') : await request(detail));
}

async function test(project: { directory: string; config: ForgeProject }, credentials: Credentials): Promise<void> {
  const source = await readFile(join(project.directory, project.config.entry), 'utf8');
  process.stdout.write('Preparando a versão atual do bot para teste...\n');
  const deployed = await authenticatedRequest(credentials, (active) => deployRequest(active, {
    id: project.config.id,
    version: project.config.version,
    name: project.config.name,
    source,
    manifest: {
      marketCategory: project.config.marketCategory, schemaVersion: project.config.schemaVersion,
      deploy: project.config.deploy,
    },
  }));
  if (!deployed.response.ok) {
    throw await forgeHttpError(deployed.response, 'FORGE_TEST_DEPLOY_FAILED');
  }
  const deployment = await deployed.response.json() as Deployment;
  credentials = deployed.credentials;
  const idempotencyKey = `forge-test-${randomBytes(16).toString('hex')}`;
  const started = await authenticatedRequest(credentials, (active) =>
    retryTransientRequest(() => fetch(new URL(`/v1/forge/bots/${encodeURIComponent(deployment.botId)}/executions`, active.apiUrl), {
      method: 'POST', headers: { authorization: `Bearer ${active.accessToken}`, 'idempotency-key': idempotencyKey }, signal: AbortSignal.timeout(15_000),
    })),
  );
  if (!started.response.ok) {
    throw await forgeHttpError(started.response, 'FORGE_TEST_START_FAILED');
  }
  credentials = started.credentials;
  const execution = await started.response.json() as ForgeTestExecution;
  process.stdout.write(`Teste iniciado: ${execution.executionId}. Pressione Ctrl+C para interromper.\n`);
  let after: string | undefined;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.once('SIGINT', interrupt);
  async function readLogs(): Promise<boolean> {
    const previous = after;
    const logs = await authenticatedRequest(credentials, (active) => fetch(
      new URL(`/v1/forge/executions/${encodeURIComponent(execution.executionId)}/runtime-logs?limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`, active.apiUrl),
      { headers: { authorization: `Bearer ${active.accessToken}` }, signal: AbortSignal.timeout(15_000) },
    ));
    credentials = logs.credentials;
    if (!logs.response.ok) throw new Error(`FORGE_TEST_LOGS_FAILED_${logs.response.status}`);
    const page = await logs.response.json() as RuntimeLogPage;
    for (const item of page.items) process.stdout.write(`${item.stream === 'stderr' ? '[erro] ' : ''}${item.message}\n`);
    after = page.nextSequence ?? after;
    return page.items.length === 200 && after !== previous;
  }
  try {
    while (!interrupted) {
      await readLogs();
      const status = await authenticatedRequest(credentials, (active) => fetch(
        new URL(`/v1/forge/executions/${encodeURIComponent(execution.executionId)}`, active.apiUrl),
        { headers: { authorization: `Bearer ${active.accessToken}` }, signal: AbortSignal.timeout(15_000) },
      ));
      credentials = status.credentials;
      if (!status.response.ok) throw new Error(`FORGE_TEST_STATUS_FAILED_${status.response.status}`);
      const detail = await status.response.json() as ExecutionDetail;
      if (['completed', 'failed', 'stopped'].includes(detail.status)) {
        // A final log may be committed between the previous log and status reads.
        const maxFinalLogPages = 25;
        let more = true;
        for (let page = 0; page < maxFinalLogPages && more; page++) more = await readLogs();
        if (more) process.stdout.write('Há mais logs disponíveis no painel.\n');
        process.stdout.write(`Teste ${detail.status}${detail.errorCode ? `: ${detail.errorCode}` : ''}\n`);
        process.exitCode = detail.status === 'failed' ? 1 : 0;
        return;
      }
      await delay(700);
    }
    process.stdout.write('Interrompendo teste...\n');
    const stopped = await authenticatedRequest(credentials, (active) => fetch(
      new URL(`/v1/forge/executions/${encodeURIComponent(execution.executionId)}/stop`, active.apiUrl),
      { method: 'POST', headers: { authorization: `Bearer ${active.accessToken}` }, signal: AbortSignal.timeout(15_000) },
    ));
    if (!stopped.response.ok) throw new Error(`FORGE_TEST_STOP_FAILED_${stopped.response.status}`);
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
}
async function init(id: string | undefined): Promise<void> {
  if (!id || !/^[a-z][a-z0-9-]{1,63}$/.test(id)) {
    throw new Error('USAGE:forge init <bot-id>');
  }
  const directory = join(process.cwd(), id);
  await mkdir(directory, { recursive: false, mode: 0o755 });
  const config: ForgeProject = { schemaVersion: 1, version: 1, id, name: displayName(id), marketCategory: 'synthetic_index', entry: 'bot.ts', deploy: { mode: 'demo' } };
  await writeFile(join(directory, 'forge.json'), `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  await writeFile(join(directory, 'package.json'), `${JSON.stringify(botPackage(id, relative(directory, fileURLToPath(new URL('../../', import.meta.url)))), null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  await writeFile(join(directory, 'tsconfig.json'), `${JSON.stringify(botTsConfig(), null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  await writeFile(join(directory, config.entry), botTemplate(id), { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  process.stdout.write(`Bot criado: ${directory}\n`);
  process.stdout.write('Execute pnpm install dentro do diretório do bot para instalar o SDK local.\n');
  process.stdout.write(`Próximo passo: forge deploy ${id}\n`);
}
async function login(): Promise<void> {
  const apiUrl = apiUrlFromEnvironment();
  const configurationResponse = await fetch(new URL('/v1/platform-auth/cli-configuration', apiUrl), { signal: AbortSignal.timeout(15_000) });
  if (!configurationResponse.ok) throw new Error('FORGE_CLI_CONFIGURATION_UNAVAILABLE');
  const configuration = await configurationResponse.json() as { authorizationUrl?: unknown };
  if (typeof configuration.authorizationUrl !== 'string') throw new Error('FORGE_CLI_CONFIGURATION_INVALID');
  const authorize = new URL(configuration.authorizationUrl);
  if (!['http:', 'https:'].includes(authorize.protocol) || authorize.username || authorize.password) throw new Error('FORGE_CLI_CONFIGURATION_INVALID');
  const callback = await loopbackCallback();
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const registration = await fetch(new URL('/v1/auth/oauth2/register', apiUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'BotForge CLI', redirect_uris: [callback.url], application_type: 'native', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }), signal: AbortSignal.timeout(15_000) });
  if (!registration.ok) throw new Error(`FORGE_OAUTH_REGISTRATION_FAILED_${registration.status}`);
  const client = await registration.json() as { client_id?: string };
  if (!client.client_id) throw new Error('FORGE_OAUTH_CLIENT_ID_MISSING');
  authorize.searchParams.set('response_type', 'code'); authorize.searchParams.set('client_id', client.client_id); authorize.searchParams.set('redirect_uri', callback.url); authorize.searchParams.set('scope', 'openid offline_access forge:deploy'); authorize.searchParams.set('resource', apiUrl); authorize.searchParams.set('state', state); authorize.searchParams.set('code_challenge_method', 'S256'); authorize.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  process.stdout.write(`Abra no navegador para entrar no BotForge:\n${authorize}\n`);
  openBrowser(authorize.toString());
  const result = await callback.wait();
  if (result.state !== state || !result.code) throw new Error('FORGE_OAUTH_STATE_INVALID');
  const tokenResponse = await fetch(new URL('/v1/auth/oauth2/token', apiUrl), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: result.code, redirect_uri: callback.url, client_id: client.client_id, code_verifier: verifier }), signal: AbortSignal.timeout(15_000) });
  if (!tokenResponse.ok) throw new Error(`FORGE_OAUTH_TOKEN_FAILED_${tokenResponse.status}`);
  const tokens = await tokenResponse.json() as { access_token?: string; refresh_token?: string };
  if (!tokens.access_token) throw new Error('FORGE_OAUTH_ACCESS_TOKEN_MISSING');
  await saveCredentials({ accessToken: tokens.access_token, ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}), clientId: client.client_id, apiUrl });
  process.stdout.write('Login concluído. Credenciais salvas neste computador.\n');
  if (process.env.FORGE_API_KEY) process.stderr.write('Atenção: FORGE_API_KEY está definida e tem prioridade sobre o login salvo. Remova essa variável para usar esta conta.\n');
  await printIdentity({ accessToken: tokens.access_token, clientId: client.client_id, apiUrl });
  process.stdout.write('Você já pode usar: forge deploy <bot-name>\n');
}
async function whoami(): Promise<void> {
  process.stdout.write(`Origem da credencial: ${process.env.FORGE_API_KEY ? 'FORGE_API_KEY' : credentialPath()}\n`);
  await printIdentity(await credentialsForRequest());
}
async function printIdentity(credentials: Credentials): Promise<void> {
  const result = await authenticatedRequest(credentials, active => fetch(new URL('/v1/forge/identity', active.apiUrl), {
    headers: { authorization: `Bearer ${active.accessToken}` }, signal: AbortSignal.timeout(15_000),
  }));
  if (!result.response.ok) throw await forgeHttpError(result.response, 'FORGE_IDENTITY_FAILED');
  const identity = await result.response.json() as { email?: unknown; role?: unknown; organizationId?: unknown };
  if (typeof identity.email !== 'string' || typeof identity.organizationId !== 'string' || !['admin', 'owner', 'member'].includes(String(identity.role))) throw new Error('FORGE_IDENTITY_INVALID');
  process.stdout.write(`Conta: ${identity.email} · ${identity.role} · workspace ${identity.organizationId}\n`);
  if (identity.role === 'admin') process.stderr.write('Esta conta é administradora global. Para deploy/test, autorize com a conta do tenant.\n');
}
async function credentialsForRequest(): Promise<Credentials> { if (process.env.FORGE_API_KEY) return { accessToken: process.env.FORGE_API_KEY, apiUrl: apiUrlFromEnvironment() }; return readCredentials(); }
function apiUrlFromEnvironment(): string { return process.env.FORGE_API_URL ?? BOTFORGE_API_URL; }
function credentialDirectory(): string { return process.env.FORGE_CONFIG_DIR ?? join(homedir(), '.config', 'botforge'); }
function credentialPath(): string { return join(credentialDirectory(), 'credentials.json'); }
async function saveCredentials(value: Credentials): Promise<void> { const path = credentialPath(); await mkdir(credentialDirectory(), { recursive: true, mode: 0o700 }); await writeFile(path, JSON.stringify(value), { mode: 0o600 }); await chmod(path, 0o600); }
async function readCredentials(): Promise<Credentials> { try { return JSON.parse(await readFile(credentialPath(), 'utf8')) as Credentials; } catch { throw new Error('FORGE_LOGIN_REQUIRED'); } }
async function deployRequest(credentials: Credentials, input: { id: string; version: number; name: string; source: string; manifest: Record<string, unknown> }): Promise<Response> {
  return fetch(new URL('/v1/forge/bots/deploy', credentials.apiUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, manifest: { cli: '@botforge/sdk', ...input.manifest } }),
    signal: AbortSignal.timeout(15_000),
  });
}
async function authenticatedRequest(
  credentials: Credentials,
  request: (credentials: Credentials) => Promise<Response>,
): Promise<{ credentials: Credentials; response: Response }> {
  let response = await request(credentials);
  if (response.status !== 401 || !credentials.refreshToken || !credentials.clientId) return { credentials, response };
  credentials = await refreshCredentials(credentials);
  response = await request(credentials);
  return { credentials, response };
}
async function retryTransientRequest(request: () => Promise<Response>): Promise<Response> {
  let lastCause: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await request();
      if (![502, 503, 504].includes(response.status) || attempt === 2) return response;
      await delay(300 * (attempt + 1));
    } catch (cause) {
      lastCause = cause;
      if (attempt === 2) throw cause;
      await delay(300 * (attempt + 1));
    }
  }
  throw lastCause instanceof Error ? lastCause : new Error('FORGE_TRANSIENT_REQUEST_FAILED');
}
async function refreshCredentials(credentials: Credentials): Promise<Credentials> {
  const response = await fetch(new URL('/v1/auth/oauth2/token', credentials.apiUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken!, client_id: credentials.clientId! }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`FORGE_TOKEN_REFRESH_FAILED_${response.status}`);
  const tokens = await response.json() as { access_token?: string; refresh_token?: string };
  if (!tokens.access_token) throw new Error('FORGE_OAUTH_ACCESS_TOKEN_MISSING');
  const refreshed: Credentials = { ...credentials, accessToken: tokens.access_token, ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}) };
  await saveCredentials(refreshed);
  return refreshed;
}
async function loopbackCallback(): Promise<{ url: string; wait: () => Promise<{ code: string | undefined; state: string | undefined }> }> {
  let resolve!: (value: { code: string | undefined; state: string | undefined }) => void;
  const result = new Promise<{ code: string | undefined; state: string | undefined }>((done) => { resolve = done; });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    response.end(loginCompletePage());
    response.once('finish', () => {
      resolve({ code: url.searchParams.get('code') ?? undefined, state: url.searchParams.get('state') ?? undefined });
      // Browsers keep loopback connections alive by default. Stop accepting
      // requests and close that idle socket so `forge login` returns promptly.
      server.close(() => undefined);
      server.closeAllConnections();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('FORGE_LOOPBACK_BIND_FAILED');
  return { url: `http://127.0.0.1:${address.port}/callback`, wait: () => result };
}

function loginCompletePage(): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Autorização recebida · Botforge</title><style>body{margin:0;background:#f6f7f8;color:#17212b;font:14px/1.6 Arial,Helvetica,sans-serif}header{padding:20px 32px;background:white;border-bottom:1px solid #e1e5e9;font-size:24px;font-weight:700;letter-spacing:-1px}header span{color:#18794e}main{box-sizing:border-box;max-width:480px;margin:12vh auto;padding:32px;background:white;border:1px solid #e1e5e9;border-radius:14px}.mark{width:48px;height:48px;display:grid;place-items:center;border-radius:50%;background:#edf7f2;color:#18794e;font-size:26px}h1{font-size:26px;line-height:1.2;letter-spacing:-.7px;margin:24px 0 12px}p{color:#606d79}.notice{margin-top:24px;padding:16px;border-radius:8px;background:#edf7f2;color:#17212b}code{font-family:ui-monospace,monospace;color:#18794e}@media(max-width:540px){main{margin:40px 16px;padding:24px}}</style></head><body><header>botforge<span>.</span></header><main><div class="mark" aria-hidden="true">✓</div><h1>Autorização recebida</h1><p>Volte ao terminal para confirmar a mensagem <strong>Login concluído</strong>. O CLI está finalizando a troca de credenciais.</p><div class="notice">O login não depende do limite de bots. A cota do plano é verificada apenas ao criar um novo bot.</div><p>Depois, execute <code>forge deploy &lt;bot&gt;</code>.</p><p>Você pode fechar esta aba.</p></main></body></html>`;
}
function openBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  const browser = spawn(command, args, { detached: true, stdio: 'ignore' });
  browser.once('error', () => undefined);
  browser.unref();
}
function botTemplate(id: string): string {
  return `import { Forge, defineBot, type Purchase, type Sale, type Tick } from '@botforge/sdk';

export const parameters = {
  symbol: 'R_10',
  stake: 0.35,
  duration: 1,
} as const;

export default defineBot({
  id: '${id}',
  symbol: parameters.symbol,
  onStart() {
    Forge.debug('bot.started', parameters);
  },
  handle() {
    const tick = Forge.currentTick();
    if (tick) Forge.telemetry('market.tick', { digit: tick.digit, quote: tick.quote });
    return true;
  },
  onTick(tick: Tick) {
    Forge.debug('tick.received', { digit: tick.digit, epoch: tick.epoch });
  },
  onPurchased(purchase: Purchase) {
    Forge.telemetry('trade.purchased', { contractId: purchase.contractId, stake: purchase.stake });
  },
  onSell(sale: Sale) {
    Forge.telemetry('trade.sold', { contractId: sale.contractId, profit: sale.profit });
  },
});
`;
}
async function loadProject(botName: string | undefined): Promise<{ directory: string; config: ForgeProject }> {
  if (botName !== undefined && !/^[a-z][a-z0-9-]{1,63}$/.test(botName)) throw new Error('FORGE_BOT_NAME_INVALID');
  const directory = botName ? join(process.cwd(), botName) : process.cwd();
  let raw: string;
  try { raw = await readFile(join(directory, 'forge.json'), 'utf8'); } catch { throw new Error(`FORGE_CONFIG_NOT_FOUND:${join(directory, 'forge.json')}`); }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('FORGE_CONFIG_INVALID_JSON'); }
  if (!isForgeProject(value) || (botName !== undefined && value.id !== botName) || value.entry.includes('..') || value.entry.startsWith('/')) throw new Error('FORGE_CONFIG_INVALID');
  return { directory, config: value };
}
function isForgeProject(value: unknown): value is ForgeProject {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<ForgeProject>;
  return (config.marketCategory === undefined || (typeof config.marketCategory === 'string' && ['synthetic_index', 'indices', 'cryptocurrency', 'forex', 'commodities'].includes(config.marketCategory))) && config.schemaVersion === 1 && Number.isInteger(config.version) && Number(config.version) >= 1 && Number(config.version) <= 2147483647 && typeof config.id === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(config.id) && typeof config.name === 'string' && config.name.trim().length > 0 && config.name.length <= 160 && typeof config.entry === 'string' && config.entry.endsWith('.ts') && config.deploy?.mode === 'demo';
}
function botPackage(id: string, sdkPath: string): Record<string, unknown> {
  return {
    name: `@botforge/${id}`,
    private: true,
    version: '0.1.0',
    type: 'module',
    packageManager: 'pnpm@10.34.5',
    scripts: {
      deploy: 'forge deploy',
      test: 'forge test',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      '@botforge/sdk': `file:${sdkPath}`,
    },
    devDependencies: {
      '@types/node': '^20.19.0',
      typescript: '^5.9.3',
    },
  };
}
function botTsConfig(): Record<string, unknown> {
  return {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      noEmit: true,
      types: ['node'],

    },
    include: ['bot.ts'],
  };
}
function displayName(id: string): string { return id.split('-').map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(' '); }
function delay(milliseconds: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
void main().catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
