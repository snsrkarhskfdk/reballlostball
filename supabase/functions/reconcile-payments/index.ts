import {
  HttpError,
  ProviderError,
  cleanString,
  constantTimeEqual,
  decryptSensitiveJson,
  safeIsoDate,
  sha256Hex,
  stableStringify,
} from "../_shared/core.ts";
import { jsonResponse, publicErrorResponse, readJson, safeLog } from "../_shared/http.ts";
import {
  normalizedProviderResult,
  normalizeRefundReceiveAccount,
  paymentKeyEnvironment,
  paymentProvider,
} from "../_shared/payments.ts";
import { rpc, supabaseUrl } from "../_shared/supabase.ts";

type ReconcileJob = {
  paymentId?: string;
  leaseToken?: string;
  orderNo?: string;
  paymentKey?: string;
  amount?: number;
  orderStatus?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  hasActiveCancel?: boolean;
  cancelAttemptKey?: string;
  cancelReason?: string;
  cancelSensitiveCiphertext?: string;
  cancelAmount?: number;
  canceledAmountBefore?: number;
  cancelReconcileAttempts?: number;
  paymentReconcileAttempts?: number;
  paymentEnvironment?: string;
};

type NormalizedProviderPayment = ReturnType<typeof normalizedProviderResult>;
type AppliedProviderState = "applied" | "processed" | "busy";

const MAX_CANCEL_RECONCILE_ATTEMPTS = 8;
const MAX_BATCH = 3;
// 75 s transport, 15 s Toss timeout and 15 s for the final DB write/response.
// Use both clocks to notice suspension or a backwards wall-clock adjustment.
const LAST_PROVIDER_START_MS = 45_000;

async function finish(job: ReconcileJob, nextSeconds: number, errorCode: string | null = null): Promise<void> {
  await rpc("complete_payment_reconciliation_env_v1", {
    p_key_environment: paymentKeyEnvironment(),
    p_payment_id: job.paymentId,
    p_lease_token: job.leaseToken,
    p_next_seconds: nextSeconds,
    p_error_code: errorCode,
  });
}

function cancelBackoffSeconds(attempts: number): number {
  return Math.min(1800, 60 * (2 ** Math.max(0, Math.min(5, attempts - 1))));
}

async function markCancellationReview(job: ReconcileJob, errorCode: string): Promise<void> {
  await rpc("mark_payment_cancellation_review_env_v1", {
    p_key_environment: paymentKeyEnvironment(),
    p_order_no: job.orderNo,
    p_idempotency_key: job.cancelAttemptKey,
    p_error_code: errorCode,
  });
}

async function applyAuthoritativeState(
  job: ReconcileJob,
  authoritative: NormalizedProviderPayment,
): Promise<AppliedProviderState> {
  const orderNo = cleanString(job.orderNo, 64).toUpperCase();
  const paymentKey = cleanString(job.paymentKey, 200);
  const fingerprint = await sha256Hex(stableStringify({
    paymentKey,
    status: authoritative.status,
    amount: authoritative.amount,
    canceledAmount: authoritative.canceledAmount,
    transactionId: authoritative.transactionId,
    approvedAt: authoritative.approvedAt,
    virtualDueAt: authoritative.virtualDueAt,
    orderStatus: cleanString(job.orderStatus, 40),
    paymentStatus: cleanString(job.paymentStatus, 40),
    hasActiveCancel: Boolean(job.hasActiveCancel),
  }));
  const claim = await rpc<{ eventId?: string; processed?: boolean; processing?: boolean }>("claim_payment_webhook_env_v1", {
    p_key_environment: paymentKeyEnvironment(),
    p_order_no: orderNo,
    p_event_type: "PAYMENT_STATUS_RECONCILE",
    p_dedupe_key: `reconcile:${fingerprint}`,
    p_safe_payload: authoritative.safePayload,
  });
  if (claim.processing) return "busy";
  if (claim.processed) return "processed";
  const eventId = cleanString(claim.eventId, 36);
  if (!eventId) throw new HttpError(500, "RECONCILE_EVENT_CLAIM_FAILED", "Reconciliation event claim failed");
  await rpc("apply_payment_webhook_env_v1", {
    p_key_environment: paymentKeyEnvironment(),
    p_event_id: eventId,
    p_order_no: orderNo,
    p_payment_key: paymentKey,
    p_amount: authoritative.amount,
    p_canceled_amount: authoritative.canceledAmount,
    p_provider_status: authoritative.status,
    p_transaction_id: authoritative.transactionId || null,
    p_approval_no: authoritative.approvalNo || null,
    p_approved_at: safeIsoDate(authoritative.approvedAt),
    p_virtual_due_at: safeIsoDate(authoritative.virtualDueAt),
    p_webhook_secret_hash: authoritative.secret ? await sha256Hex(authoritative.secret) : null,
    p_safe_payload: authoritative.safePayload,
  });
  return "applied";
}

