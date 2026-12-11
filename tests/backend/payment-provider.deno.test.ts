import {
  decryptSensitiveJson,
  encryptSensitiveJson,
  hmacSha256Hex,
  ProviderError,
  sanitizeProviderPayload,
  sha256Hex,
} from "../../supabase/functions/_shared/core.ts";
import {
  normalizedProviderResult,
  normalizeRefundReceiveAccount,
  paymentConfirmationDisposition,
  paymentKeyEnvironment,
  paymentKeyEnvironmentOrNull,
  paymentProvider,
  shippablePaymentEnvironments,
  tossClientKey,
  providerFailureIsDefinitive,
} from "../../supabase/functions/_shared/payments.ts";
import {
  type EdgeHandler,
  invokeJson,
  jsonResult,
  requestJson,
  supabaseRpcName,
  withEnvironment,
  withFetchMock,
} from "./edge-handler-harness.ts";
import { rpc } from "../../supabase/functions/_shared/supabase.ts";
import { verifyCaptcha } from "../../supabase/functions/_shared/security.ts";
import { handler as adminMembersHandler } from "./edge-handlers/admin-members.ts";
import { handler as authAssistHandler } from "./edge-handlers/auth-assist.ts";
import { handler as getOrderHandler } from "./edge-handlers/get-order.ts";
import { handler as guestOrderLookupHandler } from "./edge-handlers/guest-order-lookup.ts";
import { handler as loginHandler } from "./edge-handlers/login-with-identifier.ts";
import { handler as paymentConfirmHandler } from "./edge-handlers/payment-confirm.ts";
import { handler as paymentWebhookHandler } from "./edge-handlers/payment-webhook.ts";
import { handler as signupHandler } from "./edge-handlers/signup-with-login-id.ts";
import { handler as paymentCancelHandler } from "./edge-handlers/payment-cancel.ts";
import { handler as reconcileHandler } from "./edge-handlers/reconcile-payments.ts";
import { handler as adminShippingHandler } from "./edge-handlers/admin-shipping.ts";
import { handler as adminOrdersPageHandler } from "./edge-handlers/admin-orders-page.ts";
import { handler as adminConsoleHandler } from "./edge-handlers/admin-console.ts";
import { handler as adminOpsExtraHandler } from "./edge-handlers/admin-ops-extra.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual(
  actual: unknown,
  expected: unknown,
  message: string,
): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${message}\nexpected: ${expectedJson}\nactual:   ${actualJson}`,
    );
  }
}

const EDGE_ENV = {
  SUPABASE_URL: "https://supabase.test",
  SUPABASE_ANON_KEY: "test-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  PAYMENT_PROVIDER: "mock",
  DENO_ENV: "test",
  AUTH_RATE_LIMIT_PEPPER: "test-rate-limit-pepper-at-least-32-bytes",
  GUEST_ORDER_TOKEN_SECRET: "test-guest-token-secret-at-least-32-bytes",
  ALLOWED_ORIGINS: "http://localhost:3000",
} as const;

const edgeHandlers = new Map<string, EdgeHandler>([
  ["admin-members", adminMembersHandler],
  ["auth-assist", authAssistHandler],
  ["get-order", getOrderHandler],
  ["guest-order-lookup", guestOrderLookupHandler],
  ["login-with-identifier", loginHandler],
  ["payment-confirm", paymentConfirmHandler],
  ["payment-webhook", paymentWebhookHandler],
  ["signup-with-login-id", signupHandler],
  ["payment-cancel", paymentCancelHandler],
  ["reconcile-payments", reconcileHandler],
  ["admin-shipping", adminShippingHandler],
  ["admin-orders-page", adminOrdersPageHandler],
  ["admin-console", adminConsoleHandler],
]);

Deno.test("Supabase secret API keys stay in apikey while legacy service JWTs retain Bearer auth", async () => {
  const secretKey = "sb_" + "secret_test-service-key";
  await withEnvironment({
    SUPABASE_URL: "https://supabase.test",
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: secretKey }),
    SUPABASE_SERVICE_ROLE_KEY: "legacy-value-must-not-win",
  }, async () => {
    await withFetchMock((request) => {
      assert(
        request.headers.get("apikey") === secretKey,
        "new secret key was not sent as apikey",
      );
      assert(
        !request.headers.has("authorization"),
        "opaque secret key was incorrectly sent as a Bearer JWT",
      );
      return jsonResult({ ok: true });
    }, async () => {
      await rpc("test_service_key_v1", {});
    });
  });

  const legacyJwt = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature";
  await withEnvironment({
    SUPABASE_URL: "https://supabase.test",
    SUPABASE_SECRET_KEYS: null,
    SUPABASE_SERVICE_ROLE_KEY: legacyJwt,
  }, async () => {
    await withFetchMock((request) => {
      assert(
        request.headers.get("apikey") === legacyJwt,
        "legacy service key was not sent as apikey",
      );
      assert(
        request.headers.get("authorization") === `Bearer ${legacyJwt}`,
        "legacy service JWT lost Bearer authorization",
      );
      return jsonResult({ ok: true });
    }, async () => {
      await rpc("test_legacy_service_key_v1", {});
    });
  });
});

async function edgeHandler(name: string): Promise<EdgeHandler> {
  const handler = edgeHandlers.get(name);
  if (!handler) throw new Error(`No captured Edge handler: ${name}`);
  return handler;
}

async function withEdgeMocks<T>(
  responder: (request: Request) => Response | Promise<Response>,
  run: () => Promise<T>,
  extraEnv: Record<string, string | null> = {},
): Promise<T> {
  return await withEnvironment({ ...EDGE_ENV, ...extraEnv }, async () => {
    return await withFetchMock(responder, run);
  });
}

function rpcOnlyResponder(
  rpc: (
    name: string,
    body: Record<string, unknown>,
    request: Request,
  ) => unknown | Promise<unknown>,
  other?: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    const name = supabaseRpcName(request);
    if (name) {
      return jsonResult(await rpc(name, await requestJson(request), request));
    }
    if (other) return await other(request);
    throw new Error(
      `Unexpected HTTP request: ${request.method} ${request.url}`,
    );
  };
}

Deno.test("mock provider covers success, failure, virtual account, cancel, and partial ledger", async () => {
  const previousProvider = Deno.env.get("PAYMENT_PROVIDER");
  const previousEnvironment = Deno.env.get("DENO_ENV");
  Deno.env.set("PAYMENT_PROVIDER", "mock");
  Deno.env.set("DENO_ENV", "test");
  try {
    const provider = paymentProvider();
    const success = normalizedProviderResult(
      await provider.confirm({
        paymentKey: "mock-success-key",
        orderId: "RB-MOCK-SUCCESS",
        amount: 18000,
        idempotencyKey: "confirm_mock_success_123456",
        scenario: "success",
      }),
    );
    assert(
      success.status === "DONE" && success.amount === 18000,
      "mock success was not DONE",
    );

    const waiting = normalizedProviderResult(
      await provider.confirm({
        paymentKey: "mock-waiting-key",
        orderId: "RB-MOCK-WAITING",
        amount: 22000,
        idempotencyKey: "confirm_mock_waiting_123456",
        scenario: "waiting",
      }),
    );
    assert(
      waiting.status === "WAITING_FOR_DEPOSIT" && Boolean(waiting.virtualDueAt),
      "virtual account due date is missing",
    );

    let rejected = false;
    try {
      await provider.confirm({
        paymentKey: "mock-failure-key",
        orderId: "RB-MOCK-FAILURE",
        amount: 12000,
        idempotencyKey: "confirm_mock_failure_123456",
        scenario: "failure",
      });
    } catch (error) {
      rejected = error instanceof ProviderError && error.definitive;
    }
    assert(rejected, "definitive mock failure was not surfaced");

    const canceled = normalizedProviderResult(
      await provider.cancel({
        paymentKey: "mock-success-key",
        cancelReason: "test cancellation",
        cancelAmount: 18000,
        idempotencyKey: "cancel_mock_success_123456",
        scenario: "success",
      }),
    );
    assert(
      canceled.status === "CANCELED" && canceled.canceledAmount === 18000,
      "mock cancellation ledger is wrong",
    );

    const partial = normalizedProviderResult({
      paymentKey: "partial-key",
      orderId: "RB-PARTIAL",
      totalAmount: 20000,
      balanceAmount: 12000,
      status: "PARTIAL_CANCELED",
      cancels: [{ cancelAmount: 3000 }, { cancelAmount: 5000 }],
    });
    assert(
      partial.canceledAmount === 8000,
      "partial cancellation cumulative amount is wrong",
    );
  } finally {
    if (previousProvider == null) Deno.env.delete("PAYMENT_PROVIDER");
    else Deno.env.set("PAYMENT_PROVIDER", previousProvider);
    if (previousEnvironment == null) Deno.env.delete("DENO_ENV");
    else Deno.env.set("DENO_ENV", previousEnvironment);
  }
});

Deno.test("mock payments fail closed unless the runtime is explicitly non-production", async () => {
  await withEnvironment({ PAYMENT_PROVIDER: "mock", DENO_ENV: null }, async () => {
    let rejected = false;
    try {
      paymentProvider();
    } catch (error) {
      rejected = error instanceof Error && error.message.includes("outside explicit non-production");
    }
    assert(rejected, "missing DENO_ENV enabled the mock payment provider");
  });
  await withEnvironment({ PAYMENT_PROVIDER: "mock", DENO_ENV: "production" }, async () => {
    let rejected = false;
    try {
      paymentProvider();
    } catch (error) {
      rejected = error instanceof Error && error.message.includes("outside explicit non-production");
    }
    assert(rejected, "production enabled the mock payment provider");
  });
});

Deno.test("confirmation dispositions keep nonterminal and cancellation states in reconciliation", () => {
  for (const status of ["DONE", "WAITING_FOR_DEPOSIT"]) {
    assert(
      paymentConfirmationDisposition(status) === "success",
      `${status} was not successful`,
    );
  }
  for (
    const status of ["READY", "IN_PROGRESS", "CANCELED", "PARTIAL_CANCELED"]
  ) {
    assert(
      paymentConfirmationDisposition(status) === "reconcile",
      `${status} was incorrectly finalized as failed`,
    );
  }
  for (const status of ["ABORTED", "EXPIRED"]) {
    assert(
      paymentConfirmationDisposition(status) === "terminal_failure",
      `${status} was not terminal`,
    );
  }
});

Deno.test("provider retryable errors never finalize an idempotent request as failed", () => {
  for (
    const [status, code] of [
      [409, "IDEMPOTENT_REQUEST_PROCESSING"],
      [400, "PROVIDER_ERROR"],
      [403, "FORBIDDEN_CONSECUTIVE_REQUEST"],
      [400, "ALREADY_PROCESSED_PAYMENT"],
      [400, "ALREADY_CANCELED_PAYMENT"],
      [408, "REQUEST_TIMEOUT"],
      [425, "TOO_EARLY"],
      [429, "TOO_MANY_REQUESTS"],
      [500, "UNKNOWN_SERVER_ERROR"],
    ] as const
  ) {
    assert(
      !providerFailureIsDefinitive(status, code),
      `${status} ${code} was incorrectly definitive`,
    );
  }
  assert(
    providerFailureIsDefinitive(400, "INVALID_REQUEST"),
    "a permanent validation error was not definitive",
  );
  assert(
    providerFailureIsDefinitive(401, "UNAUTHORIZED_KEY"),
    "an authorization error was not definitive",
  );
});

Deno.test("virtual-account refund details are validated, encrypted, and redacted", async () => {
  const secret =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const account = normalizeRefundReceiveAccount({
    bank: "88",
    accountNumber: "1234567890",
    holderName: "홍길동",
  });
  assert(account !== null, "valid refund account was rejected");
  const ciphertext = await encryptSensitiveJson(secret, account);
  assert(ciphertext.startsWith("v1."), "ciphertext version is missing");
  assert(
    !ciphertext.includes(account.accountNumber) &&
      !ciphertext.includes(account.holderName),
    "ciphertext leaked plaintext",
  );
  const decrypted = normalizeRefundReceiveAccount(
    await decryptSensitiveJson(secret, ciphertext),
  );
  assert(
    JSON.stringify(decrypted) === JSON.stringify(account),
    "encrypted refund account did not round-trip",
  );
  const sanitized = sanitizeProviderPayload({
    virtualAccount: { refundReceiveAccount: account },
    status: "CANCELED",
  }) as Record<string, unknown>;
  assert(
    !JSON.stringify(sanitized).includes(account.accountNumber),
    "safe provider payload leaked account number",
  );
  assert(
    !JSON.stringify(sanitized).includes(account.holderName),
    "safe provider payload leaked holder name",
  );
  let rejected = false;
  try {
    normalizeRefundReceiveAccount({
      bank: "88",
      accountNumber: "123-456",
      holderName: "홍길동",
    });
  } catch {
    rejected = true;
  }
  assert(rejected, "hyphenated refund account was accepted");
});

Deno.test("payment-confirm HTTP flow handles mock success once and returns the idempotent result on retry", async () => {
  const handler = await edgeHandler("payment-confirm");
  const claims: Record<string, unknown>[] = [];
  let finalized = false;
  let finalizeCount = 0;
  const responder = rpcOnlyResponder(async (name, body) => {
    if (name === "assert_order_payment_environment_v1") {
      return "TEST"; // mock provider = TEST server key; the SQL guard compares the order
    }
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "claim_payment_confirmation_v1") {
      claims.push(body);
      return {
        totalKrw: 18_000,
        paymentMethod: "card",
        alreadyFinalized: finalized,
        attemptStatus: finalized ? "succeeded" : "started",
        status: finalized ? "paid" : "payment_auth_started",
        paymentStatus: finalized ? "done" : "in_progress",
      };
    }
    if (name === "finalize_payment_confirmation_v1") {
      finalizeCount += 1;
      finalized = true;
      assert(
        body.p_provider_status === "DONE",
        "mock success did not finalize from provider DONE",
      );
      assert(body.p_amount === 18_000, "server finalization amount changed");
      return { status: "paid", paymentStatus: "done", orderNo: "RB-MOCK-1001" };
    }
    throw new Error(`Unexpected RPC in payment success: ${name}`);
  });

  await withEdgeMocks(responder, async () => {
    const input = {
      paymentKey: "mock-card-payment-key",
      orderId: "RB-MOCK-1001",
      amount: 18_000,
      guestLookupToken: "guest-lookup-token-for-payment",
      mockScenario: "success",
    };
    const first = await invokeJson(handler, "payment-confirm", input);
    assert(
      first.response.status === 200,
      `mock confirmation failed with ${first.response.status}`,
    );
    assert(
      first.payload.paid === true,
      "DONE confirmation was not exposed as paid",
    );
    assert(
      first.payload.waitingForDeposit === false,
      "card success was marked waiting for deposit",
    );

    const retry = await invokeJson(handler, "payment-confirm", input);
    assert(
      retry.response.status === 200,
      `idempotent retry failed with ${retry.response.status}`,
    );
    assert(
      retry.payload.duplicate === true,
      "second confirmation was not identified as duplicate",
    );
  });

  assert(
    finalizeCount === 1,
    `duplicate confirmation finalized ${finalizeCount} times`,
  );
  assert(
    claims.length === 2,
    "both confirmation requests must pass through the DB claim",
  );
  assert(
    claims[0].p_idempotency_key === claims[1].p_idempotency_key,
    "confirmation retry did not derive a stable idempotency key",
  );
  assert(
    claims[0].p_request_hash === claims[1].p_request_hash,
    "identical confirmation retries did not derive a stable request hash",
  );
});

Deno.test("payment-confirm HTTP flow rejects a tampered amount before provider finalization", async () => {
  const handler = await edgeHandler("payment-confirm");
  const mutationRpcs: string[] = [];
  const responder = rpcOnlyResponder(async (name) => {
    if (name === "assert_order_payment_environment_v1") {
      return "TEST"; // mock provider = TEST server key; the SQL guard compares the order
    }
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "claim_payment_confirmation_v1") {
      return {
        totalKrw: 18_000,
        paymentMethod: "card",
        attemptStatus: "started",
      };
    }
    mutationRpcs.push(name);
    return {};
  });

  await withEdgeMocks(responder, async () => {
    const result = await invokeJson(handler, "payment-confirm", {
      paymentKey: "mock-tampered-payment-key",
      orderId: "RB-MOCK-1002",
      amount: 1,
      guestLookupToken: "guest-lookup-token-for-payment",
      mockScenario: "success",
    });
    assert(
      result.response.status === 409,
      `tampered amount returned ${result.response.status}`,
    );
    assert(
      result.payload.code === "PAYMENT_AMOUNT_MISMATCH",
      "tampered amount had the wrong public error",
    );
  });
  assertEqual(
    mutationRpcs,
    [],
    "tampered amount reached a finalization/failure mutation RPC",
  );
});

Deno.test("payment-confirm HTTP flow records a definitive mock card failure without marking paid", async () => {
  const handler = await edgeHandler("payment-confirm");
  let failureBody: Record<string, unknown> | null = null;
  let finalized = false;
  const responder = rpcOnlyResponder(async (name, body) => {
    if (name === "assert_order_payment_environment_v1") {
      return "TEST"; // mock provider = TEST server key; the SQL guard compares the order
    }
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "claim_payment_confirmation_v1") {
      return {
        totalKrw: 18_000,
        paymentMethod: "card",
        attemptStatus: "started",
      };
    }
    if (name === "fail_payment_confirmation_v1") {
      failureBody = body;
      return {};
    }
    if (name === "finalize_payment_confirmation_v1") {
      finalized = true;
      return {};
    }
    throw new Error(`Unexpected RPC in payment failure: ${name}`);
  });

  await withEdgeMocks(responder, async () => {
    const result = await invokeJson(handler, "payment-confirm", {
      paymentKey: "mock-failed-payment-key",
      orderId: "RB-MOCK-1003",
      amount: 18_000,
      guestLookupToken: "guest-lookup-token-for-payment",
      mockScenario: "failure",
    });
    assert(
      result.response.status === 402,
      `mock failure returned ${result.response.status}`,
    );
    assert(
      result.payload.code === "PAYMENT_REJECTED",
      "mock failure had the wrong public error",
    );
  });
  assert(!finalized, "definitive provider failure reached paid finalization");
  const recordedFailure = failureBody as unknown as
    | Record<string, unknown>
    | null;
  assert(
    recordedFailure?.p_definitive === true,
    "definitive provider failure was stored as retryable",
  );
  assert(
    recordedFailure?.p_error_code === "MOCK_REJECTED",
    "provider failure code was not retained safely",
  );
});

Deno.test("virtual-account webhook moves waiting to deposited and makes a duplicate transmission harmless", async () => {
  const handler = await edgeHandler("payment-webhook");
  const events = new Map<string, { eventId: string; processed: boolean }>();
  const eventKeys = new Map<string, string>();
  const appliedStatuses: string[] = [];
  let nextEvent = 1;
  const responder = rpcOnlyResponder(async (name, body) => {
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "assert_order_payment_environment_v1") {
      assertEqual(body.p_key_environment, "TEST", "mock webhook environment");
      return "TEST";
    }
    if (name === "claim_payment_webhook_v1") {
      const key = String(body.p_dedupe_key);
      const existing = events.get(key);
      if (existing) {
        return {
          eventId: existing.eventId,
          processed: existing.processed,
          duplicate: true,
        };
      }
      const eventId = `00000000-0000-4000-8000-${
        String(nextEvent++).padStart(12, "0")
      }`;
      events.set(key, { eventId, processed: false });
      eventKeys.set(eventId, key);
      return { eventId, processed: false, processing: false, duplicate: false };
    }
    if (name === "apply_payment_webhook_v1") {
      const status = String(body.p_provider_status);
      appliedStatuses.push(status);
      const key = eventKeys.get(String(body.p_event_id));
      assert(Boolean(key), "webhook apply used an unclaimed event");
      events.get(key!)!.processed = true;
      return {
        orderNo: "RB-VIRTUAL-1001",
        status: status === "DONE" ? "paid" : "waiting_for_deposit",
        paymentStatus: status === "DONE" ? "done" : "waiting_for_deposit",
      };
    }
    throw new Error(`Unexpected RPC in webhook flow: ${name}`);
  });

  await withEdgeMocks(responder, async () => {
    const base = {
      eventType: "PAYMENT_STATUS_CHANGED",
      data: {
        paymentKey: "mock-virtual-payment-key",
        orderId: "RB-VIRTUAL-1001",
        totalAmount: 22_000,
        method: "VIRTUAL_ACCOUNT",
      },
    };
    const waiting = await invokeJson(handler, "payment-webhook", {
      ...base,
      data: {
        ...base.data,
        status: "WAITING_FOR_DEPOSIT",
        virtualAccount: { dueDate: "2026-07-12T12:00:00.000Z" },
      },
    }, { "tosspayments-webhook-transmission-id": "transmission-waiting-1" });
    assert(
      waiting.response.status === 200,
      `waiting webhook returned ${waiting.response.status}`,
    );
    assert(
      waiting.payload.status === "waiting_for_deposit",
      "waiting webhook collapsed into paid",
    );

    const depositedBody = {
      ...base,
      data: {
        ...base.data,
        status: "DONE",
        approvedAt: "2026-07-11T12:00:00.000Z",
        transactionKey: "virtual-deposit-transaction",
      },
    };
    const deposited = await invokeJson(
      handler,
      "payment-webhook",
      depositedBody,
      {
        "tosspayments-webhook-transmission-id": "transmission-deposited-1",
      },
    );
    assert(
      deposited.response.status === 200,
      `deposit webhook returned ${deposited.response.status}`,
    );
    assert(
      deposited.payload.status === "done",
      "deposit webhook did not reach provider done state",
    );

    const duplicate = await invokeJson(
      handler,
      "payment-webhook",
      depositedBody,
      {
        "tosspayments-webhook-transmission-id": "transmission-deposited-1",
      },
    );
    assert(
      duplicate.response.status === 200,
      `duplicate webhook returned ${duplicate.response.status}`,
    );
    assert(
      duplicate.payload.duplicate === true,
      "duplicate transmission was not short-circuited",
    );
  });

  assertEqual(
    appliedStatuses,
    ["WAITING_FOR_DEPOSIT", "DONE"],
    "duplicate webhook re-applied a payment transition",
  );
});

Deno.test("get-order HTTP boundary returns self/CS/owner orders and denies other or non-CS operational actors", async () => {
  const handler = await edgeHandler("get-order");
  const identities: Record<string, string> = {
    "member-self-token": "11111111-1111-4111-8111-111111111111",
    "member-other-token": "22222222-2222-4222-8222-222222222222",
    "inventory-token": "33333333-3333-4333-8333-333333333333",
    "payments-token": "44444444-4444-4444-8444-444444444444",
    "cs-token": "55555555-5555-4555-8555-555555555555",
    "owner-token": "66666666-6666-4666-8666-666666666666",
  };
  const allowed = new Set([
    identities["member-self-token"],
    identities["cs-token"],
    identities["owner-token"],
  ]);
  const actorIds: string[] = [];
  const responder = rpcOnlyResponder(async (name, body) => {
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "get_order_v1") {
      const actorId = String(body.p_actor_user_id);
      actorIds.push(actorId);
      assert(
        body.p_guest_token_hash === null,
        "member lookup unexpectedly used a guest token",
      );
      return allowed.has(actorId)
        ? {
          orderNo: "RB-MEMBER-1001",
          status: "paid",
          customer: { name: "허용 사용자" },
        }
        : null;
    }
    throw new Error(`Unexpected RPC in member lookup: ${name}`);
  }, async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/auth/v1/user") {
      const token =
        request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
      const id = identities[token];
      return jsonResult(
        id ? { id, email: `${token}@example.test` } : { status: 401, body: {} },
      );
    }
    throw new Error(
      `Unexpected HTTP request in member lookup: ${request.method} ${request.url}`,
    );
  });

  await withEdgeMocks(responder, async () => {
    for (const token of ["member-self-token", "cs-token", "owner-token"]) {
      const result = await invokeJson(handler, "get-order", {
        orderNo: "RB-MEMBER-1001",
      }, {
        authorization: `Bearer ${token}`,
      });
      assert(
        result.response.status === 200,
        `${token} could not read an allowed full order`,
      );
      assert(
        (result.payload.order as Record<string, unknown>)?.orderNo ===
          "RB-MEMBER-1001",
        "allowed order payload changed",
      );
    }
    for (
      const token of ["member-other-token", "inventory-token", "payments-token"]
    ) {
      const result = await invokeJson(handler, "get-order", {
        orderNo: "RB-MEMBER-1001",
      }, {
        authorization: `Bearer ${token}`,
      });
      assert(
        result.response.status === 404,
        `${token} received another user's full order`,
      );
      assert(
        result.payload.code === "ORDER_NOT_FOUND",
        `${token} denial disclosed a different error`,
      );
    }
  });
  assertEqual(
    actorIds.toSorted(),
    Object.values(identities).toSorted(),
    "Edge lookup did not bind all requests to the authenticated actor",
  );
});

