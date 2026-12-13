import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AppDatabase } from "./database.ts";
import {
  manualConfirmationOperationEvidence,
  manualConfirmationOperationFingerprint,
  outboxPayloadFingerprint,
} from "../reconciliation/model.ts";
import { orderEventDetailsFingerprint } from "../orders/model.ts";

export type ManualConfirmationErrorCode =
  | "manual_confirmation_not_found"
  | "manual_confirmation_not_available"
  | "manual_confirmation_not_eligible"
  | "manual_confirmation_conflict"
  | "manual_confirmation_amount_invalid"
  | "manual_confirmation_paid_at_invalid";

export class ManualConfirmationError extends Error {
  readonly code: ManualConfirmationErrorCode;
  constructor(code: ManualConfirmationErrorCode, message: string) {
    super(message);
    this.name = "ManualConfirmationError";
    this.code = code;
  }
}

export interface ManualConfirmationInput {
  readonly orderId: string;
  readonly expectedClientId?: string | undefined;
  readonly operationId: string;
  readonly receivedAmountCents: number;
  readonly paidAt: number;
  readonly note: string | null;
  readonly actorId: string;
  readonly now?: number | undefined;
}

export interface ManualConfirmation {
  readonly confirmationId: string;
  readonly orderId: string;
  readonly financialOperationId: string;
  readonly receivedAmountCents: number;
  readonly paidAt: number;
  readonly note: string | null;
  readonly actorId: string;
  readonly createdAt: number;
}

export interface ManualConfirmationResult {
  readonly confirmation: ManualConfirmation;
  readonly orderVersion: number;
  readonly replayed: boolean;
}

const MAX_RECEIVED_AMOUNT_CENTS = 9_999_999_999;
const MAX_NOTE_CHARACTERS = 500;
const PAID_AT_FUTURE_TOLERANCE_MILLISECONDS = 2 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface OrderRow {
  readonly order_id: string;
  readonly api_client_id: string;
  readonly alipay_account_id: string;
  readonly merchant_order_no: string;
  readonly product_name: string;
  readonly note: string | null;
  readonly requested_amount_cents: number | bigint;
  readonly payable_amount_cents: number | bigint;
  readonly currency: string;
  readonly payment_status: string;
  readonly payment_basis: string;
  readonly refund_status: string;
  readonly received_amount_cents: number | bigint | null;
  readonly version: number | bigint;
  readonly created_at: number | bigint;
  readonly updated_at: number | bigint;
}

interface ConfirmationRow {
  readonly confirmation_id: string;
  readonly order_id: string;
  readonly financial_operation_id: string;
  readonly received_amount_cents: number | bigint;
  readonly paid_at: number | bigint;
  readonly note: string | null;
  readonly actor_id: string;
  readonly created_at: number | bigint;
}

const CONFIRMATION_COLUMNS = `confirmation_id, order_id, financial_operation_id, received_amount_cents,
  paid_at, note, actor_id, created_at`;

function asSafeInteger(value: number | bigint, label: string): number {
  const result = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(result)) throw new Error(`${label} is not a safe integer`);
  return result;
}

export function mapManualConfirmation(row: ConfirmationRow): ManualConfirmation {
  return Object.freeze({
    confirmationId: row.confirmation_id,
    orderId: row.order_id,
    financialOperationId: row.financial_operation_id,
    receivedAmountCents: asSafeInteger(row.received_amount_cents, "manual received amount"),
    paidAt: asSafeInteger(row.paid_at, "manual paid time"),
    note: row.note,
    actorId: row.actor_id,
    createdAt: asSafeInteger(row.created_at, "manual confirmation time"),
  });
}

export function readManualConfirmation(
  database: AppDatabase,
  orderId: string,
): ManualConfirmation | null {
  return database.read(connection => {
    if (!manualConfirmationTableExists(connection)) return null;
    const row = connection
      .prepare(`SELECT ${CONFIRMATION_COLUMNS} FROM manual_payment_confirmations WHERE order_id = ?`)
      .get(orderId) as unknown as ConfirmationRow | undefined;
    return row ? mapManualConfirmation(row) : null;
  });
}