// Local fixtures only. No hosted deployment accepts a reusable scheduler header.
function assertLocalTestSecret(req: Request): void {
  const expected = Deno.env.get("PAYMENT_RECONCILE_SECRET") || "";
  const supplied = req.headers.get("x-reball-reconcile-secret") || "";
  if (expected.length < 32 || supplied.length > 512 || !constantTimeEqual(expected, supplied)) {
    throw new HttpError(403, "RECONCILE_DENIED", "Payment reconciliation access denied");
  }
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", "POST required");
    const started = performance.now();
    const wallStart = Date.now();
    const outOfTime = () => {
      const wallElapsed = Date.now() - wallStart;
      return wallElapsed < 0 || Math.max(wallElapsed, performance.now() - started) >= LAST_PROVIDER_START_MS;
    };
    const body = await readJson(req, 4 * 1024);
    const requestedLimit = Number(body.limit ?? MAX_BATCH);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(MAX_BATCH, requestedLimit)) : MAX_BATCH;
    const provider = paymentProvider();
    const keyEnvironment = paymentKeyEnvironment();
    // The queue is observable. Authority comes only from a matching, unexpired,
    // owner-created DB intent. It can drive exactly one fixed batch and no other work.
    const expectedProject = keyEnvironment === "TEST" ? "aohziyemqxfhpbbqpicx" : "qbftalhhyfcndanrcwpy";
    const apiUrl = supabaseUrl();
    const host = new URL(apiUrl).hostname;
    const manualLocalTest = keyEnvironment === "TEST" && !Deno.env.get("DENO_DEPLOYMENT_ID")
      && !Deno.env.get("SB_REGION") && Object.keys(body).every(key => key === "limit")
      && (["localhost", "127.0.0.1", "[::1]", "kong"].includes(host) || host.endsWith(".test"));
    if (manualLocalTest) {
      assertLocalTestSecret(req);
    } else {
      if (apiUrl !== `https://${expectedProject}.supabase.co`
          || Deno.env.get("SB_REGION") !== "ap-northeast-2"
          || req.headers.has("x-reball-reconcile-secret")
          || body.schedulerEnvironment !== keyEnvironment || body.schedulerProjectRef !== expectedProject
          || body.limit !== MAX_BATCH || Object.keys(body).length !== 4
          || typeof body.dispatchId !== "string"
          || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.dispatchId)) {
        throw new HttpError(403, "RECONCILE_TARGET_DENIED", "Reconciliation destination rejected");
      }
      const consumed = await rpc<boolean>("consume_reconcile_dispatch_v1", {
        p_dispatch_id: body.dispatchId,
        p_project_ref: expectedProject,
        p_environment: keyEnvironment,
      });
      if (consumed !== true) throw new HttpError(403, "RECONCILE_DENIED", "Payment reconciliation access denied");
    }
    // UNKNOWN and other-environment jobs are deferred in SQL with an operator-visible reason.
    const jobs = await rpc<ReconcileJob[]>("claim_payment_reconciliation_env_v1", {
      p_limit: limit,
      p_lease_seconds: 300,
      p_key_environment: keyEnvironment,
    });
    if (!Array.isArray(jobs) || jobs.length > limit) {
      throw new HttpError(503, "INVALID_RECONCILE_BATCH", "Invalid reconciliation batch");
    }
    let reconciled = 0;
    let deferred = 0;
    let failed = 0;

    for (const job of jobs) {
      const orderNo = cleanString(job.orderNo, 64).toUpperCase();
      const paymentKey = cleanString(job.paymentKey, 200);
      const amount = Number(job.amount);
      try {
        if (job.paymentEnvironment !== keyEnvironment) {
          await finish(job, 3600, job.paymentEnvironment === "UNKNOWN"
            ? "PAYMENT_ENVIRONMENT_UNKNOWN" : "PAYMENT_ENVIRONMENT_MISMATCH");
          deferred += 1;
          continue;
        }
        if (!job.paymentId || !job.leaseToken || !orderNo || paymentKey.length < 6
            || !Number.isSafeInteger(amount) || amount < 1) {
          throw new HttpError(422, "INVALID_RECONCILE_JOB", "Invalid reconciliation job");
        }
        if (outOfTime()) {
          await finish(job, 120, "RECONCILE_TIME_BUDGET");
          deferred += 1;
          continue;
        }
        let authoritative = normalizedProviderResult(await provider.get(paymentKey));
        if (authoritative.paymentKey !== paymentKey || authoritative.orderId !== orderNo
            || authoritative.amount !== amount
            || (authoritative.status === "CANCELED" && authoritative.canceledAmount !== amount)) {
          throw new HttpError(409, "RECONCILE_PROVIDER_MISMATCH", "Provider reconciliation mismatch");
        }

        const cancelAttempts = Number(job.cancelReconcileAttempts) || 0;
        if (new Set(["READY", "IN_PROGRESS"]).has(authoritative.status)) {
          if (job.hasActiveCancel && cancelAttempts >= MAX_CANCEL_RECONCILE_ATTEMPTS) {
            await markCancellationReview(job, "CANCELLATION_PROVIDER_NOT_SETTLED");
          } else {
            await finish(job, 120);
          }
          deferred += 1;
          continue;
        }
        if (job.hasActiveCancel && new Set(["DONE", "WAITING_FOR_DEPOSIT"]).has(authoritative.status)) {
          const attemptKey = cleanString(job.cancelAttemptKey, 300);
          const cancelReason = cleanString(job.cancelReason, 200);
          const cancelAmount = Number(job.cancelAmount);
          const canceledAmountBefore = Number(job.canceledAmountBefore) || 0;
          const sensitiveCiphertext = cleanString(job.cancelSensitiveCiphertext, 4096);
          const requiresRefundAccount = job.paymentMethod === "virtual_account"
            && authoritative.status === "DONE";
          let refundReceiveAccount: ReturnType<typeof normalizeRefundReceiveAccount> = null;
          if (sensitiveCiphertext) {
            const decrypted = await decryptSensitiveJson(
              Deno.env.get("PAYMENT_REFUND_DATA_KEY") || "",
              sensitiveCiphertext,
            );
            refundReceiveAccount = normalizeRefundReceiveAccount(decrypted);
          }
          if (requiresRefundAccount && !refundReceiveAccount) {
            const applied = await applyAuthoritativeState(job, authoritative);
            if (applied === "busy") {
              await finish(job, 60, "WEBHOOK_EVENT_BUSY");
              deferred += 1;
              continue;
            }
            await markCancellationReview(job, "REFUND_ACCOUNT_REQUIRED_AFTER_DEPOSIT");
            deferred += 1;
            continue;
          }
          if (!Number.isSafeInteger(cancelAttempts) || cancelAttempts < 1
              || cancelAttempts > MAX_CANCEL_RECONCILE_ATTEMPTS
              || attemptKey.length < 16 || cancelReason.length < 2
              || !Number.isSafeInteger(cancelAmount) || cancelAmount < 1
              || !Number.isSafeInteger(canceledAmountBefore) || canceledAmountBefore < 0
              || canceledAmountBefore + cancelAmount !== amount
              || authoritative.canceledAmount !== canceledAmountBefore) {
            await markCancellationReview(job, "INVALID_CANCELLATION_RETRY_STATE");
            deferred += 1;
            continue;
          }
          // A successful provider GET is not an authorization to replay. A stale
          // worker cannot submit a new cancellation or modify the next lease.
          if (outOfTime()) {
            await finish(job, 120, "RECONCILE_TIME_BUDGET");
            deferred += 1;
            continue;
          }
          const checkedAt = performance.now();
          const checkedWall = Date.now();
          const currentLease = await rpc<boolean>("verify_reconciliation_retry_env_v1", {
            p_payment_id: job.paymentId,
            p_lease_token: job.leaseToken,
            p_idempotency_key: attemptKey,
            p_key_environment: keyEnvironment,
          });
          // The RPC requires 30 s of runway. Discard a slow answer, retaining
          // more than the 15 s provider timeout before the lease can expire.
          const wallDelay = Date.now() - checkedWall;
          if (currentLease !== true || wallDelay < 0 || wallDelay >= 10_000
              || performance.now() - checkedAt >= 10_000 || outOfTime()) {
            deferred += 1;
            continue;
          }
          try {
            const retried = normalizedProviderResult(await provider.cancel({
              paymentKey,
              cancelReason,
              cancelAmount,
              idempotencyKey: attemptKey,
              refundReceiveAccount: refundReceiveAccount || undefined,
            }));
            if (retried.paymentKey !== paymentKey || retried.orderId !== orderNo || retried.amount !== amount) {
              throw new HttpError(409, "CANCEL_RETRY_PROVIDER_MISMATCH", "Provider cancellation retry mismatch");
            }
            if (retried.status === "CANCELED") {
              if (retried.canceledAmount !== canceledAmountBefore + cancelAmount) {
                throw new HttpError(409, "CANCEL_RETRY_AMOUNT_MISMATCH", "Provider cancellation total mismatch");
              }
              await rpc("finalize_payment_cancellation_env_v1", {
                p_key_environment: paymentKeyEnvironment(),
                p_order_no: orderNo,
                p_idempotency_key: attemptKey,
                p_cancel_amount: cancelAmount,
                p_expected_canceled_total: canceledAmountBefore + cancelAmount,
                p_reason: cancelReason,
                p_safe_payload: retried.safePayload,
              });
              reconciled += 1;
              continue;
            }
            authoritative = retried;
          } catch (error) {
            const code = error instanceof ProviderError ? error.code : error instanceof HttpError ? error.code : "CANCEL_RETRY_UNKNOWN";
            if (error instanceof ProviderError && error.definitive) {
              await rpc("fail_payment_cancellation_env_v1", {
                p_key_environment: paymentKeyEnvironment(),
                p_order_no: orderNo,
                p_idempotency_key: attemptKey,
                p_error_code: code,
                p_safe_error: "결제 취소가 거절되었습니다.",
                p_definitive: true,
              });
              reconciled += 1;
              continue;
            }
            if (cancelAttempts >= MAX_CANCEL_RECONCILE_ATTEMPTS) {
              await markCancellationReview(job, code);
            } else {
              await finish(job, cancelBackoffSeconds(cancelAttempts), code);
            }
            deferred += 1;
            continue;
          }
          if (new Set(["READY", "IN_PROGRESS", "DONE", "WAITING_FOR_DEPOSIT"]).has(authoritative.status)) {
            if (cancelAttempts >= MAX_CANCEL_RECONCILE_ATTEMPTS) {
              await markCancellationReview(job, "CANCELLATION_NOT_FINAL");
            } else {
              await finish(job, cancelBackoffSeconds(cancelAttempts), "CANCELLATION_NOT_FINAL");
            }
            deferred += 1;
            continue;
          }
        }

        const applied = await applyAuthoritativeState(job, authoritative);
        if (applied === "busy") {
          await finish(job, 60, "WEBHOOK_EVENT_BUSY");
          deferred += 1;
          continue;
        }
        if (applied === "processed") {
          const nextSeconds = authoritative.status === "WAITING_FOR_DEPOSIT"
            ? 900
            : job.hasActiveCancel && authoritative.status === "PARTIAL_CANCELED" ? 120 : 0;
          await finish(job, nextSeconds).catch(() => undefined);
        }
        reconciled += 1;
      } catch (error) {
        failed += 1;
        const code = error instanceof HttpError || error instanceof ProviderError
          ? error.code
          : "RECONCILE_PROVIDER_ERROR";
        const cancelAttempts = Number(job.cancelReconcileAttempts) || 0;
        if (job.hasActiveCancel && cancelAttempts >= MAX_CANCEL_RECONCILE_ATTEMPTS) {
          await markCancellationReview(job, code).catch(() => undefined);
        } else {
          await finish(job, job.hasActiveCancel ? cancelBackoffSeconds(cancelAttempts) : 300, code).catch(() => undefined);
        }
      }
    }

    return jsonResponse(req, { claimed: jobs.length, reconciled, deferred, failed });
  } catch (error) {
    if (!(error instanceof HttpError)) safeLog("reconcile-payments", req, "UNEXPECTED_ERROR");
    return publicErrorResponse(req, error, "Payment reconciliation failed");
  }
});
