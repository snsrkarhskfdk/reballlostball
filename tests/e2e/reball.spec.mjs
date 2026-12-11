import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

const routes = [
  ["home", "/#/"],
  ["product", "/#/product/titleist-pro-v1-v1x-lostball"],
  ["cart", "/#/cart"],
  ["checkout", "/#/checkout"],
  ["login", "/#/login"],
  ["signup", "/#/signup"],
  ["guest order", "/#/login/order"],
];

test("signup completion does not claim an unconfirmed email was delivered", async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("reball.pendingSignupEmail", "test@example.invalid");
    sessionStorage.setItem("reball.pendingSignupLoginId", "syntheticuser");
  });
  await page.goto("/#/signup/complete");
  const card = page.locator(".signup-complete-card");
  await expect(card).toContainText("test@example.invalid");
  await expect(card).toContainText("인증 메일을 확인");
  await expect(card).toContainText("고객센터");
  await expect(card).not.toContainText("메일을 보냈습니다");
  await expect(card).not.toContainText("회원 정보를 다시 입력");
  await card.getByRole("button", { name: "고객센터" }).click();
  await expect(page).toHaveURL(/#\/customer-center$/);
  await expect(page.locator('footer a[href^="tel:"]').first()).toBeVisible();
});

test("signup completion without stored details still offers honest guidance", async ({ page }) => {
  await page.goto("/#/signup/complete");
  const card = page.locator(".signup-complete-card");
  await expect(card).toContainText("입력하신 이메일 주소의 인증 메일을 확인");
  await expect(card).toContainText("고객센터");
  await expect(card).not.toContainText("메일을 보냈습니다");
});

test("development entry uses the production HTML and app module", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.ok()).toBe(true);
  await expect(page.locator("script[type=module][src^='./app.js']")).toHaveCount(1);
  await expect(page.locator("script[src*='app-current']")).toHaveCount(0);
});

test("Supabase CDN failure keeps the static storefront available", async ({ page }) => {
  await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort("failed"));
  await page.goto("/#/");
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.locator(".featured-product-grid")).toBeVisible();
});

test("a stalled Supabase CDN cannot hold the storefront module blank", async ({ page }) => {
  await page.route("https://cdn.jsdelivr.net/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.abort("timedout");
  });
  await page.goto("/#/");
  await expect(page.locator("main h1")).toHaveCount(1, { timeout: 5_000 });
  await expect(page.locator(".featured-product-grid")).toBeVisible();
});

test("checkout exposes the server-required five-digit postal code", async ({ page }) => {
  await page.goto("/#/checkout");
  const postal = page.locator('input[name="zipCode"]');
  await expect(postal).toHaveCount(1);
  await expect(postal).toHaveAttribute("pattern", "[0-9]{5}");
});

test("checkout exposes only the current Toss payment authority and never the retired direct settlement account", async ({ page }) => {
  await page.goto("/#/checkout");
  const policies = page.locator(".checkout-policy-stack");
  await expect(policies).toContainText("토스페이먼츠 결제 안내");
  await expect(policies).toContainText("카드·계좌이체·간편결제는 토스페이먼츠 결제창에서 안전하게 진행됩니다.");
  await expect(policies).not.toContainText("예금주");
  await expect(page.locator('input[name="payment"][value="virtual"], input[name="payment"][value="virtual_account"]')).toHaveCount(0);
});

test("Toss success return confirms on the server and removes paymentKey from the URL", async ({ page }) => {
  let confirmationPayload;
  await page.route("**/functions/v1/payment-confirm", async (route) => {
    confirmationPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        order: {
          id: "order-1", orderNo: "ORDER-1", status: "paid", paymentStatus: "paid",
          deliveryStatus: "preparing", totalKrw: 17000, paidAmount: 17000, paymentMethod: "card", items: [],
        },
      }),
    });
  });
  await page.goto("/?payment=success&paymentKey=pk_test&orderId=order-1&amount=17000#/payment/success");
  await expect.poll(() => confirmationPayload).toBeTruthy();
  expect(confirmationPayload).toEqual({ paymentKey: "pk_test", orderId: "ORDER-1", amount: 17000 });
  await expect(page).toHaveURL(/#\/order\/ORDER-1$/);
  expect(new URL(page.url()).searchParams.has("paymentKey")).toBe(false);
});

