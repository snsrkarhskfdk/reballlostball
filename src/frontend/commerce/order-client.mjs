const ORDER_REQUEST_TIMEOUT_MS = 15_000;

function endpoint(baseUrl, name) {
  return `${String(baseUrl).replace(/\/$/, "")}/functions/v1/${name}`;
}

// Keep the effective request key out of the server payload and out of DOM events.
// Only a validated order committed by the active checkout may acknowledge a response.
const publication = new WeakMap();
export function onOrderPublished(response, acknowledge) {
  publication.set(response, acknowledge);
}

export function publishOrderResponse(result, orderNo) {
  const acknowledge = publication.get(result);
  if (!acknowledge) return;
  publication.delete(result);
  acknowledge(orderNo);
}

async function requestJson(fetchImpl, url, { anonKey, accessToken, body, headers = {}, timeoutMs }) {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(
    () => controller.abort(new DOMException("요청 시간이 초과되었습니다.", "TimeoutError")),
    Math.max(1, Number(timeoutMs) || ORDER_REQUEST_TIMEOUT_MS)
  );
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: anonKey,
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
      if (response.ok) throw new Error("주문 응답을 확인하지 못했습니다. 같은 주문으로 다시 시도해 주세요.");
    }
    if (!response.ok) {
      const error = new Error(payload?.message || "요청을 처리하지 못했습니다.");
      error.status = response.status;
      throw error;
    }
    if (payload && typeof payload === "object" && publication.has(response)) {
      publication.set(payload, publication.get(response));
    }
    return payload;
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new Error("주문 서버 연결 시간이 초과되었습니다. 장바구니는 유지됩니다. 다시 시도해 주세요.");
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function createIdempotencyKey(cryptoRef = globalThis.crypto) {
  if (typeof cryptoRef?.randomUUID === "function") {
    return `order_${cryptoRef.randomUUID().replaceAll("-", "")}`;
  }
  if (typeof cryptoRef?.getRandomValues === "function") {
    const bytes = cryptoRef.getRandomValues(new Uint8Array(16));
    return `order_${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
  }
  throw new Error("안전한 주문 요청 키를 생성할 수 없습니다.");
}

export function orderLinePayload(cart) {
  if (!Array.isArray(cart) || !cart.length) throw new Error("주문할 상품이 없습니다.");
  return cart.map((item) => {
    const variantId = String(item?.variantId ?? item?.variant?.id ?? "").trim();
    const quantity = Number(item?.quantity);
    if (!variantId || !Number.isInteger(quantity) || quantity < 1) {
      throw new Error("주문 상품 정보가 올바르지 않습니다.");
    }
    return { variantId, quantity };
  });
}

export function createOrderRequest(config, payload) {
  const idempotencyKey = String(config.idempotencyKey ?? "").trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    throw new Error("안전한 주문 요청 키가 필요합니다.");
  }
  return requestJson(config.fetchImpl ?? fetch, endpoint(config.baseUrl, "create-order"), {
    anonKey: config.anonKey,
    accessToken: config.accessToken,
    body: payload,
    headers: { "Idempotency-Key": idempotencyKey },
    timeoutMs: config.timeoutMs,
  });
}

export function lookupGuestOrderRequest(config, payload) {
  return requestJson(config.fetchImpl ?? fetch, endpoint(config.baseUrl, "guest-order-lookup"), {
    anonKey: config.anonKey,
    accessToken: "",
    body: payload,
    timeoutMs: config.timeoutMs,
  });
}

export function normalizeServerOrder(payload) {
  const source = payload?.order ?? payload;
  if (!source || typeof source !== "object") return null;
  const id = String(source.orderNo ?? source.order_no ?? source.id ?? "").trim().toUpperCase();
  // Order numbers are later used in hash routes and data attributes. Keep the
  // browser model on the same narrow identifier contract enforced by the API.
  if (!/^[A-Z0-9_-]{6,64}$/.test(id)) return null;
  const status = String(source.status ?? "payment_ready");
  const address = source.address && typeof source.address === "object" ? source.address : {};
  const items = Array.isArray(source.items) ? source.items.map((item, index) => {
    const productName = String(item?.productName ?? item?.product_name ?? "주문 상품");
    const variantName = String(item?.variantName ?? item?.variant_name ?? "");
    const quantity = Number(item?.quantity ?? item?.qty ?? 0);
    const price = Number(item?.unitPriceKrw ?? item?.unit_price_krw ?? 0);
    return {
      key: `${id}-${String(item?.variantId ?? item?.variant_id ?? index)}`,
      variantId: String(item?.variantId ?? item?.variant_id ?? ""),
      name: productName,
      brandName: productName.split(" ")[0] || "REBALL",
      selection: { model: variantName },
      price,
      quantity,
      lineTotal: Number(item?.lineTotalKrw ?? item?.line_total_krw ?? price * quantity),
    };
  }) : [];
  const delivery = ["shipping_ready", "shipped", "delivered"].includes(status)
    ? status
    : "배송 준비 전";
  return {
    id,
    dbId: source.id ?? "",
    date: source.createdAt ?? source.created_at ?? new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }),
    status,
    paymentStatus: source.paymentStatus ?? source.payment_status ?? "ready",
    delivery: source.deliveryStatus ?? source.delivery_status ?? delivery,
    shippingCarrier: String(source.shippingCarrier ?? source.shipping_carrier ?? ""),
    trackingNumber: String(source.trackingNumber ?? source.tracking_number ?? ""),
    shippedAt: source.shippedAt ?? source.shipped_at ?? null,
    deliveredAt: source.deliveredAt ?? source.delivered_at ?? null,
    total: Number(source.totalKrw ?? source.total_krw ?? 0),
    customer: source.customer ?? {
      name: String(address.receiverName ?? address.receiver_name ?? "고객"),
      phone: String(address.receiverPhone ?? address.receiver_phone ?? ""),
      address: [address.zipCode ?? address.zip_code, address.roadAddress ?? address.road_address, address.detailAddress ?? address.detail_address]
        .filter(Boolean).join(" "),
      memo: String(address.memo ?? ""),
      payment: String(source.paymentMethod ?? source.payment_method ?? ""),
    },
    items,
  };
}

export { ORDER_REQUEST_TIMEOUT_MS };
