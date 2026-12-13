import { AlbVerifier } from "./alb-auth.js";
import { wifSettingsFromEnv } from "./integrations/aws-wif.js";

/**
 * AWS で動かすときの起動時の点検。設定の誤りを最初のリクエストまで持ち越さない。
 * errors は起動を止める、warnings はログに出すだけ。GCP の構成（どれも未設定）では何も出ない。
 */
export interface AwsStartupSettings {
  authMode: string;
  albArn: string;
  driveFolderId: string;
  driveMatterParentFolderId: string;
  gmailSender: string;
  gmailDelegationSa: string;
}

export function awsStartupCheck(settings: AwsStartupSettings, env: NodeJS.ProcessEnv = process.env) {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (settings.authMode === "alb") {
    try { new AlbVerifier({ albArn: settings.albArn }); }
    catch (error) { errors.push(`AUTH_MODE=alb：${(error as Error).message}`); }
  }
  let wif = false;
  try { wif = wifSettingsFromEnv(env) !== null; }
  catch (error) { errors.push((error as Error).message); }
  if (wif) {
    if ((settings.driveFolderId || settings.driveMatterParentFolderId) && !(env.DRIVE_IMPERSONATE_SA ?? "").trim()) {
      warnings.push("Workload Identity で Drive を使うには DRIVE_IMPERSONATE_SA（なりすます SA）を設定してください");
    }
    if (settings.gmailSender && !settings.gmailDelegationSa) {
      warnings.push("Workload Identity で Gmail を使うには GMAIL_DELEGATION_SA（signJwt に使う SA）を設定してください");
    }
  }
  return { errors, warnings };
}
