import fs from "node:fs";
import { GoogleAuth, Impersonated, type AuthClient } from "google-auth-library";
import { inTransaction, type Transactable } from "../core/db.js";
import { translate } from "../core/errors.js";
import { recordAudit } from "../core/audit.js";

/**
 * 商品売買基本契約書の作成ツール（GAS）の台帳（スプレッドシート）を、アプリの契約の台帳に取り込む。
 *
 * 契約書の作成・採番（ARC-PUR／ARC-SAL）・クラウドサインへの送信依頼は GAS のまま（2026-12-01 の決定）。
 * アプリは台帳を読むだけ（読み取りの権限）。1 行 1 件を、書類番号で契約（agreements.agreement_no）に当てる：
 *   ・無ければ、売買の基本契約として登録する（source_system = gas_sale_ledger、source_url = PDF か Google ドキュメント）
 *   ・あれば、状態・締結日・期間を台帳に合わせる（GAS から来た契約だけ。ほかで登録した同じ番号の契約には触らない）
 * 相手先は名前（または相手方のメール）で既存の取引先に当てる。1 社に決まらなければ取り込まず、理由を返す（新しく作らない）。
 * 列は見出しの名前で読む（GAS の Config.gs の LEDGER_COLS。並びが変わっても読める）。
 */

export const SALE_LEDGER_KEY = "sale_ledger";
export const SOURCE_SYSTEM = "gas_sale_ledger";

export interface SaleLedgerSettings { enabled: boolean; spreadsheetId: string }
export const DEFAULT_SALE_LEDGER: SaleLedgerSettings = { enabled: false, spreadsheetId: "" };

export function parseSaleLedgerSettings(input: unknown): { value: SaleLedgerSettings; errors: string[] } {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const raw = String(src.spreadsheetId ?? "").trim();
  // URL を貼られても ID を取り出す（/spreadsheets/d/<ID>/）。
  const spreadsheetId = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw;
  const errors: string[] = [];
  if (spreadsheetId && !/^[A-Za-z0-9_-]{20,}$/.test(spreadsheetId)) errors.push(`スプレッドシートの ID が読めません（${raw}）`);
  const enabled = typeof src.enabled === "boolean" ? src.enabled : DEFAULT_SALE_LEDGER.enabled;
  if (enabled && !spreadsheetId) errors.push("取り込むならスプレッドシートの ID（または URL）を入れてください");
  return { value: { enabled, spreadsheetId }, errors };
}

/** 台帳の 1 行（取り込みに使う列だけ）。 */
export interface LedgerRow {
  rowNumber: number;
  docNo: string;
  variant: string;
  contractDate: string | null;
  partyName: string;
  partyEmail: string;
  status: string;
  docUrl: string;
  pdfUrl: string;
  termYears: number | null;
  renewalNoticeMonths: number | null;
}

/** 見出しの名前（GAS の LEDGER_HEADER）。 */
const COL = {
  docNo: "書類番号", variant: "種類", contractDate: "締結日", partyName: "相手方の名称", partyEmail: "相手方のメール",
  status: "状態", docUrl: "GoogleドキュメントURL", pdfUrl: "PDF URL", termYears: "有効期間（年）",
  renewalNoticeMonths: "更新拒絶の通知期限（か月前）"
} as const;

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
/** 2026/11/27・2026-11-27・2026年11月27日 → 2026-11-27。空欄・「（空欄）」は null。 */
export function ymd(v: unknown): string | null {
  const m = /(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})/.exec(text(v));
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null;
}
const num = (v: unknown) => { const n = Number(text(v).replace(/[,，]/g, "")); return text(v) && Number.isFinite(n) ? n : null; };