Deno.test("guest order HTTP lookup hashes the capability token and never accepts order number alone", async () => {
  const handler = await edgeHandler("guest-order-lookup");
  const lookupToken = "guest-capability-token-with-high-entropy-1001";
  const expectedHash = await sha256Hex(lookupToken);
  const lookupBodies: Record<string, unknown>[] = [];
  const responder = rpcOnlyResponder(async (name, body) => {
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    if (name === "get_order_v1") {
      lookupBodies.push(body);
      return body.p_guest_token_hash === expectedHash
        ? { orderNo: "RB-GUEST-1001", status: "payment_ready" }
        : null;
    }
    throw new Error(`Unexpected RPC in guest lookup: ${name}`);
  });

  await withEdgeMocks(responder, async () => {
    const found = await invokeJson(handler, "guest-order-lookup", {
      orderNo: "RB-GUEST-1001",
      lookupToken,
    });
    assert(
      found.response.status === 200,
      `valid guest capability returned ${found.response.status}`,
    );
    assert(
      (found.payload.order as Record<string, unknown>)?.orderNo ===
        "RB-GUEST-1001",
      "guest order payload is missing",
    );

    const missingToken = await invokeJson(handler, "guest-order-lookup", {
      orderNo: "RB-GUEST-1001",
    });
    assert(
      missingToken.response.status === 404,
      "order number alone was accepted for guest lookup",
    );
    assert(
      missingToken.payload.code === "ORDER_NOT_FOUND",
      "guest denial exposed lookup details",
    );
  });
  assert(
    lookupBodies.length === 1,
    "tokenless guest request reached trusted lookup",
  );
  assert(
    lookupBodies[0].p_actor_user_id === null,
    "guest lookup supplied an authenticated actor",
  );
  assert(
    lookupBodies[0].p_guest_token_hash === expectedHash,
    "guest capability was not SHA-256 hashed",
  );
  assert(
    !JSON.stringify(lookupBodies[0]).includes(lookupToken),
    "raw guest capability crossed into the DB RPC",
  );
});

