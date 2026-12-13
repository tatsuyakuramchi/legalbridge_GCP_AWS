import fs from "node:fs";
import { resolveDbTarget, type DbTargetResolution } from "./db/target.js";

// V3 の実行時設定。V2 と違い、DB は v3 スキーマだけを見る。
const bool = (v: string | undefined, fallback = false) =>
  v === undefined ? fallback : ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
const int = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export interface Config {
  port: number;
  /**
   * DB の接続先の切り替え（手元で動かすアプリ。docs/v3-local-app-cloud-db.md）。
   * target が primary なら本番、standby なら手元の写し、null なら従来どおり DB_* をそのまま。
   */
  dbTarget: DbTargetResolution;
  databaseUrl?: string;
  databaseHost?: string;
  databasePort: number;
  databaseName?: string;
  databaseUser?: string;
  databasePassword?: string;
  /** v3 スキーマ以外を見せない。public への読み書きは V1 のものなので触らない。 */
  databaseSchema: string;
  readOnly: boolean;
  /**
   * 利用者の見分け方。
   *   disabled   … 認証なし。全員が LOCAL_USER_EMAIL / LOCAL_USER_ROLE を名乗る（予備系・開発）
   *   iap        … Google IAP（Cloud Run）。前段が検証したメールのヘッダを読む
   *   cloudflare … Cloudflare Access（Tunnel でローカル版を社外に出すとき）。署名付きトークンを検証する
   *   alb        … AWS の ALB + Cognito（AWS 版の構成 B）。ALB の署名付きトークンを検証する
   */
  authMode: "disabled" | "iap" | "cloudflare" | "alb";
  /** authMode=alb で署名を確かめる ALB の ARN（ALB_ARN）。リージョンも ARN から読む。 */
  albArn: string;
  /** Cloudflare Access のチームのドメインと、アプリの AUD タグ（authMode=cloudflare のとき必須）。 */
  cfAccessTeamDomain: string;
  cfAccessAud: string;
  /** 認証なしで動かすときに名乗る利用者（予備系・開発用）。役割の見え方を試すため。 */
  localUserEmail: string;
  localUserRole: "admin" | "legal" | "requester";
  /** 画面の隅に出す環境名と、データがいつ時点の写しかを書いたファイル（予備系用）。 */
  siteLabel: string;
  dataStampPath: string;
  adminEmails: string[];
  legalEmails: string[];
  requesterDomains: string[];
  /** Drive 保存。フォルダIDが空なら機能ごと無効（未設定で落ちない）。 */
  driveFolderId: string;
  driveKeyFilePath: string;
  driveEnvironmentTag: string;
  driveMatterParentFolderId: string;
  /** アプリの中で済ませる Google のログイン（予備系）。OAuth クライアントが空なら画面にボタンを出さない。 */
  googleLoginClientId: string;
  googleLoginClientSecret: string;
  /** ログインの保存先（authorized_user の JSON）。 */
  googleLoginPath: string;
  /** 戻り先の URL。空なら画面の URL から組む（<origin>/auth/google/callback）。 */
  googleLoginRedirectUrl: string;
  /** 外部送信の段階開放。既定は off（設定し忘れで送らない）。 */
  integrationModes: Record<"slack" | "gmail" | "cloudsign" | "backlog", "off" | "dry_run" | "live">;
  /** 検証中に送ってよい宛先。空なら制限しない。 */
  dispatchAllowlist: string[];
  slackBotToken: string;
  slackSigningSecret: string;
  /** /法務検索 を使ってよいチャンネル。空ならどこでも（V1 の ALLOWED_SEARCH_CHANNEL_IDS）。 */
  slackSearchChannels: string[];
  gmailSender: string;
  /** 取り込む受信メールを絞る Gmail のラベル。空なら取り込みごと無効。 */
  gmailIntakeLabel: string;
  gmailDelegationSa: string;
  cloudSignClientId: string;
  cloudSignAutoSend: boolean;
  backlogHost: string;
  backlogApiKey: string;
  backlogProjectId: string;
  /** Backlog の画面で課題を探すリンク用のプロジェクトキー（例 LEGAL）。 */
  backlogProjectKey: string;
  /** 課題を立てるときの課題種別ID。空だと宛先未解決でゲートが止める。 */
  backlogIssueTypeId: string;
  /** 内部エンドポイント（Webhook受信）の共有シークレット。 */
  webhookToken: string;
  /** 依頼者の資料アップロードのリンクに付ける署名の鍵。空ならリンクを作らない・受け付けない。 */
  uploadSigningSecret: string;
  /** 外（依頼者・Slack）から開けるこのサービスの URL。アップロードのリンクに使う。 */
  publicBaseUrl: string;
}

