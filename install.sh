#!/bin/sh
# Install the prebuilt Forge CLI for the current user (Linux/macOS).
set -eu

fail() { printf 'Forge: %s\n' "$*" >&2; exit 1; }
for tool in curl node npm; do
  command -v "$tool" >/dev/null 2>&1 || fail "Instale $tool antes de continuar."
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 9) ? 0 : 1)' || fail 'Node.js 20.9 ou superior é necessário.'
case "$(uname -s)" in Linux|Darwin) ;; *) fail 'Use a instalação manual no Windows.' ;; esac

forge_prefix=${FORGE_INSTALL_PREFIX:-"$HOME/.local"}
case "$forge_prefix" in /*) ;; *) fail 'FORGE_INSTALL_PREFIX deve ser um caminho absoluto.' ;; esac
forge_version=${FORGE_VERSION:-latest}
case "$forge_version" in
  latest) forge_release='https://github.com/DevtApps/botforge-sdk/releases/latest/download' ;;
  v[0-9]*)
    case "$forge_version" in *[!a-zA-Z0-9._-]*) fail 'FORGE_VERSION inválida.' ;; esac
    forge_release="https://github.com/DevtApps/botforge-sdk/releases/download/$forge_version" ;;
  *) fail 'FORGE_VERSION deve ser latest ou uma tag como v0.1.0.' ;;
esac
forge_tmp=$(mktemp -d)
trap 'rm -rf "$forge_tmp"' EXIT
trap 'exit 1' HUP INT TERM
printf 'Baixando Forge CLI (%s)…\n' "$forge_version"
curl --proto '=https' --tlsv1.2 -fLsS --connect-timeout 15 --max-time 180 --retry 2 "$forge_release/botforge-sdk.tgz" -o "$forge_tmp/botforge-sdk.tgz"
curl --proto '=https' --tlsv1.2 -fLsS --connect-timeout 15 --max-time 60 --retry 2 "$forge_release/botforge-sdk.tgz.sha256" -o "$forge_tmp/botforge-sdk.tgz.sha256"
node --input-type=module - "$forge_tmp" <<'NODE' || fail 'checksum inválido; instalação cancelada.'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const directory = process.argv[2];
const expected = readFileSync(join(directory, 'botforge-sdk.tgz.sha256'), 'utf8').trim().split(/\s+/)[0];
const actual = createHash('sha256').update(readFileSync(join(directory, 'botforge-sdk.tgz'))).digest('hex');
if (!/^[a-f0-9]{64}$/.test(expected ?? '') || expected !== actual) {
  console.error('Forge: checksum inválido; instalação cancelada.');
  process.exit(1);
}
NODE
npm install --global --prefix "$forge_prefix" --ignore-scripts --no-audit --no-fund "$forge_tmp/botforge-sdk.tgz"
printf '\nForge instalado em %s/bin/forge\n' "$forge_prefix"
case ":$PATH:" in
  *":$forge_prefix/bin:"*) printf 'Próximo passo: forge login\n' ;;
  *) printf 'Adicione %s/bin ao PATH do seu shell.\n' "$forge_prefix"
     printf 'Para entrar agora: "%s/bin/forge" login\n' "$forge_prefix" ;;
esac
