import { LIVE_NOTIFICATION_TARGET } from "./live-target.ts";

// These expressions use the internal delivery, target, outbox and orders aliases.
// Legacy or partially built databases may not have the manual confirmation table,
// so callers that cannot guarantee schema 53 pass false and keep the prior rule.
function revokedEpayConfirmationSql(hasManualConfirmations: boolean): string {
  return `(target.target_format != 'NATIVE_JSON_V1' AND (
  orders.payment_status != 'CONFIRMED' OR NOT (
    EXISTS (SELECT 1 FROM payment_matches AS confirmation
             WHERE confirmation.created_by_operation_id = outbox.financial_operation_id
               AND confirmation.status = 'SETTLED')
    ${hasManualConfirmations ? `OR EXISTS (SELECT 1 FROM manual_payment_confirmations AS manual_confirmation
                WHERE manual_confirmation.financial_operation_id = outbox.financial_operation_id)` : ""}
  )
))`;
}

const HAS_SUCCESSOR = `EXISTS (
  SELECT 1 FROM webhook_deliveries AS successor
   WHERE successor.predecessor_delivery_id = delivery.delivery_id
)`;

const FAILED_NOTIFICATION_STATUS = `(delivery.status IN ('RETRY_WAIT', 'DEAD_LETTER')
  OR (delivery.status = 'LEASED' AND delivery.attempt_count >= 1 AND delivery.last_error_code IS NOT NULL))`;

export function actionableNotificationFailureSql(hasManualConfirmations = true): string {
  return `(${FAILED_NOTIFICATION_STATUS}
  AND ${LIVE_NOTIFICATION_TARGET}
  AND NOT ${revokedEpayConfirmationSql(hasManualConfirmations)} AND NOT ${HAS_SUCCESSOR})`;
}

export function endedNotificationFailureSql(hasManualConfirmations = true): string {
  return `(delivery.status = 'ACKNOWLEDGED'
  OR NOT ${LIVE_NOTIFICATION_TARGET}
  OR ${revokedEpayConfirmationSql(hasManualConfirmations)} OR ${HAS_SUCCESSOR})`;
}

export function activeNotificationFailureSql(hasManualConfirmations = true): string {
  return `(${actionableNotificationFailureSql(hasManualConfirmations)} AND NOT EXISTS (
  SELECT 1 FROM admin_work_item_states AS reminder
   WHERE reminder.kind = 'NOTIFICATION_FAILURE' AND reminder.item_id = delivery.delivery_id
     AND reminder.ignored = 1
))`;
}

export const ACTIONABLE_NOTIFICATION_FAILURE = actionableNotificationFailureSql(true);
export const ENDED_NOTIFICATION_FAILURE = endedNotificationFailureSql(true);
export const ACTIVE_NOTIFICATION_FAILURE = activeNotificationFailureSql(true);
