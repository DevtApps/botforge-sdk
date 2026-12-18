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
