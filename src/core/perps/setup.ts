import { PredictionOrderError } from '../predictions/execution';
import { perpVenueLabel, type PerpVenue } from './types';

/** The refusal code of a failed request, wherever Kairos put it: an HTTP body, a failed step, or an error already reworded. */
function refusalCode(e: unknown): string | undefined {
  const err = e as { body?: unknown; step?: { errorCode?: unknown }; code?: unknown };
  const body = err.body && typeof err.body === 'object' ? (err.body as { code?: unknown }).code : undefined;
  const code = body ?? err.step?.errorCode ?? err.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Whether Kairos refused because the wallet hasn't enabled this perps venue: never enabled, or
 * (Polymarket Perps) the trading key it authorized lapsed, which it does after 7 days.
 */
export function perpNotSetUp(e: unknown): boolean {
  if (refusalCode(e) === 'PERPS_NOT_SET_UP') return true;
  // A wallet Kairos has never seen is refused without a code.
  const err = e as { status?: number; message?: unknown };
  return err.status === 409 && typeof err.message === 'string' && /run a (?:perpSetup|setup) action/i.test(err.message);
}

/** The same question in the popup, where only the reworded error's code survives the trip from the background. */
export function isPerpNotSetUp(e: unknown): boolean {
  return (e as { code?: unknown }).code === 'PERPS_NOT_SET_UP';
}

/** A perps refusal in the user's words. Kairos' own text names API actions; anything else passes through. */
export function perpError(e: unknown, venue: PerpVenue): unknown {
  if (e instanceof PredictionOrderError) return e;
  const label = perpVenueLabel(venue);
  if (perpNotSetUp(e)) {
    return new PredictionOrderError(`${label} isn’t enabled for this wallet yet.`, 'PERPS_NOT_SET_UP');
  }
  switch (refusalCode(e)) {
    case 'PROXY_EXPIRING':
      return new Error(
        `This wallet’s ${label} trading access is about to expire and can’t be renewed until it has. Try again in a few minutes.`,
        { cause: e },
      );
    case 'PROXY_ALREADY_ACTIVE':
      return new Error(
        `This wallet already trades ${label} through another app. It can be enabled here once that access expires, within 7 days.`,
        { cause: e },
      );
    default:
      return e;
  }
}
