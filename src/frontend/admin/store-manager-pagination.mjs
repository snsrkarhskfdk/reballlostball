const ADMIN_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 50;
const scopes = {
  orders: { page: 1, pageSize: DEFAULT_PAGE_SIZE, hasMore: false, pending: false, requestSeq: 0, searchTruncated: false },
  shipping: { page: 1, pageSize: DEFAULT_PAGE_SIZE, hasMore: false, pending: false, requestSeq: 0, searchTruncated: false },
  returns: { page: 1, pageSize: DEFAULT_PAGE_SIZE, hasMore: false, pending: false, requestSeq: 0, searchTruncated: false },
};

const PAGER_CONFIG = {
  orders: { panel: '[data-panel="orders"]', list: "[data-all-order-list]", reload: "[data-reload-all-orders]", pager: "data-order-pager", prev: "data-order-page-prev", next: "data-order-page-next", label: "data-order-page-label" },
  shipping: { panel: '[data-panel="shipping"]', list: "[data-shipping-list]", reload: "[data-reload-shipping]", pager: "data-shipping-pager", prev: "data-shipping-page-prev", next: "data-shipping-page-next", label: "data-shipping-page-label" },
  returns: { panel: '[data-panel="returns"]', list: "[data-extra-returns]", reload: '[data-extra-reload="returns"]', pager: "data-returns-pager", prev: "data-returns-page-prev", next: "data-returns-page-next", label: "data-returns-page-label" },
};

const filterTimers = new Map();
let ordersRequestToken = 0;
let latestOrdersRequest = null;

function requestMethod(input, init) {
  return String(init?.method || (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")).toUpperCase();
}

function isOrdersViewUrl(url) {
  try {
    const parsed = new URL(String(url), location.origin);
    return parsed.pathname.endsWith("/functions/v1/admin-console") && parsed.searchParams.get("view") === "orders";
  } catch {
    return false;
  }
}

function activeOrdersScope() {
  for (const scope of ["returns", "shipping", "orders"]) {
    const panel = document.querySelector(PAGER_CONFIG[scope].panel);
    if (panel && !panel.hidden) return scope;
  }
  return "";
}

function normalizedFilterValue(selector, maxLength = 120) {
  return String(document.querySelector(selector)?.value || "").trim().slice(0, maxLength);
}

function paginatedOrdersUrl(url, scope) {
  const parsed = new URL(String(url), location.origin);
  const state = scopes[scope];
  parsed.pathname = parsed.pathname.replace(/\/admin-console$/, "/admin-orders-page");
  parsed.search = "";
  parsed.searchParams.set("scope", scope);
  parsed.searchParams.set("page", String(state.requestedPage ?? state.page));
  parsed.searchParams.set("pageSize", String(state.pageSize));
  if (scope === "orders") {
    const status = normalizedFilterValue("[data-order-status-filter]", 40);
    const query = normalizedFilterValue("[data-orders-search]");
    if (status) parsed.searchParams.set("status", status);
    if (query) parsed.searchParams.set("q", query);
  } else if (scope === "shipping") {
    const query = normalizedFilterValue("[data-shipping-search]");
    if (query) parsed.searchParams.set("q", query);
  }
  return parsed.toString();
}

function dispatchPagination(scope) {
  const state = scopes[scope];
  window.dispatchEvent(new CustomEvent("reball:order-pagination", {
    detail: {
      scope,
      page: state.page,
      pageSize: state.pageSize,
      hasMore: state.hasMore,
      pending: state.pending,
      searchTruncated: state.searchTruncated,
    },
  }));
}

async function applyPaginationPayload(scope, response, requestSeq, requestToken) {
  const state = scopes[scope];
  const isCurrent = () => state && requestSeq === state.requestSeq
    && latestOrdersRequest?.token === requestToken && activeOrdersScope() === scope;
  if (!isCurrent()) return;
  if (response.ok) {
    const payload = await response.clone().json();
    if (!Array.isArray(payload?.orders)) throw new Error("주문 목록 응답을 확인할 수 없습니다.");
    if (!isCurrent()) return;
    state.page = Math.max(1, Number(payload?.page) || state.page);
    state.pageSize = Math.max(20, Number(payload?.pageSize) || state.pageSize);
    state.hasMore = payload?.hasMore === true;
    state.searchTruncated = payload?.searchTruncated === true;
  }
  state.requestedPage = null;
  state.pending = false;
  dispatchPagination(scope);
}

async function timedRead(nativeFetch, url, init) {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(new DOMException("관리자 요청 시간이 초과되었습니다.", "TimeoutError")), ADMIN_TIMEOUT_MS);
  const abort = () => controller.abort(init.signal.reason);
  if (init?.signal?.aborted) abort();
  else init?.signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await nativeFetch(url, { ...init, signal: controller.signal });
    // Keep the deadline through the stream. Callers share the buffered response.
    await response.clone().arrayBuffer();
    return response;
  } finally {
    globalThis.clearTimeout(timer);
    init?.signal?.removeEventListener("abort", abort);
  }
}

