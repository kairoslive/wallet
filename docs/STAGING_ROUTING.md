# Testing wallet routing on Kairos staging

Run `pnpm build:staging` and load `dist-staging` as an unpacked extension in a separate Chrome profile. Check for **Kairos Wallet • Staging (real funds)**. This build pins the Kairos URLs and partner ID to staging and `wallet-pilot`. The regular build still defaults to production.

**Staging can use real funds.** The environment selects Kairos services. It does not switch venue balances, transfers or network fees to test money. Use a dedicated test account. Signing in or enabling a venue can require a signature. Opening a review can reserve an action on staging. Cancel the review to stop before order confirmation.

## Prediction markets

- Venue counts include distinct read-only listings. Discover also shows how many venues are open for trading. **SOR** marks matched contracts for market orders. Wallet setup, prices, fees and liquidity determine which venues a quote actually uses. A routed order can have one leg.
- If a multi-venue contract opens before Kairos verifies its match, the ticket waits and checks again every minute. The wallet verifies the selected outcome token before routing.
- Pick a linked market with live depth on multiple venues and use a market buy or sell. Verify the outcome, venues, quantity, limits and separate SOR estimate. The staging build stops if the linked route lacks active second-best-venue billing. Unmatched markets, combo orders, limits and **Buy with USDC** do not exercise Enterprise SOR.
- The expected pilot charge is 5 basis points of filled notional plus 50% of realized savings against the second-best venue. For a $40 fill with $4 of eligible savings, expect $0.02 for Kairos and $2 for the partner. The wallet displays server estimates. The order cap excludes this separate charge. With uncapped savings sharing the fee can exceed the order notional.
- Compare the change in **Trading fees** to the actual fill, allowing for partial fills and existing debt. Only fills establish the final amount. A full close can have no savings component. The unlocked staging wallet checks immediately after trading and polls for about four minutes as fills arrive. Opening Predictions with a current signed-in session also checks and pays outstanding fees. It automatically pays the outstanding SOR balance up to $100 per payment from eligible Polygon pUSD, falling back to BNB Chain USDT when pUSD is unavailable or insufficient. Direct payments allow at most 0.05 POL or 0.0005 BNB in gas. No bridge is used to pay fees. Payment can remain pending if the wallet locks, the payee changes, funds are short or fees are posted after polling ends. A fee refusal starts another check without resubmitting the order. Individual venue fees retain their existing automatic payment behavior.

### Cross-venue buys with Auto-bridge

From any prediction market entry point, **Buy → Market** defaults to **Auto-bridge** when Kairos has a verified match for the selected outcome. The wallet tries routing even when only one venue is executable or another book has not loaded. A quote can still allocate everything to one venue. Unmatched markets use the single-venue ticket. Enter a dollar amount. The ticket sizes whole hundredths of a share using the best fee-adjusted ask plus 5¢, capped at $1, rounded down to stay within the amount. **Prefunded only** opts into the previous local estimate and routed order flow. The price limit includes venue fees, estimated gas and bridge costs. The SOR fee is separate.

- A current signed session permits a read-only quote after typing stops. Otherwise select **Preview** to sign in. Check the venue rows for best ask, size at that price, fee-adjusted price, wallet balance and any exclusions. Discover counts executable listings, independently of wallet readiness.
- **Edit limits** lets you change each source. Ready balances default to the lesser of available collateral and the ticket amount. Default gas ceilings are 0.0005 BNB or 0.05 POL for direct wallets. A cap limits each source, while the overall order stays within the ticket. Blank means off. Local balances remain spendable. Polymarket deposit-wallet pUSD and Hyperliquid spot USDC are gasless. Direct Polygon wallets need a POL cap and Predict.fun USDT needs a BNB cap. The default 100 bps bridge slippage is 1%.
- **Review** opens the quote. After editing, **Preview route** requests a new funded quote. **Prepare for review** uses `POST /v3/trade-plans/routed` with a new idempotency key. Prices and allocation can change between these steps. A route that uses local funds alone may win. To test bridging, look for an actual transfer and a source debit in the prepared leg.
- Check the order quantities, source debits, minimum arrivals, gas and separate fee. For gasless pUSD, Kairos supplies the one-time Relay address. The wallet checks the transfer amount and displays the address but cannot verify its owner independently. Only proceed if you trust that destination.
- **Confirm ready orders** commits the displayed ready plans. For client-funded routes, use **Check status** and review each wallet transaction in sequence. A waiting leg requires another review once the earlier funding settles. Reopen Auto-bridge for the same account and market after an interruption. Status checks reuse the original body and key. They never send a transaction.
- A completed plan means the venue accepted the order. Check fills and balances on each venue. A bridge can settle even if the trade expires. A partial sequence can leave an approval or unspent collateral. Keep the extension installed and retain the route ID until reconciled.

Auto-bridging is staging-only. It does not apply to sells, resting orders, the separate **Buy with USDC** ticket or perpetual futures.

### Diagnosing a missing venue

The staging router omits a venue before comparing prices if that execution endpoint is unavailable. A wallet setup error, missing balance and missing order book produce different notes. Record UTC time, market link, side, budget, funding options, partner, eligible venues and the returned notes. Compare read-only previews from two signed-in wallets at the same time. Never share session tokens. Compare the execution host and its venue availability at the same timestamp before attributing a difference to pricing.

On December 16, 2026, two public staging status reads with a placeholder address and wallet-pilot headers at 02:24 and 02:27 UTC included Predict.fun. Staging planning logs at 02:28–02:29 UTC showed two-leg allocations on two hosts, including three markets with only Polymarket and Predict.fun executable. These were plans, not evidence of fills. The sampled logs did not identify why Capitals or Clemson routed to Polygon.

## Perpetual futures

**Long → Market → Smart Route (Staging)** requires pilot access and an eligible prefunded venue. Leave Reduce only off. Compare quotes are indicative. Review the selected venue, size and immediate-or-cancel price limit. Existing venue leverage and margin settings apply. The order may fill partially or not at all. Check positions on the selected venue. This route does not test the prediction-market savings fee.

If a result is uncertain, inspect orders, fills and balances before retrying. A lost response does not mean the order failed. A fee block requires resolving the balance and reviewing a fresh quote.