/** 台帳の値（1 行目が見出し）を行にする。書類番号の無い行は飛ばす。見出しが足りなければ投げる。 */
export function parseLedger(values: unknown[][]): LedgerRow[] {
  const header = (values[0] ?? []).map(text);
  const at = (name: string) => header.indexOf(name);
  const missing = [COL.docNo, COL.variant, COL.partyName, COL.status].filter((n) => at(n) < 0);
  if (missing.length) throw new Error(`台帳の見出しが見つかりません（${missing.join("・")}）。GAS の台帳か確かめてください`);
  const cell = (row: unknown[], name: string) => (at(name) >= 0 ? row[at(name)] : "");
  return values.slice(1).flatMap((row, i) => {
    const docNo = text(cell(row, COL.docNo));
    if (!docNo) return [];
    return [{
      rowNumber: i + 2, docNo, variant: text(cell(row, COL.variant)), contractDate: ymd(cell(row, COL.contractDate)),
      partyName: text(cell(row, COL.partyName)), partyEmail: text(cell(row, COL.partyEmail)).toLowerCase(),
      status: text(cell(row, COL.status)), docUrl: text(cell(row, COL.docUrl)), pdfUrl: text(cell(row, COL.pdfUrl)),
      termYears: num(cell(row, COL.termYears)), renewalNoticeMonths: num(cell(row, COL.renewalNoticeMonths))
    }];
  });
}

/** 台帳の状態 → 契約の状態。取消・却下は取り込まない（null）。 */
export function statusOf(s: string): "draft" | "negotiating" | "executed" | null {
  if (/締結済/.test(s)) return "executed";
  if (/取消|却下/.test(s)) return null;
  if (/送信依頼中|送信済|先方確認/.test(s)) return "negotiating";
  return "draft";   // 作成済・差戻し・空欄
}

/** 契約に入れる値（台帳の 1 行から）。 */
export function planOf(r: LedgerRow) {
  const buy = /買主/.test(r.variant);
  const effectiveOn = r.contractDate;
  let expiresOn: string | null = null;
  if (effectiveOn && r.termYears && r.termYears > 0) {
    const d = new Date(`${effectiveOn}T00:00:00Z`);
    d.setUTCFullYear(d.getUTCFullYear() + r.termYears);
    d.setUTCDate(d.getUTCDate() - 1);
    expiresOn = d.toISOString().slice(0, 10);
  }
  const status = statusOf(r.status);
  return {
    // 買主版＝当社が仕入れる（当社が払う＝IN）、売主版＝当社が売る（OUT）。
    direction: buy ? "in" as const : "out" as const,
    title: `商品売買基本契約書（${r.variant || (buy ? "買主版" : "売主版")}）`,
    status, executedOn: status === "executed" ? r.contractDate : null, effectiveOn, expiresOn,
    // GAS の契約書は自動更新（更新拒絶の通知期限がある）。更新の単位は有効期間。
    autoRenewal: Boolean(r.renewalNoticeMonths), renewalNoticeMonths: r.renewalNoticeMonths,
    renewalMonths: r.termYears ? Math.min(120, Math.round(r.termYears * 12)) : null,
    sourceUrl: r.pdfUrl || r.docUrl || null
  };
}

/** スプレッドシートを読む口（テストでは差し替える）。 */
export interface SheetsReader { values(spreadsheetId: string): Promise<unknown[][]> }

/** Google Sheets API（読み取り）。認証は Drive と同じ順番（鍵ファイル → 実行用のサービスアカウント）。 */
export interface GoogleSheetsReaderOptions {
  /** このサービスアカウントになりすまして読む（AWS・予備系。DRIVE_IMPERSONATE_SA）。 */
  impersonate?: string;
  /** なりすましの元の認証。無ければ ADC。 */
  impersonateSource?: AuthClient | (() => Promise<AuthClient>);
}

const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