Deno.test("admin members HTTP boundary denies customer/inventory/payments and permits only CS/owner", async () => {
  const handler = await edgeHandler("admin-members");
  const actors: Record<string, { id: string; role: string }> = {
    "customer-token": {
      id: "10000000-0000-4000-8000-000000000001",
      role: "customer",
    },
    "inventory-token": {
      id: "10000000-0000-4000-8000-000000000002",
      role: "inventory_manager",
    },
    "payments-token": {
      id: "10000000-0000-4000-8000-000000000003",
      role: "payments_manager",
    },
    "cs-token": {
      id: "10000000-0000-4000-8000-000000000004",
      role: "cs_manager",
    },
    "owner-token": {
      id: "10000000-0000-4000-8000-000000000005",
      role: "owner_admin",
    },
  };
  const profileReads: string[] = [];
  const responder = rpcOnlyResponder(async (name) => {
    if (name === "consume_edge_rate_limit_v1") {
      return { allowed: true, retryAfter: 0 };
    }
    throw new Error(`Unexpected RPC in admin members: ${name}`);
  }, async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/auth/v1/user") {
      const token =
        request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
      return jsonResult(
        actors[token] ? { id: actors[token].id } : { status: 401, body: {} },
      );
    }
    if (url.pathname === "/rest/v1/user_roles") {
      const userFilter = url.searchParams.get("user_id") || "";
      const actor = Object.values(actors).find((candidate) =>
        userFilter === `eq.${candidate.id}`
      );
      return jsonResult(actor ? [{ role: actor.role }] : []);
    }
    if (
      url.pathname === "/rest/v1/profiles" || url.pathname === "/rest/v1/orders"
    ) {
      profileReads.push(url.pathname);
      return jsonResult([]);
    }
    throw new Error(
      `Unexpected HTTP request in admin members: ${request.method} ${request.url}`,
    );
  });

  await withEdgeMocks(responder, async () => {
    for (
      const token of ["customer-token", "inventory-token", "payments-token"]
    ) {
      const result = await invokeJson(handler, "admin-members", {}, {
        authorization: `Bearer ${token}`,
      }, "GET");
      assert(
        result.response.status === 403,
        `${actors[token].role} reached the member PII endpoint`,
      );
    }
    assert(
      profileReads.length === 0,
      "member PII was queried before role denial",
    );

    for (const token of ["cs-token", "owner-token"]) {
      const result = await invokeJson(handler, "admin-members", {}, {
        authorization: `Bearer ${token}`,
      }, "GET");
      assert(
        result.response.status === 200,
        `${actors[token].role} could not use the member support endpoint`,
      );
      assert(
        Array.isArray(result.payload.members),
        `${actors[token].role} did not receive the member list shape`,
      );
    }
  });
  assertEqual(
    profileReads.toSorted(),
    [
      "/rest/v1/profiles",
      "/rest/v1/orders",
      "/rest/v1/profiles",
      "/rest/v1/orders",
    ].toSorted(),
    "allowed member reads changed",
  );
});