function registerScopedRequest(nativeFetch, originalUrl, init, scope) {
  const state = scopes[scope];
  const requestSeq = state ? ++state.requestSeq : 0;
  const token = ++ordersRequestToken;
  if (state) {
    state.pending = true;
    dispatchPagination(scope);
  }
  const targetUrl = state ? paginatedOrdersUrl(originalUrl, scope) : originalUrl;
  const promise = timedRead(nativeFetch, targetUrl, init);
  latestOrdersRequest = { token, scope, requestSeq, promise, originalUrl, init };
  return latestOrdersRequest;
}

function assertCurrentFilter(current) {
  if (current.scope && scopes[current.scope].requestSeq !== current.requestSeq) {
    const error = new Error("주문 검색 조건이 변경되었습니다.");
    error.code = "FILTER_SUPERSEDED";
    throw error;
  }
}

function installAdminFetchBoundary() {
  const nativeFetch = globalThis.fetch?.bind(globalThis);
  if (!nativeFetch || globalThis.__reballStoreManagerFetchBoundary) return;
  globalThis.__reballStoreManagerFetchBoundary = true;

  globalThis.fetch = async (input, init = {}) => {
    const originalUrl = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url || "");
    const method = requestMethod(input, init);
    const orderRead = method === "GET" && isOrdersViewUrl(originalUrl);
    const scope = orderRead ? activeOrdersScope() : "";
    if (!orderRead) {
      const shouldTimeout = method === "GET" && originalUrl.includes("/functions/v1/") && !init?.signal;
      try {
        return shouldTimeout ? await timedRead(nativeFetch, input, init) : await nativeFetch(input, init);
      } catch (error) {
        if (error?.name === "AbortError" || error?.name === "TimeoutError") throw new Error("관리자 서버 연결 시간이 초과되었습니다. 새로고침 후 다시 시도해 주세요.");
        throw error;
      }
    }

    let current = registerScopedRequest(nativeFetch, originalUrl, init, scope);
    try {
      for (;;) {
        let response;
        try {
          response = await current.promise;
        } catch (error) {
          if (latestOrdersRequest?.token === current.token) throw error;
          current = latestOrdersRequest;
          continue;
        }

        // Another read can supersede a replacement while it is awaited. Follow
        // replacements until both the response and its parsed pager are current.
        if (latestOrdersRequest?.token !== current.token) {
          current = latestOrdersRequest;
          continue;
        }
        const visibleScope = activeOrdersScope();
        if (visibleScope && visibleScope !== current.scope) {
          current = registerScopedRequest(nativeFetch, originalUrl, init, visibleScope);
          continue;
        }

        assertCurrentFilter(current);
        if (current.scope) await applyPaginationPayload(current.scope, response, current.requestSeq, current.token);
        if (latestOrdersRequest?.token !== current.token) {
          current = latestOrdersRequest;
          continue;
        }
        // A tab may have changed while its session lookup has not started fetch.
        // The token alone therefore cannot authorize publishing after body parsing.
        const settledScope = activeOrdersScope();
        if (settledScope && settledScope !== current.scope) {
          current = registerScopedRequest(nativeFetch, originalUrl, init, settledScope);
          continue;
        }
        // Keep the shared response unread so later stale callers can also clone it.
        assertCurrentFilter(current);
        return response.clone();
      }
    } catch (error) {
      const state = scopes[current.scope];
      if (state && current.requestSeq === state.requestSeq && latestOrdersRequest?.token === current.token) {
        state.pending = false;
        state.requestedPage = null;
        dispatchPagination(current.scope);
      }
      if (error?.name === "AbortError" || error?.name === "TimeoutError") throw new Error("관리자 서버 연결 시간이 초과되었습니다. 새로고침 후 다시 시도해 주세요.");
      throw error;
    }
  };
}

function ensurePagerStyles() {
  if (document.querySelector("[data-order-pager-style]")) return;
  const style = document.createElement("style");
  style.dataset.orderPagerStyle = "true";
  style.textContent = `.sm-order-pager{display:flex;align-items:center;justify-content:flex-end;gap:10px;margin:12px 0 16px}.sm-order-pager span{min-width:150px;text-align:center;font-size:13px;color:#5f6b64}.sm-order-pager span[data-search-truncated="true"]{max-width:520px;color:#8a4b08;font-weight:700}.sm-order-pager button:disabled{opacity:.42;cursor:not-allowed}`;
  document.head.appendChild(style);
}

