import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../../src/frontend/admin/store-manager-pagination.mjs", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(timeout = 15000) {
  const requests = [], events = [];
  let visibleScope = "orders";
  const context = createContext({
    URL, Request, Response, AbortController, DOMException, setTimeout, clearTimeout,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    MutationObserver: class { observe() {} },
    location: { origin: "https://shop.example" },
    document: {
      readyState: "loading", documentElement: {}, addEventListener() {},
      querySelector(selector) {
        const scope = selector.match(/^\[data-panel="(orders|shipping|returns)"\]$/)?.[1];
        return scope ? { hidden: scope !== visibleScope, querySelector: () => null } : null;
      },
    },
    window: { addEventListener() {}, dispatchEvent: (event) => events.push(event.detail) },
    fetch: (url, { signal }) => new Promise((resolve, reject) => requests.push({ url, resolve, reject, signal })),
  });
  runInContext(source.replace("15_000", String(timeout)), context);
  return {
    requests, events,
    run: code => runInContext(code, context),
    read: () => context.fetch("https://shop.example/functions/v1/admin-console?view=orders"),
    show: (scope) => { visibleScope = scope; },
  };
}

function response(marker, page = 1) {
  return new Response(JSON.stringify({ orders: [{ marker }], page, pageSize: 50, hasMore: false }), {
    headers: { "content-type": "application/json" },
  });
}

test("three overlapping order reads all settle on the newest request", async () => {
  const h = harness();
  const a = h.read(), b = h.read();
  h.requests[0].resolve(response("A", 1));
  await flush(); // A is now waiting for B.
  const c = h.read();
  h.requests[2].resolve(response("C", 3));
  assert.equal((await (await c).json()).orders[0].marker, "C");
  h.requests[1].resolve(response("B", 2));
  assert.equal((await (await a).json()).orders[0].marker, "C");
  assert.equal((await (await b).json()).orders[0].marker, "C");
  assert.equal(h.events.at(-1).page, 3);
});

test("a request superseded while its JSON body is pending cannot publish old pagination", async () => {
  const h = harness();
  let body;
  const a = h.read();
  h.requests[0].resolve(new Response(new ReadableStream({ start(controller) { body = controller; } }), {
    headers: { "content-type": "application/json" },
  }));
  await flush();
  const b = h.read();
  h.requests[1].resolve(response("B", 2));
  assert.equal((await (await b).json()).orders[0].marker, "B");
  body.enqueue(new TextEncoder().encode(JSON.stringify({ orders: [{ marker: "A" }], page: 1, pageSize: 50 })));
  body.close();
  assert.equal((await (await a).json()).orders[0].marker, "B");
  assert.equal(h.events.at(-1).page, 2);
});

test("a visible tab change during body reading replaces the result before the new loader starts", async () => {
  const h = harness();
  let body, settled = false;
  const a = h.read();
  a.then(() => { settled = true; }, () => { settled = true; });
  h.requests[0].resolve(new Response(new ReadableStream({ start(controller) { body = controller; } }), {
    headers: { "content-type": "application/json" },
  }));
  await flush();
  h.show("shipping"); // The tab changes before its asynchronous session lookup starts fetch.
  const eventOffset = h.events.length;
  body.enqueue(new TextEncoder().encode(JSON.stringify({ orders: [{ marker: "orders" }], page: 4, pageSize: 50 })));
  body.close();
  for (let attempt = 0; attempt < 10 && h.requests.length < 2 && !settled; attempt++) await flush();
  assert.equal(h.requests.length, 2, "the stale tab response must trigger a read for the visible tab");
  assert.equal(new URL(h.requests[1].url).searchParams.get("scope"), "shipping");
  assert.equal(h.events.slice(eventOffset).some((event) => event.scope === "orders" && !event.pending), false);
  h.requests[1].resolve(response("shipping", 1));
  assert.equal((await (await a).json()).orders[0].marker, "shipping");
  assert.equal(h.events.at(-1).scope, "shipping");
});

test("a stale failed read follows the latest successful dataset", async () => {
  const h = harness();
  const a = h.read(), b = h.read();
  h.requests[1].resolve(response("B", 2));
  assert.equal((await (await b).json()).orders[0].marker, "B");
  h.requests[0].reject(new Error("stale request failed"));
  assert.equal((await (await a).json()).orders[0].marker, "B");
});

test("a tab replacement superseded by another read returns the final tab dataset", async () => {
  const h = harness();
  const a = h.read();
  h.show("shipping");
  h.requests[0].resolve(response("orders"));
  await flush();
  assert.equal(new URL(h.requests[1].url).searchParams.get("scope"), "shipping");
  h.show("returns");
  const c = h.read();
  h.requests[2].resolve(response("returns"));
  assert.equal((await (await c).json()).orders[0].marker, "returns");
  h.requests[1].resolve(response("shipping"));
  assert.equal((await (await a).json()).orders[0].marker, "returns");
});

test("a dashboard refresh cannot overwrite newer scoped orders", async () => {
  const h = harness();
  h.show("");
  const background = h.read();
  h.show("shipping");
  const latest = h.read();
  h.requests[1].resolve(response("scoped"));
  await latest;
  h.requests[0].resolve(response("dashboard"));
  assert.equal((await (await background).json()).orders[0].marker, "scoped");
});

test("failed Next, Previous and broken JSON never commit a new page", async () => {
  const h = harness();
  h.run("Object.assign(scopes.orders, { page: 2, hasMore: true })");
  for (const [i, page] of [3, 1, 3].entries()) {
    h.run(`scopes.orders.requestedPage = ${page}`);
    const read = h.read();
    assert.equal(new URL(h.requests[i].url).searchParams.get("page"), String(page));
    if (i === 0) { h.requests[i].resolve(new Response("{}", { status: 503 })); await read; }
    if (i === 1) { h.requests[i].reject(new Error("offline")); await assert.rejects(read, /offline/); }
    if (i === 2) { h.requests[i].resolve(new Response("{")); await assert.rejects(read); }
    assert.equal(h.events.at(-1).page, 2);
    assert.equal(h.events.at(-1).hasMore, true);
    assert.equal(h.events.at(-1).pending, false);
    assert.equal(h.run("scopes.orders.requestedPage"), null);
  }
});

test("a filter supersedes the old page even before the debounce expires", async () => {
  const h = harness();
  h.run("scopes.orders.page = 3");
  const stale = h.read();
  h.run('resetScopeToFirstPage("orders")');
  h.requests[0].resolve(response("old", 3));
  await assert.rejects(stale, { code: "FILTER_SUPERSEDED" });
  const fresh = h.read();
  assert.equal(new URL(h.requests[1].url).searchParams.get("page"), "1");
  h.requests[1].resolve(response("new"));
  await fresh;
});

test("admin deadline covers a stalled response body and clears pending", async () => {
  const h = harness(25);
  const request = h.read();
  const { signal, resolve } = h.requests[0];
  resolve(new Response(new ReadableStream({ start(stream) {
    signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
  } })));
  await assert.rejects(request, /시간이 초과/);
  assert.equal(h.events.at(-1).pending, false);
});