Deno.test("auth endpoints throttle caller IP before CAPTCHA and protect subjects only after verification", async () => {
  const cases = [
    {
      edge: "signup-with-login-id",
      scope: "auth_signup",
      subject: "rate.user:rate@example.test",
      limit: 5,
      window: 3600,
      block: 3600,
      body: {
        loginId: "rate.user",
        email: "rate@example.test",
        password: "not-a-real-password",
        captchaToken: "captcha-token-not-evaluated",
        profile: { name: "테스트", phone: "01012345678" },
      },
    },
    {
      edge: "login-with-identifier",
      scope: "auth_login_request",
      subject: "rate@example.test",
      limit: 30,
      window: 900,
      block: 900,
      body: {
        identifier: "rate@example.test",
        password: "not-a-real-password",
        captchaToken: "captcha-token-not-evaluated",
      },
    },
    {
      edge: "auth-assist",
      scope: "auth_assist",
      subject: "find-id:rate@example.test:01012345678",
      limit: 5,
      window: 3600,
      block: 3600,
      body: {
        mode: "find-id",
        name: "테스트",
        phone: "01012345678",
        email: "rate@example.test",
        captchaToken: "captcha-token-not-evaluated",
      },
    },
    {
      edge: "auth-assist",
      scope: "auth_assist",
      subject: "password-reset:rate@example.test:01012345678",
      limit: 5,
      window: 3600,
      block: 3600,
      body: {
        mode: "password-reset",
        name: "테스트",
        phone: "01012345678",
        identifier: "rate@example.test",
        captchaToken: "captcha-token-not-evaluated",
      },
    },
  ] as const;

  for (const scenario of cases) {
    const preScope = `${scenario.scope}_pre`;
    const callerIp = "203.0.113.10";
    const expectedPreKeys = await Promise.all(["ip", "subject"].map((kind) =>
      hmacSha256Hex(EDGE_ENV.AUTH_RATE_LIMIT_PEPPER, `${preScope}:${kind}:${callerIp}`)
    ));
    const expectedSubjectKeys = await Promise.all([
      hmacSha256Hex(EDGE_ENV.AUTH_RATE_LIMIT_PEPPER, `${scenario.scope}:ip:${callerIp}`),
      hmacSha256Hex(EDGE_ENV.AUTH_RATE_LIMIT_PEPPER, `${scenario.scope}:subject:${scenario.subject}`),
    ]);
    const events: string[] = [];
    let blockPreLimit = true;
    const responder = rpcOnlyResponder(async (name, body) => {
      if (name !== "consume_edge_rate_limit_v1") {
        throw new Error(`Auth work continued to RPC ${name}`);
      }
      assertEqual(
        [body.p_limit, body.p_window_seconds, body.p_block_seconds],
        [scenario.limit, scenario.window, scenario.block],
        `${scenario.edge} weakened its existing rate limit`,
      );
      const scope = String(body.p_scope);
      events.push(`${scope}:${body.p_key_hash}`);
      return {
        allowed: scope === preScope && !blockPreLimit,
        retryAfter: 37,
        remaining: 0,
      };
    }, async (request) => {
      assertEqual(
        request.url,
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        `${scenario.edge} continued to auth HTTP work`,
      );
      const form = await request.formData();
      assertEqual(form.get("remoteip"), callerIp, "CAPTCHA lost caller IP");
      events.push("captcha");
      return jsonResult({ success: form.get("response") === "verified-captcha-token" });
    });
    const handler = await edgeHandler(scenario.edge);
    await withEdgeMocks(responder, async () => {
      const preEvents = expectedPreKeys.map((key) => `${preScope}:${key}`);
      const postEvents = expectedSubjectKeys.map((key) => `${scenario.scope}:${key}`);
      const assertRateLimited = (result: Awaited<ReturnType<typeof invokeJson>>) => {
        assertEqual(result.response.status, 429, `${scenario.edge} lost rate limiting`);
        assertEqual(result.response.headers.get("retry-after"), "37", `${scenario.edge} lost Retry-After`);
        assertEqual(result.payload.code, "RATE_LIMITED", `${scenario.edge} changed its rate error code`);
        assertEqual(result.payload.message, "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.", `${scenario.edge} changed its rate error message`);
      };

      assertRateLimited(await invokeJson(handler, scenario.edge, scenario.body));
      assertEqual(events, preEvents, `${scenario.edge} did not block only caller IP before CAPTCHA`);
      blockPreLimit = false;

      // A full victim quota of invalid solves must never consume the victim's bucket.
      for (let attempt = 0; attempt < scenario.limit; attempt += 1) {
        const start = events.length;
        const result = await invokeJson(handler, scenario.edge, scenario.body);
        assertEqual(result.response.status, 403, `${scenario.edge} did not reject invalid CAPTCHA`);
        assertEqual(result.payload.code, "CAPTCHA_FAILED", `${scenario.edge} changed its CAPTCHA error`);
        assertEqual(
          events.slice(start),
          [...preEvents, "captcha"],
          `${scenario.edge} consumed a victim bucket before CAPTCHA succeeded`,
        );
      }

      const start = events.length;
      assertRateLimited(await invokeJson(handler, scenario.edge, {
        ...scenario.body,
        captchaToken: "verified-captcha-token",
      }));
      assertEqual(
        events.slice(start),
        [...preEvents, "captcha", ...postEvents],
        `${scenario.edge} did not enforce its existing subject limit after CAPTCHA`,
      );
    }, {
      AUTH_CAPTCHA_MODE: "enforced",
      AUTH_CAPTCHA_PROVIDER: "turnstile",
      AUTH_CAPTCHA_SECRET_KEY: "test-captcha-secret",
      AUTH_CAPTCHA_EXPECTED_HOSTNAMES: "",
    });
  }
});

