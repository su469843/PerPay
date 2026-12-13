/**
 * Migration 53: accounts may confirm payments manually instead of querying the
 * Alipay provider statement. A manual receipt is a first-class administrator
 * operation so the order event, merchant notification and archive all keep
 * their existing evidence chain, without inventing provider ledger facts.
 */
export const MANUAL_CONFIRMATION_SCHEMA_SQL = `
PRAGMA defer_foreign_keys = ON;

ALTER TABLE alipay_accounts ADD COLUMN confirmation_mode TEXT NOT NULL DEFAULT 'AUTO'
  CHECK (confirmation_mode IN ('AUTO', 'MANUAL'));

-- Multi-account profiles link their real provider namespace through
-- collection_profile_provider_accounts; the copied column stayed 'primary'.
-- Manual accounts have no provider binding, so rebuild the table with an
-- account-scoped namespace constraint instead of faking a provider identity.
CREATE TEMP TABLE perpay_v53_collection_profiles AS SELECT * FROM collection_profiles;
DROP TABLE collection_profiles;

CREATE TABLE collection_profiles (
  profile_id TEXT PRIMARY KEY CHECK (length(profile_id) = 36),
  version INTEGER NOT NULL UNIQUE CHECK (version >= 1),
  provider_account_key TEXT NOT NULL CHECK (
    length(provider_account_key) BETWEEN 1 AND 128 AND
    provider_account_key GLOB '[A-Za-z0-9]*' AND
    provider_account_key NOT GLOB '*[^A-Za-z0-9._:-]*'
  ),
  code_payload TEXT NOT NULL CHECK (
    length(code_payload) >= 8 AND
    length(CAST(code_payload AS BLOB)) <= 2331
  ),
  payload_fingerprint TEXT NOT NULL CHECK (
    length(payload_fingerprint) = 64 AND
    payload_fingerprint = lower(payload_fingerprint) AND
    payload_fingerprint NOT GLOB '*[^0-9a-f]*'
  ),
  profile_fingerprint TEXT NOT NULL UNIQUE CHECK (
    length(profile_fingerprint) = 64 AND
    profile_fingerprint = lower(profile_fingerprint) AND
    profile_fingerprint NOT GLOB '*[^0-9a-f]*'
  ),
  evidence_policy TEXT NOT NULL CHECK (evidence_policy = 'UNIQUE_AMOUNT_AUTO'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  alipay_account_id TEXT NOT NULL DEFAULT 'default'
) STRICT;

INSERT INTO collection_profiles(
  profile_id, version, provider_account_key, code_payload, payload_fingerprint,
  profile_fingerprint, evidence_policy, created_at, alipay_account_id
)
SELECT
  profile_id, version, provider_account_key, code_payload, payload_fingerprint,
  profile_fingerprint, evidence_policy, created_at, alipay_account_id
FROM perpay_v53_collection_profiles;

DROP TABLE perpay_v53_collection_profiles;

CREATE INDEX collection_profiles_payload_fingerprint_idx
ON collection_profiles(payload_fingerprint);

CREATE TRIGGER collection_profiles_no_update
BEFORE UPDATE ON collection_profiles
BEGIN
  SELECT RAISE(ABORT, 'collection profiles are immutable');
END;

CREATE TRIGGER collection_profiles_no_delete
BEFORE DELETE ON collection_profiles
BEGIN
  SELECT RAISE(ABORT, 'collection profiles are immutable');
END;

-- A manual receipt is declared by an administrator, not observed from the
-- provider statement, so it carries an order but no ledger entry.
CREATE TEMP TABLE perpay_v53_financial_operations AS SELECT * FROM financial_operations;
DROP TABLE financial_operations;

CREATE TABLE financial_operations (
  financial_operation_id TEXT PRIMARY KEY CHECK (length(financial_operation_id) = 36),
  operation_key TEXT NOT NULL UNIQUE CHECK (
    length(operation_key) BETWEEN 1 AND 128 AND
    instr(operation_key, char(0)) = 0
  ),
  request_fingerprint TEXT NOT NULL CHECK (
    length(request_fingerprint) = 64 AND
    request_fingerprint = lower(request_fingerprint) AND
    request_fingerprint NOT GLOB '*[^0-9a-f]*'
  ),
  request_json TEXT NOT NULL CHECK (
    json_valid(request_json) AND
    json_type(request_json) = 'object' AND
    length(CAST(request_json AS BLOB)) <= 8192
  ),
  operation_type TEXT NOT NULL CHECK (
    operation_type IN (
      'AUTO_SETTLEMENT', 'SUPERSEDE_CANDIDATE',
      'MANUAL_SETTLEMENT', 'MANUAL_CONFIRMATION', 'REVERSE_SETTLEMENT', 'RECORD_REFUND'
    )
  ),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('SYSTEM', 'ADMIN')),
  actor_id TEXT CHECK (
    actor_id IS NULL OR
    (length(actor_id) BETWEEN 1 AND 128 AND instr(actor_id, char(0)) = 0)
  ),
  order_id TEXT REFERENCES payment_orders(order_id),
  ledger_entry_id TEXT REFERENCES ledger_entries(ledger_entry_id),
  reverses_operation_id TEXT UNIQUE REFERENCES financial_operations(financial_operation_id),
  reason TEXT CHECK (
    reason IS NULL OR
    (length(reason) BETWEEN 1 AND 512 AND instr(reason, char(0)) = 0)
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK (
    (actor_type = 'SYSTEM' AND actor_id IS NULL) OR
    (actor_type = 'ADMIN' AND actor_id IS NOT NULL)
  ),
  CHECK (
    (operation_type = 'REVERSE_SETTLEMENT' AND reverses_operation_id IS NOT NULL) OR
    (operation_type != 'REVERSE_SETTLEMENT' AND reverses_operation_id IS NULL)
  ),
  CHECK (
    operation_type IN ('RECORD_REFUND', 'MANUAL_CONFIRMATION') OR
    (order_id IS NOT NULL AND ledger_entry_id IS NOT NULL)
  ),
  CHECK (
    operation_type != 'MANUAL_CONFIRMATION' OR
    (order_id IS NOT NULL AND ledger_entry_id IS NULL)
  )
) STRICT;

INSERT INTO financial_operations(
  financial_operation_id, operation_key, request_fingerprint, request_json,
  operation_type, actor_type, actor_id, order_id, ledger_entry_id,
  reverses_operation_id, reason, created_at
)
SELECT
  financial_operation_id, operation_key, request_fingerprint, request_json,
  operation_type, actor_type, actor_id, order_id, ledger_entry_id,
  reverses_operation_id, reason, created_at
FROM perpay_v53_financial_operations;

DROP TABLE perpay_v53_financial_operations;

CREATE INDEX financial_operations_order_idx
ON financial_operations(order_id, created_at, financial_operation_id);

CREATE INDEX financial_operations_entry_idx
ON financial_operations(ledger_entry_id, created_at, financial_operation_id);

CREATE TRIGGER financial_operations_valid_insert
BEFORE INSERT ON financial_operations
WHEN
  (
    NEW.operation_type IN ('AUTO_SETTLEMENT', 'SUPERSEDE_CANDIDATE') AND
    NEW.actor_type != 'SYSTEM'
  ) OR
  (
    NEW.operation_type IN (
      'MANUAL_SETTLEMENT', 'MANUAL_CONFIRMATION', 'REVERSE_SETTLEMENT', 'RECORD_REFUND'
    ) AND
    NEW.actor_type != 'ADMIN'
  ) OR
  (
    NEW.operation_type = 'MANUAL_CONFIRMATION' AND
    (NEW.order_id IS NULL OR NEW.ledger_entry_id IS NOT NULL)
  ) OR
  (
    NEW.reverses_operation_id IS NOT NULL AND
    NOT EXISTS (
      SELECT 1
        FROM financial_operations AS original
       WHERE original.financial_operation_id = NEW.reverses_operation_id
         AND original.operation_type IN ('AUTO_SETTLEMENT', 'MANUAL_SETTLEMENT')
         AND original.order_id = NEW.order_id
         AND original.ledger_entry_id = NEW.ledger_entry_id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'financial operation actor or reversal is invalid');
END;

CREATE TRIGGER financial_operations_no_update
BEFORE UPDATE ON financial_operations
BEGIN
  SELECT RAISE(ABORT, 'financial operations are append-only');
END;

CREATE TRIGGER financial_operations_no_delete
BEFORE DELETE ON financial_operations
BEGIN
  SELECT RAISE(ABORT, 'financial operations are append-only');
END;

CREATE TRIGGER financial_operations_reason_required
BEFORE INSERT ON financial_operations
WHEN NEW.actor_type = 'ADMIN'
  AND NEW.operation_type NOT IN ('MANUAL_SETTLEMENT', 'MANUAL_CONFIRMATION')
  AND NEW.reason IS NULL
BEGIN
  SELECT RAISE(ABORT, 'financial operation reason is required');
END;

CREATE TRIGGER financial_operations_archived_identity_guard
BEFORE INSERT ON financial_operations
WHEN EXISTS (
  SELECT 1 FROM archived_operation_keys
   WHERE operation_kind = 'FINANCIAL' AND operation_id = NEW.financial_operation_id
)
BEGIN
  SELECT RAISE(ABORT, 'archived financial operation identity cannot be reused');
END;

CREATE TRIGGER disputed_manual_settlement_reason
BEFORE INSERT ON financial_operations
WHEN NEW.operation_type = 'MANUAL_SETTLEMENT' AND NEW.reason IS NULL
  AND EXISTS (SELECT 1 FROM payment_orders WHERE order_id = NEW.order_id AND payment_status = 'DISPUTED')
BEGIN
  SELECT RAISE(ABORT, 'disputed settlement requires a review reason');
END;

-- The notification worker treats manual confirmation like a settlement for the
-- purpose of proving that the order was still confirmed when the event fired.
DROP TRIGGER outbox_events_valid_insert;
CREATE TRIGGER outbox_events_valid_insert
BEFORE INSERT ON outbox_events
WHEN NOT EXISTS (
  SELECT 1
    FROM payment_orders AS orders
    JOIN financial_operations AS operation
      ON operation.financial_operation_id = NEW.financial_operation_id
   WHERE orders.order_id = NEW.aggregate_id
     AND orders.version = NEW.aggregate_version
     AND orders.updated_at = NEW.created_at
     AND operation.order_id = NEW.aggregate_id
     AND (
       (NEW.event_type = 'PAYMENT_CONFIRMED' AND orders.payment_status = 'CONFIRMED'
         AND operation.operation_type IN ('AUTO_SETTLEMENT', 'MANUAL_SETTLEMENT', 'MANUAL_CONFIRMATION')) OR
       (NEW.event_type = 'PAYMENT_DISPUTED' AND orders.payment_status = 'DISPUTED'
         AND operation.operation_type = 'REVERSE_SETTLEMENT') OR
       (NEW.event_type = 'REFUND_UPDATED' AND orders.refund_status IN ('PARTIAL', 'FULL')
         AND operation.operation_type = 'RECORD_REFUND')
     )
)
BEGIN
  SELECT RAISE(ABORT, 'outbox event must match the committed order operation');
END;

CREATE TABLE manual_payment_confirmations (
  confirmation_id TEXT PRIMARY KEY CHECK (length(confirmation_id) = 36),
  order_id TEXT NOT NULL UNIQUE REFERENCES payment_orders(order_id),
  financial_operation_id TEXT NOT NULL UNIQUE REFERENCES financial_operations(financial_operation_id),
  received_amount_cents INTEGER NOT NULL CHECK (
    received_amount_cents BETWEEN 1 AND 9999999999
  ),
  paid_at INTEGER NOT NULL CHECK (paid_at >= 0),
  note TEXT CHECK (
    note IS NULL OR
    (length(note) BETWEEN 1 AND 512 AND instr(note, char(0)) = 0)
  ),
  actor_id TEXT NOT NULL CHECK (
    length(actor_id) BETWEEN 1 AND 128 AND instr(actor_id, char(0)) = 0
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK (paid_at <= created_at)
) STRICT;

CREATE INDEX manual_payment_confirmations_paid_idx
ON manual_payment_confirmations(paid_at, confirmation_id);

CREATE TRIGGER manual_payment_confirmations_no_update
BEFORE UPDATE ON manual_payment_confirmations
BEGIN
  SELECT RAISE(ABORT, 'manual payment confirmations are append-only');
END;

CREATE TRIGGER manual_payment_confirmations_no_delete
BEFORE DELETE ON manual_payment_confirmations
BEGIN
  SELECT RAISE(ABORT, 'manual payment confirmations are append-only');
END;
`;
