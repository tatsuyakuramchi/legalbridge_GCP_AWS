import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { AlbVerifier } from "./alb-auth.js";

const ARN = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:loadbalancer/app/legalbridge-v3/50dc6c495c0c9188";
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

const pair = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const pemOf = (key: ReturnType<typeof pair>) => key.publicKey.export({ format: "pem", type: "spki" }).toString();
// ALB は base64url の末尾に「=」の詰め物を付けることがある。それでも読めることを試すため、付けて作る。
const b64 = (v: unknown) => {
  const raw = Buffer.from(JSON.stringify(v)).toString("base64url");
  return raw + "=".repeat((4 - (raw.length % 4)) % 4);
};

function token(key: ReturnType<typeof pair>, kid: string, over: { header?: Record<string, unknown>; payload?: Record<string, unknown> } = {}) {
  const h = b64({ alg: "ES256", kid, signer: ARN, iss: "https://cognito-idp.ap-northeast-1.amazonaws.com/pool", client: "abc", exp: NOW / 1000 + 120, ...over.header });
  const p = b64({ sub: "1234", email: "Asai@Arclight.co.jp", email_verified: "true", exp: NOW / 1000 + 120, ...over.payload });
  const s = sign("sha256", Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${h}.${p}.${s}`;
}

function verifier(keys: Record<string, ReturnType<typeof pair>>, calls = { n: 0, urls: [] as string[] }) {
  return new AlbVerifier({ albArn: ARN }, async (url) => {
    calls.n += 1; calls.urls.push(url);
    const kid = url.split("/").at(-1) ?? "";
    const k = keys[kid];
    return k ? { ok: true, status: 200, text: async () => pemOf(k) } : { ok: false, status: 404, text: async () => "" };
  }, () => NOW);
}

test("正しいトークンならメールを小文字で返す（詰め物の「=」が付いていても読める）", async () => {
  const k = pair();
  const calls = { n: 0, urls: [] as string[] };
  assert.equal(await verifier({ k1: k }, calls).verify(token(k, "k1")), "asai@arclight.co.jp");
  assert.deepEqual(calls.urls, ["https://public-keys.auth.elb.ap-northeast-1.amazonaws.com/k1"]);
});

test("署名した ALB・署名・期限・メールのどれかが違えば通さない", async () => {
  const k = pair(); const other = pair();
  const v = verifier({ k1: k });
  const otherAlb = ARN.replace("legalbridge-v3", "someone-else");
  await assert.rejects(v.verify(token(k, "k1", { header: { signer: otherAlb } })), /このアプリの ALB/);
  await assert.rejects(v.verify(token(other, "k1")), /署名が正しくありません/);
  await assert.rejects(v.verify(token(k, "k1", { payload: { exp: NOW / 1000 - 3600 } })), /期限/);
  await assert.rejects(v.verify(token(k, "k1", { header: { alg: "HS256" } })), /ES256/);
  await assert.rejects(v.verify(token(k, "k1", { payload: { email: "" } })), /メールがありません/);
  await assert.rejects(v.verify(token(k, "k1", { payload: { email_verified: false } })), /確かめられていません/);
  await assert.rejects(v.verify(token(k, "k9")), /公開鍵を取れません/);
  await assert.rejects(v.verify(token(k, "../k1")), /鍵 ID の形/);
  await assert.rejects(v.verify("abc"), /形/);
});

test("公開鍵は鍵 ID ごとに 1 回だけ取る", async () => {
  const k = pair();
  const calls = { n: 0, urls: [] as string[] };
  const v = verifier({ k1: k }, calls);
  await v.verify(token(k, "k1"));
  await v.verify(token(k, "k1"));
  assert.equal(calls.n, 1);
});

test("ALB_ARN が無い・形が違うなら作れない", () => {
  assert.throws(() => new AlbVerifier({ albArn: "" }), /ALB_ARN/);
  assert.throws(() => new AlbVerifier({ albArn: "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:targetgroup/x/1" }), /ALB_ARN/);
});

test("認証の中間処理：ALB のトークンを検証し、メールから役割を決める", async () => {
  const { config } = await import("./config.js");
  const { authenticate, setAlbVerifierForTest } = await import("./auth.js");
  const k = pair();
  const saved = { ...config };
  Object.assign(config, { authMode: "alb", adminEmails: ["asai@arclight.co.jp"], legalEmails: [], requesterDomains: ["arclight.co.jp"] });
  setAlbVerifierForTest(verifier({ k1: k }));
  const run = (headers: Record<string, string>, path = "/matters") => new Promise<{ status: number; body?: unknown; user?: unknown }>((resolve) => {
    const req = { path, header: (n: string) => headers[n.toLowerCase()] } as never;
    const locals: Record<string, unknown> = {};
    const res = { locals, status(code: number) { return { json: (body: unknown) => resolve({ status: code, body }) }; } } as never;
    authenticate(req, res, (err?: unknown) => resolve({ status: err ? 500 : 200, user: locals.currentUser }));
  });
  try {
    const ok = await run({ "x-amzn-oidc-data": token(k, "k1") });
    assert.deepEqual(ok, { status: 200, user: { email: "asai@arclight.co.jp", role: "admin", source: "alb" } });
    const staff = await run({ "x-amzn-oidc-data": token(k, "k1", { payload: { email: "yamada@arclight.co.jp" } }) });
    assert.equal((staff.user as { role: string }).role, "requester");
    assert.equal((await run({ "x-amzn-oidc-data": token(k, "k1", { payload: { email: "x@example.com" } }) })).status, 403);
    // メールのヘッダだけ（トークン無し）や、IAP のヘッダは通さない。
    assert.equal((await run({ "x-amzn-oidc-identity": "asai@arclight.co.jp" })).status, 401);
    assert.equal((await run({ "x-goog-authenticated-user-email": "accounts.google.com:asai@arclight.co.jp" })).status, 401);
    assert.equal((await run({ "x-amzn-oidc-data": "a.b.c" })).status, 401);
    assert.equal((await run({}, "/health")).status, 200, "/health は通す");
    assert.equal((await run({}, "/internal/jobs/daily")).status, 200, "/internal は各受信口が守る");
  } finally {
    Object.assign(config, saved);
    setAlbVerifierForTest(null);
  }
});
