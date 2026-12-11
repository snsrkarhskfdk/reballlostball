const META_ENV = Object.freeze({
  "reball-supabase-url": ["SUPABASE_URL"],
  "reball-supabase-publishable-key": ["SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"],
  "reball-toss-client-key": ["TOSS_CLIENT_KEY", "TOSS_PAYMENTS_CLIENT_KEY"],
  "reball-captcha-provider": ["AUTH_CAPTCHA_PROVIDER", "CAPTCHA_PROVIDER"],
  "reball-captcha-site-key": ["AUTH_CAPTCHA_SITE_KEY", "CAPTCHA_SITE_KEY"],
});

// These values are browser-public project metadata. Authorization remains enforced
// by Supabase Auth, RLS, and the Edge Function trust boundary.
const PRODUCTION_PUBLIC_DEFAULTS = Object.freeze({
  "reball-supabase-url": "https://qbftalhhyfcndanrcwpy.supabase.co",
  "reball-supabase-publishable-key": "sb_publishable_K876i166RCGtBxdp3xRQZw_yJxPaKwL",
});

function firstValue(env, names) {
  return names.map((name) => String(env[name] || "").trim()).find(Boolean) || "";
}

function escapeAttribute(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

function validate(values, requireComplete, isProductionBuild) {
  const url = values["reball-supabase-url"];
  const key = values["reball-supabase-publishable-key"];
  if (Boolean(url) !== Boolean(key)) throw new Error("SUPABASE_URL과 publishable key는 함께 설정해야 합니다.");
  if (url) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(parsed.origin)) {
      throw new Error("SUPABASE_URL은 HTTPS 또는 로컬 주소여야 합니다.");
    }
  }
  const provider = values["reball-captcha-provider"].toLowerCase();
  const siteKey = values["reball-captcha-site-key"];
  if (Boolean(provider) !== Boolean(siteKey)) throw new Error("CAPTCHA provider와 site key는 함께 설정해야 합니다.");
  if (provider && !["turnstile", "hcaptcha"].includes(provider)) throw new Error("지원하지 않는 CAPTCHA provider입니다.");
  if (isProductionBuild && provider && provider !== "turnstile") throw new Error("운영 CAPTCHA는 Cloudflare Turnstile로 통일합니다.");
  values["reball-captcha-provider"] = provider;
  const tossKey = values["reball-toss-client-key"];
  if (tossKey && !/^(test|live)_(?:g?ck)_/.test(tossKey)) throw new Error("Toss client key 형식이 올바르지 않습니다.");
  if (requireComplete && (!url || !key || !provider || !siteKey)) {
    throw new Error("운영 빌드에 필요한 공개 Supabase/Turnstile 설정이 없습니다.");
  }
  if (isProductionBuild) {
    // A production storefront must never silently ship a disabled or sandbox checkout.
    if (!/^live_(?:g?ck)_/.test(tossKey)) {
      throw new Error("운영 빌드에는 Toss LIVE client key가 필요합니다.");
    }
    if (/^[123]x0{20}[A-Z]{2}$/.test(siteKey)) {
      throw new Error("운영 빌드에서는 Turnstile test site key를 사용할 수 없습니다.");
    }
  }
}

// Both the storefront and the operator console use these values. A preview
// without project metadata must remain disconnected, including on Vercel.
// Match the hosted projects enforced by the payment Edge functions.
const TEST_ORIGIN = "https://aohziyemqxfhpbbqpicx.supabase.co";
function assertProjectBoundary(values, production) {
  const raw = values["reball-supabase-url"];
  const key = values["reball-supabase-publishable-key"];
  const toss = values["reball-toss-client-key"];
  const origin = raw.replace(/\/$/, "");
  if (!production && toss.startsWith("live_")) throw new Error("비운영 빌드에는 Toss TEST 키만 사용할 수 있습니다.");
  if (!raw) {
    if (toss) throw new Error("TEST 결제에는 격리 Supabase 공개 설정이 필요합니다.");
    return;
  }
  const parsed = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  const offline = parsed.hostname.endsWith(".test") || local;
  // Reject credentials, paths, aliases and deceptive production hostnames.
  if (origin !== parsed.origin || (production
    ? origin !== PRODUCTION_PUBLIC_DEFAULTS["reball-supabase-url"]
    : (origin !== TEST_ORIGIN && !offline))) {
    throw new Error("빌드 환경에 허용된 Supabase 프로젝트 주소를 확인하세요.");
  }
  if (!production && key === PRODUCTION_PUBLIC_DEFAULTS["reball-supabase-publishable-key"]) {
    throw new Error("비운영 빌드에 운영 Supabase 공개 키를 사용하지 마세요.");
  }
  // Prevent accidentally embedding server credentials in either generated HTML.
  if (/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key)) return;
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) {
    try {
      const payload = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8"));
      // This checks the label and target only. Authorization stays server-side.
      if (payload.role === "anon" && (offline || payload.ref === parsed.hostname.split(".")[0])) return;
    } catch { /* reject malformed legacy tokens without printing them */ }
  }
  throw new Error("Supabase에는 publishable 또는 해당 프로젝트의 anon 공개 키만 사용할 수 있습니다.");
}

export function injectPublicConfig(html, env = process.env) {
  const isProductionBuild = String(env.VERCEL_ENV || "").toLowerCase() === "production";
  const values = Object.fromEntries(Object.entries(META_ENV).map(([metaName, envNames]) => [
    metaName, firstValue(env, envNames),
  ]));
  // Retain the known production pair only as a pair. Partial overrides are errors.
  if (isProductionBuild && !values["reball-supabase-url"] && !values["reball-supabase-publishable-key"]) {
    Object.assign(values, PRODUCTION_PUBLIC_DEFAULTS);
  }
  const requireComplete = isProductionBuild || String(env.PUBLIC_CONFIG_REQUIRED || "").toLowerCase() === "true";
  validate(values, requireComplete, isProductionBuild);
  assertProjectBoundary(values, isProductionBuild);
  let output = String(html);
  for (const [name, value] of Object.entries(values)) {
    const pattern = new RegExp(`(<meta\\s+name=["']${name}["']\\s+content=["'])[^"']*(["']\\s*\\/?>)`, "i");
    if (!pattern.test(output)) throw new Error(`index.html에 ${name} meta가 없습니다.`);
    output = output.replace(pattern, (_match, prefix, suffix) => `${prefix}${escapeAttribute(value)}${suffix}`);
  }
  return output;
}
