import fs from "node:fs";
import { AwsClient, type AuthClient, type AwsSecurityCredentials, type AwsSecurityCredentialsSupplier } from "google-auth-library";

/**
 * AWS から鍵なしで Google を使う（Workload Identity 連携）。AWS 版で使う。
 *
 * Google のサービスアカウント鍵は発行できないので、ECS のタスクロール（AWS STS の一時資格情報）を
 * Google の STS で交換し、Google のサービスアカウントとして動く：
 *
 *   ECS のタスクロール ─▶ Google STS（GOOGLE_WIF_AUDIENCE のプール・プロバイダ）
 *     ─▶ GOOGLE_WIF_SERVICE_ACCOUNT になりすます（空なら連携した主体のまま）
 *
 * ここで作るのは「なりすましの元になる認証」。Drive は DRIVE_IMPERSONATE_SA に、Gmail は
 * GMAIL_DELEGATION_SA の signJwt に、この認証から進む（予備系の PC で人のログインを元にしているのと同じ口）。
 *
 * google-auth-library の既定の取り出し方は、環境変数（AWS_ACCESS_KEY_ID など）か EC2 のメタデータしか
 * 見ない。Fargate はどちらも無く、コンテナの資格情報エンドポイント（AWS_CONTAINER_CREDENTIALS_*）で
 * 渡してくるので、そこから取る取り出し口を自分で持つ。AWS SDK は足さない。
 */

export interface WifSettings {
  /** //iam.googleapis.com/projects/<番号>/locations/global/workloadIdentityPools/<プール>/providers/<プロバイダ> */
  audience: string;
  /** 連携した主体が最初になりすます SA。空なら連携した主体のトークンをそのまま使う。 */
  serviceAccount: string;
  region: string;
}

const AUDIENCE = /^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[^/\s]+\/providers\/[^/\s]+$/;
// URL にそのまま入れる（ライブラリはこの URL からメールを読むので、@ を符号化しない）。
const SA_EMAIL = /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;
const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";

/** 環境変数から読む。GOOGLE_WIF_AUDIENCE が空なら使わない（null）。足りない設定は起動時に止める。 */
export function wifSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): WifSettings | null {
  const audience = (env.GOOGLE_WIF_AUDIENCE ?? "").trim();
  if (!audience) return null;
  if (!AUDIENCE.test(audience)) {
    throw new Error("GOOGLE_WIF_AUDIENCE の形が違います（//iam.googleapis.com/projects/<番号>/locations/global/workloadIdentityPools/<プール>/providers/<プロバイダ>）");
  }
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "").trim();
  if (!region) throw new Error("GOOGLE_WIF_AUDIENCE を使うには AWS_REGION が要ります");
  const serviceAccount = (env.GOOGLE_WIF_SERVICE_ACCOUNT ?? "").trim();
  if (serviceAccount && !SA_EMAIL.test(serviceAccount)) {
    throw new Error("GOOGLE_WIF_SERVICE_ACCOUNT はサービスアカウントのメール（…@….iam.gserviceaccount.com）で書きます");
  }
  return { audience, serviceAccount, region };
}

