import test from "node:test";
import assert from "node:assert/strict";

import { injectPublicConfig } from "../../scripts/public-config.mjs";

const template = `
<meta name="reball-supabase-url" content="" />
<meta name="reball-supabase-publishable-key" content="" />
<meta name="reball-toss-client-key" content="" />
<meta name="reball-captcha-provider" content="" />
<meta name="reball-captcha-site-key" content="" />`;

test("공개 런타임 설정을 정적 HTML meta에 주입한다", () => {
  const output = injectPublicConfig(template, {
    SUPABASE_URL: "https://example.supabase.test",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_public",
    TOSS_CLIENT_KEY: "test_ck_public",
    AUTH_CAPTCHA_PROVIDER: "turnstile",
    AUTH_CAPTCHA_SITE_KEY: "captcha-public",
  });
  assert.match(output, /reball-supabase-url" content="https:\/\/example\.supabase\.test"/);
  assert.match(output, /reball-captcha-provider" content="turnstile"/);
  assert.match(output, /reball-toss-client-key" content="test_ck_public"/);
});

const isolated = {
  SUPABASE_URL: "https://aohziyemqxfhpbbqpicx.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic",
};
const prodUrl = "https://qbftalhhyfcndanrcwpy.supabase.co";
test("unconfigured Vercel builds and previews cannot inherit production metadata", () => {
  for (const env of [{ VERCEL: "1" }, { VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, {}]) {
    assert.equal(injectPublicConfig(template, env), template);
    assert.throws(() => injectPublicConfig(template, { ...env, ...isolated, SUPABASE_URL: prodUrl }), /프로젝트/);
  }
});

test("짝이 맞지 않는 공개 설정은 빌드 전에 거부한다", () => {
  assert.throws(() => injectPublicConfig(template, { SUPABASE_URL: "https://example.supabase.test" }), /함께 설정/);
  assert.throws(() => injectPublicConfig(template, { CAPTCHA_PROVIDER: "turnstile" }), /함께 설정/);
});

const production = {
  VERCEL_ENV: "production", AUTH_CAPTCHA_PROVIDER: "turnstile",
  AUTH_CAPTCHA_SITE_KEY: "actual-site-fixture", TOSS_CLIENT_KEY: "live_ck_fixture",
};
test("production refuses empty/sandbox payment keys and Cloudflare dummy sitekeys", () => {
  for (const key of ["", "test_ck_fixture", "test_gck_fixture"]) {
    assert.throws(() => injectPublicConfig(template, { ...production, TOSS_CLIENT_KEY: key }), /LIVE/);
  }
  for (const sitekey of ["1x00000000000000000000AA", "2x00000000000000000000AB", "1x00000000000000000000BB", "2x00000000000000000000BB", "3x00000000000000000000FF"]) {
    assert.throws(() => injectPublicConfig(template, { ...production, AUTH_CAPTCHA_SITE_KEY: sitekey }), /test site key/);
  }
  assert.match(injectPublicConfig(template, production), /live_ck_fixture/);
  assert.match(injectPublicConfig(template, { ...production, ...isolated, VERCEL_ENV: "preview", TOSS_CLIENT_KEY: "test_ck_fixture", AUTH_CAPTCHA_SITE_KEY: "1x00000000000000000000AA" }), /test_ck_fixture/);
});


test("hCaptcha remains available in local/preview while production stays Turnstile only", () => {
  for (const VERCEL_ENV of ["", "preview"]) {
    assert.match(injectPublicConfig(template, { ...production, VERCEL_ENV, TOSS_CLIENT_KEY: "test_ck_fixture", SUPABASE_URL: "https://staging.supabase.test", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture", AUTH_CAPTCHA_PROVIDER: "hcaptcha", PUBLIC_CONFIG_REQUIRED: "true" }), /content="hcaptcha"/);
  }
  assert.throws(() => injectPublicConfig(template, { ...production, AUTH_CAPTCHA_PROVIDER: "hcaptcha" }), /Turnstile/);
  assert.throws(() => injectPublicConfig(template, { ...production, VERCEL_ENV: "preview", AUTH_CAPTCHA_PROVIDER: "unknown" }), /provider/);
});


test("production uses the production pair and rejects partial override or test DB", () => {
  const output = injectPublicConfig(template, production);
  assert.ok(output.includes(prodUrl));
  assert.match(output, /sb_publishable_[a-zA-Z0-9_-]+/);
  assert.throws(() => injectPublicConfig(template, { ...production, ...isolated }), /프로젝트/);
  assert.throws(() => injectPublicConfig(template, { ...production, SUPABASE_URL: prodUrl }), /함께 설정/);
  assert.throws(() => injectPublicConfig(template, { ...production, SUPABASE_PUBLISHABLE_KEY: isolated.SUPABASE_PUBLISHABLE_KEY }), /함께 설정/);
});

test("preview cannot use LIVE, another host, misleading URL or missing project", () => {
  const preview = { ...isolated, VERCEL_ENV: "preview", TOSS_CLIENT_KEY: "test_ck_synthetic" };
  for (const SUPABASE_URL of [prodUrl + "/", prodUrl + ":443", isolated.SUPABASE_URL + "/../", "https://other.supabase.co", "https://a@" + isolated.SUPABASE_URL.slice(8), "https://test.invalid"]) {
    assert.throws(() => injectPublicConfig(template, { ...preview, SUPABASE_URL }), /프로젝트/);
  }
  assert.throws(() => injectPublicConfig(template, { ...preview, TOSS_CLIENT_KEY: "live_gck_synthetic" }), /TEST/);
  assert.throws(() => injectPublicConfig(template, { VERCEL_ENV: "preview", TOSS_CLIENT_KEY: preview.TOSS_CLIENT_KEY }), /격리/);
  const prodKey = injectPublicConfig(template, production).match(/sb_publishable_[a-zA-Z0-9_-]+/)[0];
  assert.throws(() => injectPublicConfig(template, { ...preview, SUPABASE_PUBLISHABLE_KEY: prodKey }), /운영 Supabase/);
  assert.match(injectPublicConfig(template, preview), /test_ck_synthetic/);
});

test("browser metadata rejects server credentials and wrong-project legacy tokens", () => {
  const ref = new URL(isolated.SUPABASE_URL).hostname.split(".")[0];
  const jwt = (role, project) => "eyJhbGciOiJub25lIn0." + Buffer.from(JSON.stringify({role,ref:project})).toString("base64url") + ".synthetic";
  const env = { VERCEL_ENV: "preview", SUPABASE_URL: isolated.SUPABASE_URL };
  for (const SUPABASE_ANON_KEY of ["sb_secret_synthetic", "eyJ0.XX.invalid", jwt("service_role",ref), jwt("anon","other")]) {
    assert.throws(() => injectPublicConfig(template, { ...env, SUPABASE_ANON_KEY }), /공개 키/);
  }
  assert.ok(injectPublicConfig(template, { ...env, SUPABASE_ANON_KEY: jwt("anon",ref) }).includes(jwt("anon",ref)));
});