const list = (v: string | undefined) =>
  (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// 送信の段階。設定し忘れたら送らない（off）。
const mode = (v: string | undefined): "off" | "dry_run" | "live" => {
  const normalized = String(v ?? "").trim().toLowerCase();
  return normalized === "live" ? "live" : normalized === "dry_run" ? "dry_run" : "off";
};

// 役割名の綴り違いは admin に倒さず、起動時に分かるよう例外にする。
const localRole = (v: string | undefined): "admin" | "legal" | "requester" => {
  const normalized = String(v ?? "admin").trim().toLowerCase() || "admin";
  if (normalized === "admin" || normalized === "legal" || normalized === "requester") return normalized;
  throw new Error(`LOCAL_USER_ROLE は admin / legal / requester のどれかにしてください: ${v}`);
};

// 接続先の切り替え（DB_TARGET_PATH のファイル → DB_TARGET → 従来）。決まった側の接続先が揃っていれば
// それを DB_* の代わりに使う。URL 指定（DATABASE_URL）より優先する（切り替えたのに URL が勝つと危ない）。
const dbTarget = resolveDbTarget(process.env, (path) => fs.readFileSync(path, "utf8"));
for (const w of dbTarget.warnings) console.warn(`[config] ${w}`);
// 番号帯。NUMBER_BAND=auto なら接続先で決める（本番につないでいるときだけ本番の連番）。core/numbering.ts が
// 呼ばれるたびに process.env を見るので、ここで値を確定させておく。
if ((process.env.NUMBER_BAND ?? "").trim().toLowerCase() === "auto") process.env.NUMBER_BAND = dbTarget.numberBand;
const ep = dbTarget.endpoint;

export const config: Config = {
  port: int(process.env.PORT, 8081),
  dbTarget,
  databaseUrl: ep ? undefined : process.env.DATABASE_URL,
  databaseHost: ep?.host ?? process.env.DB_HOST,
  databasePort: ep?.port ?? int(process.env.DB_PORT, 5432),
  databaseName: ep?.database ?? process.env.DB_NAME,
  databaseUser: ep?.user ?? process.env.DB_USER,
  databasePassword: ep?.password ?? process.env.DB_PASSWORD,
  databaseSchema: (process.env.DB_SCHEMA ?? "v3").trim(),
  readOnly: bool(process.env.READ_ONLY, false),
  authMode: process.env.AUTH_MODE === "iap" ? "iap"
    : process.env.AUTH_MODE === "cloudflare" ? "cloudflare"
    : process.env.AUTH_MODE === "alb" ? "alb" : "disabled",
  albArn: (process.env.ALB_ARN ?? "").trim(),
  cfAccessTeamDomain: (process.env.CF_ACCESS_TEAM_DOMAIN ?? "").trim(),
  cfAccessAud: (process.env.CF_ACCESS_AUD ?? "").trim(),
  localUserEmail: (process.env.LOCAL_USER_EMAIL ?? "").trim() || "dev@local",
  localUserRole: localRole(process.env.LOCAL_USER_ROLE),
  siteLabel: (process.env.SITE_LABEL ?? "").trim(),
  dataStampPath: (process.env.DATA_STAMP_PATH ?? "").trim(),
  adminEmails: list(process.env.ADMIN_EMAILS),
  legalEmails: list(process.env.LEGAL_EMAILS),
  requesterDomains: list(process.env.REQUESTER_DOMAINS),
  driveFolderId: (process.env.GOOGLE_DRIVE_FOLDER_ID ?? "").trim(),
  driveKeyFilePath: (process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH ?? "").trim(),
  driveEnvironmentTag: (process.env.DRIVE_ENVIRONMENT_TAG ?? "validation").trim(),
  driveMatterParentFolderId: (process.env.DRIVE_MATTER_PARENT_FOLDER_ID ?? "").trim(),
  googleLoginClientId: (process.env.GOOGLE_LOGIN_CLIENT_ID ?? "").trim(),
  googleLoginClientSecret: (process.env.GOOGLE_LOGIN_CLIENT_SECRET ?? "").trim(),
  googleLoginPath: (process.env.GOOGLE_LOGIN_PATH ?? "").trim() || "./data/google-login.json",
  googleLoginRedirectUrl: (process.env.GOOGLE_LOGIN_REDIRECT_URL ?? "").trim(),
  integrationModes: {
    slack: mode(process.env.SLACK_MODE),
    gmail: mode(process.env.GMAIL_MODE),
    cloudsign: mode(process.env.CLOUDSIGN_MODE),
    backlog: mode(process.env.BACKLOG_MODE)
  },
  dispatchAllowlist: list(process.env.DISPATCH_ALLOWLIST),
  slackBotToken: (process.env.SLACK_BOT_TOKEN ?? "").trim(),
  slackSigningSecret: (process.env.SLACK_SIGNING_SECRET ?? "").trim(),
  slackSearchChannels: list(process.env.SLACK_SEARCH_CHANNELS),
  gmailSender: (process.env.GMAIL_SENDER ?? "").trim(),
  gmailIntakeLabel: (process.env.GMAIL_INTAKE_LABEL ?? "").trim(),
  /** Gmail の代理の JWT に署名する SA。空なら実行中の SA（integrations/gmail-auth.ts）。 */
  gmailDelegationSa: (process.env.GMAIL_DELEGATION_SA ?? "").trim(),
  cloudSignClientId: (process.env.CLOUDSIGN_CLIENT_ID ?? "").trim(),
  /** true にすると CloudSign に作ったその場で送る。既定は下書きで止め、送信は CloudSign の画面から。 */
  cloudSignAutoSend: bool(process.env.CLOUDSIGN_AUTO_SEND, false),
  backlogHost: (process.env.BACKLOG_HOST ?? "").trim(),
  backlogApiKey: (process.env.BACKLOG_API_KEY ?? "").trim(),
  backlogProjectId: (process.env.BACKLOG_PROJECT_ID ?? "").trim(),
  backlogProjectKey: (process.env.BACKLOG_PROJECT_KEY ?? "").trim(),
  backlogIssueTypeId: (process.env.BACKLOG_ISSUE_TYPE_ID ?? "").trim(),
  webhookToken: (process.env.WEBHOOK_TOKEN ?? "").trim(),
  uploadSigningSecret: (process.env.UPLOAD_SIGNING_SECRET ?? "").trim(),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? "").trim()
};
