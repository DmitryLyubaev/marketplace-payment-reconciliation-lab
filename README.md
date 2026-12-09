# Marketplace payment reconciliation lab

A TypeScript and SQLite demo for one synthetic Australian marketplace order with one seller. It runs locally from Stripe SDK-typed event fixtures and prints the payment, full refund, and delivery replay in one report. It requires Node.js 24 or later.

## Run locally

```sh
npm ci
npm run demo
npm run typecheck
npm test
```

The demo uses a fresh in-memory SQLite database each run. The replay test uses a temporary SQLite file and closes and reopens it before replay. Node.js 24 may emit an experimental-feature warning for its built-in SQLite module.

## Two-minute walkthrough

1. **0:00 to 0:25.** Run `npm run demo`. The customer pays A$100.00 to the platform through a destination charge. The full A$100.00 flows to the seller, and the A$10.00 application fee flows back to the platform. The seller has A$90.00 net and the platform has A$10.00 net before processor fees.
2. **0:25 to 1:00.** Read the three refund rows. The A$100.00 customer refund references the charge. The A$100.00 transfer reversal references the original transfer and the customer refund. The A$10.00 application-fee refund references the original fee. Order gross, seller gross, and all three net totals end at A$0.00 before processor fees.
3. **1:00 to 1:30.** Read the replay line. All six repeated deliveries are skipped. The order, its six event receipts, its six movements, and every amount are unchanged. The event receipt and movement are committed in the same SQLite transaction, so a failed movement cannot consume its event ID.
4. **1:30 to 2:00.** Run `npm test`. The six tests cover payment amounts, the linked refund and zero balances, replay across a database reopen, rollback and retry, a mismatched reversal link, and a pending refund.

## Stripe mapping

The charge carries the order ID in metadata. The transfer links to the platform charge through `source_transaction`. The application fee links through both `originating_transaction` and the seller payment referenced by the transfer. The fixture models the full-refund path in which both `reverse_transfer` and `refund_application_fee` are enabled. [Stripe destination charges guide](https://docs.stripe.com/connect/destination-charges?platform=web&ui=elements)

The `transfer.reversed` and `application_fee.refunded` events contain parent snapshots. The lab records the child reversal and fee refund IDs and amounts. All amounts use integer cents. The delivery IDs are unique in SQLite, and the schema allows one movement of each kind per order. [Stripe event types](https://docs.stripe.com/api/events/types)

The fixture delivers parent events first. A delivery with a missing parent rolls back and can be retried after the parent is recorded.

Stripe sandbox validation is deferred. The SDK supplies TypeScript types at compile time, and every runtime path uses local fixtures. This demonstration covers order-level effects before processor fees. Bank payouts, partial refunds, and multi-seller orders are outside its scope.

## Verification

The implementation commit `84d6d961e8e264abe0e6ae6932d55b67a51f36da` passed type checking, all six Vitest tests, and the CLI demo on Windows with Node.js 24 and on Ubuntu in [GitHub Actions](https://github.com/DmitryLyubaev/marketplace-payment-reconciliation-lab/actions/runs/48230022723).

The [fixture checks workflow](https://github.com/DmitryLyubaev/marketplace-payment-reconciliation-lab/actions/workflows/fixture-checks.yml) shows the latest runs, including the Vitest update.

The refund brought all five reported balances to A$0.00 before processor fees. Replaying the six event deliveries left one order, six event receipts, and six financial movements.

## CV bullet

- Built a TypeScript and SQLite Stripe Connect reconciliation lab that linked a synthetic destination charge to its full refund, transfer reversal, and fee refund, and verified that duplicate deliveries left the ledger unchanged.