Deno.test("transient database failures surface as retryable 5xx, not a definitive 4xx", async () => {
  // A confirmation tuple is only discarded by the browser when the failure looks
  // definitive (toss-client treats >=500 as retryable). Mapping a transient
  // Postgres condition to 422 destroyed the customer's recovery path after the
  // provider had already approved the payment.
  const transient = [
    { code: "55P03", label: "lock_not_available" },
    { code: "40001", label: "serialization_failure" },
    { code: "40P01", label: "deadlock_detected" },
    { code: "57014", label: "query_canceled" },
    { code: "08006", label: "connection_failure" },
    { code: "53300", label: "too_many_connections" },
  ];
  for (const { code, label } of transient) {
    const status = await withEnvironment(EDGE_ENV, () =>
      withFetchMock(
        () => new Response(JSON.stringify({ code, message: label }), { status: 400 }),
        async () => {
          try {
            await rpc("finalize_payment_confirmation_v1", {});
            return 0;
          } catch (error) {
            return Number((error as { status?: number }).status) || 0;
          }
        },
      ));
    assert(status >= 500, `${label} (${code}) must surface as 5xx so the confirmation tuple survives, got ${status}.`);
  }

  // A PostgREST server error carries no Postgres code at all.
  const upstream5xx = await withEnvironment(EDGE_ENV, () =>
    withFetchMock(
      () => new Response("", { status: 503 }),
      async () => {
        try {
          await rpc("finalize_payment_confirmation_v1", {});
          return 0;
        } catch (error) {
          return Number((error as { status?: number }).status) || 0;
        }
      },
    ));
  assert(upstream5xx >= 500, `An upstream PostgREST 5xx must stay retryable, got ${upstream5xx}.`);

  // Genuine client errors must stay definitive, or a real rejection would retry forever.
  const definitive: Array<[string, number]> = [
    ["42501", 403],
    ["23505", 409],
    ["22023", 400],
    ["23514", 422],
  ];
  for (const [code, expected] of definitive) {
    const status = await withEnvironment(EDGE_ENV, () =>
      withFetchMock(
        () => new Response(JSON.stringify({ code, message: code }), { status: 400 }),
        async () => {
          try {
            await rpc("finalize_payment_confirmation_v1", {});
            return 0;
          } catch (error) {
            return Number((error as { status?: number }).status) || 0;
          }
        },
      ));
    assertEqual(status, expected, `Definitive condition ${code} must keep its status.`);
  }
});

Deno.test("production cannot use sandbox Toss secrets or Cloudflare dummy secrets", async () => {
  for (const environment of ["", "production"]) {
    for (const key of ["", "test_sk_fixture", "test_gsk_fixture"]) {
      await withEnvironment({ DENO_ENV: environment, PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: key, TOSS_PAYMENTS_SECRET_KEY: "" }, () => {
        let rejected = false;
        try { paymentProvider(); } catch (error) { rejected = (error as { code?: string }).code === "PAYMENT_CONFIG_MISSING"; }
        assert(rejected, "production must reject empty/sandbox secrets before payment traffic");
        return Promise.resolve();
      });
    }
    for (const secret of ["1x0000000000000000000000000000000AA", "2x0000000000000000000000000000000AA", "3x0000000000000000000000000000000AA"]) {
      await withEnvironment({ DENO_ENV: environment, AUTH_CAPTCHA_PROVIDER: "turnstile", AUTH_CAPTCHA_SECRET_KEY: secret }, async () => {
        let rejected = false;
        await withFetchMock(() => { throw new Error("dummy credential reached network"); }, async () => {
          try { await verifyCaptcha(new Request("https://reballlostball.com"), "XXXX.DUMMY.TOKEN.XXXX"); }
          catch (error) { rejected = (error as { code?: string }).code === "CAPTCHA_NOT_CONFIGURED"; }
        });
        assert(rejected, "production must reject Cloudflare dummy secrets before verification traffic");
      });
    }
  }
  await withEnvironment({ DENO_ENV: "test", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "test_sk_fixture" }, () => {
    assert(paymentProvider().name === "toss_payments", "sandbox adapter remains available in isolated test runtime");
    return Promise.resolve();
  });
});


