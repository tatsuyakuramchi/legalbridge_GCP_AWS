import test from "node:test";
import assert from "node:assert/strict";
import { AwsClient } from "google-auth-library";
import { awsWorkloadIdentity, ContainerCredentialsSupplier, createWifClient, wifSettingsFromEnv } from "./aws-wif.js";

const AUDIENCE = "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/aws-legalbridge/providers/aws";
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

test("GOOGLE_WIF_AUDIENCE が空なら使わない。形が違う・リージョンが無いなら止める", () => {
  assert.equal(wifSettingsFromEnv({}), null);
  assert.equal(awsWorkloadIdentity({}), null);
  assert.throws(() => wifSettingsFromEnv({ GOOGLE_WIF_AUDIENCE: "projects/1/pools/x", AWS_REGION: "ap-northeast-1" }), /形が違います/);
  assert.throws(() => wifSettingsFromEnv({ GOOGLE_WIF_AUDIENCE: AUDIENCE }), /AWS_REGION/);
  assert.deepEqual(
    wifSettingsFromEnv({ GOOGLE_WIF_AUDIENCE: AUDIENCE, AWS_DEFAULT_REGION: "ap-northeast-1", GOOGLE_WIF_SERVICE_ACCOUNT: " lb@p.iam.gserviceaccount.com " }),
    { audience: AUDIENCE, serviceAccount: "lb@p.iam.gserviceaccount.com", region: "ap-northeast-1" });
  assert.throws(() => wifSettingsFromEnv({ GOOGLE_WIF_AUDIENCE: AUDIENCE, AWS_REGION: "ap-northeast-1", GOOGLE_WIF_SERVICE_ACCOUNT: "x/../y@evil.com" }), /サービスアカウントのメール/);
});

test("ECS のコンテナの資格情報エンドポイントから取り、期限の 5 分前まで持ち回す", async () => {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  let now = NOW;
  const s = new ContainerCredentialsSupplier("ap-northeast-1",
    { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" },
    async (url, init) => {
      calls.push({ url, headers: init?.headers });
      return { ok: true, status: 200, json: async () => ({
        AccessKeyId: `AKIA${calls.length}`, SecretAccessKey: "secret", Token: "session",
        Expiration: new Date(NOW + 60 * 60 * 1000).toISOString() }) };
    }, () => now);
  assert.equal(await s.getAwsRegion(), "ap-northeast-1");
  assert.deepEqual(await s.getAwsSecurityCredentials(), { accessKeyId: "AKIA1", secretAccessKey: "secret", token: "session" });
  assert.equal(calls[0].url, "http://169.254.170.2/v2/credentials/abc");
  now = NOW + 50 * 60 * 1000;
  assert.equal((await s.getAwsSecurityCredentials()).accessKeyId, "AKIA1", "期限の 5 分前までは取り直さない");
  now = NOW + 56 * 60 * 1000;
  assert.equal((await s.getAwsSecurityCredentials()).accessKeyId, "AKIA2", "期限が近づいたら取り直す");
});

test("FULL_URI のときは認可のトークンを付ける。エンドポイントが無ければ環境変数、それも無ければ理由を言って止める", async () => {
  const seen: Array<Record<string, string> | undefined> = [];
  const full = new ContainerCredentialsSupplier("ap-northeast-1",
    { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1338/creds", AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok" },
    async (_url, init) => { seen.push(init?.headers); return { ok: true, status: 200, json: async () => ({ AccessKeyId: "A", SecretAccessKey: "S" }) }; });
  assert.deepEqual(await full.getAwsSecurityCredentials(), { accessKeyId: "A", secretAccessKey: "S" });
  assert.deepEqual(seen[0], { Authorization: "tok" });

  const fromEnv = new ContainerCredentialsSupplier("ap-northeast-1", { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S", AWS_SESSION_TOKEN: "T" });
  assert.deepEqual(await fromEnv.getAwsSecurityCredentials(), { accessKeyId: "K", secretAccessKey: "S", token: "T" });

  await assert.rejects(new ContainerCredentialsSupplier("ap-northeast-1", {}).getAwsSecurityCredentials(), /AWS の資格情報がありません/);
  const failing = new ContainerCredentialsSupplier("ap-northeast-1", { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/x" },
    async () => ({ ok: false, status: 500, json: async () => ({}) }));
  await assert.rejects(failing.getAwsSecurityCredentials(), /タスクロールの資格情報を取れません（500）/);
});

test("AwsClient を組み立てる：宛先・なりすます SA・取り出し口", async () => {
  const supplier = new ContainerCredentialsSupplier("ap-northeast-1", {});
  const withSa = createWifClient({ audience: AUDIENCE, serviceAccount: "lb@p.iam.gserviceaccount.com", region: "ap-northeast-1" }, supplier);
  assert.ok(withSa instanceof AwsClient);
  assert.equal(withSa.getServiceAccountEmail(), "lb@p.iam.gserviceaccount.com");
  const direct = createWifClient({ audience: AUDIENCE, serviceAccount: "", region: "ap-northeast-1" }, supplier);
  assert.equal(direct.getServiceAccountEmail(), null);

  const source = awsWorkloadIdentity({ GOOGLE_WIF_AUDIENCE: AUDIENCE, AWS_REGION: "ap-northeast-1" });
  assert.equal(source?.kind, "aws-wif");
  const client = await source!.client();
  assert.equal(await source!.client(), client, "同じクライアントを使い回す（トークンも持ち回される）");
});

test("Google STS に渡す署名付きの GetCallerIdentity を作れる（通信はしない）", async () => {
  const supplier = new ContainerCredentialsSupplier("ap-northeast-1",
    { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "session-token" });
  const client = createWifClient({ audience: AUDIENCE, serviceAccount: "", region: "ap-northeast-1" }, supplier);
  const subject = JSON.parse(decodeURIComponent(await client.retrieveSubjectToken())) as {
    url: string; method: string; headers: Array<{ key: string; value: string }>;
  };
  const header = (k: string) => subject.headers.find((h) => h.key.toLowerCase() === k)?.value ?? "";
  assert.equal(subject.method, "POST");
  assert.match(subject.url, /^https:\/\/sts\.ap-northeast-1\.amazonaws\.com\?Action=GetCallerIdentity/);
  assert.equal(header("x-goog-cloud-target-resource"), AUDIENCE);
  assert.equal(header("x-amz-security-token"), "session-token");
  assert.match(header("authorization"), /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-northeast-1\/sts\/aws4_request/);
});
