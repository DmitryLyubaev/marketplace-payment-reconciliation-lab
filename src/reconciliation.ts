import type { DatabaseSync } from "node:sqlite";
import type Stripe from "stripe";

export interface Order {
  id: string;
  sellerAccount: string;
  currency: string;
  grossAmount: number;
  feeAmount: number;
}

type PaymentEvent =
  | Stripe.ChargeSucceededEvent
  | Stripe.TransferCreatedEvent
  | Stripe.ApplicationFeeCreatedEvent
  | Stripe.RefundCreatedEvent
  | Stripe.TransferReversedEvent
  | Stripe.ApplicationFeeRefundedEvent;

const movementAccounts = {
  charge: { from: "customer", to: "platform" },
  transfer: { from: "platform", to: "seller" },
  application_fee: { from: "seller", to: "platform" },
  refund: { from: "platform", to: "customer" },
  transfer_reversal: { from: "seller", to: "platform" },
  fee_refund: { from: "platform", to: "seller" },
} as const;

type Kind = keyof typeof movementAccounts;

interface StoredMovement {
  kind: Kind;
  stripeId: string;
  amount: number;
  parentId: string | null;
  sourceRefundId: string | null;
  destinationPaymentId: string | null;
  expectedReversalId: string | null;
}

type NewMovement = Pick<StoredMovement, "kind" | "stripeId" | "amount"> &
  Partial<Omit<StoredMovement, "kind" | "stripeId" | "amount">>;

const columns = `
  kind, stripe_id AS stripeId, amount, parent_id AS parentId,
  source_refund_id AS sourceRefundId, destination_payment_id AS destinationPaymentId,
  expected_reversal_id AS expectedReversalId
`;

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id ?? null;
}

