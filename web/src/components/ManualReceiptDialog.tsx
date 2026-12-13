import { useId, useRef, useState } from "react";
import { refreshOperationalData } from "@/api/client";
import { useWorkspaceApi } from "@/workspace";
import { result, type AdminOrderDetail } from "@/api/client";
import { useOperationKey } from "@/lib/idempotency";
import { useFixedOperation } from "@/lib/fixed-operation";
import { useOperationNavigation } from "@/drafts";
import { money } from "@/lib/format";
import { ErrorNotice } from "@/components/request-state";
import { OperationRecoveryNotice } from "@/components/operation-recovery-notice";
import { OperationNavigationDialog } from "@/components/operation-navigation-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/admin-dialog";

/** Local datetime-local value without seconds, matching the admin's clock. */
function localDateTimeInput(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

function parseAmountCents(value: string): number | null {
  const trimmed = value.trim();
  if (!/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,2})?$/.test(trimmed)) return null;
  const cents = Math.round(Number(trimmed) * 100);
  return Number.isSafeInteger(cents) && cents >= 1 && cents <= 9_999_999_999 ? cents : null;
}

export function ManualReceiptDialog({
  order,
  onClose,
  onSuccess,
  finalFocus,
}: {
  order: AdminOrderDetail;
  onClose: () => void;
  onSuccess: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const api = useWorkspaceApi();
  const amountId = useId();
  const paidAtId = useId();
  const noteId = useId();
  const hintId = useId();
  const amountField = useRef<HTMLInputElement>(null);
  const paidAtField = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const initialAmount = (order.payable_amount_cents / 100).toFixed(2);
  const [amount, setAmount] = useState(initialAmount);
  const [paidAt, setPaidAt] = useState(() => localDateTimeInput(new Date()));
  const [note, setNote] = useState("");
  const [validation, setValidation] = useState<{ field: "amount" | "paid_at" | "note"; message: string } | null>(null);
  const operationKey = useOperationKey();
  const mutation = useFixedOperation({
    execute: (input: { operationId: string; receivedAmountCents: number; paidAt: string | null; note: string | null }, signal) =>
      result(api.confirmAdministratorManualReceipt({
        path: { orderId: order.order_id },
        body: {
          operation_id: input.operationId,
          received_amount_cents: input.receivedAmountCents,
          ...(input.paidAt === null ? {} : { paid_at: input.paidAt }),
          note: input.note,
        },
        signal,
      })),
    onSuccess,
  });
  const navigation = useOperationNavigation(
    mutation.isPending || !!mutation.recovery,
    () => mutation.isBusy() || !!mutation.recovery,
  );
  const needsRefresh = mutation.conflict || !!mutation.recovery;
  const received = parseAmountCents(amount);
  const difference = received === null ? null : received - order.payable_amount_cents;

  function close() {
    if (mutation.isBusy()) return;
    onClose();
    if (needsRefresh) void refreshOperationalData();
  }
  function validate(): { receivedAmountCents: number; paidAt: string | null; note: string | null } | null {
    if (received === null) {
      setValidation({ field: "amount", message: "请输入有效的实收金额，最多两位小数。" });
      amountField.current?.focus();
      return null;
    }
    const parsed = new Date(paidAt);
    if (!paidAt || !Number.isFinite(parsed.getTime())) {
      setValidation({ field: "paid_at", message: "请选择有效的付款时间。" });
      paidAtField.current?.focus();
      return null;
    }
    const normalizedNote = note.trim();
    if (Array.from(normalizedNote).length > 500) {
      setValidation({ field: "note", message: "备注最多 500 个字。" });
      return null;
    }
    // A freshly defaulted "now" follows the server clock; only an explicitly
    // adjusted time is sent as receipt evidence.
    const paidAtValue = Math.abs(parsed.getTime() - Date.now()) < 5 * 60 * 1000 ? null : parsed.toISOString();
    return { receivedAmountCents: received, paidAt: paidAtValue, note: normalizedNote === "" ? null : normalizedNote };
  }
  function submit() {
    if (mutation.isBusy() || mutation.conflict) return;
    if (mutation.recovery) {
      mutation.submit(mutation.recovery);
      return;
    }
    const value = validate();
    if (!value) return;
    setValidation(null);
    mutation.submit({
      operationId: operationKey(value),
      ...value,
    });
  }
  const fieldError = (field: "amount" | "paid_at" | "note"): string | undefined =>
    validation?.field === field ? validation.message : undefined;
  const describedBy = (field: "amount" | "paid_at" | "note") => fieldError(field) ? `${hintId}-${field}` : undefined;

  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (!open) {
          if (mutation.isBusy()) event.cancel();
          else close();
        }
      }}
    >
      <DialogContent
        ref={content}
        showCloseButton={!mutation.isPending}
        finalFocus={needsRefresh || navigation.blocked ? () => document.getElementById("main-content") ?? finalFocus?.() ?? null : finalFocus}
      >
        <DialogHeader>
          <DialogTitle>确认已收款</DialogTitle>
          <DialogDescription>
            请先在手机支付宝账单中核对这笔款项，再确认收款。确认后订单将标记为已支付，并通知业务网站。
          </DialogDescription>
        </DialogHeader>
        <form className="contents" noValidate onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <FieldGroup className="-mx-4 min-h-0 w-auto overflow-y-auto px-4 pb-1">
            {mutation.recovery && (
              <OperationRecoveryNotice
                operationId={mutation.recovery.operationId}
                conflict={mutation.conflict}
                error={mutation.error}
                focusOnError={!navigation.blocked}
              />
            )}
            <Field data-invalid={!!fieldError("amount")} data-disabled={mutation.isPending || undefined}>
              <FieldLabel htmlFor={amountId}>实收金额</FieldLabel>
              <Input
                ref={amountField}
                id={amountId}
                name="received_amount"
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                disabled={mutation.isPending}
                readOnly={!!mutation.recovery}
                aria-invalid={!!fieldError("amount")}
                aria-describedby={describedBy("amount")}
                onChange={(event) => {
                  if (mutation.isBusy() || mutation.recovery) return;
                  setAmount(event.target.value);
                  setValidation(null);
                  if (!mutation.conflict) mutation.reset();
                }}
              />
              <FieldDescription>
                应付 {money(order.payable_amount_cents)}
                {difference !== null && difference !== 0 && (
                  <> · 差额 {difference > 0 ? "多收 " : "少收 "}{money(Math.abs(difference))}</>
                )}
              </FieldDescription>
              {mutation.recovery
                ? <FieldDescription id={`${hintId}-amount`}>重试沿用原金额与付款时间。</FieldDescription>
                : fieldError("amount") && <FieldError id={`${hintId}-amount`}>{fieldError("amount")}</FieldError>}
            </Field>
            <Field data-invalid={!!fieldError("paid_at")} data-disabled={mutation.isPending || undefined}>
              <FieldLabel htmlFor={paidAtId}>付款时间</FieldLabel>
              <Input
                ref={paidAtField}
                id={paidAtId}
                name="paid_at"
                type="datetime-local"
                value={paidAt}
                disabled={mutation.isPending}
                readOnly={!!mutation.recovery}
                aria-invalid={!!fieldError("paid_at")}
                aria-describedby={describedBy("paid_at")}
                onChange={(event) => {
                  if (mutation.isBusy() || mutation.recovery) return;
                  setPaidAt(event.target.value);
                  setValidation(null);
                  if (!mutation.conflict) mutation.reset();
                }}
              />
              <FieldDescription>手机账单上显示的到账时间；保持当前时间即按服务器时间记录。</FieldDescription>
              {!mutation.recovery && fieldError("paid_at") && <FieldError id={`${hintId}-paid_at`}>{fieldError("paid_at")}</FieldError>}
            </Field>
            <Field data-invalid={!!fieldError("note")} data-disabled={mutation.isPending || undefined}>
              <FieldLabel htmlFor={noteId}>备注（可选）</FieldLabel>
              <Textarea
                id={noteId}
                name="note"
                rows={3}
                maxLength={500}
                value={note}
                disabled={mutation.isPending}
                readOnly={!!mutation.recovery}
                aria-invalid={!!fieldError("note")}
                aria-describedby={describedBy("note")}
                placeholder="例如：手机账单尾号、付款人备注等"
                onChange={(event) => {
                  if (mutation.isBusy() || mutation.recovery) return;
                  setNote(event.target.value);
                  setValidation(null);
                  if (!mutation.conflict) mutation.reset();
                }}
              />
              {!mutation.recovery && fieldError("note") && <FieldError id={`${hintId}-note`}>{fieldError("note")}</FieldError>}
            </Field>
            {!mutation.recovery && <ErrorNotice error={mutation.error} />}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={mutation.isPending}>
              {needsRefresh ? "关闭并刷新" : "取消"}
            </Button>
            {!mutation.conflict && (
              <Button type="submit" disabled={mutation.isPending}>
                {mutation.isPending && <Spinner aria-hidden="true" data-icon="inline-start" />}
                {mutation.recovery ? "重试上一次操作" : "确认已收款"}
              </Button>
            )}
          </DialogFooter>
        </form>
        <OperationNavigationDialog
          navigation={navigation}
          operationId={mutation.submitted?.operationId}
          pending={mutation.isPending}
          finalFocus={() => content.current}
          onLeave={() => {
            mutation.stopWaiting();
            void refreshOperationalData();
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