Deno.test("Edge-returned Toss client key enforces production LIVE boundary", async () => {
  for (const environment of ["", "production"]) {
    for (const key of ["", "test_ck_fixture", "test_gck_fixture"]) {
      await withEnvironment({ DENO_ENV: environment, TOSS_PAYMENTS_CLIENT_KEY: key }, () => {
        let code = "";
        try { tossClientKey(); } catch (error) { code = (error as {code:string}).code; }
        assertEqual(code, "PAYMENT_CONFIG_MISSING", "production must reject a returned TEST key");
        return Promise.resolve();
      });
    }
    await withEnvironment({ DENO_ENV: environment, TOSS_PAYMENTS_CLIENT_KEY: "live_ck_fixture" }, () => {
      assertEqual(tossClientKey(), "live_ck_fixture", "LIVE key accepted");
      return Promise.resolve();
    });
  }
  await withEnvironment({ DENO_ENV: "test", TOSS_PAYMENTS_CLIENT_KEY: "test_ck_fixture" }, () => {
    assertEqual(tossClientKey(), "test_ck_fixture", "isolated sandbox key remains accepted");
    return Promise.resolve();
  });
});


// ---------------------------------------------------------------------------
// STEP 1 TEST/LIVE order isolation (synthetic fixtures only; no network, no DB)
// ---------------------------------------------------------------------------

const LIVE_RUNTIME = {
  DENO_ENV: "production",
  PAYMENT_PROVIDER: "toss_payments",
  TOSS_SECRET_KEY: "live_sk_fixture",
  TOSS_PAYMENTS_SECRET_KEY: null,
} as const;
const RBENV_ERROR = { status: 400, body: { code: "RBENV", message: "order payment environment mismatch" } };
const OWNER_ID = "10000000-0000-4000-8000-000000000005";

function adminOther(extra: (url: URL) => unknown = () => undefined) {
  return (request: Request) => {
    const url = new URL(request.url);
    if (url.hostname !== "supabase.test") {
      throw new Error(`Provider or external request must not happen: ${request.url}`);
    }
    if (url.pathname === "/auth/v1/user") return jsonResult({ id: OWNER_ID });
    if (url.pathname === "/rest/v1/user_roles") return jsonResult([{ role: "owner_admin" }]);
    const body = extra(url);
    if (body !== undefined) return jsonResult(body);
    throw new Error(`Unexpected HTTP request: ${request.method} ${request.url}`);
  };
}

Deno.test("payment environment is derived from the server secret key prefix and fails closed", async () => {
  const cases: Array<[Record<string, string | null>, string]> = [
    [{ DENO_ENV: "production", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "live_sk_fixture" }, "LIVE"],
    [{ DENO_ENV: "production", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "live_gsk_fixture" }, "LIVE"],
    [{ DENO_ENV: "test", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "test_sk_fixture" }, "TEST"],
    [{ DENO_ENV: "test", PAYMENT_PROVIDER: "mock", TOSS_SECRET_KEY: null }, "TEST"],
    [{ DENO_ENV: "production", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "test_sk_fixture" }, "PAYMENT_CONFIG_MISSING"],
    [{ DENO_ENV: "production", PAYMENT_PROVIDER: "mock", TOSS_SECRET_KEY: null }, "MOCK_PROVIDER_DISABLED"],
    [{ DENO_ENV: "test", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "" }, "PAYMENT_CONFIG_MISSING"],
    [{ DENO_ENV: "test", PAYMENT_PROVIDER: "toss_payments", TOSS_SECRET_KEY: "sk_live_lookalike" }, "PAYMENT_CONFIG_MISSING"],
  ];
  for (const [env, expected] of cases) {
    await withEnvironment({ TOSS_PAYMENTS_SECRET_KEY: null, ...env }, () => {
      let actual = "";
      try { actual = paymentKeyEnvironment(); } catch (error) { actual = (error as { code?: string }).code || "THREW"; }
      assertEqual(actual, expected, `key environment for ${JSON.stringify(env)}`);
      if (expected.length > 4) assertEqual(paymentKeyEnvironmentOrNull(), null, "read views see no environment");
      return Promise.resolve();
    });
  }
  await withEnvironment({ DENO_ENV: "production" }, () => {
    assertEqual(shippablePaymentEnvironments(), ["LIVE"], "production ships LIVE orders only");
    return Promise.resolve();
  });
  await withEnvironment({ DENO_ENV: "test" }, () => {
    assertEqual(shippablePaymentEnvironments(), ["TEST"], "explicit test runtime ships TEST orders only");
    return Promise.resolve();
  });
});

Deno.test("payment-cancel refuses TEST/UNKNOWN orders under a LIVE key before any provider call", async () => {
  const handler = await edgeHandler("payment-cancel");
  const input = { orderNo: "RB-ENV-0001", reason: "고객 요청 취소", guestLookupToken: "guest-lookup-token-for-cancel" };
  const headers = { "idempotency-key": "cancel-env-key-000001" };
  for (const scenario of ["db-wrapper-refuses", "claim-reports-test"]) {
    const rpcs: string[] = [];
    const claims: Record<string, unknown>[] = [];
    const responder = rpcOnlyResponder((name, body) => {
      rpcs.push(name);
      if (name === "consume_edge_rate_limit_v1") return { allowed: true, retryAfter: 0 };
      if (name === "claim_payment_cancellation_env_v1") {
        claims.push(body);
        if (scenario === "db-wrapper-refuses") return RBENV_ERROR;
        return { status: "cancel_requested", paymentKey: "pk_test_fixture_0001", cancelAmount: 18_000,
          canceledAmountBefore: 0, localOnly: false, paymentEnvironment: "TEST", paymentMethod: "card" };
      }
      throw new Error(`Unexpected RPC after environment refusal: ${name}`);
    }, () => { throw new Error("A provider request was sent for a mismatched order"); });
    await withEdgeMocks(responder, async () => {
      const result = await invokeJson(handler, "payment-cancel", input, headers);
      assertEqual(result.response.status, 409, `${scenario} must be refused`);
    }, LIVE_RUNTIME);
    assertEqual(claims.length, 1, `${scenario} claim count`);
    assertEqual(claims[0].p_key_environment, "LIVE", "server key environment, not a request field, is sent");
    assert(!rpcs.includes("claim_payment_cancellation_v1"), "Edge must not call the unguarded claim");
    assert(!rpcs.includes("finalize_payment_cancellation_v1") && !rpcs.includes("fail_payment_cancellation_v1"),
      "a refused environment must not book a cancellation outcome");
  }

  // Matching TEST order + TEST runtime (mock provider) still cancels normally.
  let finalized = false;
  const ok = rpcOnlyResponder((name, body) => {
    if (name === "consume_edge_rate_limit_v1") return { allowed: true, retryAfter: 0 };
    if (name === "claim_payment_cancellation_env_v1") {
      assertEqual(body.p_key_environment, "TEST", "mock runtime is TEST");
      return { status: "cancel_requested", paymentKey: "mock-card-payment-key", cancelAmount: 18_000,
        canceledAmountBefore: 0, localOnly: false, paymentEnvironment: "TEST", paymentMethod: "card" };
    }
    if (name === "finalize_payment_cancellation_v1") { finalized = true; return { status: "canceled" }; }
    throw new Error(`Unexpected RPC: ${name}`);
  });
  await withEdgeMocks(ok, async () => {
    const result = await invokeJson(handler, "payment-cancel", { ...input, mockScenario: "success" }, headers);
    assertEqual(result.response.status, 200, "matching environment cancels");
  });
  assert(finalized, "matching environment cancellation finalized");
});