export function confirmManualPayment(
  database: AppDatabase,
  input: ManualConfirmationInput,
): ManualConfirmationResult {
  if (!UUID_PATTERN.test(input.operationId)) {
    throw new ManualConfirmationError("manual_confirmation_conflict", "确认收款的操作编号无效，请重试。");
  }
  if (!Number.isSafeInteger(input.receivedAmountCents) ||
    input.receivedAmountCents < 1 || input.receivedAmountCents > MAX_RECEIVED_AMOUNT_CENTS) {
    throw new ManualConfirmationError("manual_confirmation_amount_invalid", "实收金额须为有效的正整数金额。");
  }
  if (!Number.isSafeInteger(input.paidAt) || input.paidAt < 0) {
    throw new ManualConfirmationError("manual_confirmation_paid_at_invalid", "付款时间无效，请重新选择。");
  }
  const note = normalizeNote(input.note);
  if (note === undefined) {
    throw new ManualConfirmationError("manual_confirmation_not_eligible", `备注最多 ${MAX_NOTE_CHARACTERS} 个字。`);
  }
  return database.write(connection => {
    if (!manualConfirmationTableExists(connection)) {
      throw new ManualConfirmationError("manual_confirmation_not_available", "当前数据库版本不支持手动确认收款，请先完成升级。");
    }
    const order = connection
      .prepare(`SELECT order_id, api_client_id, alipay_account_id, merchant_order_no, product_name,
                       note, requested_amount_cents, payable_amount_cents, currency,
                       payment_status, payment_basis, refund_status, received_amount_cents,
                       version, created_at, updated_at
                  FROM payment_orders WHERE order_id = ?`)
      .get(input.orderId) as unknown as OrderRow | undefined;
    if (!order || (input.expectedClientId !== undefined && order.api_client_id !== input.expectedClientId)) {
      throw new ManualConfirmationError("manual_confirmation_not_found", "没有找到这笔订单。");
    }
    const account = connection
      .prepare("SELECT confirmation_mode FROM alipay_accounts WHERE account_id = ? AND deleted_at IS NULL")
      .get(order.alipay_account_id) as { confirmation_mode: string } | undefined;
    if (account?.confirmation_mode !== "MANUAL") {
      throw new ManualConfirmationError("manual_confirmation_not_available", "这个收款账号未使用手动确认模式。");
    }

    const physicalNow = input.now ?? Date.now();
    const now = Math.max(physicalNow, asSafeInteger(order.updated_at, "order updated time"));
    const existing = connection
      .prepare(`SELECT ${CONFIRMATION_COLUMNS} FROM manual_payment_confirmations WHERE order_id = ?`)
      .get(order.order_id) as unknown as ConfirmationRow | undefined;
    if (existing) {
      const confirmation = mapManualConfirmation(existing);
      if (confirmation.financialOperationId === input.operationId &&
        confirmation.receivedAmountCents === input.receivedAmountCents &&
        confirmation.note === note &&
        Math.abs(confirmation.paidAt - input.paidAt) <= PAID_AT_FUTURE_TOLERANCE_MILLISECONDS) {
        return Object.freeze({
          confirmation,
          orderVersion: asSafeInteger(order.version, "order version"),
          replayed: true,
        });
      }
      if (confirmation.financialOperationId === input.operationId) {
        throw new ManualConfirmationError("manual_confirmation_conflict", "确认收款的金额、时间或备注与原请求不一致。");
      }
      throw new ManualConfirmationError("manual_confirmation_conflict", "这笔订单已经手动确认过收款。");
    }
    const reusedOperation = connection
      .prepare("SELECT operation_type FROM financial_operations WHERE financial_operation_id = ? OR operation_key = ?")
      .get(input.operationId, `admin:${input.operationId}`) as { operation_type: string } | undefined;
    if (reusedOperation) {
      throw new ManualConfirmationError("manual_confirmation_conflict", "确认收款的操作编号已用于其他资金操作。");
    }
    if (order.payment_status !== "UNPAID") {
      throw new ManualConfirmationError(
        "manual_confirmation_conflict",
        order.payment_status === "DISPUTED" ? "订单处于争议状态，请先核对流水或撤销争议。" : "这笔订单已经确认过收款。",
      );
    }
    if (connection.prepare("SELECT 1 FROM payment_matches WHERE order_id = ? AND status = 'SETTLED'").get(order.order_id)) {
      throw new ManualConfirmationError("manual_confirmation_conflict", "这笔订单已经关联了支付宝收款记录。");
    }
    if (input.paidAt > physicalNow + PAID_AT_FUTURE_TOLERANCE_MILLISECONDS) {
      throw new ManualConfirmationError("manual_confirmation_paid_at_invalid", "付款时间不能晚于当前时间。");
    }
    if (input.paidAt < asSafeInteger(order.created_at, "order created time")) {
      throw new ManualConfirmationError("manual_confirmation_paid_at_invalid", "付款时间不能早于订单创建时间。");
    }
    const paidAt = Math.min(input.paidAt, now);

    const confirmationId = randomUUID();
    const evidenceInput = {
      actorId: input.actorId,
      orderId: order.order_id,
      confirmationId,
      receivedAmountCents: input.receivedAmountCents,
      paidAt,
      note,
    };
    const evidenceJson = JSON.stringify(manualConfirmationOperationEvidence(evidenceInput));
    const requestFingerprint = manualConfirmationOperationFingerprint(evidenceInput);
    const inserted = Number(connection
      .prepare(`INSERT INTO financial_operations(
                   financial_operation_id, operation_key, request_fingerprint, request_json,
                   operation_type, actor_type, actor_id, order_id, ledger_entry_id,
                   reverses_operation_id, reason, created_at
                 ) VALUES (?, ?, ?, ?, 'MANUAL_CONFIRMATION', 'ADMIN', ?, ?, NULL, NULL, ?, ?)`)
      .run(
        input.operationId,
        `admin:${input.operationId}`,
        requestFingerprint,
        evidenceJson,
        input.actorId,
        order.order_id,
        note,
        now,
      ).changes);
    if (inserted !== 1) throw new Error("manual confirmation operation insert did not change exactly one row");

    const nextVersion = asSafeInteger(order.version, "order version") + 1;
    const updated = Number(connection
      .prepare(`UPDATE payment_orders
                   SET payment_status = 'CONFIRMED', payment_basis = 'MANUAL',
                       received_amount_cents = ?, updated_at = ?, version = version + 1
                 WHERE order_id = ? AND version = ? AND payment_status = 'UNPAID'`)
      .run(input.receivedAmountCents, now, order.order_id, order.version).changes);
    if (updated !== 1) throw new ManualConfirmationError("manual_confirmation_conflict", "订单状态已经变化，请刷新后重试。");

    const confirmationInserted = Number(connection
      .prepare(`INSERT INTO manual_payment_confirmations(
                   confirmation_id, order_id, financial_operation_id, received_amount_cents,
                   paid_at, note, actor_id, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(confirmationId, order.order_id, input.operationId, input.receivedAmountCents, paidAt, note, input.actorId, now).changes);
    if (confirmationInserted !== 1) throw new Error("manual confirmation insert did not change exactly one row");

    const eventDetails = {
      financial_operation_id: input.operationId,
      manual_confirmation_id: confirmationId,
      evidence_type: "MANUAL",
      received_amount_cents: input.receivedAmountCents,
      paid_at: paidAt,
      ...(note === null ? {} : { note }),
    };
    const detailsJson = JSON.stringify(eventDetails);
    connection
      .prepare(`INSERT INTO order_events(
                   event_id, order_id, sequence, event_type, occurred_at,
                   details_json, details_fingerprint
                 ) VALUES (?, ?, ?, 'PAYMENT_CONFIRMED', ?, ?, ?)`)
      .run(randomUUID(), order.order_id, nextVersion, now, detailsJson, orderEventDetailsFingerprint(detailsJson))
      .changes;

    const outboxEventId = randomUUID();
    const payloadJson = JSON.stringify({
      schema: "perpay:outbox-event:v2",
      event_id: outboxEventId,
      event_type: "PAYMENT_CONFIRMED",
      financial_operation_id: input.operationId,
      order_id: order.order_id,
      merchant_order_no: order.merchant_order_no,
      product_name: order.product_name,
      note: order.note,
      requested_amount_cents: asSafeInteger(order.requested_amount_cents, "requested amount"),
      payable_amount_cents: asSafeInteger(order.payable_amount_cents, "payable amount"),
      received_amount_cents: input.receivedAmountCents,
      currency: order.currency,
      payment_status: "CONFIRMED",
      payment_basis: "MANUAL",
      refund_status: order.refund_status,
      event_details: eventDetails,
      order_version: nextVersion,
      occurred_at: now,
    });
    connection
      .prepare(`INSERT INTO outbox_events(
                   outbox_event_id, financial_operation_id, aggregate_type,
                   aggregate_id, aggregate_version, event_type, payload_json,
                   payload_fingerprint, created_at
                 ) VALUES (?, ?, 'PAYMENT_ORDER', ?, ?, 'PAYMENT_CONFIRMED', ?, ?, ?)`)
      .run(outboxEventId, input.operationId, order.order_id, nextVersion, payloadJson, outboxPayloadFingerprint(payloadJson), now)
      .changes;

    return Object.freeze({
      confirmation: Object.freeze({
        confirmationId,
        orderId: order.order_id,
        financialOperationId: input.operationId,
        receivedAmountCents: input.receivedAmountCents,
        paidAt,
        note,
        actorId: input.actorId,
        createdAt: now,
      }),
      orderVersion: nextVersion,
      replayed: false,
    });
  });
}

function manualConfirmationTableExists(connection: DatabaseSync): boolean {
  return Boolean(connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'manual_payment_confirmations'").get());
}

/** Returns undefined when the note exceeds the stored contract. */
function normalizeNote(value: string | null): string | null | undefined {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (Array.from(trimmed).length > MAX_NOTE_CHARACTERS) return undefined;
  if (trimmed.includes("\u0000")) return undefined;
  return trimmed;
}
