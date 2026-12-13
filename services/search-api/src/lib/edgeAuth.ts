/**
 * AWS で動かすときの入口の確かめ方（V3 の AUTH_MODE と同じ考え方）。
 *
 *   AUTH_MODE=alb        … ALB + Cognito（構成 B）。x-amzn-oidc-data（ES256）を ALB_ARN で確かめる
 *   AUTH_MODE=cloudflare … Cloudflare Access（構成 A）。Cf-Access-Jwt-Assertion を確かめる
 *   未設定               … これまでどおり IAP（iap.ts）
 *
 * verifyIap() の入口で呼ばれるので、requireIapUser・requireSignedUrlOrIap など
 * 既存のミドルウェアはそのまま AWS のログインを使う。
 *
 * AWS では IAP がいないので、署名の無い x-goog-authenticated-user-email は
 * 誰でも付けられる。iapEmailHeader() はこのヘッダを AWS では読まない。
 *
 * 検証の本体（./aws/*.ts）は V3 のファイルの写し。CI で同じ中身かを確かめる。
 */
import type { Request } from "express";
import { AlbTokenError, AlbVerifier } from "./aws/alb-auth.ts";
import { AccessTokenError, AccessVerifier, accessTokenOf } from "./aws/cf-access.ts";

export type EdgeMode = "alb" | "cloudflare";
export type EdgeResult = { ok: true; email: string | null } | { ok: false; reason: string };

export function edgeAuthMode(env: NodeJS.ProcessEnv = process.env): EdgeMode | null {
  const mode = String(env.AUTH_MODE || "").trim().toLowerCase();
  return mode === "alb" || mode === "cloudflare" ? mode : null;
}

interface Verifier { verify(token: string): Promise<string> }
let alb: Verifier | null = null;
let cf: Verifier | null = null;

/** 試験用。検証器を差し替える。 */
export function setEdgeVerifiersForTest(v: { alb?: Verifier | null; cf?: Verifier | null }) {
  if ("alb" in v) alb = v.alb ?? null;
  if ("cf" in v) cf = v.cf ?? null;
}

/** 起動時に設定の誤りを見つける（ALB_ARN・CF_ACCESS_* の不足）。GCP（未設定）では何もしない。 */
export function assertEdgeAuthConfigured(env: NodeJS.ProcessEnv = process.env): void {
  const mode = edgeAuthMode(env);
  if (mode === "alb") new AlbVerifier({ albArn: String(env.ALB_ARN || "").trim() });
  if (mode === "cloudflare") {
    new AccessVerifier({ teamDomain: String(env.CF_ACCESS_TEAM_DOMAIN || ""), audience: String(env.CF_ACCESS_AUD || "") });
  }
}

export async function verifyEdge(req: Request, mode: EdgeMode): Promise<EdgeResult> {
  try {
    if (mode === "alb") {
      const token = req.header("x-amzn-oidc-data") || "";
      if (!token) return { ok: false, reason: "missing_header" };
      alb ??= new AlbVerifier({ albArn: String(process.env.ALB_ARN || "").trim() });
      return { ok: true, email: await alb.verify(token) };
    }
    const token = accessTokenOf(req.header("cf-access-jwt-assertion"), req.header("cookie"));
    if (!token) return { ok: false, reason: "missing_header" };
    cf ??= new AccessVerifier({
      teamDomain: String(process.env.CF_ACCESS_TEAM_DOMAIN || ""), audience: String(process.env.CF_ACCESS_AUD || "")
    });
    return { ok: true, email: await cf.verify(token) };
  } catch (err) {
    const known = err instanceof AlbTokenError || err instanceof AccessTokenError;
    return { ok: false, reason: `${known ? "verify_error" : "edge_error"}: ${(err as Error)?.message || err}` };
  }
}