Deno.test("reconcile-payments sends only same-environment jobs to the provider and defers UNKNOWN with a reason", async () => {
  const handler = await edgeHandler("reconcile-payments");
  const secret = "reconcile-secret-fixture-at-least-32-bytes";
  const job = (orderNo: string, paymentEnvironment: string) => ({
    paymentId: crypto.randomUUID(), leaseToken: crypto.randomUUID(), orderNo,
    paymentKey: `mock-${orderNo.toLowerCase()}`, amount: 18_000, orderStatus: "payment_auth_started",
    paymentStatus: "in_progress", paymentMethod: "card", hasActiveCancel: false, paymentEnvironment,
  });
  const jobs = [job("RB-ENV-UNKNOWN", "UNKNOWN"), job("RB-ENV-LIVE", "LIVE"), job("RB-ENV-TEST", "TEST")];
  const completions = new Map<string, Record<string, unknown>>();
  let claimBody: Record<string, unknown> = {};
  const responder = rpcOnlyResponder((name, body) => {
    if (name === "claim_payment_reconciliation_env_v1") { claimBody = body; return jobs; }
    if (name === "complete_payment_reconciliation_v1") {
      const found = jobs.find((entry) => entry.paymentId === body.p_payment_id);
      completions.set(String(found?.orderNo), body);
      return null;
    }
    throw new Error(`Unexpected RPC in reconciliation: ${name}`);
  });
  await withEdgeMocks(responder, async () => {
    const result = await invokeJson(handler, "reconcile-payments", { limit: 10 }, { "x-reball-reconcile-secret": secret });
    assertEqual(result.response.status, 200, "reconciliation run");
    assertEqual(result.payload.deferred, 2, "UNKNOWN and LIVE jobs deferred under a TEST key");
  }, { PAYMENT_RECONCILE_SECRET: secret });
  assertEqual(claimBody.p_key_environment, "TEST", "claim is scoped to the server key environment");
  assertEqual(completions.get("RB-ENV-UNKNOWN")?.p_error_code, "PAYMENT_ENVIRONMENT_UNKNOWN", "UNKNOWN reason");
  assertEqual(completions.get("RB-ENV-UNKNOWN")?.p_next_seconds, 3600, "UNKNOWN deferred");
  assertEqual(completions.get("RB-ENV-LIVE")?.p_error_code, "PAYMENT_ENVIRONMENT_MISMATCH", "mismatch reason");
  // The matching job reached the (mock) provider: mock GET omits orderId, so it fails the binding check.
  assertEqual(completions.get("RB-ENV-TEST")?.p_error_code, "RECONCILE_PROVIDER_MISMATCH", "matching job reached provider");
});

Deno.test("admin-shipping lets only the guarded RPC decide shippable environments", async () => {
  const handler = await edgeHandler("admin-shipping");
  for (const [runtime, allowTest] of [["production", false], ["test", true], ["local", true], ["development", true], ["dev", true], ["", false], ["unexpected", false]] as const) {
    const bodies: Record<string, unknown>[] = [];
    const responder = rpcOnlyResponder((name, body) => {
      if (name === "consume_edge_rate_limit_v1") return { allowed: true, retryAfter: 0 };
      if (name === "admin_update_shipping_env_v1") { bodies.push(body); return RBENV_ERROR; }
      throw new Error(`Unexpected RPC in shipping: ${name}`);
    }, adminOther());
    await withEdgeMocks(responder, async () => {
      const result = await invokeJson(handler, "admin-shipping", {
        orderId: "20000000-0000-4000-8000-000000000001", status: "shipping_ready",
      }, { authorization: "Bearer owner-token" });
      assertEqual(result.response.status, 409, "TEST/UNKNOWN shipment refused");
    }, { DENO_ENV: runtime });
    assertEqual(bodies[0]?.p_allow_test, allowTest, `${runtime} allow_test flag`);
  }
});

Deno.test("admin payloads label payment environment and exclude TEST/UNKNOWN from revenue, shipping and cancel", async () => {
  const orders = [
    { id: "30000000-0000-4000-8000-000000000001", order_no: "RB-LIVE-1", status: "paid", payment_environment: "LIVE", total_krw: 10_000 },
    { id: "30000000-0000-4000-8000-000000000002", order_no: "RB-TEST-1", status: "paid", payment_environment: "TEST", total_krw: 20_000 },
    { id: "30000000-0000-4000-8000-000000000003", order_no: "RB-OLD-1", status: "paid", payment_environment: "UNKNOWN", total_krw: 40_000 },
  ];
  const now = new Date().toISOString();
  const pay = (env: string, amount: number) => ({ approved_amount: amount, approved_at: now, orders: { payment_environment: env } });
  const refund = (env: string, amount: number) => ({ cancel_amount: amount, refund_status: "completed", completed_at: now, payments: { orders: { payment_environment: env } } });
  const urls: URL[] = [];
  const responder = rpcOnlyResponder((name) => {
    if (name === "consume_edge_rate_limit_v1") return { allowed: true, retryAfter: 0 };
    if (name === "admin_order_latest_payments_v1" || name === "admin_order_notes_page_v1") return [];
    throw new Error(`Unexpected RPC in admin views: ${name}`);
  }, adminOther((url) => {
    urls.push(url);
    if (url.pathname === "/rest/v1/orders") return orders;
    if (url.pathname === "/rest/v1/payments") return [pay("LIVE", 10_000), pay("TEST", 20_000), pay("UNKNOWN", 40_000)];
    if (url.pathname === "/rest/v1/payment_refunds") return [refund("LIVE", 1_000), refund("TEST", 2_000), refund("UNKNOWN", 4_000)];
    if (url.pathname === "/rest/v1/product_variants" || url.pathname === "/rest/v1/order_events") return [];
    return undefined;
  }));
  await withEdgeMocks(responder, async () => {
    const auth = { authorization: "Bearer owner-token" };
    const page = await invokeJson(adminOrdersPageHandler, "admin-orders-page?scope=orders", {}, auth, "GET");
    assertEqual(page.response.status, 200, "orders page");
    const rows = page.payload.orders as Array<Record<string, unknown>>;
    assertEqual(rows.map((row) => row.paymentEnvironment), ["LIVE", "TEST", "UNKNOWN"], "each order is labelled");
    assertEqual(rows.map((row) => row.canCancel), [true, false, false], "only LIVE orders are cancelable under a LIVE key");

    await invokeJson(adminOrdersPageHandler, "admin-orders-page?scope=shipping", {}, auth, "GET");
    const shippingQuery = urls.filter((url) => url.pathname === "/rest/v1/orders").at(-1);
    assertEqual(shippingQuery?.searchParams.get("payment_environment"), "in.(LIVE)", "shipping list is LIVE only in production");

    const consoleOrders = await invokeJson(adminConsoleHandler, "admin-console?view=orders", {}, auth, "GET");
    const consoleRows = consoleOrders.payload.orders as Array<Record<string, unknown>>;
    assertEqual(consoleRows.map((row) => row.paymentEnvironment), ["LIVE", "TEST", "UNKNOWN"], "console orders labelled");
    assertEqual(consoleRows.map((row) => row.canCancel), [true, false, false], "console cancel follows environment");

    const dashboard = await invokeJson(adminConsoleHandler, "admin-console?view=dashboard", {}, auth, "GET");
    const metrics = dashboard.payload.metrics as Record<string, unknown>;
    assertEqual(metrics.grossTodayKrw, 10_000, "gross revenue is LIVE only");
    assertEqual(metrics.refundsTodayKrw, 1_000, "refund settlement is LIVE only");
    assertEqual(metrics.netTodayKrw, 9_000, "net revenue is LIVE only");
    assertEqual(metrics.paidTodayCount, 1, "paid count is LIVE only");
    assertEqual(metrics.pendingShipping, 1, "TEST/UNKNOWN never pending shipment in production");
    assertEqual([metrics.testOrders, metrics.unclassifiedOrders], [1, 1], "excluded orders stay visible");
  }, LIVE_RUNTIME);
});

