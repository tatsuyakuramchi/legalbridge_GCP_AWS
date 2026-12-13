import { createPublicKey, verify, type KeyObject } from "node:crypto";

/**
 * AWS の ALB（+ Amazon Cognito）のログインを確かめる。AWS 版の構成 B（Cloudflare なし）で使う。
 *
 * ALB のリスナーに「認証（authenticate-cognito）」を付けると、ALB が Cognito でログインさせ、
 * 通った人のリクエストに署名付きのトークン（x-amzn-oidc-data ヘッダ、ES256 の JWT）を付けて渡してくる。
 *
 * メールの入ったヘッダ（x-amzn-oidc-identity など）だけを信じると、ALB を通らずにアプリへ直接
 * 届いたリクエストが好きなメールを名乗れる。だから必ずトークンを検証する：
 *   ・署名がリージョンの公開鍵（https://public-keys.auth.elb.<region>.amazonaws.com/<kid>）で正しいこと
 *   ・署名した ALB（ヘッダの signer）が、このアプリの ALB（ALB_ARN）であること
 *   ・期限（exp）が切れていないこと
 * 通ったらトークンの email を返す。どれか外れたら例外（呼ぶ側が 401 にする）。
 *
 * 公開鍵は鍵 ID ごとに中身が変わらないので、取ったものを持ち回す。
 * ALB のトークンは base64url の末尾に「=」の詰め物が付くことがあるので、読むときに落とす。
 * 署名は JOSE の形（r||s の 64 バイト）なので、Node には ieee-p1363 として渡す。
 */

export interface AlbSettings {
  /** このアプリの ALB の ARN（arn:aws:elasticloadbalancing:<region>:<account>:loadbalancer/app/<name>/<id>）。 */
  albArn: string;
}

type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class AlbTokenError extends Error {}

const ALB_ARN = /^arn:aws[a-z-]*:elasticloadbalancing:([a-z0-9-]+):\d{12}:loadbalancer\/app\/[^/\s]+\/[0-9a-f]+$/;
const KID = /^[A-Za-z0-9-]{1,128}$/;

const b64url = (s: string) =>
  Buffer.from(s.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/"), "base64");

export class AlbVerifier {
  private readonly keys = new Map<string, KeyObject>();
  private readonly albArn: string;
  private readonly region: string;

  constructor(
    settings: AlbSettings,
    private readonly fetcher: Fetcher = (url) => fetch(url),
    private readonly now: () => number = () => Date.now()
  ) {
    this.albArn = settings.albArn.trim();
    const m = this.albArn.match(ALB_ARN);
    if (!m) {
      throw new Error("AUTH_MODE=alb には ALB_ARN（arn:aws:elasticloadbalancing:<region>:<account>:loadbalancer/app/<name>/<id>）が要ります");
    }
    this.region = m[1];
  }

  private async keyFor(kid: string): Promise<KeyObject> {
    if (!KID.test(kid)) throw new AlbTokenError("鍵 ID の形が正しくありません");
    const cached = this.keys.get(kid);
    if (cached) return cached;
    const res = await this.fetcher(`https://public-keys.auth.elb.${this.region}.amazonaws.com/${kid}`);
    if (!res.ok) throw new AlbTokenError(`ALB の公開鍵を取れません（${res.status}）`);
    let key: KeyObject;
    try {
      key = createPublicKey(await res.text());
    } catch { throw new AlbTokenError("ALB の公開鍵を読めません"); }
    // 鍵 ID は入れ替わっていくので、溜まりすぎたら捨てて取り直す。
    if (this.keys.size >= 32) this.keys.clear();
    this.keys.set(kid, key);
    return key;
  }

  /** トークンを確かめて、ログインした人のメールを返す（小文字）。 */
  async verify(token: string): Promise<string> {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3) throw new AlbTokenError("トークンの形が正しくありません");
    const [h, p, s] = parts;
    let header: { alg?: string; kid?: string; signer?: string; exp?: number };
    let payload: { email?: string; email_verified?: boolean | string; exp?: number };
    try {
      header = JSON.parse(b64url(h).toString("utf8"));
      payload = JSON.parse(b64url(p).toString("utf8"));
    } catch { throw new AlbTokenError("トークンを読めません"); }
    if (header.alg !== "ES256" || !header.kid) throw new AlbTokenError("署名方式が ES256 ではありません");
    if (header.signer !== this.albArn) throw new AlbTokenError("このアプリの ALB が署名したトークンではありません");

    const key = await this.keyFor(header.kid);
    const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, b64url(s));
    if (!ok) throw new AlbTokenError("署名が正しくありません");

    const exp = typeof payload.exp === "number" ? payload.exp : header.exp;
    const nowSec = Math.floor(this.now() / 1000);
    if (typeof exp !== "number" || exp < nowSec - 30) throw new AlbTokenError("トークンの期限が切れています");
    if (payload.email_verified === false || payload.email_verified === "false") {
      throw new AlbTokenError("メールが確かめられていません");
    }
    const email = String(payload.email ?? "").trim().toLowerCase();
    if (!email) throw new AlbTokenError("トークンにメールがありません");
    return email;
  }
}
