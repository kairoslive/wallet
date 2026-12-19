import type { Venue } from '../../core/predictions/venues';

const names: Record<Venue, string> = {
  hyperliquid: 'HL',
  polymarket: 'Polymarket',
  predictfun: 'Predict.fun',
};

export const venueName = (venue: Venue) => names[venue];
