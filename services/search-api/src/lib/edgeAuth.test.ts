import test from "node:test";
import assert from "node:assert/strict";
import { Impersonated } from "google-auth-library";
import { edgeAuthMode, assertEdgeAuthConfigured, setEdgeVerifiersForTest } from "./edgeAuth.ts";
import { iapEmailHeader, isIapEnforced, verifyIap } from "./iap.ts";
import { requireIapUser } from "./authMiddleware.ts";
import { resetDriveClientForTest, wifDriveClient } from "./driveReadonly.ts";

const ARN = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:loadbalancer/app/lb/0123456789abcdef";
const AUDIENCE = "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/aws/providers/ecs";

/** process.env を一時的に書き換えて走らせる。 */
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const fakeReq = (headers: Record<string, string>) =>
  ({ header: (n: string) => headers[n.toLowerCase()], headers, method: "GET", path: "/x", query: {}, socket: {} }) as any;

const fakeVerifier = (good: string, email: string) => ({
  verify: async (token: string) => { if (token !== good) throw new Error("bad token"); return email; }
});

test("AUTH_MODE は alb と cloudflare だけを AWS の入口とみなす", () => {
  assert.equal(edgeAuthMode({ AUTH_MODE: "alb" }), "alb");
  assert.equal(edgeAuthMode({ AUTH_MODE: " Cloudflare " }), "cloudflare");
  assert.equal(edgeAuthMode({ AUTH_MODE: "iap" }), null);
  assert.equal(edgeAuthMode({}), null);
});

test("起動時の点検：ALB_ARN・CF_ACCESS_* が足りなければ止める", () => {
  assert.throws(() => assertEdgeAuthConfigured({ AUTH_MODE: "alb" }));
  assert.doesNotThrow(() => assertEdgeAuthConfigured({ AUTH_MODE: "alb", ALB_ARN: ARN }));
  assert.throws(() => assertEdgeAuthConfigured({ AUTH_MODE: "cloudflare", CF_ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com" }));
  assert.doesNotThrow(() => assertEdgeAuthConfigured({}));
});

test("AWS では IAP の署名なしヘッダを読まず、ログインは既定で必須", async () => {
  const req = fakeReq({ "x-goog-authenticated-user-email": "accounts.google.com:evil@example.com" });
  await withEnv({ AUTH_MODE: "alb", IAP_ENFORCE: undefined }, () => {
    assert.equal(iapEmailHeader(req), "");
    assert.equal(isIapEnforced(), true);
  });
  await withEnv({ AUTH_MODE: "alb", IAP_ENFORCE: "false" }, () => assert.equal(isIapEnforced(), false));
  await withEnv({ AUTH_MODE: undefined, IAP_ENFORCE: undefined }, () => {
    assert.equal(iapEmailHeader(req), "accounts.google.com:evil@example.com");
    assert.equal(isIapEnforced(), false);
  });
});

test("verifyIap は AWS では ALB・Cloudflare のトークンを確かめる", async () => {
  setEdgeVerifiersForTest({ alb: fakeVerifier("good", "a@example.com"), cf: fakeVerifier("cfgood", "c@example.com") });
  try {
    await withEnv({ AUTH_MODE: "alb" }, async () => {
      assert.deepEqual(await verifyIap(fakeReq({ "x-amzn-oidc-data": "good" })), { ok: true, email: "a@example.com" });
      assert.equal((await verifyIap(fakeReq({ "x-amzn-oidc-data": "bad" }))).ok, false);
      assert.deepEqual(await verifyIap(fakeReq({})), { ok: false, reason: "missing_header" });
    });
    await withEnv({ AUTH_MODE: "cloudflare" }, async () => {
      assert.deepEqual(await verifyIap(fakeReq({ cookie: "x=1; CF_Authorization=cfgood" })), { ok: true, email: "c@example.com" });
    });
  } finally { setEdgeVerifiersForTest({ alb: null, cf: null }); }
});

test("requireIapUser：AWS では偽の IAP ヘッダで通さず、ALB のトークンで通す", async () => {
  setEdgeVerifiersForTest({ alb: fakeVerifier("good", "a@example.com") });
  const run = async (headers: Record<string, string>) => {
    const req = fakeReq(headers);
    let status = 200;
    const res: any = { status(s: number) { status = s; return res; }, type() { return res; }, send() { return res; } };
    let passed = false;
    await requireIapUser()(req, res, () => { passed = true; });
    return { status: passed ? 200 : status, user: req.user };
  };
  try {
    await withEnv({ AUTH_MODE: "alb", IAP_ENFORCE: undefined, DEV_AS_USER: undefined, LB_PORTAL_SECRET: undefined, STAGING_DEV_AUTH: undefined }, async () => {
      assert.equal((await run({ "x-goog-authenticated-user-email": "accounts.google.com:evil@example.com" })).status, 401);
      const ok = await run({ "x-amzn-oidc-data": "good" });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.user, { email: "a@example.com", source: "iap_jwt" });
    });
  } finally { setEdgeVerifiersForTest({ alb: null }); }
});

test("Drive の読み取り：AWS では Workload Identity から DRIVE_IMPERSONATE_SA になりすます", async () => {
  try {
    resetDriveClientForTest();
    assert.equal(await wifDriveClient({}), null);
    resetDriveClientForTest();
    const client = await wifDriveClient({ GOOGLE_WIF_AUDIENCE: AUDIENCE, AWS_REGION: "ap-northeast-1",
                                           DRIVE_IMPERSONATE_SA: "drive@p.iam.gserviceaccount.com" });
    assert.ok(client instanceof Impersonated);
    assert.equal((client as Impersonated).getTargetPrincipal(), "drive@p.iam.gserviceaccount.com");
  } finally { resetDriveClientForTest(); }
});