test("mock card confirmation failure never renders a completed order, scrubs provider secrets, and retains retry context", async ({ page }) => {
  await page.route("**/functions/v1/payment-confirm", async (route) => {
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Mock card was rejected", code: "MOCK_CARD_DECLINED" }) });
  });
  await page.goto("/?payment=success&paymentKey=pk_fail&orderId=order-2&amount=17000#/payment/success");
  await expect(page).toHaveURL(/#\/payment\/fail\?orderId=ORDER-2$/);
  const finalUrl = new URL(page.url());
  expect(finalUrl.searchParams.has("paymentKey")).toBe(false);
  expect(finalUrl.hash).toBe("#/payment/fail?orderId=ORDER-2");
  expect(finalUrl.hash).not.toContain("paymentKey");
  expect(finalUrl.hash).not.toContain("code=");
  expect(finalUrl.hash).not.toContain("message=");
});

for (const [name, route] of routes) {
  test(`${name} exposes one page-level heading`, async ({ page }) => {
    await page.goto(route);
    await expect(page.locator("main h1")).toHaveCount(1);
  });
}

test("home keeps five semantic stages while placing purchasable products directly after the hero", async ({ page }) => {
  await page.goto("/#/");
  const stages = page.locator("main [data-home-stage]");
  await expect(stages).toHaveCount(5);
  expect(await stages.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-home-stage")))).toEqual(["1", "3", "2", "4", "5"]);
  await expect(page.locator("main .home-stage--store")).toHaveCount(0);
  await expect(page.locator("footer .footer-store-business")).toHaveCount(1);
});

async function seedForgedAdminState(page) {
  await page.addInitScript(() => {
    localStorage.setItem("reball.adminUser", JSON.stringify({ id: "admin", role: "owner_admin" }));
    localStorage.setItem("reball.adminCredentials", JSON.stringify({ id: "admin", password: "forged" }));
  });
}

test("legacy admin route is retired and forged local state cannot reveal the operations console", async ({ page }) => {
  await seedForgedAdminState(page);
  await page.goto("/#/admin");
  await expect(page).toHaveURL(/\/store-manager$/);
  await expect(page.locator("[data-login-panel]")).toBeVisible();
  await expect(page.locator("[data-app-panel]")).toBeHidden();
});

test("bookmarked legacy admin route with query is also retired", async ({ page }) => {
  await seedForgedAdminState(page);
  await page.goto("/#/admin?source=bookmark&next=orders");
  await expect(page).toHaveURL(/\/store-manager$/);
  await expect(page.locator("[data-login-panel]")).toBeVisible();
  await expect(page.locator("[data-app-panel]")).toBeHidden();
});

test("legacy sensitive localStorage is purged", async ({ page }) => {
  await page.addInitScript(() => {
    for (const key of ["reball.ephemeralOrders", "reball.adminUser", "reball.adminCredentials", "reball.adminCustomers", "reball.pendingSignupEmail"]) localStorage.setItem(key, "sensitive-test-value");
  });
  await page.goto("/#/");
  const remaining = await page.evaluate(() => Object.keys(localStorage).filter((key) => ["reball.ephemeralOrders", "reball.adminUser", "reball.adminCredentials", "reball.adminCustomers", "reball.pendingSignupEmail"].includes(key)));
  expect(remaining).toEqual([]);
});

test("product is purchasable only with a server-backed exact variant", async ({ page }) => {
  await page.goto("/#/product/titleist-pro-v1-v1x-lostball");
  const buy = page.locator("[data-add-detail]");
  await expect(buy).toHaveCount(1);
  const state = await buy.evaluate((button) => ({ disabled: button.disabled, variantId: button.getAttribute("data-variant-id") }));
  if (!state.disabled) expect(state.variantId).toBeTruthy();
});

for (const width of [360, 390, 768, 1024, 1440]) {
  test(`viewport ${width}px has no document-level horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflow).toBe(false);
  });
}

test("primary storefront commerce action is keyboard reachable", async ({ page }) => {
  await page.goto("/#/");
  const primary = page.locator(".featured-product-grid .product-card").first().locator("a, button").first();
  await expect(primary).toHaveCount(1);
  await primary.focus();
  await expect(primary).toBeFocused();
});


test("product navigation resets scroll while product interaction keeps its position", async ({ page }) => {
  await page.goto("/#/");
  const product = page.locator(".featured-product-grid .product-media-link").first();
  await product.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  await product.click();
  await expect(page).toHaveURL(/#\/product\//);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.locator("[data-gallery-thumb]").first().click();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.evaluate(() => { location.hash = "/product/bridgestone-tour-b-lostball"; });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});


test("storefront displays saved multiline wording as text and respects cleared descriptions", async ({ page }) => {
  let sdkLoads = 0;
  let summary = "첫째 줄\n둘째 줄 <img src=x onerror=alert(1)>";
  const raw = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  const html = raw.replace('meta name="reball-supabase-url" content=""', 'meta name="reball-supabase-url" content="https://fake.supabase.test"').replace('meta name="reball-supabase-publishable-key" content=""', 'meta name="reball-supabase-publishable-key" content="test-publishable"');
  await page.route("**/index.html*", route => route.fulfill({ contentType: "text/html", body: html }));
  await page.route("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.110.2/+esm", async route => {
    sdkLoads += 1;
    if (sdkLoads === 1) await new Promise(resolve => setTimeout(resolve, 3200));
    return route.fulfill({ contentType: "text/javascript", body: `
    export function createClient() { return {
      auth: { getSession: async()=>({data:{session:null}}), onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}) },
      from:()=>({select(){return this},eq:async()=>({data:[{slug:"titleist-pro-v1-v1x-lostball",name:"수정한 상품명",subtitle:"수정한 한줄 설명",summary:${JSON.stringify(summary)},brands:{slug:"titleist",name:"타이틀리스트"},product_variants:[{id:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",sku:"TEST-A-10",option_model:"PRO V1",option_color:"화이트",grade:"A",pack_size:10,price_krw:15000,stock_qty:3,active:true}]}],error:null})})
    }; }
  ` }); });
  await page.goto("/index.html#/product/titleist-pro-v1-v1x-lostball");
  await expect(page.locator("main h1")).toHaveText("수정한 상품명");
  await expect(page.locator(".product-description")).toHaveText(summary, { useInnerText: true });
  await expect(page.locator("[data-add-detail]")).toBeEnabled();
  await expect(page.locator("[data-add-detail]")).toHaveAttribute("data-variant-id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  await expect(page.locator(".product-description br")).toHaveCount(1);
  await expect(page.locator(".product-description img")).toHaveCount(0);
  summary = "";
  await page.reload();
  await expect(page.locator("main h1")).toHaveText("수정한 상품명");
  await expect(page.locator(".product-description")).toBeEmpty();
});

test("signup resend recovers from Edge quota 429 with fresh CAPTCHA and customer support", async ({ page }) => {
  // A local rate limit returns 429. Upstream mail 429 stays a neutral 202 at the Edge.
  const attempts = [];
  const email = "recovery@example.invalid";
  const html = (await readFile(new URL("../../index.html", import.meta.url), "utf8"))
    .replace('name="reball-supabase-url" content=""', 'name="reball-supabase-url" content="https://mock.invalid"')
    .replace('name="reball-supabase-publishable-key" content=""', 'name="reball-supabase-publishable-key" content="synthetic"')
    .replace('name="reball-captcha-provider" content=""', 'name="reball-captcha-provider" content="turnstile"')
    .replace('name="reball-captcha-site-key" content=""', 'name="reball-captcha-site-key" content="synthetic"');
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.route("**/index.html*", route => route.fulfill({ contentType: "text/html", body: html }));
  await page.addInitScript(value => {
    sessionStorage.setItem("reball.pendingSignupEmail", value);
    window.turnstile = { render(_el, opts) { window.solveCaptcha = opts.callback; return "mock"; }, reset() {} };
  }, email);
  await page.route("https://mock.invalid/functions/v1/signup-with-login-id", route => {
    attempts.push(route.request().postDataJSON());
    const headers = { "access-control-allow-origin": "*" };
    return attempts.length === 1
      ? route.fulfill({ status: 429, headers, json: { code: "RATE_LIMITED", message: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." } })
      : route.fulfill({ status: 202, headers, json: { accepted: true, message: "요청이 접수되었습니다. 스팸함을 확인해 주세요." } });
  });
  await page.goto("/index.html#/signup/complete");
  await page.getByRole("button", { name: "인증 메일 재요청" }).click();
  const form = page.locator('[data-auth-mode="signup-resend"]');
  const result = form.getByRole("status");
  const submit = form.getByRole("button", { name: "인증 메일 재요청" });
  await expect(form.locator('[name="email"]')).toHaveValue(email);
  await expect(form.locator("[data-captcha-widget]")).toHaveAttribute("data-captcha-mounted", "true");
  await page.evaluate(() => window.solveCaptcha("first"));
  await submit.click();
  await expect(result).toContainText("잠시 후 다시 시도");
  await expect(form.locator("[data-captcha-token]")).toHaveValue("");
  await submit.click();
  await expect(result).toContainText("자동입력 방지 확인");
  expect(attempts).toHaveLength(1);
  await page.evaluate(() => window.solveCaptcha("second"));
  await submit.click();
  await expect(result).toContainText("요청이 접수되었습니다");
  await expect(result).not.toContainText("메일을 보냈습니다");
  expect(attempts).toEqual(["first", "second"].map(captchaToken => ({ mode: "resend", email, captchaToken })));
  await page.locator(".signup-complete-card").getByRole("button", { name: "고객센터" }).click();
  await expect(page).toHaveURL(/#\/customer-center$/);
  await expect(page.locator('footer a[href^="tel:"]').first()).toBeVisible();
});
