import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
const exec = promisify(execFile);
const archive = resolve('botforge-sdk.tgz');

test('installer verifies checksum, installs without sudo and creates a usable bot project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-installer-'));
  try {
    const bin = join(root, 'bin');
    await mkdir(bin);
    const checksum = join(root, 'checksum');
    await writeFile(checksum, createHash('sha256').update(await readFile(archive)).digest('hex') + '  botforge-sdk.tgz\n');
    // Only downloads are replaced; npm installs the real prebuilt archive.
    await writeFile(join(bin, 'curl'), `#!/bin/sh
set -eu
source_file="$FORGE_TEST_ARCHIVE"
output_file=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    *.sha256) source_file="$FORGE_TEST_CHECKSUM" ;;
    -o) shift; output_file="$1" ;;
  esac
  shift
done
cp "$source_file" "$output_file"
`, { mode: 0o755 });
    const prefix = join(root, 'installed');
    const env = { ...process.env, PATH: bin + ':' + process.env.PATH,
      FORGE_INSTALL_PREFIX: prefix, FORGE_VERSION: 'latest',
      FORGE_TEST_ARCHIVE: archive, FORGE_TEST_CHECKSUM: checksum,
      npm_config_cache: join(root, 'npm-cache') };
    delete env.NODE_TEST_CONTEXT;
    await exec('sh', ['-n', 'install.sh']);
    await exec('sh', ['install.sh'], { env, timeout: 60000 });
    await exec(join(prefix, 'bin/forge'), ['init', 'installed-bot'], { cwd: root, env });
    const project = JSON.parse(await readFile(join(root, 'installed-bot/package.json'), 'utf8'));
    assert.equal(project.scripts.deploy, 'forge deploy');
    await access(resolve(root, 'installed-bot', project.dependencies['@botforge/sdk'].slice(5), 'dist/src/sdk/index.js'));
    await writeFile(checksum, '0'.repeat(64) + '  botforge-sdk.tgz\n');
    const badPrefix = join(root, 'bad-checksum');
    await assert.rejects(exec('sh', ['install.sh'], { env: { ...env, FORGE_INSTALL_PREFIX: badPrefix } }), error => error.code === 1 && /checksum inválido/.test(error.stderr));
    await assert.rejects(access(badPrefix));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
