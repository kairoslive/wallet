# Testing wallet routing on Kairos staging

Run `pnpm build:staging` and load `dist-staging` as an unpacked extension in a separate Chrome profile. Check for **Kairos Wallet • Staging (real funds)**. This build pins the Kairos URLs and partner ID to staging and `wallet-pilot`. The regular build still defaults to production.

**Staging can use real funds.** The environment selects Kairos services. It does not switch venue balances, transfers or network fees to test money. Use a dedicated test account. Signing in or enabling a venue can require a signature. Opening a review can reserve an action on staging. Cancel the review to stop before order confirmation.

## Prediction markets

- Pick a linked market with live depth on multiple venues and use a market buy or sell. Verify the outcome, venues, quantity, limits and separate SOR estimate. The staging build stops if the linked route lacks active second-best-venue billing. Single-venue orders, limits and **Buy with USDC** do not exercise Enterprise SOR.
- The expected pilot charge is 5 basis points of filled notional plus 50% of realized savings against the second-best venue. For a $40 fill with $4 of eligible savings, expect $0.02 for Kairos and $2 for the partner. The wallet displays server estimates. The order cap excludes this separate charge. With uncapped savings sharing the fee can exceed the order notional.
- Compare the change in **Trading fees** to the actual fill, allowing for partial fills and existing debt. Only fills establish the final amount. A full close can have no savings component. Check the selected network, token, amount, recipient and gas before approving a separate payment. Individual venue fees retain their existing automatic payment behavior.

### Cross-venue buys with Auto-bridge

On a linked prediction market choose **Buy → Market → Buy across venues · Auto-bridge**. Enter shares and a maximum price per delivered share in dollars. The price limit includes venue fees, estimated gas and bridge costs. The SOR fee is separate.

- Set a bridge cap for each eligible donor. Blank means off. Local balances remain spendable. Polymarket deposit-wallet pUSD and Hyperliquid spot USDC are gasless. Direct Polygon wallets need a POL cap and Predict.fun USDT needs a BNB cap. The default 100 bps bridge slippage is 1%.
- **Preview route** requests a funded route quote. **Prepare for review** uses `POST /v3/trade-plans/routed` with a new idempotency key. Prices and allocation can change between these steps. A route that uses local funds alone may win. To test bridging, look for an actual transfer and a source debit in the prepared leg.
- Check the order quantities, source debits, minimum arrivals, gas and separate fee. For gasless pUSD, Kairos supplies the one-time Relay address. The wallet checks the transfer amount and displays the address but cannot verify its owner independently. Only proceed if you trust that destination.
- **Confirm ready orders** commits the displayed ready plans. For client-funded routes, use **Check status** and review each wallet transaction in sequence. A waiting leg requires another review once the earlier funding settles. Reopen Auto-bridge for the same account and market after an interruption. Status checks reuse the original body and key. They never send a transaction.
- A completed plan means the venue accepted the order. Check fills and balances on each venue. A bridge can settle even if the trade expires. A partial sequence can leave an approval or unspent collateral. Keep the extension installed and retain the route ID until reconciled.

Auto-bridging is staging-only. It does not apply to sells, resting orders, the separate **Buy with USDC** ticket or perpetual futures.

## Perpetual futures

**Long → Market → Smart Route (Staging)** requires pilot access and an eligible prefunded venue. Leave Reduce only off. Compare quotes are indicative. Review the selected venue, size and immediate-or-cancel price limit. Existing venue leverage and margin settings apply. The order may fill partially or not at all. Check positions on the selected venue. This route does not test the prediction-market savings fee.

If a result is uncertain, inspect orders, fills and balances before retrying. A lost response does not mean the order failed. A fee block requires resolving the balance and reviewing a fresh quote.
