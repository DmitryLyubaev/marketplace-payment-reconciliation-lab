import type Stripe from "stripe";
import type { Order } from "./reconciliation.js";

const order: Order = {
  id: "order_synthetic_001",
  sellerAccount: "acct_synthetic_seller",
  currency: "aud",
  grossAmount: 10_000,
  feeAmount: 1_000,
};

const chargeId = "ch_synthetic_001";
const transferId = "tr_synthetic_001";
const sellerPaymentId = "py_synthetic_001";
const feeId = "fee_synthetic_001";
const refundId = "re_synthetic_001";
const reversalId = "trr_synthetic_001";
const paymentIntentId = "pi_synthetic_001";
const created = 1_796_000_000;
const refundedAt = created + 60;

function event(id: string, timestamp: number) {
  return {
    id: `evt_synthetic_${id}`,
    object: "event" as const,
    api_version: "2026-11-18.endive",
    created: timestamp,
    livemode: false,
    pending_webhooks: 1,
    request: null,
  };
}

function list<T>(url: string, ...data: T[]): Stripe.ApiList<T> {
  return { object: "list", data, has_more: false, url };
}

const charge: Stripe.Charge = {
  id: chargeId,
  object: "charge",
  amount: order.grossAmount,
  amount_captured: order.grossAmount,
  amount_refunded: 0,
  application: null,
  application_fee: null,
  application_fee_amount: order.feeAmount,
  balance_transaction: "txn_synthetic_charge",
  billing_details: { address: null, email: null, name: null, phone: null, tax_id: null },
  calculated_statement_descriptor: null,
  captured: true,
  created,
  currency: order.currency,
  customer: null,
  description: "Synthetic marketplace order",
  disputed: false,
  failure_balance_transaction: null,
  failure_code: null,
  failure_message: null,
  fraud_details: null,
  livemode: false,
  metadata: { order_id: order.id },
  on_behalf_of: null,
  outcome: null,
  paid: true,
  payment_intent: paymentIntentId,
  payment_method: "pm_synthetic_card",
  payment_method_details: null,
  receipt_email: null,
  receipt_number: null,
  receipt_url: null,
  refunded: false,
  review: null,
  shipping: null,
  source: null,
  source_transfer: null,
  statement_descriptor: null,
  statement_descriptor_suffix: null,
  status: "succeeded",
  transfer: transferId,
  transfer_data: { destination: order.sellerAccount, amount: null },
  transfer_group: null,
};

const transferReversalsUrl = `/v1/transfers/${transferId}/reversals`;
const transfer: Stripe.Transfer = {
  id: transferId,
  object: "transfer",
  amount: order.grossAmount,
  amount_reversed: 0,
  balance_transaction: "txn_synthetic_transfer",
  created,
  currency: order.currency,
  description: null,
  destination: order.sellerAccount,
  destination_payment: sellerPaymentId,
  livemode: false,
  metadata: {},
  reversals: list(transferReversalsUrl),
  reversed: false,
  source_transaction: chargeId,
  source_type: "card",
  transfer_group: null,
};

const feeRefundsUrl = `/v1/application_fees/${feeId}/refunds`;
const fee: Stripe.ApplicationFee = {
  id: feeId,
  object: "application_fee",
  account: order.sellerAccount,
  amount: order.feeAmount,
  amount_refunded: 0,
  application: "ca_synthetic_platform",
  balance_transaction: "txn_synthetic_fee",
  charge: sellerPaymentId,
  created,
  currency: order.currency,
  fee_source: { type: "charge", charge: sellerPaymentId },
  livemode: false,
  originating_transaction: chargeId,
  refunded: false,
  refunds: list(feeRefundsUrl),
};

const refund: Stripe.Refund = {
  id: refundId,
  object: "refund",
  amount: order.grossAmount,
  application: null,
  balance_transaction: "txn_synthetic_refund",
  charge: chargeId,
  created: refundedAt,
  currency: order.currency,
  customer: null,
  customer_account: null,
  metadata: {},
  payment_intent: paymentIntentId,
  payment_method: "pm_synthetic_card",
  reason: "requested_by_customer",
  receipt_number: null,
  source_transfer_reversal: null,
  status: "succeeded",
  transfer_reversal: reversalId,
};

const reversal: Stripe.TransferReversal = {
  id: reversalId,
  object: "transfer_reversal",
  amount: order.grossAmount,
  balance_transaction: "txn_synthetic_reversal",
  created: refundedAt,
  currency: order.currency,
  destination_payment_refund: "pyr_synthetic_001",
  metadata: {},
  source_refund: refundId,
  transfer: transferId,
};

const feeRefund: Stripe.FeeRefund = {
  id: "fr_synthetic_001",
  object: "fee_refund",
  amount: order.feeAmount,
  balance_transaction: "txn_synthetic_fee_refund",
  created: refundedAt,
  currency: order.currency,
  fee: feeId,
  metadata: {},
};

const paymentEvents = [
  { ...event("charge", created), type: "charge.succeeded", data: { object: charge } },
  { ...event("transfer", created), type: "transfer.created", data: { object: transfer } },
  { ...event("fee", created), type: "application_fee.created", data: { object: fee } },
] satisfies [Stripe.ChargeSucceededEvent, Stripe.TransferCreatedEvent, Stripe.ApplicationFeeCreatedEvent];

const refundEvents = [
  { ...event("refund", refundedAt), type: "refund.created", data: { object: refund } },
  {
    ...event("reversal", refundedAt),
    type: "transfer.reversed",
    data: {
      object: {
        ...transfer,
        amount_reversed: reversal.amount,
        reversed: true,
        reversals: list(transferReversalsUrl, reversal),
      },
    },
  },
  {
    ...event("fee_refund", refundedAt),
    type: "application_fee.refunded",
    data: {
      object: {
        ...fee,
        amount_refunded: feeRefund.amount,
        refunded: true,
        refunds: list(feeRefundsUrl, feeRefund),
      },
    },
  },
] satisfies [Stripe.RefundCreatedEvent, Stripe.TransferReversedEvent, Stripe.ApplicationFeeRefundedEvent];

export const fixture = { order, payment: paymentEvents, refund: refundEvents };