type Fetcher = (url: string, init?: { headers?: Record<string, string> }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface ContainerCredentials { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string }

/**
 * AWS の一時資格情報の取り出し口。
 *   1. ECS のコンテナの資格情報エンドポイント（AWS_CONTAINER_CREDENTIALS_RELATIVE_URI / _FULL_URI）
 *   2. 環境変数（AWS_ACCESS_KEY_ID・AWS_SECRET_ACCESS_KEY・AWS_SESSION_TOKEN。手元での確認用）
 * 期限の 5 分前までは持ち回す（AwsClient は取り出し口の結果を持ち回さない）。
 */
export class ContainerCredentialsSupplier implements AwsSecurityCredentialsSupplier {
  private cached: { creds: AwsSecurityCredentials; until: number } | null = null;

  constructor(
    private readonly region: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetcher: Fetcher = (url, init) => fetch(url, init),
    private readonly now: () => number = () => Date.now()
  ) {}

  async getAwsRegion(): Promise<string> { return this.region; }

  async getAwsSecurityCredentials(): Promise<AwsSecurityCredentials> {
    if (this.cached && this.now() < this.cached.until) return this.cached.creds;
    const endpoint = this.endpoint();
    if (!endpoint) {
      const accessKeyId = (this.env.AWS_ACCESS_KEY_ID ?? "").trim();
      const secretAccessKey = (this.env.AWS_SECRET_ACCESS_KEY ?? "").trim();
      if (!accessKeyId || !secretAccessKey) {
        throw new Error("AWS の資格情報がありません（ECS のタスクロールか AWS_ACCESS_KEY_ID・AWS_SECRET_ACCESS_KEY）");
      }
      const token = (this.env.AWS_SESSION_TOKEN ?? "").trim();
      return { accessKeyId, secretAccessKey, ...(token ? { token } : {}) };
    }
    const res = await this.fetcher(endpoint.url, { headers: endpoint.headers });
    if (!res.ok) throw new Error(`ECS のタスクロールの資格情報を取れません（${res.status}）`);
    const body = (await res.json()) as ContainerCredentials;
    if (!body.AccessKeyId || !body.SecretAccessKey) throw new Error("ECS のタスクロールの資格情報が空です");
    const creds: AwsSecurityCredentials = {
      accessKeyId: body.AccessKeyId, secretAccessKey: body.SecretAccessKey, ...(body.Token ? { token: body.Token } : {})
    };
    const expires = body.Expiration ? Date.parse(body.Expiration) : NaN;
    // 期限が読めなければ 10 分だけ持つ。
    const until = Number.isFinite(expires) ? expires - 5 * 60 * 1000 : this.now() + 10 * 60 * 1000;
    this.cached = { creds, until };
    return creds;
  }

  private endpoint(): { url: string; headers: Record<string, string> } | null {
    const relative = (this.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ?? "").trim();
    if (relative) return { url: `http://169.254.170.2${relative.startsWith("/") ? "" : "/"}${relative}`, headers: {} };
    const full = (this.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? "").trim();
    if (!full) return null;
    const tokenFile = (this.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ?? "").trim();
    const token = tokenFile ? fs.readFileSync(tokenFile, "utf8").trim() : (this.env.AWS_CONTAINER_AUTHORIZATION_TOKEN ?? "").trim();
    return { url: full, headers: token ? { Authorization: token } : {} };
  }
}

/** 設定から AwsClient を作る（通信はまだしない）。 */
export function createWifClient(settings: WifSettings, supplier: AwsSecurityCredentialsSupplier = new ContainerCredentialsSupplier(settings.region)): AwsClient {
  return new AwsClient({
    audience: settings.audience,
    subject_token_type: "urn:ietf:params:aws:token-type:aws4_request",
    aws_security_credentials_supplier: supplier,
    scopes: [CLOUD_PLATFORM],
    ...(settings.serviceAccount
      ? { service_account_impersonation_url:
            `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${settings.serviceAccount}:generateAccessToken` }
      : {})
  });
}

/** なりすまし・signJwt の元になる認証（factory.ts の googleSource が使う形）。 */
export interface GoogleSource {
  kind: "aws-wif" | "human-login";
  client: () => Promise<AuthClient>;
  token: () => Promise<string>;
}

/** 環境変数から Workload Identity の元の認証を作る。GOOGLE_WIF_AUDIENCE が空なら null。 */
export function awsWorkloadIdentity(env: NodeJS.ProcessEnv = process.env): GoogleSource | null {
  const settings = wifSettingsFromEnv(env);
  if (!settings) return null;
  const client = createWifClient(settings, new ContainerCredentialsSupplier(settings.region, env));
  return {
    kind: "aws-wif",
    client: async () => client,
    token: async () => {
      const token = (await client.getAccessToken()).token;
      if (!token) throw new Error("Workload Identity から Google のトークンを取れませんでした");
      return token;
    }
  };
}
