import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixture } from "../src/fixture.js";
import { ReconciliationStore } from "../src/reconciliation.js";

describe("destination charge reconciliation", () => {
  let database: DatabaseSync;
  let store: ReconciliationStore;

  beforeEach(() => {
    database = new DatabaseSync(":memory:");
    store = new ReconciliationStore(database, fixture.order);
  });

  afterEach(() => database.close());

  it("accounts for the seller's gross transfer and the platform's fee separately", () => {
    for (const event of fixture.payment) store.record(event);

    const report = store.report();
    expect(report.orderId).toBe("order_synthetic_001");
    expect(report.currency).toBe("aud");
    expect(report.movements.map(({ kind, amount, from, to }) => ({ kind, amount, from, to }))).toEqual([
      { kind: "charge", amount: 10_000, from: "customer", to: "platform" },
      { kind: "transfer", amount: 10_000, from: "platform", to: "seller" },
      { kind: "application_fee", amount: 1_000, from: "seller", to: "platform" },
    ]);
    expect(report.totals).toEqual({
      orderGross: 10_000,
      sellerGross: 10_000,
      customer: -10_000,
      seller: 9_000,
      platform: 1_000,
    });
  });

  it("links each refund movement to its original object and returns the totals to zero", () => {
    for (const event of [...fixture.payment, ...fixture.refund]) store.record(event);

    const report = store.report();
    expect(report.movements.slice(3)).toEqual([
      {
        kind: "refund", stripeId: "re_synthetic_001", parentId: "ch_synthetic_001",
        sourceRefundId: null, amount: 10_000, from: "platform", to: "customer",
      },
      {
        kind: "transfer_reversal", stripeId: "trr_synthetic_001", parentId: "tr_synthetic_001",
        sourceRefundId: "re_synthetic_001", amount: 10_000, from: "seller", to: "platform",
      },
      {
        kind: "fee_refund", stripeId: "fr_synthetic_001", parentId: "fee_synthetic_001",
        sourceRefundId: null, amount: 1_000, from: "platform", to: "seller",
      },
    ]);
    expect(report.totals).toEqual({ orderGross: 0, sellerGross: 0, customer: 0, seller: 0, platform: 0 });
    expect(report.counts).toEqual({ orders: 1, events: 6, movements: 6 });
  });

  it("keeps every row and amount unchanged when the same deliveries are replayed after reopening SQLite", () => {
    const directory = mkdtempSync(join(tmpdir(), "marketplace-reconciliation-"));
    const path = join(directory, "fixture.sqlite");
    const events = [...fixture.payment, ...fixture.refund];

    try {
      let before: ReturnType<ReconciliationStore["report"]>;
      {
        using firstDb = new DatabaseSync(path);
        const first = new ReconciliationStore(firstDb, fixture.order);
        for (const event of events) expect(first.record(event)).toBe("recorded");
        before = first.report();
      }

      using replayDb = new DatabaseSync(path);
      const replay = new ReconciliationStore(replayDb, fixture.order);
      for (const event of events.toReversed()) expect(replay.record(event)).toBe("duplicate");
      expect(replay.report()).toEqual(before);
      expect(replay.report().counts).toEqual({ orders: 1, events: 6, movements: 6 });
    } finally {
      rmSync(path, { force: true });
      rmdirSync(directory);
    }
  });

  it("rolls back an event ID when its parent movement is missing so the delivery can be retried", () => {
    const [charge, transfer] = fixture.payment;

    expect(() => store.record(transfer)).toThrow(/linked charge/i);
    expect(store.report().counts).toEqual({ orders: 1, events: 0, movements: 0 });
    expect(store.record(charge)).toBe("recorded");
    expect(store.record(transfer)).toBe("recorded");
    expect(store.report().counts).toEqual({ orders: 1, events: 2, movements: 2 });
  });

  it("rejects a reversal linked to a different customer refund", () => {
    const [refund, reversal] = fixture.refund;
    for (const event of [...fixture.payment, refund]) store.record(event);
    const before = store.report();
    const invalid = structuredClone(reversal);
    invalid.data.object.reversals.data[0]!.source_refund = "re_unrelated";

    expect(() => store.record(invalid)).toThrow(/linked refund/i);
    expect(store.report()).toEqual(before);
  });

  it("excludes a pending customer refund from the ledger", () => {
    for (const event of fixture.payment) store.record(event);
    const before = store.report();
    const pending = structuredClone(fixture.refund[0]);
    pending.data.object.status = "pending";

    expect(() => store.record(pending)).toThrow(/succeeded refund/i);
    expect(store.report()).toEqual(before);
  });
});
