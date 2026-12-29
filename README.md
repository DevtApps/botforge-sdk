# Botforge SDK

SDK TypeScript e CLI `forge` para criar, enviar e testar bots no Botforge.

- [Instalação](#instalação)
- [Autenticação](#autenticação)
- [Primeiro bot](#primeiro-bot)
- [Exemplos](#exemplos)
- [API do SDK](#api-do-sdk)
- [Configuração e versões](#configuração-e-versões)
- [Comandos](#comandos)
- [Problemas comuns](#problemas-comuns)
- [Desenvolvimento](#desenvolvimento)

## Instalação

### Forge CLI com curl (Linux/macOS)

Requisitos: **Node.js 20.9 ou superior**, npm (distribuído com Node.js) e curl.

```bash
curl -fsSL https://github.com/DevtApps/botforge-sdk/releases/latest/download/install.sh -o /tmp/install-forge.sh && sh /tmp/install-forge.sh
forge login
```

O instalador baixa o CLI já compilado da última release, verifica o checksum e instala em `~/.local`, sem `sudo`, Git ou pnpm. Se `~/.local/bin` ainda não estiver no `PATH`, adicione no arquivo de configuração do seu shell:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Você pode inspecionar o script baixado antes de executá-lo. Para atualizar, execute novamente o instalador. Para fixar uma versão:

```bash
FORGE_VERSION=v0.1.0 sh /tmp/install-forge.sh
```

`FORGE_INSTALL_PREFIX` permite escolher outro diretório absoluto. Não use uma pasta temporária: projetos gerados pelo CLI referenciam a instalação local do SDK.

### Instalação pelo código (incluindo Windows)

Requisitos adicionais: Git e pnpm 10.34.5.

```bash
git clone https://github.com/DevtApps/botforge-sdk.git
cd botforge-sdk
pnpm install --frozen-lockfile
pnpm run build
pnpm link --global
```

Se o pnpm informar que não há diretório global de executáveis, execute `pnpm setup`, reabra o terminal e repita o link. O pacote ainda não está publicado no npm.

## Autenticação

O CLI já utiliza **https://forge.appsideinc.com.br**. Não é necessário configurar URL:

```bash
forge login
forge whoami
```

`forge login` abre a autorização no navegador. Entre na conta do workspace desejado e autorize. Se o navegador não abrir, use a URL exibida no terminal. Confirme a identidade com `forge whoami` antes do deploy.

| Variável opcional | Uso |
| --- | --- |
| `FORGE_API_URL` | Substitui o domínio de produção para desenvolvimento ou outro ambiente. Informe a origem com protocolo, sem `/v1`; o CLI acrescenta o prefixo. |
| `FORGE_API_KEY` | Alternativa ao OAuth: chave com permissão `forge:deploy`. Quando definida, tem prioridade sobre o login salvo. |
| `FORGE_CONFIG_DIR` | Diretório para as credenciais do CLI. Padrão: `~/.config/botforge`. |

O CLI não carrega arquivos `.env` automaticamente. Não envie credenciais ao Git nem inclua tokens no bot. Para voltar ao OAuth, remova `FORGE_API_KEY` do ambiente. Se você já tinha login em um ambiente local, remova `FORGE_API_URL` e execute `forge login` novamente para entrar na produção; a sessão antiga preserva sua origem até o novo login.

## Primeiro bot

Crie o projeto em um diretório de sua escolha:

```bash
forge init observar-ticks
cd observar-ticks
npm install --ignore-scripts
```

Arquivos gerados:

| Arquivo | Conteúdo |
| --- | --- |
| `bot.ts` | Código do bot e parâmetros editáveis. |
| `forge.json` | Identidade, versão e arquivo de entrada. |
| `package.json` | Dependência do SDK e comandos do projeto. |
| `tsconfig.json` | Configuração de TypeScript. |

Substitua `bot.ts` pelo exemplo **Observar ticks** abaixo e valide:

```bash
npm run typecheck
npm run deploy
```

Para executar em demo:

1. Configure seu aplicativo Deriv nas configurações do workspace.
2. Conecte **uma única conta demo** ao workspace pelo painel para a seleção automática do CLI.
3. Execute:

```bash
npm test
```

**Dentro do projeto do bot**, `npm test` faz deploy e inicia uma sessão demo no servidor; não é um teste unitário local. Os logs aparecem no terminal. `Ctrl+C` solicita a parada. Acompanhe o resultado também no playground do painel.

O template gerado pelo CLI observa ticks continuamente. O exemplo abaixo encerra após dez ticks. Não é necessário fornecer PAT ou token de negociação ao CLI: a conta usada no teste vem da conexão feita no painel.

## Exemplos

### Observar ticks

Não envia compras. Conta dez ticks, registra os valores e encerra. Código completo em [examples/observar-ticks.ts](examples/observar-ticks.ts).

```ts
import { defineBot, Forge } from '@botforge/sdk';

export const parameters = { symbol: 'R_10', maxTicks: 10 } as const;
let ticks = 0;

export default defineBot({
  id: 'observar-ticks',
  symbol: parameters.symbol,
  onStart() {
    ticks = 0;
    Forge.record('inicio', { symbol: parameters.symbol });
  },
  handle() { return ticks < parameters.maxTicks; },
  onTick(tick) {
    ticks += 1;
    Forge.telemetry('tick', { numero: ticks, cotacao: tick.quote, digito: tick.digit });
  },
  onPurchased() {},
  onSell() {},
});
```

### Fazer uma compra em demo

Crie um projeto com `forge init compra-demo` e substitua seu `bot.ts` por [examples/compra-demo.ts](examples/compra-demo.ts). Este exemplo solicita **uma compra DIGITODD**, registra a confirmação e encerra após receber o resultado. Use `forge test` em conta demo. Disponibilidade do contrato e stake mínimo dependem da conta e do mercado.

```ts
import { defineBot, Forge } from '@botforge/sdk';

export const parameters = { symbol: 'R_10', stake: 0.35 } as const;
let requested = false;
let finished = false;

export default defineBot({
  id: 'compra-demo',
  symbol: parameters.symbol,
  onStart() {
    requested = false;
    finished = false;
  },
  handle() { return !finished; },
  onTick() {
    if (requested) return;
    requested = true;
    Forge.buy({
      symbol: parameters.symbol,
      contractType: 'DIGITODD',
      stake: parameters.stake,
      duration: 1,
      durationUnit: 't',
    });
  },
  onPurchased(purchase) {
    Forge.record('compra.confirmada', { contractId: purchase.contractId });
  },
  onSell(sale) {
    finished = true;
    Forge.record('contrato.resultado', {
      contractId: sale.contractId,
      profit: sale.profit,
      status: sale.status,
    });
  },
});
```

O sinalizador `requested` é definido antes de enfileirar a compra para impedir solicitações repetidas entre ticks enquanto a confirmação não chega. `Forge.buy()` não retorna uma compra: a confirmação chega em `onPurchased`. Se houver erro ou ausência de resultado, consulte os logs e solicite a parada; o exemplo não tenta reenviar ordens.

## API do SDK

Importe com `import { defineBot, Forge } from '@botforge/sdk'`.

### Hooks do bot

Todos os hooks são **síncronos**: não use `async`/`await`. Exporte `parameters`, mesmo que seja um objeto vazio, e um `export default defineBot(...)`. As chamadas de `Forge` dependem de uma execução ativa: use-as nos hooks, não no topo do arquivo nem executando `bot.ts` diretamente com Node.js.

| Hook | Finalidade |
| --- | --- |
| `onStart()` | Inicializar/resetar o estado da sessão. |
| `handle()` | Retornar `true` para continuar ou `false` para encerrar; não corresponde necessariamente a um tick. |
| `onTick(tick)` | Receber cotação, época, precisão e último dígito de um tick. |
| `onPurchased(purchase)` | Receber a confirmação da compra e o `contractId`. |
| `onSell(sale)` | Receber resultado, status e lucro/prejuízo do contrato. |
| `onContractUpdate(update)` | Opcional: receber `contractId` e `proposalOpenContract`. |

### Operações e leitura de estado

| Método | Retorno / uso |
| --- | --- |
| `Forge.currentTick()` | Tick atual ou `null`. |
| `Forge.ticks()` | Histórico de ticks disponível na execução. |
| `Forge.purchases()` | Compras confirmadas disponíveis. |
| `Forge.sells()` | Resultados de contratos disponíveis. |
| `Forge.contracts()` | Estado dos contratos, com `isOpen`, `status` e `profit`. |
| `Forge.quote(request)` | Cotação recente ou `null` enquanto aguarda atualização; inclui `askPrice`, `payout` e `breakEvenProbability`. |
| `Forge.buy(request)` | Enfileirar compra; retorno `void`. |
| `Forge.sell(contractId)` | Solicitar venda antecipada; depende de o contrato permitir venda. |
| `Forge.debug(name, data)` | Registrar diagnóstico estruturado. |
| `Forge.telemetry(name, data)` | Registrar telemetria. |
| `Forge.record(name, data)` | Registrar evento estruturado da execução. |

`buy` e `quote` recebem `symbol`, `contractType` e `stake`, além dos parâmetros do contrato. Para duração em ticks use `duration` e `durationUnit: 't'`. Outros contratos podem exigir `barrier`, `barrier2`, `dateExpiry`, `multiplier` ou outros campos. Consulte os tipos [TradeRequest e ContractType](src/sdk/index.ts); aceitar um identificador no SDK não garante disponibilidade no mercado selecionado.

## Configuração e versões

Exemplo de `forge.json` correspondente ao primeiro bot:

```json
{
  "schemaVersion": 1,
  "version": 1,
  "id": "observar-ticks",
  "name": "Observar ticks",
  "entry": "bot.ts",
  "deploy": { "mode": "demo" }
}
```

- `id`: entre 2 e 64 caracteres; começa com letra minúscula, seguido de letras minúsculas, números ou hífens. Mantenha o mesmo ID em `defineBot`.
- `name`: nome de exibição, até 160 caracteres.
- `entry`: arquivo TypeScript do bot dentro do projeto.
- `version`: inteiro positivo, definido por você. Maior que a última cria uma versão; igual à última sobrescreve; menor é rejeitado.
- `deploy.mode`: `demo` para o fluxo de teste do CLI.

A plataforma mantém até cinco versões, incluindo a publicada. Deploy e teste não publicam automaticamente. Escolha a versão publicada na tela **Bots**. Sobrescrever a versão publicada altera o código utilizado nas próximas execuções dessa versão.

## Comandos

| Comando | Ação |
| --- | --- |
| `forge login` | Autorizar pelo navegador e salvar a sessão. |
| `forge whoami` | Conferir a identidade autorizada. |
| `forge init <id>` | Criar uma nova pasta de bot. |
| `forge deploy` | Enviar o projeto da pasta atual. |
| `forge deploy <id>` | Enviar o projeto da subpasta indicada. |
| `forge test` | Enviar o projeto atual, iniciar demo e acompanhar logs. |
| `forge test <id>` | Fazer o mesmo para uma subpasta. |

## Problemas comuns

| Situação | O que conferir |
| --- | --- |
| `forge` não encontrado | Diretório global do pnpm no `PATH`; reabra o terminal após `pnpm setup` e repita o link. |
| Falha ao acessar a API | `FORGE_API_URL`, protocolo e disponibilidade do ambiente. |
| Workspace/conta incorretos | `forge whoami`, eventual `FORGE_API_KEY` no ambiente e novo `forge login`. |
| `TENANT_CONTEXT_REQUIRED` | Autentique com usuário vinculado ao workspace, não apenas com contexto administrativo. |
| Teste sem conta demo | Conecte uma única conta demo pelo painel e confira se a autorização continua válida. |
| Versão rejeitada | Use a última versão para sobrescrever ou um inteiro maior para criar outra. |
| `BOT_CONTEXT_UNAVAILABLE` | Execute pelo Botforge e use `Forge` dentro dos hooks. |
| SDK não encontrado após mover pastas | Corrija a dependência `file:` no `package.json` do bot e execute `pnpm install` novamente. |

## Desenvolvimento

No checkout **deste SDK**:

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm test:installer
pnpm pack
```

Aqui `pnpm test` executa testes automatizados do CLI com servidores HTTP locais; não negocia na Deriv. O workflow de CI valida build, testes e empacotamento. Os exemplos também são verificados pelo TypeScript no build.

Este repositório contém o SDK de autoria e o CLI. O runner da plataforma e os serviços internos não fazem parte do pacote. Publicar este repositório no GitHub não publica automaticamente o pacote no npm.

## Categoria de mercado

No `forge.json`, defina `"marketCategory": "synthetic_index"` ao lado de `version`. Use o campo `market` de `active_symbols` da Deriv. Valores aceitos são `synthetic_index`, `indices`, `cryptocurrency`, `forex` e `commodities`. A categoria é opcional e declarada por versão. O catálogo público retorna `marketCategory` da versão publicada ou `null` quando ausente. Alterar a categoria não muda o símbolo negociado.

## Versões pelo CLI

Execute `forge login` e `forge bots`. Use o campo `id` do bot devolvido pelo servidor. Os comandos funcionam fora da pasta do projeto e usam a permissão `forge:deploy`.

```bash
forge versions "$BOT_ID"
forge version "$BOT_ID" 2
forge publish "$BOT_ID" 2
```

Defina `BOT_ID` com o ID retornado. A listagem indica a versão publicada. O detalhe mostra categoria, parâmetros, data e hash. O último comando publica a versão 2 já salva para as próximas execuções, sem enviar arquivos locais. Para voltar a uma versão anterior, publique o número desejado entre as versões retidas.