function pagerNode(scope) { return document.querySelector(`[${PAGER_CONFIG[scope].pager}]`); }
function reloadScope(scope) { document.querySelector(PAGER_CONFIG[scope].reload)?.click(); }

function ensurePager(scope) {
  const config = PAGER_CONFIG[scope];
  const panel = document.querySelector(config.panel);
  const list = panel?.querySelector(config.list);
  if (!panel || !list) return;
  ensurePagerStyles();
  let pager = panel.querySelector(`[${config.pager}]`);
  if (!pager) {
    pager = document.createElement("div");
    pager.className = "sm-order-pager";
    pager.setAttribute(config.pager, "true");
    pager.innerHTML = `<button class="sm-button sm-button--ghost" type="button" ${config.prev}>이전</button><span ${config.label} aria-live="polite"></span><button class="sm-button sm-button--ghost" type="button" ${config.next}>다음</button>`;
    list.before(pager);
    pager.querySelector(`[${config.prev}]`)?.addEventListener("click", () => {
      const state = scopes[scope];
      if (state.pending || state.page <= 1) return;
      state.requestedPage = state.page - 1; state.pending = true; updatePager(scope); reloadScope(scope);
    });
    pager.querySelector(`[${config.next}]`)?.addEventListener("click", () => {
      const state = scopes[scope];
      if (state.pending || !state.hasMore) return;
      state.requestedPage = state.page + 1; state.pending = true; updatePager(scope); reloadScope(scope);
    });
  }
  updatePager(scope);
}

function updatePager(scope) {
  const config = PAGER_CONFIG[scope];
  const state = scopes[scope];
  const pager = pagerNode(scope);
  if (!pager) return;
  const label = pager.querySelector(`[${config.label}]`);
  const previous = pager.querySelector(`[${config.prev}]`);
  const next = pager.querySelector(`[${config.next}]`);
  const truncationCopy = state.searchTruncated ? " · 일부 결과만 확인됨 · 정확한 주문번호로 검색하세요" : "";
  const nextLabel = `${state.page} 페이지 · ${state.pageSize}건씩${state.pending ? " · 불러오는 중" : ""}${truncationCopy}`;
  if (label && label.textContent !== nextLabel) label.textContent = nextLabel;
  if (label) label.dataset.searchTruncated = state.searchTruncated ? "true" : "false";
  const previousDisabled = state.pending || state.page <= 1;
  const nextDisabled = state.pending || !state.hasMore;
  if (previous && previous.disabled !== previousDisabled) previous.disabled = previousDisabled;
  if (next && next.disabled !== nextDisabled) next.disabled = nextDisabled;
}

function resetScopeToFirstPage(scope) {
  const state = scopes[scope];
  state.requestSeq += 1;
  state.pending = false;
  state.requestedPage = null;
  state.page = 1;
  state.hasMore = false;
  state.searchTruncated = false;
  updatePager(scope);
}

function scheduleFilteredReload(scope) {
  resetScopeToFirstPage(scope);
  globalThis.clearTimeout(filterTimers.get(scope));
  filterTimers.set(scope, globalThis.setTimeout(() => reloadScope(scope), 250));
}

installAdminFetchBoundary();
window.addEventListener("reball:order-pagination", (event) => {
  const requested = String(event?.detail?.scope || "");
  ensurePager(Object.hasOwn(scopes, requested) ? requested : "orders");
});
document.addEventListener("click", (event) => {
  const tab = event.target instanceof Element ? event.target.closest("[data-tab]") : null;
  if (tab && Object.hasOwn(scopes, tab.dataset.tab)) ensurePager(tab.dataset.tab);
});
document.addEventListener("input", (event) => {
  if (!(event.target instanceof Element)) return;
  if (event.target.matches("[data-orders-search]")) scheduleFilteredReload("orders");
  if (event.target.matches("[data-shipping-search]")) scheduleFilteredReload("shipping");
});
document.addEventListener("change", (event) => {
  if (event.target instanceof Element && event.target.matches("[data-order-status-filter]")) scheduleFilteredReload("orders");
});
const observer = new MutationObserver(() => { for (const scope of Object.keys(scopes)) ensurePager(scope); });
observer.observe(document.documentElement, { childList: true, subtree: true });
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => { for (const scope of Object.keys(scopes)) ensurePager(scope); }, { once: true });
else for (const scope of Object.keys(scopes)) ensurePager(scope);
