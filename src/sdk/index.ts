import { AsyncLocalStorage } from 'node:async_hooks';

export type Tick = Readonly<{
  symbol: string;
  quote: number;
  epoch: number;
  /** Decimal precision supplied by Deriv for this exact quote. */
  pipSize: number;
  /** Last digit of quote.toFixed(pipSize), including trailing zeroes. */
  digit: number;
}>;
/** Contract identifiers accepted by the Deriv proposal API. Availability varies by symbol and account. */
export const CONTRACT_TYPES = [
  'HIGHER', 'LOWER', 'MULTUP', 'MULTDOWN', 'UPORDOWN', 'EXPIRYRANGE',
  'ONETOUCH', 'CALLE', 'ASIAND', 'EXPIRYRANGEE', 'DIGITDIFF', 'DIGITMATCH',
  'DIGITOVER', 'PUTE', 'DIGITUNDER', 'NOTOUCH', 'CALL', 'RANGE', 'DIGITODD',
  'PUT', 'ASIANU', 'EXPIRYMISSE', 'EXPIRYMISS', 'DIGITEVEN', 'TICKHIGH',
  'TICKLOW', 'RESETCALL', 'RESETPUT', 'RUNHIGH', 'RUNLOW', 'ACCU',
  'VANILLALONGCALL', 'VANILLALONGPUT', 'TURBOSLONG', 'TURBOSSHORT',
] as const;
export type ContractType = typeof CONTRACT_TYPES[number];
export type TradeRequest = Readonly<{
  symbol: string;
  contractType: ContractType;
  stake: number;
  basis?: 'stake' | 'payout';
  duration?: number;
  durationUnit?: 's' | 'm' | 'h' | 'd' | 't';
  dateExpiry?: number;
  /** Legacy digit prediction; prefer barrier for new bots. */
  prediction?: number;
  barrier?: string;
  barrier2?: string;
  multiplier?: number;
  growthRate?: number;
  cancellation?: string;
  selectedTick?: number;
  payoutPerPoint?: number;
  limitOrder?: Readonly<{ take_profit?: number; stop_loss?: number }>;
}>;
export type Purchase = Readonly<TradeRequest & { contractId: string; buyResponse?: Readonly<Record<string, unknown>> }>;
export type Sale = Readonly<{ contractId: string; profit: number; status: string; resultSource?: 'expiry' | 'settlement' }>;
export type ContractUpdate = Readonly<{ contractId: string; proposalOpenContract: Readonly<Record<string, unknown>> }>;
export type Contract = Readonly<{ contractId: string; status: string; profit: number | null; isOpen: boolean }>;
export type BuyCommand = TradeRequest;
export type QuoteRequest = BuyCommand;
export type Quote = Readonly<QuoteRequest & {
  askPrice: number;
  payout: number;
  breakEvenProbability: number;
  tickEpoch: number | null;
  receivedAt: number;
}>;

export type Bot = Readonly<{
  id: string;
  symbol: string;
  onStart: () => void;
  handle: () => boolean;
  onTick: (tick: Tick) => void;
  onPurchased: (purchase: Purchase) => void;
  onSell: (sale: Sale) => void;
  onContractUpdate?: (update: ContractUpdate) => void;
}>;

export type LayaRequest = Readonly<{
  tickEpoch: number;
  model: 'english' | 'multilingual' | 'typed-decisions';
  state: Readonly<Record<string, unknown>>;
  instructions: string;
  choices: Readonly<Record<string, string>>;
}>;
export type LayaDecision = Readonly<{ tickEpoch: number; choice: string }>;

type Context = Readonly<{
  currentTick: () => Tick | null;
  ticks: readonly Tick[];
  purchases: readonly Purchase[];
  sells: readonly Sale[];
  contracts: readonly Contract[];
  commands: {
    laya?: (request: LayaRequest) => LayaDecision | null;
    quote: (request: QuoteRequest) => Quote | null;
    buy: (command: BuyCommand) => void;
    sell: (contractId: string) => void;
    log: (level: 'debug' | 'telemetry' | 'record', name: string, data: Readonly<Record<string, unknown>>) => void;
  };
}>;
const storage = new AsyncLocalStorage<Context>();

export function defineBot(bot: Bot): Bot {
  if (!bot || typeof bot !== 'object' || !/^[a-z][a-z0-9-]{1,63}$/.test(bot.id) || typeof bot.symbol !== 'string' || typeof bot.handle !== 'function') throw new Error('BOT_DEFINITION_INVALID');
  for (const callback of [bot.onStart, bot.onTick, bot.onPurchased, bot.onSell]) if (typeof callback !== 'function') throw new Error('BOT_CALLBACK_INVALID');
  if (bot.onContractUpdate !== undefined && typeof bot.onContractUpdate !== 'function') throw new Error('BOT_CALLBACK_INVALID');
  return Object.freeze({ ...bot });
}
export function currentTick(): Tick | null { return context().currentTick(); }
export function ticks(): readonly Tick[] { return context().ticks; }
export function purchases(): readonly Purchase[] { return context().purchases; }
export function sells(): readonly Sale[] { return context().sells; }
export function contracts(): readonly Contract[] { return context().contracts; }
/**
 * Returns a recent Deriv proposal snapshot or null while the runner refreshes it.
 * The bot remains synchronous: WebSocket I/O is performed after the handler returns.
 */
export function quote(request: QuoteRequest): Quote | null { return context().commands.quote(request); }
/** Queues a real Deriv buy to be sent immediately after the synchronous handler returns. */
export function buy(command: BuyCommand): void { context().commands.buy(command); }
/** Queues a real Deriv sell to be sent immediately after the synchronous handler returns. */
export function sell(contractId: string): void { context().commands.sell(contractId); }
export function debug(name: string, data: Readonly<Record<string, unknown>> = {}): void { context().commands.log('debug', name, data); }
export function telemetry(name: string, data: Readonly<Record<string, unknown>> = {}): void { context().commands.log('telemetry', name, data); }
/** Persists a structured JSON event in the execution history. */
export function record(name: string, data: Readonly<Record<string, unknown>> = {}): void { context().commands.log('record', name, data); }
/** Polls a bot-defined choice question. Returns null while pending, failed or stale. */
export function laya(request: LayaRequest): LayaDecision | null {
  const command = context().commands.laya;
  if (!command) throw new Error('LAYA_RUNTIME_UNAVAILABLE');
  return command(request);
}
export function withBotContext<T>(value: Context, callback: () => T): T { return storage.run(value, callback); }
function context(): Context { const value = storage.getStore(); if (!value) throw new Error('BOT_CONTEXT_UNAVAILABLE'); return value; }

/** API pública para autoria de bots. O runtime injeta seu contexto a cada callback. */
export const Forge = Object.freeze({ currentTick, ticks, purchases, sells, contracts, quote, buy, sell, debug, telemetry, record, laya });
