import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./fixture.js";
import { ReconciliationStore } from "./reconciliation.js";

const movementLabels = {
  charge: "Customer charge",
  transfer: "Gross seller transfer",
  application_fee: "Platform application fee",
  refund: "Full customer refund",
  transfer_reversal: "Seller transfer reversal",
  fee_refund: "Application fee refund",
};

const amountFormat = new Intl.NumberFormat("en-AU", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function aud(cents: number) {
  return `${cents < 0 ? "-" : ""}A$${amountFormat.format(Math.abs(cents) / 100)}`;
}

type Report = ReturnType<ReconciliationStore["report"]>;

function totalsLine(label: string, { totals }: Report) {
  const values = {
    "Order gross": totals.orderGross,
    "Seller gross": totals.sellerGross,
    "Customer net": totals.customer,
    "Seller net": totals.seller,
    "Platform net": totals.platform,
  };
  const columns = Object.entries(values).map(([name, cents]) => `${name} ${aud(cents)}`);
  return `${label.padEnd(13)}  ${columns.join(" | ")}`;
}

using database = new DatabaseSync(":memory:");
const store = new ReconciliationStore(database, fixture.order);
const events = [...fixture.payment, ...fixture.refund];

for (const event of fixture.payment) assert.equal(store.record(event), "recorded");
const paid = store.report();
for (const event of fixture.refund) assert.equal(store.record(event), "recorded");
const refunded = store.report();
assert.deepEqual(refunded.totals, { orderGross: 0, sellerGross: 0, customer: 0, seller: 0, platform: 0 });

for (const event of events) assert.equal(store.record(event), "duplicate");
assert.deepEqual(store.report(), refunded);

const lines = [
  `Fixture order ${refunded.orderId} | Seller ${refunded.sellerAccount} | ${refunded.currency.toUpperCase()}`,
  "",
  "Movement                        Amount  From -> to            Stripe object and links",
];
for (const movement of refunded.movements) {
  const links = [movement.stripeId];
  if (movement.parentId) links.push(`parent ${movement.parentId}`);
  if (movement.sourceRefundId) links.push(`source refund ${movement.sourceRefundId}`);
  lines.push(`${movementLabels[movement.kind].padEnd(27)} ${aud(movement.amount).padStart(9)}  ` +
    `${`${movement.from} -> ${movement.to}`.padEnd(21)} ${links.join(" | ")}`);
}
lines.push(
  "",
  "Totals before processor fees",
  totalsLine("Before refund", paid),
  totalsLine("After refund", refunded),
  "",
  `Replay  ${events.length}/${events.length} duplicate deliveries | ${refunded.counts.orders} order, ` +
    `${refunded.counts.events} events and ${refunded.counts.movements} movements unchanged`,
);
console.log(lines.join("\n"));
