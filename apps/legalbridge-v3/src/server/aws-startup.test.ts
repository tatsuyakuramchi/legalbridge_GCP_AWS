import test from "node:test";
import assert from "node:assert/strict";
import { awsStartupCheck } from "./aws-startup.js";

const base = { authMode: "iap", albArn: "", driveFolderId: "", driveMatterParentFolderId: "", gmailSender: "", gmailDelegationSa: "" };
const AUDIENCE = "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/aws/providers/ecs";
const ARN = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:loadbalancer/app/lb/0123456789abcdef";

test("GCP の構成では何も出さない", () => {
  assert.deepEqual(awsStartupCheck(base, {}), { errors: [], warnings: [] });
});

test("AUTH_MODE=alb は ALB_ARN が正しくないと止める", () => {
  assert.equal(awsStartupCheck({ ...base, authMode: "alb" }, {}).errors.length, 1);
  assert.deepEqual(awsStartupCheck({ ...base, authMode: "alb", albArn: ARN }, {}).errors, []);
});

test("Workload Identity の設定漏れを知らせる", () => {
  const env = { GOOGLE_WIF_AUDIENCE: AUDIENCE, AWS_REGION: "ap-northeast-1" };
  const r = awsStartupCheck({ ...base, driveFolderId: "f", gmailSender: "a@example.com" }, env);
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 2);
  assert.deepEqual(awsStartupCheck({ ...base, driveFolderId: "f", gmailSender: "a@example.com", gmailDelegationSa: "x" },
    { ...env, DRIVE_IMPERSONATE_SA: "d@p.iam.gserviceaccount.com" }).warnings, []);
  assert.equal(awsStartupCheck(base, { GOOGLE_WIF_AUDIENCE: AUDIENCE }).errors.length, 1);
});
