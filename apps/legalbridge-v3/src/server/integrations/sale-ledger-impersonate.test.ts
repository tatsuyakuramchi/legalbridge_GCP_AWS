import test from "node:test";
import assert from "node:assert/strict";
import { Impersonated, OAuth2Client, type AuthClient } from "google-auth-library";
import { GoogleSheetsReader } from "./sale-ledger.js";

// AWS（Workload Identity）・予備系では、台帳もなりすましで読む。
test("なりすましの指定があれば、元の認証から Impersonated を作り使い回す", async () => {
  const source = new OAuth2Client() as unknown as AuthClient;
  const reader = new GoogleSheetsReader("", { impersonate: " lb@p.iam.gserviceaccount.com ", impersonateSource: async () => source });
  const client = await reader.client();
  assert.ok(client instanceof Impersonated);
  assert.equal(client.getTargetPrincipal(), "lb@p.iam.gserviceaccount.com");
  assert.equal(await reader.client(), client);
});

test("元の認証が替われば作り直す", async () => {
  let source = new OAuth2Client() as unknown as AuthClient;
  const reader = new GoogleSheetsReader("", { impersonate: "lb@p.iam.gserviceaccount.com", impersonateSource: async () => source });
  const first = await reader.client();
  source = new OAuth2Client() as unknown as AuthClient;
  assert.notEqual(await reader.client(), first);
});
