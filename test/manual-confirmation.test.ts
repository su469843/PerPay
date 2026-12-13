import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { AlipayAccountStore } from "../src/alipay-accounts/store.ts";
import { OrderService } from "../src/orders/service.ts";
import { createSitePaymentFixture } from "./site-payment-fixture.ts";

const audit = { actorId: "admin", requestId: "manual-confirmation-test", remoteAddressHash: "0".repeat(64) };

describe("manual collection confirmation", () => {
  it("accepts orders with a code-only account and confirms the receipt once", async () => {
    const f = await createSitePaymentFixture();
    try {
      const accountStore = new AlipayAccountStore(f.database, f.config.masterKey);
      const account = accountStore.create({
        name: "手动收款账号",
        enabled: true,
        code_payload: "https://qr.alipay.com/manual-receipt-test",
        environment: "PRODUCTION",
        app_id: null,
        confirmation_mode: "MANUAL",
      }, audit);
      assert.equal(account.confirmation_mode, "MANUAL");
      assert.equal(account.configured, true);
      assert.ok(account.provider_account_key?.startsWith("manual:"));

      const site = f.sites.create({
        operation_id: randomUUID(),
        configuration: {
          name: "手动收款网站",
          accepting_orders: true,
          notifications_enabled: false,
          notification_origin: null,
          return_origin: null,
          collection: { mode: "FIXED", accounts: [{ account_id: account.id, weight: 1 }] },
          policy: f.sites.defaults().policy,
        },
      }, audit);
      const orders = new OrderService(        f.database,
        () => f.settings.instanceSnapshot(),
        f.now,
        f.sites,
        site.clientId,
        { accounts: () => accountStore.snapshots(), available: () => true },
      );
      const created = orders.create({ idempotency_key: "manual-idem", merchant_order_no: "manual-order", amount_cents: 12_300, product_name: "手动收款商品" }, undefined).order;
      assert.equal(orders.publicCheckout(created.checkoutToken).paymentInstructions?.collectionCodePayload, "https://qr.alipay.com/manual-receipt-test");

      const operationId = randomUUID();
      const now = f.now();
      const confirmed = orders.adminConfirmReceipt({
        orderId: created.orderId,
        expectedClientId: site.clientId,
        operationId,
        receivedAmountCents: created.payableAmountCents + 7,
        paidAt: now,
        note: "手机账单：尾号 1234",
        actorId: "admin",
      });
      assert.equal(confirmed.replayed, false);
      assert.equal(confirmed.order.payment.status, "CONFIRMED");
      assert.equal(confirmed.order.payment.basis, "MANUAL");
      assert.equal(confirmed.order.payment.receivedAmountCents, created.payableAmountCents + 7);
      assert.equal(confirmed.confirmation.receivedAmountCents, created.payableAmountCents + 7);
      assert.equal(confirmed.confirmation.note, "手机账单：尾号 1234");

      const counts = f.database.read(db => ({
        confirmations: Number((db.prepare("SELECT COUNT(*) AS count FROM manual_payment_confirmations").get() as { count: number }).count),
        operations: Number((db.prepare("SELECT COUNT(*) AS count FROM financial_operations WHERE operation_type = 'MANUAL_CONFIRMATION'").get() as { count: number }).count),
        events: Number((db.prepare("SELECT COUNT(*) AS count FROM order_events WHERE order_id = ? AND event_type = 'PAYMENT_CONFIRMED'").get(created.orderId) as { count: number }).count),
        outbox: Number((db.prepare("SELECT COUNT(*) AS count FROM outbox_events WHERE aggregate_id = ? AND event_type = 'PAYMENT_CONFIRMED'").get(created.orderId) as { count: number }).count),
        transactions: Number((db.prepare("SELECT COUNT(*) AS count FROM ledger_transactions").get() as { count: number }).count),
      }));
      assert.deepEqual(counts, { confirmations: 1, operations: 1, events: 1, outbox: 1, transactions: 0 });
      const integrity = f.database.integrityCheck();
      assert.equal(integrity.ok, true, JSON.stringify(integrity));

      const replay = orders.adminConfirmReceipt({
        orderId: created.orderId,
        expectedClientId: site.clientId,
        operationId,
        receivedAmountCents: created.payableAmountCents + 7,
        paidAt: now,
        note: "手机账单：尾号 1234",
        actorId: "admin",
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.confirmation.confirmationId, confirmed.confirmation.confirmationId);
      assert.throws(() => orders.adminConfirmReceipt({
        orderId: created.orderId,
        expectedClientId: site.clientId,
        operationId: randomUUID(),
        receivedAmountCents: created.payableAmountCents,
        paidAt: now,
        note: null,
        actorId: "admin",
      }), { code: "manual_confirmation_conflict" });
      assert.equal(f.database.integrityCheck().ok, true);
    } finally { f.close(); }
  });

  it("rejects manual confirmation for an automatically reconciled account", async () => {
    const f = await createSitePaymentFixture();
    try {
      const site = f.createSite("自动查账网站");
      const created = f.orders.forSite(site.clientId).create({
        idempotency_key: "auto-idem",
        merchant_order_no: "auto-order",
        amount_cents: 5_000,
        product_name: "自动查账商品",
      }).order;
      assert.throws(() => f.orders.adminConfirmReceipt({
        orderId: created.orderId,
        operationId: randomUUID(),
        receivedAmountCents: created.payableAmountCents,
        paidAt: f.now(),
        note: null,
        actorId: "admin",
      }), { code: "manual_confirmation_not_available" });
    } finally { f.close(); }
  });
});