function requireMatch(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function singleEntry<T>(entries: Stripe.ApiList<T>, description: string): T {
  const [entry] = entries.data;
  requireMatch(entry && entries.data.length === 1 && !entries.has_more,
    `Expected one complete ${description} entry`);
  return entry;
}

export class ReconciliationStore {
  constructor(private readonly db: DatabaseSync, private readonly order: Order) {
    db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        seller_account TEXT NOT NULL,
        currency TEXT NOT NULL,
        gross_amount INTEGER NOT NULL CHECK (gross_amount > 0),
        fee_amount INTEGER NOT NULL CHECK (fee_amount > 0 AND fee_amount <= gross_amount)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS processed_events (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        type TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS movements (
        stripe_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        event_id TEXT NOT NULL UNIQUE REFERENCES processed_events(id),
        kind TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        parent_id TEXT REFERENCES movements(stripe_id),
        source_refund_id TEXT REFERENCES movements(stripe_id),
        destination_payment_id TEXT,
        expected_reversal_id TEXT,
        UNIQUE (order_id, kind)
      ) STRICT;
    `);
    db.prepare(`
      INSERT INTO orders (id, seller_account, currency, gross_amount, fee_amount)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
    `).run(order.id, order.sellerAccount, order.currency, order.grossAmount, order.feeAmount);
    requireMatch(db.prepare(`
      SELECT id FROM orders
      WHERE id = ? AND seller_account = ? AND currency = ? AND gross_amount = ? AND fee_amount = ?
    `).get(order.id, order.sellerAccount, order.currency, order.grossAmount, order.feeAmount),
    "Order details do not match the saved order");
  }

  record(event: PaymentEvent): "recorded" | "duplicate" {
    requireMatch(!event.livemode, "This lab accepts synthetic fixtures only");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db.prepare(`
        INSERT INTO processed_events (id, order_id, type) VALUES (?, ?, ?)
        ON CONFLICT (id) DO NOTHING
      `).run(event.id, this.order.id, event.type);

      if (Number(receipt.changes) === 0) {
        this.db.exec("COMMIT");
        return "duplicate";
      }

      const movement = this.#resolveMovement(event);
      this.db.prepare(`
        INSERT INTO movements
          (stripe_id, order_id, event_id, kind, amount, parent_id, source_refund_id,
           destination_payment_id, expected_reversal_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        movement.stripeId, this.order.id, event.id, movement.kind, movement.amount,
        movement.parentId ?? null, movement.sourceRefundId ?? null,
        movement.destinationPaymentId ?? null, movement.expectedReversalId ?? null,
      );
      this.db.exec("COMMIT");
      return "recorded";
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #findMovement(kind: Kind): StoredMovement | undefined {
    return this.db.prepare(`
      SELECT ${columns} FROM movements WHERE order_id = ? AND kind = ?
    `).get(this.order.id, kind) as StoredMovement | undefined;
  }

  #linkedMovement(kind: Kind, id: string | null) {
    const movement = this.#findMovement(kind);
    requireMatch(movement && movement.stripeId === id, `Missing linked ${kind} for this order`);
    return movement;
  }

  #verifyAmount(value: { amount: number; currency: string }, expected: number) {
    requireMatch(value.amount === expected && value.currency === this.order.currency,
      "Movement amount or currency does not match the order");
  }

  #resolveMovement(event: PaymentEvent): NewMovement {
    const { order } = this;
    switch (event.type) {
      case "charge.succeeded": {
        const charge = event.data.object;
        requireMatch(charge.metadata.order_id === order.id, "Charge is missing the order link");
        requireMatch(stripeId(charge.transfer_data?.destination) === order.sellerAccount,
          "Charge destination does not match the order seller");
        requireMatch(charge.status === "succeeded" && charge.captured &&
          charge.amount_captured === order.grossAmount, "Expected a fully captured charge");
        requireMatch(charge.application_fee_amount === order.feeAmount,
          "Charge application fee does not match the order");
        this.#verifyAmount(charge, order.grossAmount);
        return { kind: "charge", stripeId: charge.id, amount: charge.amount };
      }
      case "transfer.created": {
        const transfer = event.data.object;
        const charge = this.#linkedMovement("charge", stripeId(transfer.source_transaction));
        requireMatch(stripeId(transfer.destination) === order.sellerAccount,
          "Transfer destination does not match the order seller");
        const destinationPaymentId = stripeId(transfer.destination_payment);
        requireMatch(destinationPaymentId, "Transfer is missing the seller payment link");
        this.#verifyAmount(transfer, charge.amount);
        return { kind: "transfer", stripeId: transfer.id, amount: transfer.amount,
          parentId: charge.stripeId, destinationPaymentId };
      }
      case "application_fee.created": {
        const fee = event.data.object;
        const charge = this.#linkedMovement("charge", stripeId(fee.originating_transaction));
        const transfer = this.#findMovement("transfer");
        requireMatch(transfer?.destinationPaymentId === stripeId(fee.charge) &&
          stripeId(fee.account) === order.sellerAccount, "Fee is missing the seller payment link");
        this.#verifyAmount(fee, order.feeAmount);
        return { kind: "application_fee", stripeId: fee.id, amount: fee.amount, parentId: charge.stripeId };
      }
      case "refund.created": {
        const refund = event.data.object;
        const charge = this.#linkedMovement("charge", stripeId(refund.charge));
        requireMatch(refund.status === "succeeded", "Expected a succeeded refund");
        this.#verifyAmount(refund, charge.amount);
        const expectedReversalId = stripeId(refund.transfer_reversal);
        requireMatch(expectedReversalId, "Refund is missing the transfer reversal link");
        return { kind: "refund", stripeId: refund.id, amount: refund.amount,
          parentId: charge.stripeId, expectedReversalId };
      }
      case "transfer.reversed": {
        const snapshot = event.data.object;
        const transfer = this.#linkedMovement("transfer", snapshot.id);
        const reversal = singleEntry(snapshot.reversals, "transfer reversal");
        const refund = this.#linkedMovement("refund", stripeId(reversal.source_refund));
        requireMatch(stripeId(reversal.transfer) === transfer.stripeId &&
          refund.expectedReversalId === reversal.id, "Transfer reversal has inconsistent links");
        requireMatch(snapshot.reversed && snapshot.amount_reversed === transfer.amount,
          "Expected a fully reversed transfer");
        this.#verifyAmount(reversal, transfer.amount);
        return { kind: "transfer_reversal", stripeId: reversal.id, amount: reversal.amount,
          parentId: transfer.stripeId, sourceRefundId: refund.stripeId };
      }
      case "application_fee.refunded": {
        const snapshot = event.data.object;
        const fee = this.#linkedMovement("application_fee", snapshot.id);
        const refund = singleEntry(snapshot.refunds, "application fee refund");
        requireMatch(stripeId(refund.fee) === fee.stripeId, "Fee refund has an inconsistent fee link");
        requireMatch(snapshot.refunded && snapshot.amount_refunded === fee.amount,
          "Expected a fully refunded application fee");
        this.#verifyAmount(refund, fee.amount);
        return { kind: "fee_refund", stripeId: refund.id, amount: refund.amount, parentId: fee.stripeId };
      }
    }
  }

  report() {
    const orderId = this.order.id;
    const rows = this.db.prepare(`
      SELECT ${columns} FROM movements WHERE order_id = ? ORDER BY rowid
    `).all(orderId) as unknown as StoredMovement[];
    const totals = { orderGross: 0, sellerGross: 0, customer: 0, seller: 0, platform: 0 };
    const movements = rows.map(({ kind, stripeId, amount, parentId, sourceRefundId }) => {
      const { from, to } = movementAccounts[kind];
      totals[from] -= amount;
      totals[to] += amount;
      if (kind === "charge") totals.orderGross += amount;
      if (kind === "refund") totals.orderGross -= amount;
      if (kind === "transfer") totals.sellerGross += amount;
      if (kind === "transfer_reversal") totals.sellerGross -= amount;
      return { kind, stripeId, amount, parentId, sourceRefundId, from, to };
    });
    const counts = this.db.prepare(`
      SELECT
        (SELECT count(*) FROM orders WHERE id = ?) AS orders,
        (SELECT count(*) FROM processed_events WHERE order_id = ?) AS events,
        (SELECT count(*) FROM movements WHERE order_id = ?) AS movements
    `).get(orderId, orderId, orderId) as Record<"orders" | "events" | "movements", number>;
    return { orderId, sellerAccount: this.order.sellerAccount, currency: this.order.currency,
      movements, totals, counts: { ...counts } };
  }
}
