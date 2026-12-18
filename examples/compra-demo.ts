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