Deno.test("settlement and returns views exclude TEST/UNKNOWN and missing relationships", async () => {
  const orders = [
    { id: "live", payment_environment: "LIVE", total_krw: 10000 },
    { id: "test", payment_environment: "TEST", total_krw: 20000 },
    { id: "unknown", payment_environment: "UNKNOWN", total_krw: 40000 },
    { id: "missing", total_krw: 80000 },
  ];
  const payments = orders.map((o) => ({
    id: o.id, order_id: o.id, approved_amount: o.total_krw,
    canceled_amount: 100, orders: { payment_environment: o.payment_environment },
  }));
  const refunds = orders.map((o) => ({
    id: o.id, payment_id: o.id, cancel_amount: 100, refund_status: "completed",
    payments: { orders: { payment_environment: o.payment_environment } },
  }));
  const responder = rpcOnlyResponder((name) => {
    if (name === "consume_edge_rate_limit_v1") return { allowed: true, retryAfter: 0 };
    throw new Error(`Unexpected RPC: ${name}`);
  }, adminOther((url) => {
    if (url.pathname === "/rest/v1/orders") return orders;
    if (url.pathname === "/rest/v1/payments") {
      assertEqual(url.searchParams.get("orders.payment_environment"), "eq.LIVE", "filter before limit");
      return payments;
    }
    if (url.pathname === "/rest/v1/payment_refunds") {
      assertEqual(url.searchParams.get("payments.orders.payment_environment"), "eq.LIVE", "refund filter before limit");
      return refunds;
    }
    if (url.pathname === "/rest/v1/return_requests") return [];
    return undefined;
  }));
  await withEdgeMocks(responder, async () => {
    const auth = { authorization: "Bearer owner-token" };
    const settlement = await invokeJson(adminOpsExtraHandler, "admin-ops-extra?view=settlement", {}, auth, "GET");
    assertEqual(settlement.response.status, 200, "settlement view");
    assertEqual(settlement.payload.metrics, {
      grossKrw: 10000, canceledKrw: 100, netKrw: 9900, completedRefundKrw: 100,
      paymentCount: 1, refundCount: 1,
    }, "settlement metrics count LIVE only");
    assertEqual((settlement.payload.rows as Array<Record<string, unknown>>).map((p) => p.id), ["live"], "only LIVE rows");
    assertEqual((settlement.payload.refunds as Array<Record<string, unknown>>).map((p) => p.id), ["live"], "only LIVE refunds");
    const returns = await invokeJson(adminOpsExtraHandler, "admin-ops-extra?view=returns", {}, auth, "GET");
    assertEqual(returns.response.status, 200, "returns view");
    assertEqual((returns.payload.cancelableOrders as Array<Record<string, unknown>>).map((o) => o.id), ["live"], "only matching orders offered");
  }, LIVE_RUNTIME);
});

Deno.test("webhook rejects environment mismatch before provider GET or webhook mutation", async () => {
  let providerCalls = 0;
  let mutationCalls = 0;
  const responder = async (request: Request) => {
    const name = supabaseRpcName(request);
    if (name === "consume_edge_rate_limit_v1") return jsonResult({ allowed: true, retryAfter: 0 });
    if (name === "assert_order_payment_environment_v1") {
      const args = await requestJson(request);
      assertEqual(args.p_key_environment, "LIVE", "assert uses server LIVE key");
      return jsonResult({ status: 400, body: { code: "RBENV", message: "environment mismatch" } });
    }
    if (name) mutationCalls++;
    else providerCalls++;
    throw new Error("Unexpected provider or mutation");
  };
  await withEdgeMocks(responder, async () => {
    const event = await invokeJson(paymentWebhookHandler, "payment-webhook", {
      eventType: "PAYMENT_STATUS_CHANGED",
      data: { paymentKey: "fixture-payment-key", orderId: "RB-TEST-1", totalAmount: 10000, status: "DONE" },
    });
    assertEqual(event.response.status, 409, "mismatched order rejected");
    assertEqual(providerCalls, 0, "no provider GET");
    assertEqual(mutationCalls, 0, "no webhook claim/apply");
  }, LIVE_RUNTIME);
});

Deno.test("key-only webhook without local linkage retries without provider or database mutation", async () => {
  let unexpected = 0;
  const responder = async (request: Request) => {
    if (supabaseRpcName(request) === "consume_edge_rate_limit_v1") return jsonResult({ allowed: true, retryAfter: 0 });
    const url = new URL(request.url);
    if (url.hostname === "supabase.test" && url.pathname === "/rest/v1/payments") return jsonResult([]);
    unexpected++;
    throw new Error("Unexpected provider or mutation");
  };
  await withEdgeMocks(responder, async () => {
    const event = await invokeJson(paymentWebhookHandler, "payment-webhook", {
      eventType: "PAYMENT_STATUS_CHANGED", data: { paymentKey: "fixture-payment-key" },
    });
    assertEqual(event.response.status, 503, "unlinked event remains retryable");
    assertEqual(unexpected, 0, "no provider or mutation");
  }, LIVE_RUNTIME);
});


Deno.test("isolated Toss credentials reject LIVE before provider construction", async () => {
  for (const runtime of ["test", "local", "dev", "development", "production", "", "unexpected"]) {
    const nonProduction = ["test", "local", "dev", "development"].includes(runtime);
    const expected = nonProduction ? "test" : "live";
    for (const secret of ["test_sk_fixture", "test_gsk_fixture", "live_sk_fixture", "live_gsk_fixture", "invalid", ""]) {
      for (const client of ["test_ck_fixture", "test_gck_fixture", "live_ck_fixture", "live_gck_fixture", "invalid", ""]) {
        await withEnvironment({
          DENO_ENV: runtime, PAYMENT_PROVIDER: "toss_payments",
          TOSS_SECRET_KEY: secret, TOSS_PAYMENTS_SECRET_KEY: null,
          TOSS_PAYMENTS_CLIENT_KEY: client,
        }, async () => {
          const secretOK = new RegExp(`^${expected}_g?sk_`).test(secret);
          const clientOK = new RegExp(`^${expected}_g?ck_`).test(client);
          const result = (fn: () => unknown) => {
            try { return fn(); } catch (error) { return (error as { code?: string }).code; }
          };
          await withFetchMock(() => { throw new Error("unexpected provider traffic"); }, async () => {
            assertEqual(result(paymentKeyEnvironment), secretOK ? expected.toUpperCase() : "PAYMENT_CONFIG_MISSING", "environment boundary");
            assertEqual(result(() => paymentProvider().name), secretOK ? "toss_payments" : "PAYMENT_CONFIG_MISSING", "provider constructor boundary");
            assertEqual(paymentKeyEnvironmentOrNull(), secretOK ? expected.toUpperCase() : null, "read-only environment boundary");
            assertEqual(result(tossClientKey), clientOK ? client : "PAYMENT_CONFIG_MISSING", "client boundary");
          });
        });
      }
    }
  }
  for (const [alias, expected] of [["test_sk_fixture", "TEST"], ["live_sk_fixture", "PAYMENT_CONFIG_MISSING"]]) {
    await withEnvironment({
      DENO_ENV: "test", PAYMENT_PROVIDER: "toss_payments",
      TOSS_SECRET_KEY: null, TOSS_PAYMENTS_SECRET_KEY: alias,
    }, () => {
      let result: string;
      try { result = paymentKeyEnvironment(); } catch (error) { result = (error as { code: string }).code; }
      assertEqual(result, expected, "fallback secret must obey runtime boundary");
      return Promise.resolve();
    });
  }
});
