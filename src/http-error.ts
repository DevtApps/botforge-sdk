/** Only expose stable error codes, never arbitrary server bodies or credentials. */
export async function forgeHttpError(response: Response, operation: string): Promise<Error> {
  let body: unknown;
  try { body = await response.json(); } catch { return new Error(`${operation}_${response.status}`); }
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const code = [record.message, record.code].find(
    (value): value is string => typeof value === 'string' && /^[A-Z][A-Z0-9_]{2,100}$/.test(value),
  );
  const details = record.details && typeof record.details === 'object' ? record.details as Record<string, unknown> : {};
  const latestVersion = details.latestVersion ?? record.latestVersion;
  const guidance: Record<string, string> = {
    TENANT_CONTEXT_REQUIRED: 'O SDK está autenticado como administrador global. Execute forge login novamente e autorize com a conta proprietária do tenant onde está o bot. Trocar a conta no painel não troca as credenciais salvas do CLI.',
    FORGE_VERSION_TOO_LOW: `Atualize version no forge.json. A versão mínima é ${Number.isInteger(latestVersion) ? latestVersion : 'a última publicada no servidor'}. Use o mesmo número para sobrescrever ou um maior para guardar uma nova versão.`,
    BOT_LIMIT_REACHED: 'Seu login continua válido. O limite impede apenas a criação de outro bot. Apague um bot no painel ou atualize uma estratégia já existente.',
    FORGE_BOT_DISABLED: 'Reative o bot no painel antes de iniciar um teste.',
    FORGE_BOT_DELETED_USE_NEW_ID: 'Este identificador pertence a um bot apagado. Crie o projeto com outro identificador.',
    FORGE_DEMO_ACCOUNT_NOT_CONNECTED: 'Conecte uma conta Demo da Deriv no painel do BotForge, no mesmo workspace usado pelo forge login. A conexão feita no Lab é separada.',
    FORGE_DEMO_ACCOUNT_RECONNECT_REQUIRED: 'Reconecte a conta Demo da Deriv no painel do BotForge, no mesmo workspace usado pelo forge login.',
    FORGE_BOT_NOT_FOUND: 'O bot não foi encontrado no workspace autenticado.',
  };
  return new Error(`${operation}_${response.status}${code ? `: ${code}${guidance[code] ? ` — ${guidance[code]}` : ''}` : ''}`);
}
