import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { AlipayAccountService } from "../src/alipay-accounts/service.ts";
import { AlipayAccountStore } from "../src/alipay-accounts/store.ts";
import { createApp } from "../src/http/app.ts";
import { OrderService } from "../src/orders/service.ts";
import {
  financialHeaders,
  login,
  postFinancial,
  PUBLIC_ORIGIN,
  responseData,
  responseErrorCode,
} from "./reconciliation-http-fixture.ts";
import { createSitePaymentFixture } from "./site-payment-fixture.ts";

const audit = { actorId: "admin", requestId: "manual-confirmation-http", remoteAddressHash: "0".repeat(64) };

describe("manual receipt confirmation HTTP", () => {
  it("scopes confirmation to the website and replays the same operation idempotently", async () => {
    const f = await createSitePaymentFixture();
    try {
      const accountStore = new AlipayAccountStore(f.database, f.config.masterKey);
      const accountService = new AlipayAccountService({ store: accountStore });
      const account = accountStore.create({
        name: "手动收款账号",
        enabled: true,
        code_payload: "https://qr.alipay.com/manual-http-test",
        environment: "PRODUCTION",
        app_id: null,
        confirmation_mode: "MANUAL",
      }, audit);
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
      const orders = new OrderService(
        f.database,
        () => f.settings.instanceSnapshot(),
        f.now,
        f.sites,
        site.clientId,
        { accounts: () => accountStore.snapshots(), available: () => true },
      );
      const app = createApp({
        ...f,
        orders,
        alipayAccounts: accountService,
        accountHealth: () => ({ state: "manual", lastSuccessAt: null, lastErrorCode: null, collectionReady: true }),
        startedAt: new Date(),
        clock: f.now,
      });
      const created = orders.create({
        idempotency_key: "manual-http-order",
        merchant_order_no: "manual-http-order",
        amount_cents: 8_800,
        product_name: "手动确认接口测试",
      }).order;
      const auth = await login(app);

      const operationId = randomUUID();
      const path = `/api/admin/v1/sites/${encodeURIComponent(site.clientId)}/orders/${encodeURIComponent(created.orderId)}/actions/confirm-receipt`;
      const body = {
        operation_id: operationId,
        received_amount_cents: created.payableAmountCents + 3,
        note: "手机账单：08:15 到账",
      };
      const confirmed = await app.request(path, { method: "POST", headers: financialHeaders(auth), body: JSON.stringify(body) });
      assert.equal(confirmed.status, 200);
      const confirmedData = await responseData<{
        order: { payment: { status: string; basis: string }; manual_confirmation: { received_amount_cents: number; note: string | null } | null };
        confirmation: { received_amount_cents: number; note: string | null; paid_at: string };
        replayed: boolean;
      }>(confirmed);
      assert.equal(confirmedData.replayed, false);
      assert.equal(confirmedData.order.payment.status, "CONFIRMED");
      assert.equal(confirmedData.order.payment.basis, "MANUAL");
      assert.equal(confirmedData.order.manual_confirmation?.received_amount_cents, created.payableAmountCents + 3);
      assert.equal(confirmedData.order.manual_confirmation?.note, "手机账单：08:15 到账");
      assert.equal(confirmedData.confirmation.received_amount_cents, created.payableAmountCents + 3);

      const replay = await app.request(path, { method: "POST", headers: financialHeaders(auth), body: JSON.stringify(body) });
      assert.equal(replay.status, 200);
      assert.equal((await responseData<{ replayed: boolean }>(replay)).replayed, true);

      const wrongSite = await app.request(
        `/api/admin/v1/sites/${encodeURIComponent(randomUUID())}/orders/${encodeURIComponent(created.orderId)}/actions/confirm-receipt`,
        { method: "POST", headers: financialHeaders(auth), body: JSON.stringify({ ...body, operation_id: randomUUID() }) },
      );
      assert.equal(wrongSite.status, 404);

      const global = await app.request(
        `/api/admin/v1/orders/${encodeURIComponent(created.orderId)}/actions/confirm-receipt`,
        { method: "POST", headers: financialHeaders(auth), body: JSON.stringify({ ...body, operation_id: randomUUID() }) },
      );
      assert.equal(global.status, 409);
      assert.equal(await responseErrorCode(global), "manual_confirmation_conflict");
    } finally { f.close(); }
  });

  it("rejects a manual receipt for an automatically reconciled order", async () => {
    const f = await createSitePaymentFixture();
    try {
      const app = createApp({ ...f, startedAt: new Date(), clock: f.now });
      const site = f.createSite("自动查账网站");
      const created = f.orders.forSite(site.clientId).create({
        idempotency_key: "auto-http-order",
        merchant_order_no: "auto-http-order",
        amount_cents: 6_600,
        product_name: "自动查账接口测试",
      }).order;
      const auth = await login(app);
      const response = await postFinancial(
        app,
        `/api/admin/v1/sites/${encodeURIComponent(site.clientId)}/orders/${encodeURIComponent(created.orderId)}/actions/confirm-receipt`,
        auth,
        { operation_id: randomUUID(), received_amount_cents: created.payableAmountCents },
      );
      assert.equal(response.status, 422);
      assert.equal(await responseErrorCode(response), "manual_confirmation_not_available");
      assert.equal(PUBLIC_ORIGIN, "http://localhost:6190");
    } finally { f.close(); }
  });
});