export class GoogleSheetsReader implements SheetsReader {
  private readonly auth: GoogleAuth;
  private readonly impersonate: string;
  private readonly impersonateSource: AuthClient | (() => Promise<AuthClient>) | null;
  private impersonated: { source: AuthClient; client: Impersonated } | null = null;
  constructor(keyFilePath = "", options: GoogleSheetsReaderOptions = {}) {
    const keyFile = keyFilePath.trim();
    this.impersonate = options.impersonate?.trim() ?? "";
    this.impersonateSource = options.impersonateSource ?? null;
    this.auth = new GoogleAuth({
      ...(keyFile && fs.existsSync(keyFile) ? { keyFile } : {}),
      scopes: [this.impersonate ? "https://www.googleapis.com/auth/cloud-platform" : SHEETS_SCOPE]
    });
  }
  /** 読むときの認証。なりすましの指定があれば Impersonated（トークンの取り直しは任せる）。 */
  async client(): Promise<AuthClient> {
    if (!this.impersonate) return await this.auth.getClient() as AuthClient;
    const source = typeof this.impersonateSource === "function" ? await this.impersonateSource()
      : this.impersonateSource ?? await this.auth.getClient() as AuthClient;
    if (!this.impersonated || this.impersonated.source !== source) {
      this.impersonated = { source, client: new Impersonated({
        sourceClient: source, targetPrincipal: this.impersonate, targetScopes: [SHEETS_SCOPE], lifetime: 3600
      }) };
    }
    return this.impersonated.client;
  }
  async values(spreadsheetId: string): Promise<unknown[][]> {
    const client = await this.client();
    const token = (await client.getAccessToken()).token;
    // 範囲にシート名を書かなければ 1 枚目（GAS の台帳は 1 枚目）。日付は表示の文字で受け取る。
    const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/A1:BZ`);
    url.searchParams.set("valueRenderOption", "FORMATTED_VALUE");
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(res.status === 403 || res.status === 404
        ? `台帳を読めません（${res.status}）。スプレッドシートをアプリのサービスアカウントに共有してください`
        : `台帳を読めません（${res.status} ${body.slice(0, 200)}）`);
    }
    return ((await res.json()) as { values?: unknown[][] }).values ?? [];
  }
}

export interface SaleLedgerReport {
  ran: boolean;
  reason?: string;
  preview: boolean;
  rows: number;
  created: Array<{ docNo: string; party: string; status: string }>;
  updated: Array<{ docNo: string; changes: string[] }>;
  unchanged: number;
  skipped: Array<{ docNo: string; row: number; reason: string }>;
}

type Row = Record<string, any>;

export class SaleLedgerSync {
  constructor(private readonly database: Transactable, private readonly reader: SheetsReader) {}

  async run(options: { preview?: boolean; actor?: string } = {}): Promise<SaleLedgerReport> {
    const preview = Boolean(options.preview);
    const actor = options.actor ?? "job:sale-ledger-sync";
    const report: SaleLedgerReport = { ran: true, preview, rows: 0, created: [], updated: [], unchanged: 0, skipped: [] };
    const stored = await this.database.query("SELECT value FROM settings WHERE key = $1", [SALE_LEDGER_KEY]);
    const settings = parseSaleLedgerSettings((stored.rows[0] as Row | undefined)?.value ?? {}).value;
    if (!settings.spreadsheetId) return { ...report, ran: false, reason: "台帳のスプレッドシートが設定されていません（設定の「売買基本契約の台帳」）" };
    if (!settings.enabled && !preview) return { ...report, ran: false, reason: "取り込みは止めてあります（設定の「売買基本契約の台帳」）" };
    let rows: LedgerRow[];
    try { rows = parseLedger(await this.reader.values(settings.spreadsheetId)); }
    catch (error) { return { ...report, ran: false, reason: (error as Error).message }; }
    report.rows = rows.length;

    for (const r of rows) {
      const plan = planOf(r);
      try {
        const existing = (await this.database.query(
          "SELECT id, status, executed_on, effective_on, expires_on, source_system, source_url FROM agreements WHERE agreement_no = $1 LIMIT 1",
          [r.docNo])).rows[0] as Row | undefined;
        if (existing) {
          if (existing.source_system !== SOURCE_SYSTEM) {
            report.skipped.push({ docNo: r.docNo, row: r.rowNumber, reason: "同じ番号の契約がアプリにあります（GAS の台帳から来たものではないので触らない）" });
            continue;
          }
          if (!plan.status) { report.skipped.push({ docNo: r.docNo, row: r.rowNumber, reason: `台帳では「${r.status}」です。アプリの契約は手で確かめてください` }); continue; }
          const ds = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
          const changes: string[] = [];
          if (existing.status !== plan.status) changes.push(`状態 ${existing.status} → ${plan.status}`);
          if (ds(existing.executed_on) !== plan.executedOn && plan.executedOn) changes.push(`締結日 ${plan.executedOn}`);
          if (ds(existing.effective_on) !== plan.effectiveOn && plan.effectiveOn) changes.push(`開始日 ${plan.effectiveOn}`);
          if (ds(existing.expires_on) !== plan.expiresOn && plan.expiresOn) changes.push(`満了日 ${plan.expiresOn}`);
          if ((existing.source_url ?? null) !== plan.sourceUrl && plan.sourceUrl) changes.push("ファイルのリンク");
          if (!changes.length) { report.unchanged += 1; continue; }
          if (!preview) {
            await inTransaction(this.database, async (client) => {
              await client.query(
                `UPDATE agreements SET status = $2, executed_on = COALESCE($3::date, executed_on), effective_on = COALESCE($4::date, effective_on),
                        expires_on = COALESCE($5::date, expires_on), source_url = COALESCE($6, source_url), updated_at = now()
                  WHERE id = $1`,
                [existing.id, plan.status, plan.executedOn, plan.effectiveOn, plan.expiresOn, plan.sourceUrl]);
              await recordAudit(client, { actor, action: "agreement.sale_ledger_update", targetType: "agreement", targetId: Number(existing.id),
                                          detail: { docNo: r.docNo, row: r.rowNumber, changes } });
            });
          }
          report.updated.push({ docNo: r.docNo, changes });
          continue;
        }
        if (!plan.status) { report.skipped.push({ docNo: r.docNo, row: r.rowNumber, reason: `台帳で「${r.status}」なので取り込まない` }); continue; }
        const party = await this.partyOf(r);
        if ("reason" in party) { report.skipped.push({ docNo: r.docNo, row: r.rowNumber, reason: party.reason }); continue; }
        if (!preview) {
          await inTransaction(this.database, async (client) => {
            const ins = await client.query(
              `INSERT INTO agreements (agreement_no, title, counterparty_id, direction, status, executed_on, effective_on, expires_on,
                                       auto_renewal, renewal_notice_months, renewal_months, kind, domain, source_system, source_url)
               VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8::date, $9, $10, $11, 'master', 'sale', $12, $13) RETURNING id`,
              [r.docNo, plan.title, party.id, plan.direction, plan.status, plan.executedOn, plan.effectiveOn, plan.expiresOn,
               plan.autoRenewal, plan.renewalNoticeMonths, plan.renewalMonths, SOURCE_SYSTEM, plan.sourceUrl]);
            await recordAudit(client, { actor, action: "agreement.sale_ledger_import", targetType: "agreement",
                                        targetId: Number((ins.rows[0] as Row).id), detail: { docNo: r.docNo, row: r.rowNumber, party: party.name } });
          });
        }
        report.created.push({ docNo: r.docNo, party: party.name, status: plan.status });
      } catch (error) {
        report.skipped.push({ docNo: r.docNo, row: r.rowNumber, reason: (translate(error) as Error).message });
      }
    }
    return report;
  }

  /** 相手先：名前が 1 社に決まればそれ、だめなら相手方のメールで。決まらなければ理由。 */
  private async partyOf(r: LedgerRow): Promise<{ id: number; name: string } | { reason: string }> {
    const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
    const byName = (await this.database.query(
      `SELECT id, name FROM parties WHERE status <> 'merged'
          AND regexp_replace(normalize(name, NFKC), '\\s+', '', 'g') = $1 LIMIT 2`, [norm(r.partyName)])).rows as Row[];
    if (byName.length === 1) return { id: Number(byName[0].id), name: String(byName[0].name) };
    if (r.partyEmail) {
      const byMail = (await this.database.query(
        `SELECT DISTINCT p.id, p.name FROM party_contacts c JOIN parties p ON p.id = c.party_id
          WHERE lower(c.email) = $1 AND p.status <> 'merged' LIMIT 2`, [r.partyEmail])).rows as Row[];
      if (byMail.length === 1) return { id: Number(byMail[0].id), name: String(byMail[0].name) };
    }
    return { reason: byName.length > 1
      ? `相手先「${r.partyName}」が複数あって決まりません`
      : `相手先「${r.partyName}」が取引先にありません（取引先を登録してから取り込み直してください）` };
  }
}
