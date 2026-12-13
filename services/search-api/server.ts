/**
 * legalbridge-search-api
 *
 * Read-only Cloud Run service that fronts the LegalBridge PostgreSQL DB.
 * Owns NO write endpoints — all mutations live in services/worker/.
 *
 * Consumers:
 *   - Slack Gateway GAS  → POST /api/contract-check/search   (法務検索)
 *   - Admin UI (browser) → GET  /api/master/* (vendors, staff, contracts, rules)
 *                          GET  /api/management/* (dashboards)
 *                          GET  /api/backlog/* (issue lookups)
 *
 * Security stance:
 *   - The Cloud Run revision is configured with DATABASE_URL pointing to
 *     a PostgreSQL ROLE that holds SELECT-only privileges. Even if an
 *     injection bug slipped in, this process cannot mutate data.
 *   - /api/contract-check/* is gated by the X-LB-PORTAL-SECRET header
 *     (LB_PORTAL_SECRET env var), matching Slack Gateway's egress.
 *   - initDb() is intentionally NOT called here — schema migrations are
 *     owned by services/worker, which holds a read-write DB role.
 */

import express from "express";
import dotenv from "dotenv";
import crypto from "node:crypto";
import { BacklogService } from "./src/services/backlogService.ts";
import { query } from "./src/lib/db.ts";
import { assertEdgeAuthConfigured } from "./src/lib/edgeAuth.ts";
import { CLI_VIEW_SQL, CFC_VIEW_SQL } from "./src/lib/compatViewSql.ts";
import { registerContractsV2 } from "./src/routes/contractsV2.ts";
// 新スキーマ(work-centric)read API。/api/v3/*。
import { registerWorkModelRoutes } from "./src/routes/workModel.ts";
import { registerEntityMergeRoutes } from "./src/routes/entityMerge.ts";
import { registerRelatedPartyReads } from "./src/routes/relatedPartyReads.ts";
import * as contractCheckService from "./src/services/contractCheckService.ts";
import {
  listPage as renderListPage,
  detailPage as renderDetailPage,
  errorPage as renderErrorPage,
  ringiPage as renderRingiPage,
} from "./src/views/contractSearchHtml.ts";
// B5b: search-api ローカルレンダリング(② サンプルプレビュー)。共有モジュール
//   (canonical: shared/rendering/render.mjs を同期コピー)で worker と同一出力。
import Handlebars from "handlebars";
import {
  registerHelpers as registerRenderHelpers,
  buildSampleData,
  renderTemplate as renderSharedTemplate,
} from "./src/lib/shared-rendering.mjs";
// 個別利用許諾 v3 マトリクスの雛形プレビュー用（worker と同一の純関数・サンプル）。
import {
  buildIndividualLicenseV3Context,
  v3SampleFormData,
} from "./src/lib/individualLicenseV3Context.ts";
// B5b: プレビュー PDF をローカル生成(worker proxy 撤去)。chromium 同梱(Dockerfile)。
import { renderHtmlToPdf } from "./src/services/pdfRenderer.ts";

/**
 * Phase E-2: 検収フォーム向け発注明細を coverage-gated dual-read で取得。
 *   condition_lines が当該 capability の line_item 由来明細を完全カバー(件数一致)
 *   する場合のみ condition_lines(faithful superset) から読む。1件でも欠ければ /
 *   未作成なら capability_line_items にフォールバック → 無回帰。
 *   id = source_line_item_id (= 旧 capability_line_item_id) なので、
 *   delivery_line_items 経由の検収累計(inspMap)参照もそのまま機能する。
 */
async function readCapabilityLinesForInspectionDisplay(
  capabilityId: number
): Promise<any[]> {
  try {
    const cl = await query(
      `SELECT source_line_item_id AS id,
              COALESCE(source_seq_no, line_no) AS line_no, subject AS item_name, spec,
              unit_price, quantity, amount_ex_tax, calc_method, payment_terms,
              payment_method, payment_date, delivery_date,
              cycle, term_start, term_end, billing_day
         FROM condition_lines
        WHERE capability_id = $1 AND source_line_item_id IS NOT NULL
        ORDER BY COALESCE(source_seq_no, line_no) ASC`,
      [capabilityId]
    );
    const oldCount = await query(
      `SELECT COUNT(*)::int AS c FROM condition_lines WHERE legacy_role = 'cli' AND capability_id = $1`,
      [capabilityId]
    );
    if (cl.rows.length > 0 && cl.rows.length === Number(oldCount.rows[0].c)) {
      return cl.rows;
    }
  } catch (err: any) {
    if (!err || (err.code !== "42P01" && err.code !== "42703")) throw err;
  }
  const li = await query(
    `SELECT id, line_no, item_name, spec, unit_price, quantity, amount_ex_tax,
            calc_method, payment_terms, payment_method, payment_date, delivery_date,
            cycle, term_start, term_end, billing_day
       FROM (${CLI_VIEW_SQL}) cli
      WHERE capability_id = $1
      ORDER BY line_no ASC`,
    [capabilityId]
  );
  return li.rows;
}

/**
 * Phase E-2: 利用許諾条件(財務条件)の表示行を coverage-gated dual-read で取得 (api)。
 *   worker/formReadRoutes の同名ヘルパーと対称。A案で暗黙 terms に切り出された分も
 *   source_condition_id 経由で連結し、condition_no は source_seq_no で faithful 復元。
 *   完全カバー時のみ condition_lines、欠ければ capability_financial_conditions。
 */
async function readCapabilityFinancialRowsForDisplay(
  capabilityId: number
): Promise<any[]> {
  try {
    const cl = await query(
      `SELECT cl.source_condition_id AS id, cl.source_seq_no AS condition_no,
              cl.subject AS region_language_label, cl.calc_method, cl.rate_pct,
              cl.base_price_label, cl.calc_period, cl.currency, cl.formula_text,
              cl.payment_terms, cl.mg_amount, COALESCE(cl.ag_amount, 0) AS ag_amount,
              cl.calc_period_kind, cl.calc_period_close_month
         FROM condition_lines cl
        WHERE cl.source_condition_id IN (
                SELECT id FROM condition_lines WHERE legacy_role = 'cfc' AND capability_id = $1)
        ORDER BY cl.source_seq_no ASC NULLS LAST, cl.id`,
      [capabilityId]
    );
    const oldCount = await query(
      `SELECT COUNT(*)::int AS c FROM condition_lines WHERE legacy_role = 'cfc' AND capability_id = $1`,
      [capabilityId]
    );
    if (cl.rows.length > 0 && cl.rows.length === Number(oldCount.rows[0].c)) {
      return cl.rows;
    }
  } catch (err: any) {
    if (!err || (err.code !== "42P01" && err.code !== "42703")) throw err;
  }
  try {
    return (
      await query(
        `SELECT id, condition_no, region_language_label, calc_method, rate_pct,
                base_price_label, calc_period, currency, formula_text, payment_terms,
                mg_amount, COALESCE(ag_amount, 0) AS ag_amount,
                calc_period_kind, calc_period_close_month
           FROM (${CFC_VIEW_SQL}) cfc
          WHERE capability_id = $1
          ORDER BY condition_no ASC`,
        [capabilityId]
      )
    ).rows;
  } catch (e2: any) {
    if (e2 && e2.code === "42703") {
      return (
        await query(
          `SELECT id, condition_no, region_language_label, calc_method, rate_pct,
                  base_price_label, calc_period, currency, formula_text, payment_terms,
                  mg_amount, COALESCE(ag_amount, 0) AS ag_amount
             FROM (${CFC_VIEW_SQL}) cfc
            WHERE capability_id = $1
            ORDER BY condition_no ASC`,
          [capabilityId]
        )
      ).rows;
    }
    throw e2;
  }
}

// 雛形プレビューで非表示にするテンプレ（一覧・直リンク描画ともに遮断）。
//   個別利用許諾の旧フラット版は v3（individual_license_terms_v3）へ置換。
//   ※ 生成（後方互換）には影響しない（worker は disk フォールバックで継続）。
const HIDDEN_PREVIEW_TYPES = new Set<string>(["individual_license_terms"]);

// helper は起動時 1 回、partial は DB から遅延ロードして専用インスタンスに登録。
const previewHb = Handlebars.create();
registerRenderHelpers(previewHb);
let previewPartialsLoaded = false;
async function ensurePreviewPartials(): Promise<void> {
  if (previewPartialsLoaded) return;
  const r = await query(
    `SELECT dt.template_key, v.html_source
       FROM document_templates dt
       JOIN document_template_versions v ON v.id = dt.current_version_id
      WHERE dt.kind = 'partial' AND dt.is_active = true`
  );
  for (const row of r.rows as any[]) previewHb.registerPartial(row.template_key, row.html_source);
  previewPartialsLoaded = true;
}
// TEMPLATE_SOURCE=db のとき、DB のテンプレ + サンプルデータでローカルレンダリング。
// 利用許諾料計算書のひな形プレビュー用サンプル(多明細/統合モード)。
//   汎用 buildSampleData は statementMode="multi"/lineGroups を生成できず単票側を
//   描画してしまうため、worker の buildSampleDocumentData と同等の多明細サンプルを
//   トップレベルで渡す(親契約グループ化＋計算方式混在＋控除注意書きを表示)。
function royaltyStatementSampleFlat(): Record<string, any> {
  const fmt = (n: number) => new Intl.NumberFormat("ja-JP").format(Math.round(n));
  const unit = 3000,
    qty = 5000,
    smpl = 200,
    mrate = 8;
  const mbill = qty - smpl;
  const mbase = unit * mbill;
  const mpay = Math.ceil((unit * mbill * mrate) / 100);
  const gA = {
    contractTitle: "サンプル製造ライセンス",
    contractNumber: "LIC-SAMPLE-0001",
    methodLabel: "製造ベース",
    lines: [
      {
        productName: "サンプル製品A（通常版）",
        salesJpyStr: fmt(mbase),
        basisNote: `¥${fmt(unit)} × ${fmt(mbill)}個`,
        ratePctResolved: mrate,
        paymentJpyStr: fmt(mpay),
      },
    ],
    subtotalSalesStr: fmt(mbase),
    subtotalPaymentStr: fmt(mpay),
  };
  const rev: Array<[string, number, number]> = [
    ["サンプル作品_フランス語版", 15054, 50],
    ["サンプル作品_英語版", 8206, 50],
  ];
  let rSales = 0,
    rPay = 0;
  const rLines = rev.map(([n, base, r]) => {
    const p = Math.ceil((base * r) / 100);
    rSales += base;
    rPay += p;
    return {
      productName: n,
      salesJpyStr: fmt(base),
      basisNote: "",
      ratePctResolved: r,
      paymentJpyStr: fmt(p),
    };
  });
  const gB = {
    contractTitle: "サンプル海外サブライセンス",
    contractNumber: "LIC-SAMPLE-0044",
    methodLabel: "売上ベース",
    lines: rLines,
    subtotalSalesStr: fmt(rSales),
    subtotalPaymentStr: fmt(rPay),
  };
  const totSales = mbase + rSales;
  const totPay = mpay + rPay;
  const tax = Math.ceil(totPay * 0.1);
  return {
    statementMode: "multi",
    DOC_NO: "RY-SAMPLE-0001",
    documentDate: new Date().toISOString().slice(0, 10),
    linked_contract_number: "LIC-SAMPLE-0001",
    licensor: "サンプル権利者",
    LICENSOR_SUFFIX: "様",
    licensee: "サンプル自社株式会社",
    originalWork: "サンプル原作シリーズ",
    STAFF_NAME: "サンプル 担当",
    STAFF_DEPARTMENT: "法務部",
    STAFF_EMAIL: "legal@example.com",
    STAFF_PHONE: "03-0000-0000",
    payerCompany: "Sample Overseas Ltd.",
    royaltyCategory: "2026Q1ロイヤリティ",
    designerName: "サンプル権利者",
    desiredDeadline: "2026-08-20",
    intakeCurrency: "GBP",
    fxRate: "184.83",
    currency: "JPY",
    taxRate: "10",
    lineGroups: [gA, gB],
    linesTotalSalesStr: fmt(totSales),
    linesTotalPaymentStr: fmt(totPay),
    linesTaxStr: fmt(tax),
    linesTotalIncTaxStr: fmt(totPay + tax),
    paymentConditionSummary: "四半期報告後の翌月末日払い",
    reportingDeadline: "2026-08-10",
    paymentDueDate: "2026-08-31",
  };
}

async function renderSamplePreviewFromDb(type: string): Promise<string | null> {
  const r = await query(
    `SELECT dt.label, v.html_source, v.field_schema
       FROM document_templates dt
       JOIN document_template_versions v ON v.id = dt.current_version_id
      WHERE dt.template_key = $1 AND dt.kind = 'document' AND dt.is_active = true`,
    [type]
  );
  if (r.rows.length === 0) return null;
  await ensurePreviewPartials();
  const row = r.rows[0] as any;
  // v3 マトリクステンプレは専用サンプル＋ context builder で描画（worker と同一出力）。
  //   汎用 buildSampleData は conds/lcs を生成できないため、跨ぎ原作の取引形態×LC を明示。
  if (type === "individual_license_terms_v3") {
    const sample = v3SampleFormData();
    const v3Data = { ...sample, ...buildIndividualLicenseV3Context(sample) };
    return renderSharedTemplate(previewHb, row.html_source, v3Data);
  }
  // 利用許諾料計算書は多明細(統合)サンプルで描画(単票 [var] 化を回避)。
  if (type === "royalty_statement") {
    return renderSharedTemplate(previewHb, row.html_source, royaltyStatementSampleFlat());
  }
  const data = buildSampleData(row.field_schema || [], row.html_source, row.label || type);
  return renderSharedTemplate(previewHb, row.html_source, data);
}
// Phase 17s: HMAC 短期署名 URL + IAP 2 層防御。
// Phase 22.21.36: requireAppRole を追加 (staff.app_role ベース)。
// Phase 17z-2: requireIapUser / requireDepartmentRole を追加 (恒久 URL 対応)。
import {
  requireSignedUrl,
  requireSignedUrlOrIap,
  requireIapUser,
  requireDepartmentRole,
  requireAppRole,
  attachAppRole,
  requireScreen,
  requireAdminOrDepartment,
  resolveDepartmentCode,
  resolveAppRole,
} from "./src/lib/authMiddleware.ts";
import type { Role } from "./src/lib/screens.ts";
import { signLinkQs, hasSigningSecret } from "./src/lib/signedUrl.ts";
// Phase 17x: LegalOn 契約台帳 CSV 取り込み (search-api 内に閉じた書き込み機能)。
import { legalonImportPage } from "./src/views/legalonImportHtml.ts";
import {
  parseCsv as parseLegalonCsv,
  importLegalOnRows,
  getSampleCsv as getLegalonSampleCsv,
} from "./src/services/legalonImportService.ts";
// Phase 17z: 取引先マスター CRUD (search-api 側がメイン、worker 側は既存維持の
// バックアップ位置付け)。同じ vendors テーブルに対する upsert。
import { vendorMasterPage } from "./src/views/vendorMasterHtml.ts";
// Phase 22.21.35: 取引先 CSV 取り込み UI を search-api に集約 (保守対象統一)。
//   admin-ui (React) から直接アクセスせず、本ページ /imports/vendor で完結。
import { vendorImportPage } from "./src/views/vendorImportHtml.ts";
// Phase 22.21.36: 管理者ダッシュボード。インポート機能 + ユーザー権限管理。
import { adminDashboardPage } from "./src/views/adminDashboardHtml.ts";
import { adminStaffPage } from "./src/views/adminStaffHtml.ts";
// Phase 22.21.37: viewer 用ルート案内ページ。
import { loginPage, viewerHomePage } from "./src/views/landingHtml.ts";
// 法務ポータル(GAS 移植・DB 化): ガイド配信ビュー + 管理一覧 + 読取サービス。
//   設計: legalbridge-portal-migration。書込(差し替え)は worker(release/worker)。
import {
  portalPage as renderPortalPage,
  categoryPage as renderCategoryPage,
  notReadyPage as renderNotReadyPage,
  guideNotFoundPage,
} from "./src/views/guidePortalHtml.ts";
import { adminGuidesPage } from "./src/views/adminGuidesHtml.ts";
import { adminCategoriesPage } from "./src/views/adminCategoriesHtml.ts";
import { adminGuideDetailPage } from "./src/views/adminGuideDetailHtml.ts";
import { adminAccessPage } from "./src/views/adminAccessHtml.ts";
import {
  listAllowedEmails,
  addAllowedEmail,
  removeAllowedEmail,
} from "./src/services/accessAllowlistService.ts";
import {
  listCategories as listGuideCategories,
  listGuides as listPortalGuides,
  guidesInCategory as guidesInGuideCategory,
  getGuideByKey as getPortalGuideByKey,
  renderGuideHtml as renderPortalGuideHtml,
  getGuideRawHtml as getPortalGuideRawHtml,
  listGuidesForAdmin as listPortalGuidesForAdmin,
  listCategoriesForAdmin as listPortalCategoriesForAdmin,
  createCategory as createPortalCategory,
  updateCategory as updatePortalCategory,
  deleteCategory as deletePortalCategory,
  updateGuide as updatePortalGuide,
  listGuideVersions as listPortalGuideVersions,
  addGuideVersion as addPortalGuideVersion,
  setGuideStatus as setPortalGuideStatus,
  rollbackGuideVersion as rollbackPortalGuideVersion,
} from "./src/services/portalGuideService.ts";
import {
  listVendors,
  getVendor,
  parseVendorCsv,
  importVendorRows,
  getVendorSampleCsv,
  getVendorExportCsv,
  deleteVendorForce,
  listVendorOrphans,
  attachVendorOrphan,
  redactVendor,
  redactVendors,
} from "./src/services/vendorMasterService.ts";
// Phase 17z-4: Staff マスター + Contracts (LegalOn 取込) を Master タブ群に統合。
import { staffMasterPage } from "./src/views/staffMasterHtml.ts";
import { masterContractsPage } from "./src/views/masterContractsHtml.ts";
import { templatePreviewPage } from "./src/views/templatePreviewHtml.ts";
// B1: 作品中心モデルの閲覧ページ(admin-ui の WorkModelPage を Search へ移設)。
import { workSearchPage } from "./src/views/workSearchHtml.ts";
import { conditionsPage } from "./src/views/conditionsHtml.ts";
import {
  getWorkDistribution,
  getWorkLineage,
  listMappableWorks,
  listWorkAliases,
  resolveWorksByTitle,
} from "./src/services/receivableMapService.ts";
import { receivableMapPage } from "./src/views/receivableMapHtml.ts";
// 支払Excel発行: 検収書/利用許諾料計算書を支払期日で絞って ZIP(PDF+Excel) 出力。
import archiver from "archiver";
import { paymentExportPage } from "./src/views/paymentExportHtml.ts";
// 支払対象契約検索 (Phase 28): 発注書・単独契約書・利用許諾条件書の
// 部署スコープ付き read-only 検索ページ。
import { paymentContractsPage } from "./src/views/paymentContractsHtml.ts";
// 法務依頼 資料アップロード: 課題番号を指定して資料を worker 経由で
// 法務共有 Drive へ格納する (依頼者向け・書込は worker へ S2S 中継)。
import { attachmentUploadPage } from "./src/views/attachmentUploadHtml.ts";
// Slack /法務依頼・/法務検索 の受け口 (Phase 31: GAS からの移管)。
import { registerSlackGateway } from "./src/routes/slackGateway.ts";
import {
  listPaymentDocuments,
  buildExportBundle,
  markExcelIssued,
  assignInspector,
  listStaffOptions as listPaymentStaffOptions,
} from "./src/services/paymentExportService.ts";
import {
  listV3Payments,
  fetchV3Bundle,
  assignV3Owner,
  v3Enabled,
  type V3PaymentRow,
} from "./src/services/v3PaymentExport.ts";
import {
  listConditions,
  autoLinkConditions,
  autoStatusConditions,
  listRingiOptions,
  exportConditionsCsv,
} from "./src/services/conditionsService.ts";
import {
  listStaff,
  getStaff,
  upsertStaff,
  parseStaffCsv,
  importStaffRows,
  getStaffSampleCsv,
} from "./src/services/staffMasterService.ts";

dotenv.config();

async function startServer() {
  // AWS（AUTH_MODE=alb|cloudflare）で ALB_ARN・CF_ACCESS_* が足りなければ起動を止める。
  assertEdgeAuthConfigured();
  const app = express();
  const PORT = Number(process.env.PORT) || 8080;
  const DOCUMENT_WORKER_URL =
    process.env.LB_WORKER_BASE_URL ||
    process.env.DOCUMENT_WORKER_URL ||
    "https://legalbridge-document-worker-988056987352.asia-northeast1.run.app";
  console.log("🚀 Starting legalbridge-search-api...");

  // Load Backlog credentials from DB app_settings (preferred) or env.
  let dbSettings: Record<string, any> = {};
  try {
    const settingsResult = await query("SELECT * FROM app_settings");
    settingsResult.rows.forEach((r) => (dbSettings[r.key] = r.value));
    console.log("✅ Settings loaded from DB");
  } catch (err) {
    console.warn("⚠️ Could not load app_settings; falling back to env vars only.", err);
  }

  // CORS — the Admin UI is loaded from legalbridge-admin-ui (different
  // origin) and dispatches /api/* via the apiRouter to this service.
  // Reflect the request Origin to keep credentials/cookies portable;
  // fall back to "*" when there is no Origin header (curl, server-side
  // probes).
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    res.header("Access-Control-Allow-Origin", (origin as string) || "*");
    res.header("Vary", "Origin");
    res.header(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,PATCH,DELETE,OPTIONS"
    );
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-LB-PORTAL-SECRET"
    );
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // Request logger.
  app.use((req, _res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
    next();
  });

  const backlogService = new BacklogService({
    host: dbSettings.BACKLOG_HOST || process.env.BACKLOG_HOST,
    apiKey: dbSettings.BACKLOG_API_KEY || process.env.BACKLOG_API_KEY,
    projectKey: dbSettings.BACKLOG_PROJECT_KEY || process.env.BACKLOG_PROJECT_KEY,
  });

  // -------------------------------------------------------------------
  // /api/contract-check/* — gated by shared secret
  // -------------------------------------------------------------------

  function requirePortalSecret(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    const expected = process.env.LB_PORTAL_SECRET;
    const actual = req.headers["x-lb-portal-secret"];

    if (!expected) {
      console.warn("⚠️ LB_PORTAL_SECRET is not set. Contract-check API is unprotected.");
      return next();
    }
    if (actual !== expected) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    return next();
  }

  // 統合 Phase 2: admin-ui ホスト(IAP配下)が IAP メールの app_role を解決するための
  //   内部エンドポイント。portal_secret で保護。admin-ui を admin 限定にするゲートと
  //   /whoami 表示に使う。{ email, role } を返す。
  app.get("/api/staff/role", requirePortalSecret, async (req, res) => {
    try {
      const email = String(req.query.email || "").trim().toLowerCase();
      if (!email) return res.json({ email: null, role: "viewer" });
      const bootstrap = (process.env.LB_APP_ADMIN_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (bootstrap.includes(email)) return res.json({ email, role: "admin" });
      let role = "viewer";
      try {
        const r = await query(
          "SELECT app_role FROM staff WHERE LOWER(email) = $1 LIMIT 1",
          [email]
        );
        const v = ((r.rows[0]?.app_role as string) || "").trim().toLowerCase();
        role = v === "admin" ? "admin" : "viewer";
      } catch (lookupErr) {
        console.warn("[/api/staff/role] lookup failed:", lookupErr);
      }
      res.json({ email, role });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // -------------------------------------------------------------------
  // /search/* — Web 詳細ページ (Phase 12)
  //
  // Slack /法務検索 から「Web で詳細」ボタン経由でアクセス。
  //
  // Phase 17s: HMAC 短期署名 URL に移行。互換のため legacy LB_PORTAL_SECRET
  // (?token= or X-LB-Portal-Secret) も dual-accept (移行期間)。最終的に
  // legacy 経路は撤去予定。
  // -------------------------------------------------------------------

  /**
   * 各 view 関数に渡す HMAC 署名URL生成関数。LB_SIGNING_SECRET が
   * 未設定の場合は legacy token をそのまま返す (= 旧挙動を維持)。
   */
  function makeSignLink(req: express.Request): ((resourceId: string) => string) | string {
    if (hasSigningSecret()) {
      return (resourceId: string) => signLinkQs(resourceId);
    }
    // legacy mode: token を view にそのまま渡す
    return String(req.query.token || "");
  }

  app.get(
    "/search/vendor",
    requireSignedUrlOrIap({ resourceId: () => "list", renderErrorPage }),
    attachAppRole(),
    async (req, res) => {
    try {
      const role = (req as any).userRole as Role;
      const deptCode = await resolveDepartmentCode(req);
      const query = String(req.query.q || "").trim();
      const auth = makeSignLink(req);
      if (!query) {
        return res.type("html").send(renderListPage("", [], auth, role, deptCode));
      }
      // 単一候補のときも一覧経由で見せる (UX 一貫性)。検索 -> リスト -> 詳細
      // の階層をユーザーに常に提示するため。
      const summary = await contractCheckService.searchContractStatus({
        counterpartyName: query,
        purposeCode: "",
      } as any);
      let results: any[] = [];
      if (Array.isArray((summary as any)?.results)) {
        results = (summary as any).results;
      } else if ((summary as any)?.counterparty) {
        results = [summary];
      }
      res.type("html").send(renderListPage(query, results, auth, role, deptCode));
    } catch (error) {
      console.error("/search/vendor failed:", error);
      res
        .status(500)
        .type("html")
        .send(renderErrorPage("Server Error", String(error), 500));
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Slack `/法務検索` slash command (modal-less, served by Cloud Run).
  //   旧 admin-ui モノリス(root server.ts/Bolt)の view モーダル実装は main の
  //   リファクタで撤去された。検索ロジック(contractCheckService)はこの api
  //   サービスにあるため、スラッシュコマンドの Request URL をこの口に向ける。
  //   Bolt を使わず生の Express で実装: Slack 署名検証 → 3秒以内に ack →
  //   response_url へ結果ブロックを非同期 POST。block_actions を出す URL ボタンは
  //   使わず mrkdwn リンクのみ(アプリ全体の interactivity URL は GAS のまま)。
  // ───────────────────────────────────────────────────────────────────────
  const masterStatusLabel = (m: any): string => {
    if (!m || !m.exists) return "— 未締結";
    const num = m.documentNumber ? ` (${m.documentNumber})` : "";
    return `✅ 締結済${num}`;
  };
  const buildSingleContractBlocks = (payload: any): any[] => {
    const out: any[] = [];
    const cp = payload.counterparty || {};
    const masters = payload.masterContracts || {};
    const name = cp.vendorName || cp.counterpartyName || "-";
    const code = cp.vendorCode || "-";
    out.push({ type: "section", text: { type: "mrkdwn", text: `*${name}* (\`${code}\`)` } });
    const pillLines = [
      `業務委託基本契約: ${masterStatusLabel(masters.service)}`,
      `ライセンス基本契約: ${masterStatusLabel(masters.license)}`,
      `出版基本契約: ${masterStatusLabel(masters.publication)}`,
    ];
    out.push({ type: "section", text: { type: "mrkdwn", text: ">" + pillLines.join("\n>") } });
    const licCount = Array.isArray(payload.licenseConditions) ? payload.licenseConditions.length : 0;
    const pubCount = Array.isArray(payload.publicationConditions) ? payload.publicationConditions.length : 0;
    if (licCount || pubCount) {
      out.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `ライセンス個別条件: ${licCount} 件 · 出版個別条件: ${pubCount} 件` }],
      });
    }
    return out;
  };
  const buildMultiContractBlocks = (payload: any): any[] => {
    const out: any[] = [];
    const candidates: any[] = Array.isArray(payload.results) ? payload.results : [];
    out.push({
      type: "section",
      text: { type: "mrkdwn", text: `複数の候補が見つかりました (${candidates.length} 件)。詳細は Web で確認してください。` },
    });
    const LIMIT = 5;
    candidates.slice(0, LIMIT).forEach((c: any) => {
      const cp = c.counterparty || {};
      const masters = c.masterContracts || {};
      const name = cp.vendorName || "-";
      const code = cp.vendorCode || "-";
      const pills = [
        `業務委託 ${masters.service && masters.service.exists ? "✅" : "—"}`,
        `ライセンス ${masters.license && masters.license.exists ? "✅" : "—"}`,
        `出版 ${masters.publication && masters.publication.exists ? "✅" : "—"}`,
      ];
      out.push({ type: "section", text: { type: "mrkdwn", text: `• *${name}* (\`${code}\`)\n>${pills.join(" · ")}` } });
    });
    if (candidates.length > LIMIT) {
      out.push({ type: "context", elements: [{ type: "mrkdwn", text: `他 ${candidates.length - LIMIT} 件あります。` }] });
    }
    return out;
  };
  const buildSearchResultBlocks = (
    keyword: string,
    payload: any,
    links: { webDetailUrl?: string; backlogUrl: string }
  ): any[] => {
    const blocks: any[] = [
      { type: "section", text: { type: "mrkdwn", text: `*🔎 検索結果: \`${keyword}\`*` } },
      { type: "divider" },
      { type: "section", text: { type: "mrkdwn", text: "*📑 契約状況*" } },
    ];
    if (payload && Array.isArray(payload.results)) {
      buildMultiContractBlocks(payload).forEach((b) => blocks.push(b));
    } else if (payload && payload.counterparty) {
      buildSingleContractBlocks(payload).forEach((b) => blocks.push(b));
    } else {
      const msg =
        (payload && payload.suggestedAction && payload.suggestedAction.message) ||
        "取引先マスタに登録された契約が見つかりませんでした。";
      blocks.push({ type: "section", text: { type: "mrkdwn", text: msg } });
    }
    blocks.push({ type: "divider" });
    const linkParts: string[] = [];
    if (links.webDetailUrl) linkParts.push(`<${links.webDetailUrl}|🌐 Web で詳細を見る>`);
    linkParts.push(`<${links.backlogUrl}|🔗 Backlog で関連課題を検索>`);
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: linkParts.join("  ·  ") }] });
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🔁 別のキーワードで検索: `/法務検索 <キーワード>`" }],
    });
    return blocks;
  };

  // Slack 署名検証 (v0)。signing secret 未設定時は検証スキップ(ローカル/未配線)。
  const verifySlackSignature = (req: any): boolean => {
    const secret = dbSettings.SLACK_SIGNING_SECRET || process.env.SLACK_SIGNING_SECRET || "";
    if (!secret) return true;
    const ts = String(req.header("x-slack-request-timestamp") || "");
    const sig = String(req.header("x-slack-signature") || "");
    if (!ts || !sig) return false;
    // リプレイ防止: 5 分以上古いリクエストは拒否。
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 60 * 5) return false;
    const base = `v0:${ts}:${req.rawBody || ""}`;
    const mine = "v0=" + crypto.createHmac("sha256", secret).update(base).digest("hex");
    try {
      return crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(sig));
    } catch {
      return false;
    }
  };

  app.post(
    "/slack/commands/legal-search",
    express.urlencoded({
      extended: false,
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString("utf8");
      },
    }),
    async (req, res) => {
      if (!verifySlackSignature(req)) {
        return res.status(401).send("invalid signature");
      }
      const body = req.body || {};
      const channelId = String(body.channel_id || "");
      const responseUrl = String(body.response_url || "");
      const keyword = String(body.text || "").trim();

      // チャンネル許可リスト (カンマ区切り。未設定なら全許可)。
      const allowListRaw = String(
        dbSettings.ALLOWED_SEARCH_CHANNEL_IDS || process.env.ALLOWED_SEARCH_CHANNEL_IDS || ""
      );
      if (allowListRaw.trim() !== "") {
        const allowedIds = allowListRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
        if (allowedIds.indexOf(channelId) === -1) {
          return res.json({
            response_type: "ephemeral",
            text: "❌ `/法務検索` はこのチャンネルでは利用できません。\n指定の法務専用チャンネルでお試しください。",
          });
        }
      }
      if (!keyword) {
        return res.json({
          response_type: "ephemeral",
          text: "🔎 キーワードを指定してください。例: `/法務検索 株式会社〇〇`",
        });
      }

      // 3 秒以内に ack。結果は response_url へ後追い POST。
      res.json({ response_type: "ephemeral", text: `🔎 検索中: ${keyword} …` });

      (async () => {
        try {
          const result: any = await contractCheckService.searchContractStatus({
            counterpartyName: keyword,
            purposeCode: "",
          } as any);

          const backlogHost = dbSettings.BACKLOG_HOST || process.env.BACKLOG_HOST || "arclight.backlog.com";
          const backlogProject = dbSettings.BACKLOG_PROJECT_KEY || process.env.BACKLOG_PROJECT_KEY || "LEGAL";
          const backlogUrl = `https://${backlogHost}/find/${encodeURIComponent(backlogProject)}?simpleSearch=${encodeURIComponent(keyword)}`;

          const portalBase = String(
            dbSettings.SEARCH_PORTAL_BASE_URL ||
              process.env.SEARCH_PORTAL_BASE_URL ||
              process.env.CLOUD_RUN_BASE_URL ||
              ""
          ).replace(/\/+$/, "");
          const portalSecret = process.env.LB_PORTAL_SECRET || "";
          const webDetailUrl = portalBase
            ? `${portalBase}/search/vendor?q=${encodeURIComponent(keyword)}${portalSecret ? `&token=${encodeURIComponent(portalSecret)}` : ""}`
            : "";

          if (responseUrl) {
            await fetch(responseUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                response_type: "ephemeral",
                text: `🔎 検索結果: ${keyword}`,
                blocks: buildSearchResultBlocks(keyword, result, { webDetailUrl, backlogUrl }),
              }),
            });
          }
        } catch (error) {
          console.error("/slack/commands/legal-search failed:", error);
          if (responseUrl) {
            await fetch(responseUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                response_type: "ephemeral",
                text: "⚠️ 検索中にエラーが発生しました。時間をおいて再度お試しください。",
              }),
            }).catch(() => {});
          }
        }
      })();
    }
  );

  // Phase 17d: documentsByCategory に Backlog status を埋め込む共通 helper。
  async function enrichWithBacklogStatus(payload: any) {
    const cat = payload?.documentsByCategory;
    if (!cat) return payload;
    const allKeys = new Set<string>();
    ["basic", "individual", "inspection", "other"].forEach((k) => {
      (cat[k] || []).forEach((d: any) => {
        if (d?.issue_key) allKeys.add(d.issue_key);
      });
    });
    if (allKeys.size === 0) return payload;
    const statusMap = await contractCheckService.fetchBacklogStatuses(
      backlogService,
      Array.from(allKeys)
    );
    ["basic", "individual", "inspection", "other"].forEach((k) => {
      (cat[k] || []).forEach((d: any) => {
        if (d.issue_key && statusMap[d.issue_key]) {
          d.backlog_status = statusMap[d.issue_key];
        }
      });
    });
    return payload;
  }

  // Phase 17c: 稟議番号 (5 桁数字) で詳細ページを開く
  //   Phase 17s: /search/ringi/00001?exp=...&sig=...
  app.get(
    "/search/ringi/:number",
    requireSignedUrlOrIap({
      resourceId: (req) => `ringi:${String(req.params.number || "").trim()}`,
      renderErrorPage,
    }),
    attachAppRole(),
    async (req, res) => {
    try {
      const role = (req as any).userRole as Role;
      const num = String(req.params.number || "").trim();
      const auth = makeSignLink(req);
      if (!/^[0-9]{5}$/.test(num)) {
        return res
          .status(400)
          .type("html")
          .send(renderErrorPage("Bad Request", "稟議番号は 5 桁数字で指定してください", 400));
      }
      const payload = await contractCheckService.searchByRingiNumber(num);
      if (!payload?.ringi) {
        return res
          .status(404)
          .type("html")
          .send(renderErrorPage("Not Found", `稟議 ${num} が見つかりませんでした`, 404));
      }
      // Phase 17d: Backlog ステータスを enrich
      await enrichWithBacklogStatus(payload);
      const deptCode = await resolveDepartmentCode(req);
      res.type("html").send(renderRingiPage(payload, auth, role, deptCode));
    } catch (error) {
      console.error("/search/ringi/:number failed:", error);
      res
        .status(500)
        .type("html")
        .send(renderErrorPage("Server Error", String(error), 500));
    }
  });

  app.get(
    "/search/vendor/:vendorId",
    requireSignedUrlOrIap({
      resourceId: (req) => `vendor:${String(req.params.vendorId || "").trim()}`,
      renderErrorPage,
    }),
    attachAppRole(),
    async (req, res) => {
    try {
      const role = (req as any).userRole as Role;
      const vendorId = Number(req.params.vendorId);
      const auth = makeSignLink(req);
      const backQuery = String(req.query.q || "");
      if (!Number.isFinite(vendorId) || vendorId <= 0) {
        return res
          .status(400)
          .type("html")
          .send(renderErrorPage("Bad Request", "vendor id が不正です", 400));
      }
      // searchContractStatus({ vendorId }) で詳細を構築
      const payload: any = await contractCheckService.searchContractStatus({
        counterpartyName: "",
        purposeCode: "",
        vendorId,
      } as any);
      if (!payload?.counterparty) {
        return res
          .status(404)
          .type("html")
          .send(renderErrorPage("Not Found", "取引先が見つかりませんでした", 404));
      }
      const deptCode = await resolveDepartmentCode(req);
      res.type("html").send(renderDetailPage(payload, backQuery, auth, role, deptCode));
    } catch (error) {
      console.error("/search/vendor/:vendorId failed:", error);
      res
        .status(500)
        .type("html")
        .send(renderErrorPage("Server Error", String(error), 500));
    }
  });

  // -------------------------------------------------------------------
  // /imports/legalon — LegalOn 契約台帳の CSV 取り込み (Phase 17x → 17z-2)
  //
  // search-api は本来 read-only だが、Phase 17t-w の Option A に従って
  // ここだけ書き込みエンドポイントを開ける (contract_capabilities への
  // upsert のみ、ほかのテーブルは触らない)。
  //
  // 認可 (Phase 17z-2 で恒久 URL + 役割制御に切替):
  //   - requireIapUser          : IAP で本人特定 (Workspace ログイン必須)
  //   - requireDepartmentRole   : staff_master の部署照会で書き込み許可を判定
  //                                 現在 soft mode (warn ログのみ通過)、
  //                                 LB_ROLE_ENFORCE=true で enforce 403。
  //
  // 同じ judgement を GET (UI ページ) と POST (実行) の両方に適用する。
  // -------------------------------------------------------------------
  app.get(
    "/imports/legalon",
    requireIapUser({ renderErrorPage }),
    // Phase 22.21.36: requireDepartmentRole → requireAppRole に変更。
    //   個人単位の admin 権限で制御 (staff.app_role)。
    //   後方互換: bootstrap 期間中は LB_APP_ADMIN_EMAILS env でも通過。
    requireAppRole({
      resourceLabel: "imports:legalon",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    (req, res) => {
      try {
        // 恒久 URL: HMAC 不要 (null 渡し)。fetch は IAP セッションを継承。
        res.type("html").send(legalonImportPage(null, "admin"));
      } catch (error) {
        console.error("/imports/legalon failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // -------------------------------------------------------------------
  // Phase 22.21.37: ルートパス / の振る舞い。
  //   IAP 認証後、staff.app_role を参照して:
  //     - admin → /admin に 302 リダイレクト
  //     - viewer (or no DB record) → /search/* の使い方案内 HTML を表示
  //   旧挙動 (Cannot GET /) は単に Express 404 だったが、誤って Cloud Run
  //   URL のルートに来たユーザーへの導線として機能する。
  // -------------------------------------------------------------------
  app.get(
    "/",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const user = (req as any).user as
          | { email?: string | null; source?: string }
          | undefined;
        const email = (user?.email || "").trim().toLowerCase();

        // #5: 未認証(anonymous かつ email 無し) → ブランドログインゲート。
        //   IAP 配下なら通常ここに到達しない(IAP が前段でログインさせる)が、
        //   非強制環境でも美しい入口を出す。
        if (!email) {
          return res.type("html").send(loginPage({ continueUrl: "/" }));
        }

        // admin が viewer ホームを確認するためのプレビュー(?preview=viewer)。
        const previewViewer =
          String(req.query.preview || "").toLowerCase() === "viewer";

        // 実効ロール判定(bootstrap env or staff.app_role)。
        const bootstrapAdmins = (process.env.LB_APP_ADMIN_EMAILS || "")
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        let role: string | null = bootstrapAdmins.includes(email) ? "admin" : null;
        if (!role) {
          try {
            const r = await query(
              "SELECT COALESCE(app_role, 'viewer') AS app_role FROM staff WHERE LOWER(email) = $1 LIMIT 1",
              [email]
            );
            role = (r.rows[0]?.app_role as string) || "viewer";
          } catch {
            role = "viewer";
          }
        }

        // admin ログイン後の入口は React admin-ui に一本化(ADMIN_UI_URL があれば
        //   そこへ、無ければ従来の管理ダッシュボード)。preview=viewer 指定時は除外。
        if (role === "admin" && !previewViewer) {
          const adminUi = (process.env.ADMIN_UI_URL || "").replace(/\/+$/, "");
          return res.redirect(302, adminUi || "/admin");
        }

        // viewer or unregistered(or admin の preview) → 法務ガイドポータルをトップに。
        //   (旧: 検索ポータルホーム viewerHomePage。検索は guide portal の「調べる」
        //    カテゴリ → 法務データ検索ガイド(/search/vendor リンク)からも辿れる。)
        const isAdmin = role === "admin";
        const [cats, pguides] = await Promise.all([
          listGuideCategories(),
          listPortalGuides(),
        ]);
        const countByCat: Record<string, number> = {};
        for (const pg of pguides) {
          if (pg.isOverview || !pg.categoryKey) continue;
          countByCat[pg.categoryKey] = (countByCat[pg.categoryKey] || 0) + 1;
        }
        res.type("html").send(renderPortalPage(cats, countByCat, isAdmin));
      } catch (error) {
        console.error("/ failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // -------------------------------------------------------------------
  // Phase 22.21.36: /admin ダッシュボード
  //   staff.app_role='admin' (or LB_APP_ADMIN_EMAILS) のみアクセス可能。
  //   ユーザー権限管理 + データ取込ショートカット + マスター CRUD リンク。
  // -------------------------------------------------------------------
  app.get(
    "/admin",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "admin:dashboard",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    (req, res) => {
      try {
        const user = (req as any).user as { email?: string | null } | undefined;
        res
          .type("html")
          .send(adminDashboardPage({ currentEmail: user?.email || null }));
      } catch (error) {
        console.error("/admin failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // -------------------------------------------------------------------
  // Phase 22.21.42: /admin/staff スタッフ権限管理サブページ
  //   /admin から 1 ステップ挟んで開く。staff 一覧 + admin/viewer 切替。
  // -------------------------------------------------------------------
  app.get(
    "/admin/staff",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "admin:staff",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    (req, res) => {
      try {
        const user = (req as any).user as { email?: string | null } | undefined;
        res
          .type("html")
          .send(adminStaffPage({ currentEmail: user?.email || null }));
      } catch (error) {
        console.error("/admin/staff failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // Phase 22.21.36: app_role 切替エンドポイント (admin 限定)
  //   PATCH /api/master/staff/:email/role
  //   body: { app_role: "admin" | "viewer" }
  //   自分自身を viewer に降格しようとしている場合 (= admin が 0 人になる懸念)
  //   は警告を出すが許可。緊急時は LB_APP_ADMIN_EMAILS env で bypass 可能。
  async function fetchWorker(path: string): Promise<Response> {
    const base = DOCUMENT_WORKER_URL.replace(/\/+$/, "");
    return fetch(`${base}${path}`);
  }

  app.get(
    "/templates/preview",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    async (req, res) => {
      try {
        const deptCode = await resolveDepartmentCode(req);
        res.type("html").send(templatePreviewPage((req as any).userRole as Role, deptCode));
      } catch (error) {
        console.error("/templates/preview failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  app.get(
    "/api/template-preview/list",
    requireIapUser({ renderErrorPage }),
    async (_req, res) => {
      try {
        // 非表示テンプレ（HIDDEN_PREVIEW_TYPES）はモジュール先頭で定義（一覧・直リンク共用）。
        // config(metadata) に載せない DB-only テンプレの表示名（proxy モードで型名直出しを防ぐ）。
        //   v3 は作成可能フォーム型として誤出現させないため config 非掲載 → ここで表示名を補う。
        const LABEL_OVERRIDES: Record<string, { label: string; category: string }> = {
          individual_license_terms_v3: { label: "個別利用許諾条件書（v3 マトリクス）", category: "License" },
        };

        // Phase 2 / B2: TEMPLATE_SOURCE=db で worker proxy を撤去し
        //   document_templates を DB 直読(Search 独立)。既定は従来 proxy=可逆。
        if (process.env.TEMPLATE_SOURCE === "db") {
          const result = await query(
            `SELECT template_key AS type, label, category
               FROM document_templates
              WHERE kind = 'document' AND is_active = true
              ORDER BY template_key`
          );
          const templates = result.rows
            .map((r: any) => ({
              type: r.type,
              label: r.label || "",
              category: r.category || "",
            }))
            .filter((t: any) => !HIDDEN_PREVIEW_TYPES.has(t.type));
          res.json({ ok: true, templates });
          return;
        }

        const [templatesRes, metadataRes] = await Promise.all([
          fetchWorker("/api/templates"),
          fetchWorker("/api/templates/config/metadata"),
        ]);
        if (!templatesRes.ok) throw new Error(`worker /api/templates HTTP ${templatesRes.status}`);
        const templateTypes = (await templatesRes.json()) as string[];
        const metadata = metadataRes.ok ? ((await metadataRes.json()) as Record<string, any>) : {};
        const templates = templateTypes
          .filter((type) => !type.includes("/") && !type.startsWith("partials"))
          .filter((type) => !HIDDEN_PREVIEW_TYPES.has(type))
          .sort((a, b) => a.localeCompare(b))
          .map((type) => ({
            type,
            label: metadata[type]?.label || LABEL_OVERRIDES[type]?.label || "",
            category: metadata[type]?.category || LABEL_OVERRIDES[type]?.category || "",
          }));
        res.json({ ok: true, templates });
      } catch (error) {
        console.error("/api/template-preview/list failed:", error);
        res.status(500).json({ ok: false, error: String(error) });
      }
    }
  );

  // Phase 2 / B5b: html プレビュー・PDF とも search-api ローカルレンダリング
  //   (TEMPLATE_SOURCE=db)。PDF は chromium 同梱(Dockerfile)+ puppeteer-core。
  //   既定は従来 worker proxy = 可逆。
  app.get(
    "/api/template-preview/:type/html",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const typeRaw = String(req.params.type || "");
        // 非表示テンプレは直リンクでも描画しない（一覧非表示と整合）。
        if (HIDDEN_PREVIEW_TYPES.has(typeRaw)) {
          res.status(404).type("text/plain").send(`Template not available: ${typeRaw}`);
          return;
        }

        if (process.env.TEMPLATE_SOURCE === "db") {
          const html = await renderSamplePreviewFromDb(typeRaw);
          if (html === null) {
            res.status(404).type("text/plain").send(`Template not found: ${typeRaw}`);
            return;
          }
          res.type("html");
          if (String(req.query.download || "") === "1") {
            res.setHeader(
              "Content-Disposition",
              `attachment; filename="${typeRaw.replace(/[^A-Za-z0-9_.-]+/g, "_")}_sample.html"`
            );
          }
          res.send(html);
          return;
        }

        const type = encodeURIComponent(typeRaw);
        const upstream = await fetchWorker(`/api/templates/${type}/sample-preview`);
        const body = await upstream.text();
        res.status(upstream.status);
        res.setHeader("Content-Type", upstream.headers.get("content-type") || "text/html; charset=utf-8");
        if (String(req.query.download || "") === "1") {
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${typeRaw.replace(/[^A-Za-z0-9_.-]+/g, "_")}_sample.html"`
          );
        }
        res.send(body);
      } catch (error) {
        console.error("/api/template-preview/:type/html failed:", error);
        res.status(500).type("text/plain").send(String(error));
      }
    }
  );

  app.get(
    "/api/template-preview/:type/pdf",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const typeRaw = String(req.params.type || "");
        // 非表示テンプレは直リンクでも PDF 化しない（一覧非表示と整合）。
        if (HIDDEN_PREVIEW_TYPES.has(typeRaw)) {
          res.status(404).type("text/plain").send(`Template not available: ${typeRaw}`);
          return;
        }

        // B5b: TEMPLATE_SOURCE=db のとき、html プレビューと同じローカルレンダリングで
        //   HTML を作り、chromium(puppeteer-core)で PDF 化。worker proxy を使わない。
        //   既定は従来 worker proxy = 可逆。
        if (process.env.TEMPLATE_SOURCE === "db") {
          const html = await renderSamplePreviewFromDb(typeRaw);
          if (html === null) {
            res.status(404).type("text/plain").send(`Template not found: ${typeRaw}`);
            return;
          }
          const pdf = await renderHtmlToPdf(html);
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${typeRaw.replace(/[^A-Za-z0-9_.-]+/g, "_")}_sample.pdf"`
          );
          res.send(pdf);
          return;
        }

        const type = encodeURIComponent(typeRaw);
        const upstream = await fetchWorker(`/api/templates/${type}/sample.pdf`);
        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.status(upstream.status);
        res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/pdf");
        res.setHeader(
          "Content-Disposition",
          upstream.headers.get("content-disposition") ||
            `attachment; filename="${typeRaw.replace(/[^A-Za-z0-9_.-]+/g, "_")}_sample.pdf"`
        );
        res.send(buffer);
      } catch (error) {
        console.error("/api/template-preview/:type/pdf failed:", error);
        res.status(500).type("text/plain").send(String(error));
      }
    }
  );

  // 全UIリニューアル A(ステップ2+3): スタッフ役割変更(PATCH /api/master/staff/:email/role)は
  //   worker へ移設済み(ステップ1・本番反映済)。SSR ポータルの役割変更 UI も閲覧専用化した
  //   ため、search-api の当該 write ルートを物理撤去。GET /api/master/staff(閲覧)は維持。

  // -------------------------------------------------------------------
  // /imports/vendor — 取引先マスター CSV 取り込み (Phase 22.21.35)
  //
  // search-api 側に集約する方針 (保守対象統一)。admin-ui 側からは
  // 「CSV 一括取込」ボタンが新タブで本 URL を開く形に変更。
  // 認可は legalon と同じ「経営管理本部」「法務」の役割制御。
  // -------------------------------------------------------------------
  app.get(
    "/imports/vendor",
    requireIapUser({ renderErrorPage }),
    // Phase 22.21.36: admin ロールのみ
    requireAppRole({
      resourceLabel: "imports:vendor",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    (req, res) => {
      try {
        res.type("html").send(vendorImportPage(null, "admin"));
      } catch (error) {
        console.error("/imports/vendor failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // サンプル CSV ダウンロード (Phase 17x)
  //   UI の「サンプル CSV をダウンロード」ボタンから呼ばれる。
  //   ヘッダ + 5 行のサンプルデータ (うち 1 行は 3 者契約) を返す。
  //   署名 URL は不要にしておく (テンプレ自体はセンシティブ情報ゼロ)。
  app.get("/api/imports/legalon-csv/template", (_req, res) => {
    const csv = getLegalonSampleCsv();
    // Excel が UTF-8 を自動認識できるよう BOM を先頭に付ける
    const body = "﻿" + csv;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="legalon_sample.csv"'
    );
    res.send(body);
  });

  app.post(
    "/api/imports/legalon-csv",
    requireIapUser({ renderErrorPage }),
    // Phase 22.21.36: admin ロールのみ書き込み可
    requireAppRole({
      resourceLabel: "imports:legalon",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "20mb" }),
    async (req, res) => {
      try {
        const csv = String(req.body?.csv || "");
        if (!csv) {
          return res
            .status(400)
            .json({ ok: false, error: "csv body field is required" });
        }
        const dryRun = req.body?.dry_run === true;
        const duplicateMode = req.body?.duplicate_mode || "overwrite";
        if (!["overwrite", "skip", "fill_only"].includes(duplicateMode)) {
          return res.status(400).json({
            ok: false,
            error: "duplicate_mode must be one of: overwrite | skip | fill_only",
          });
        }

        const rows = parseLegalonCsv(csv);
        const result = await importLegalOnRows(rows, {
          dry_run: dryRun,
          duplicate_mode: duplicateMode as any,
        });

        console.log(
          JSON.stringify({
            evt: "legalon_import",
            dry_run: dryRun,
            duplicate_mode: duplicateMode,
            total: result.total,
            succeeded: result.succeeded,
            failed: result.failed,
            skipped: result.skipped,
            multi_party: result.multi_party_count,
            unresolved_vendors: result.unresolved_vendor_count,
            ts: new Date().toISOString(),
          })
        );

        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("/api/imports/legalon-csv failed:", error);
        res
          .status(500)
          .json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // -------------------------------------------------------------------
  // /master/vendors — 取引先マスター CRUD (Phase 17z)
  //
  // 役割の整理:
  //   - メイン (= 保守対象) : 本ルート群 (search-api)
  //   - サブ (= 既存維持)   : services/worker の /api/master/vendors
  //   どちらも同じ vendors テーブルを upsert する。
  //
  // 認可 (Phase 17z-2 で恒久 URL 化):
  //   - 読み取り (GET): requireIapUser のみ — Workspace ログインしていれば誰でも
  //     参照可能。URL に exp/sig 不要なので bookmark 可能。
  //   - 書き込み (POST): requireIapUser + requireDepartmentRole
  //     現在 soft mode (warn ログのみ)、LB_ROLE_ENFORCE=true で enforce。
  //     許可部署は LB_ROLE_ALLOWLIST_DEPARTMENTS env で上書き可能。
  // -------------------------------------------------------------------
  app.get(
    "/master/vendors",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "vendors", renderErrorPage }),
    (req, res) => {
      try {
        // 恒久 URL 化のため HMAC は付けない (null で渡す)。
        // 同一オリジン内の fetch は IAP セッションを継承するので、API も
        // 認証付き状態で叩ける。
        res.type("html").send(vendorMasterPage(null, (req as any).userRole as Role));
      } catch (error) {
        console.error("/master/vendors failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // GET /api/master/vendors?q=... — 一覧 (検索)
  app.get(
    "/api/master/vendors",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const q = String(req.query.q || "").trim();
        const limit = Number(req.query.limit) || undefined;
        const offset = Number(req.query.offset) || undefined;
        const result = await listVendors({ q, limit, offset });
        // §12: viewer には口座/反社/与信を返さない(admin はそのまま)。
        const role = await resolveAppRole(req);
        res.json({ ok: true, ...result, rows: redactVendors(result.rows, role) });
      } catch (error: any) {
        console.error("GET /api/master/vendors failed:", error);
        res
          .status(500)
          .json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // 設計 §5/§13/§12: 統合検索 namespace の取引先 projection。
  //   検索/発見用途のため機密(口座/反社/与信)を role に関わらず常に除外する
  //   「安全な射影」= redactVendors(rows, "viewer")。機密の閲覧は admin 限定の
  //   master 詳細画面(/master/vendors, minRole:admin)経由のみ。
  app.get(
    "/api/search/vendors",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const q = String(req.query.q || "").trim();
        const limit = Number(req.query.limit) || undefined;
        const offset = Number(req.query.offset) || undefined;
        const result = await listVendors({ q, limit, offset });
        res.json({
          ok: true,
          total: result.total,
          rows: redactVendors(result.rows, "viewer"),
        });
      } catch (error: any) {
        console.error("GET /api/search/vendors failed:", error);
        res
          .status(500)
          .json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // GET /api/master/vendors/template.csv - sample CSV download (no auth)
  // Keep this before /api/master/vendors/:code; otherwise "template.csv" is treated as a code.
  app.get("/api/master/vendors/template.csv", (_req, res) => {
    const csv = getVendorSampleCsv();
    const body = "\uFEFF" + csv;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="vendor_sample.csv"');
    res.send(body);
  });

  // GET /api/master/vendors/export.csv \u2014 \u65E2\u5B58\u30C7\u30FC\u30BF\u3092\u53D6\u8FBC\u30C6\u30F3\u30D7\u30EC\u5F62\u5F0F\u3067\u30A8\u30AF\u30B9\u30DD\u30FC\u30C8\u3002
  //   DL\u2192\u4FEE\u6B63\u2192/api/master/vendors/import-csv \u3067\u4E00\u62EC\u66F4\u65B0(\u30E9\u30A6\u30F3\u30C9\u30C8\u30EA\u30C3\u30D7)\u3002
  //   ":code" \u30EB\u30FC\u30C8\u3088\u308A\u524D\u306B\u7F6E\u304F(\u3067\u306A\u3044\u3068 "export.csv" \u304C code \u6271\u3044\u306B\u306A\u308B)\u3002
  app.get(
    "/api/master/vendors/export.csv",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        // ?codes=A,B,C で対象取引先を絞り込み(空なら全件)。
        const codes = String((req.query as any).codes || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        // §12: viewer には口座/反社/与信の列値を空欄化して返す。
        const role = await resolveAppRole(req);
        const csv = await getVendorExportCsv(codes, role);
        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="vendors_export_${stamp}.csv"`
        );
        res.send("\uFEFF" + csv);
      } catch (error: any) {
        console.error("GET /api/master/vendors/export.csv failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // GET /api/master/vendors/:code
  app.get(
    "/api/master/vendors/:code",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const code = String(req.params.code || "").trim();
        if (!code) {
          return res.status(400).json({ ok: false, error: "code is required" });
        }
        const v = await getVendor(code);
        if (!v) {
          return res
            .status(404)
            .json({ ok: false, error: `vendor not found: ${code}` });
        }
        // §12: viewer には口座/反社/与信を返さない(admin はそのまま)。
        const role = await resolveAppRole(req);
        res.json(redactVendor(v, role));
      } catch (error: any) {
        console.error("GET /api/master/vendors/:code failed:", error);
        res
          .status(500)
          .json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // POST /api/master/vendors — upsert (書き込み: 役割チェック土台あり)
  // 全UIリニューアル A(ステップ2+3): 取引先 upsert(POST /api/master/vendors)は worker へ
  //   移設済み(ステップ1・本番反映済)。SSR ポータルの取引先エディタ(新規/編集)も admin-ui へ
  //   集約(閲覧専用化)したため、search-api の当該 write ルートを物理撤去。
  //   閲覧 GET /api/master/vendors と CSV 一括取込(下記 import-csv)は維持。

  // POST /api/master/vendors/import-csv — 一括取込
  app.post(
    "/api/master/vendors/import-csv",
    requireIapUser({ renderErrorPage }),
    // Phase 22.21.36: admin ロールのみ書き込み可
    requireAppRole({
      resourceLabel: "master:vendors:import",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "20mb" }),
    async (req, res) => {
      try {
        const csv = String(req.body?.csv || "");
        if (!csv) {
          return res.status(400).json({ ok: false, error: "csv body field is required" });
        }
        const dupMode = req.body?.duplicate_mode || "overwrite";
        if (!["overwrite", "skip", "fill_only"].includes(dupMode)) {
          return res.status(400).json({
            ok: false,
            error: "duplicate_mode must be one of: overwrite | skip | fill_only",
          });
        }
        const rows = parseVendorCsv(csv);
        const result = await importVendorRows(rows, {
          dry_run: req.body?.dry_run === true,
          duplicate_mode: dupMode,
        });

        console.log(
          JSON.stringify({
            evt: "vendor_csv_import",
            dry_run: req.body?.dry_run === true,
            duplicate_mode: dupMode,
            total: result.total,
            succeeded: result.succeeded,
            failed: result.failed,
            skipped: result.skipped,
            user: (req as any).user?.email || null,
            ts: new Date().toISOString(),
          })
        );

        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("POST /api/master/vendors/import-csv failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // POST /api/master/vendors/bulk-delete — 複数取引先を一括削除(admin)。
  //   body: { codes: string[] }。住所/口座/担当(1:N)は ON DELETE CASCADE で自動削除。
  //   文書/契約/作品等から参照中の取引先は FK 制約で削除不可 → スキップして報告。
  app.post(
    "/api/master/vendors/bulk-delete",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "master:vendors:delete",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "256kb" }),
    async (req, res) => {
      try {
        const codes: string[] = Array.isArray(req.body?.codes)
          ? req.body.codes.map((c: any) => String(c).trim()).filter(Boolean)
          : [];
        if (codes.length === 0) {
          return res.status(400).json({ ok: false, error: "codes[] is required" });
        }
        // mode: "skip"(既定/安全) = 参照中はスキップ。"force" = 参照をNULL(NOT NULL
        //   参照行は削除)してから削除し、NULLにした参照は孤立ログに記録(後で再アタッチ可)。
        const force = String(req.body?.mode || "").toLowerCase() === "force";
        const deleted: string[] = [];
        const skipped: { code: string; reason: string }[] = [];
        let nulledTotal = 0,
          removedTotal = 0,
          orphanTotal = 0;
        for (const code of codes) {
          try {
            if (force) {
              const r = await deleteVendorForce(code);
              if (r.deleted) {
                deleted.push(code);
                nulledTotal += r.nulled;
                removedTotal += r.removed;
                orphanTotal += r.orphans;
              } else {
                skipped.push({ code, reason: "見つかりません" });
              }
            } else {
              const r = await query(
                "DELETE FROM vendors WHERE vendor_code = $1 RETURNING vendor_code",
                [code]
              );
              if (r.rows.length > 0) deleted.push(code);
              else skipped.push({ code, reason: "見つかりません" });
            }
          } catch (e: any) {
            if (!force && e && e.code === "23503") {
              skipped.push({
                code,
                reason: "文書・契約・作品などから参照されているため削除できません",
              });
            } else {
              skipped.push({ code, reason: String(e?.message || e) });
            }
          }
        }
        console.log(
          JSON.stringify({
            evt: "vendor_bulk_delete",
            mode: force ? "force" : "skip",
            requested: codes.length,
            deleted: deleted.length,
            skipped: skipped.length,
            nulled: nulledTotal,
            removed: removedTotal,
            orphans: orphanTotal,
            user: (req as any).user?.email || null,
            ts: new Date().toISOString(),
          })
        );
        res.json({
          ok: true,
          deleted,
          skipped,
          nulled: nulledTotal,
          removed: removedTotal,
          orphans: orphanTotal,
        });
      } catch (error: any) {
        console.error("POST /api/master/vendors/bulk-delete failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // GET /api/master/vendor-orphans — 強制削除で取引先参照を失った(NULL化された)
  //   レコード一覧。再アタッチ(救済)の対象。
  app.get(
    "/api/master/vendor-orphans",
    requireIapUser({ renderErrorPage }),
    async (_req, res) => {
      try {
        res.json({ ok: true, rows: await listVendorOrphans() });
      } catch (error: any) {
        console.error("GET /api/master/vendor-orphans failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // POST /api/master/vendor-orphans/attach — 孤立レコードに取引先を再アタッチ(admin)。
  //   body: { id, vendor_code }
  app.post(
    "/api/master/vendor-orphans/attach",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "master:vendor-orphans:attach",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const id = Number(req.body?.id);
        const vendorCode = String(req.body?.vendor_code || "").trim();
        if (!Number.isFinite(id) || !vendorCode) {
          return res.status(400).json({ ok: false, error: "id と vendor_code は必須です" });
        }
        await attachVendorOrphan(id, vendorCode);
        res.json({ ok: true });
      } catch (error: any) {
        console.error("POST /api/master/vendor-orphans/attach failed:", error);
        const msg = String(error?.message || error);
        res.status(/見つから|不正|解決済/.test(msg) ? 400 : 500).json({ ok: false, error: msg });
      }
    }
  );

  app.get(
    "/master/staff",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "staff", renderErrorPage }),
    (req, res) => {
    try {
      res.type("html").send(staffMasterPage((req as any).userRole as Role));
    } catch (error) {
      console.error("/master/staff failed:", error);
      res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
    }
  });

  app.get(
    "/api/master/staff",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const q = String(req.query.q || "").trim();
        const limit = Number(req.query.limit) || undefined;
        const offset = Number(req.query.offset) || undefined;
        const result = await listStaff({ q, limit, offset });
        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("GET /api/master/staff failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  app.get(
    "/api/master/staff/:id",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const id = String(req.params.id || "").trim();
        if (!id) return res.status(400).json({ ok: false, error: "id is required" });
        const s = await getStaff(id);
        if (!s) return res.status(404).json({ ok: false, error: `staff not found: ${id}` });
        res.json(s);
      } catch (error: any) {
        console.error("GET /api/master/staff/:id failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  app.post(
    "/api/master/staff",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "master:staff:write",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "1mb" }),
    async (req, res) => {
      try {
        const payload = req.body || {};
        const saved = await upsertStaff(payload);
        res.json({ ok: true, staff: saved });
      } catch (error: any) {
        console.error("POST /api/master/staff failed:", error);
        const msg = String(error?.message || error);
        const status = /必須|invalid|required/i.test(msg) ? 400 : 500;
        res.status(status).json({ ok: false, error: msg });
      }
    }
  );

  app.get("/api/master/staff/template.csv", (_req, res) => {
    const csv = getStaffSampleCsv();
    const body = "﻿" + csv;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="staff_sample.csv"');
    res.send(body);
  });

  app.post(
    "/api/master/staff/import-csv",
    requireIapUser({ renderErrorPage }),
    // Phase 22.21.36: admin ロールのみ書き込み可
    requireAppRole({
      resourceLabel: "master:staff:import",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "20mb" }),
    async (req, res) => {
      try {
        const csv = String(req.body?.csv || "");
        if (!csv) {
          return res.status(400).json({ ok: false, error: "csv body field is required" });
        }
        const dupMode = req.body?.duplicate_mode || "overwrite";
        if (!["overwrite", "skip", "fill_only"].includes(dupMode)) {
          return res.status(400).json({
            ok: false,
            error: "duplicate_mode must be one of: overwrite | skip | fill_only",
          });
        }
        const rows = parseStaffCsv(csv);
        const result = await importStaffRows(rows, {
          dry_run: req.body?.dry_run === true,
          duplicate_mode: dupMode,
        });

        console.log(
          JSON.stringify({
            evt: "staff_csv_import",
            dry_run: req.body?.dry_run === true,
            duplicate_mode: dupMode,
            total: result.total,
            succeeded: result.succeeded,
            failed: result.failed,
            skipped: result.skipped,
            user: (req as any).user?.email || null,
            ts: new Date().toISOString(),
          })
        );

        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("POST /api/master/staff/import-csv failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // -------------------------------------------------------------------
  // /master/contracts — Contracts master タブ (LegalOn 一括取込を内包)
  //
  // 旧 /imports/legalon と機能は同一だが、Arcs Legal OS の Master Systems
  // タブ群と一体化させたページ。旧 URL もそのまま残し、後方互換を維持。
  // -------------------------------------------------------------------
  app.get(
    "/master/contracts",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "contracts", renderErrorPage }),
    (req, res) => {
      try {
        res.type("html").send(masterContractsPage((req as any).userRole as Role));
      } catch (error) {
        console.error("/master/contracts failed:", error);
        res
          .status(500)
          .type("html")
          .send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  app.get("/api/status", (_req, res) => {
    res.json({
      service: "legalbridge-search-api",
      status: "ok",
      role: "read-only",
      slackBotConfigured: !!(dbSettings.SLACK_BOT_TOKEN || process.env.SLACK_BOT_TOKEN),
      backlogReady: !!(process.env.BACKLOG_API_KEY && process.env.BACKLOG_HOST),
      backlogHost: process.env.BACKLOG_HOST || null,
      backlogProjectKey: process.env.BACKLOG_PROJECT_KEY || null,
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/contract-check/purposes", requirePortalSecret, async (_req, res) => {
    try {
      const purposes = await contractCheckService.getContractPurposes();
      res.json(purposes);
    } catch (error) {
      console.error("Error fetching purposes:", error);
      res.status(500).json({ ok: false, error: String(error) });
    }
  });

  app.post(
    "/api/contract-check/search",
    requirePortalSecret,
    express.json(),
    async (req, res) => {
      try {
        const input = req.body;
        if (!input || !input.counterpartyName) {
          return res
            .status(400)
            .json({ ok: false, error: "Missing counterpartyName in request body" });
        }
        const result = await contractCheckService.searchContractStatus(input);
        // Phase 17d: 稟議モード + 候補単体結果に Backlog status を enrich
        if ((result as any)?.documentsByCategory) {
          await enrichWithBacklogStatus(result);
        }
        if (Array.isArray((result as any)?.results)) {
          for (const r of (result as any).results) {
            if (r?.documentsByCategory) await enrichWithBacklogStatus(r);
          }
        }
        res.json(result);
      } catch (error) {
        console.error("Error searching contract status:", error);
        res.status(500).json({ ok: false, error: String(error) });
      }
    }
  );

  // -------------------------------------------------------------------
  // POST /api/contract-check/lookup-number — 契約番号 → 取引先の逆引き
  //   (Phase 28: Slack Gateway GAS 用。portal secret ゲート)
  //
  // /法務依頼 の検収書・利用許諾計算書フォームは取引先入力を廃止し、
  // 発注書番号 / 契約書番号で対象を特定する。GAS が view_submission の
  // 同期処理中にこの API で番号を検証し、取引先 (vendor) を自動解決して
  // Backlog 起票へ流す。見つからなければ found:false を返し、GAS 側は
  // モーダル内バリデーションエラーにする。
  // -------------------------------------------------------------------
  app.post(
    "/api/contract-check/lookup-number",
    requirePortalSecret,
    express.json(),
    async (req, res) => {
      try {
        const documentNumber = String(req.body?.documentNumber || "").trim();
        if (!documentNumber) {
          return res
            .status(400)
            .json({ ok: false, error: "Missing documentNumber in request body" });
        }
        const r = await query(
          `SELECT cc.id, cc.record_type, cc.contract_title, cc.document_number,
                  cc.contract_status,
                  v.vendor_name, v.vendor_code, v.entity_type,
                  d.issue_key
             FROM documents cc
             LEFT JOIN vendors v ON v.id = cc.vendor_id
             LEFT JOIN LATERAL (
               SELECT dd.issue_key FROM documents dd
                WHERE dd.document_number = cc.document_number
                ORDER BY dd.created_at DESC LIMIT 1
             ) d ON TRUE
            WHERE UPPER(cc.document_number) = UPPER($1)
              AND COALESCE(cc.is_primary, TRUE) = TRUE
              AND COALESCE(cc.lifecycle_status, 'final') = 'final'
            ORDER BY cc.updated_at DESC NULLS LAST
            LIMIT 1`,
          [documentNumber]
        );
        const row = r.rows[0];
        if (!row) return res.json({ ok: true, found: false });
        res.json({
          ok: true,
          found: true,
          documentNumber: row.document_number,
          recordType: row.record_type,
          contractTitle: row.contract_title,
          contractStatus: row.contract_status,
          vendorName: row.vendor_name || "",
          vendorCode: row.vendor_code || "",
          entityType: row.entity_type || "",
          issueKey: row.issue_key || "",
        });
      } catch (error) {
        console.error("/api/contract-check/lookup-number failed:", error);
        res.status(500).json({ ok: false, error: String(error) });
      }
    }
  );

  // POST /api/intake/create — Slack /法務依頼 新規起票の非同期受付 (GAS 用)
  //
  // GAS は Slack view_submission の3秒制限内に受付完了ビューを返す必要が
  // あるが、Backlog 起票 (REST 数回) + 文書生成は間に合わない。かといって
  // worker (min-instances=0) を GAS から直接叩くとコールドスタートで3秒を
  // 食い潰すため、常時起動 (min-instances=1) の search-api がここで受けて
  // worker /api/intake/create-run へ fire-and-forget で中継する。
  app.post(
    "/api/intake/create",
    requirePortalSecret,
    express.json({ limit: "1mb" }),
    async (req, res) => {
      try {
        const input = req.body || {};
        if (!input.slack_user_id || !input.request_type) {
          return res
            .status(400)
            .json({ ok: false, error: "slack_user_id / request_type required" });
        }
        const base = DOCUMENT_WORKER_URL.replace(/\/+$/, "");
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (process.env.LB_PORTAL_SECRET) {
          headers["x-lb-portal-secret"] = process.env.LB_PORTAL_SECRET;
        }
        // res 送出前に送信を開始する (Cloud Run は応答後 CPU を絞るため)。
        // worker のコールドスタートや文書生成は待たない。
        fetch(`${base}/api/intake/create-run`, {
          method: "POST",
          headers,
          body: JSON.stringify(input),
        }).catch((e) =>
          console.error("[intake/create] worker dispatch failed:", e)
        );
        res.status(202).json({ ok: true, accepted: true });
      } catch (error: any) {
        console.error("POST /api/intake/create failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // -------------------------------------------------------------------
  // Slack Gateway (Phase 31) — /法務依頼・/法務検索 の受け口を GAS から移管。
  //   POST /slack/commands / POST /slack/interactivity
  // Slack App 側で Request URL をこのサービスへ切り替えると有効になる
  // (それまで両 EP は未使用のまま無害)。認証は Slack 署名検証
  // (SLACK_SIGNING_SECRET 設定時) — IAP / portal-secret は通さない。
  // -------------------------------------------------------------------
  registerSlackGateway(app, {
    workerBaseUrl: DOCUMENT_WORKER_URL,
    portalSecret: process.env.LB_PORTAL_SECRET || "",
    botToken: dbSettings.SLACK_BOT_TOKEN || process.env.SLACK_BOT_TOKEN || "",
    signingSecret:
      dbSettings.SLACK_SIGNING_SECRET || process.env.SLACK_SIGNING_SECRET || "",
    searchContractStatus: (input: any) =>
      contractCheckService.searchContractStatus(input),
    enrichWithBacklogStatus,
    backlogHost: process.env.BACKLOG_HOST || "arclight.backlog.com",
    backlogProjectKey: process.env.BACKLOG_PROJECT_KEY || "LEGAL",
    allowedSearchChannelIds: process.env.ALLOWED_SEARCH_CHANNEL_IDS || "",
  });

  // -------------------------------------------------------------------
  // /api/backlog/* — read-only Backlog REST API passthrough
  // -------------------------------------------------------------------

  app.get("/api/backlog/issues", async (_req, res) => {
    try {
      const issues = await backlogService.getIssues();
      res.json(issues);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/backlog/issue-types", async (_req, res) => {
    try {
      const types = await backlogService.getIssueTypes();
      res.json(types);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/backlog/custom-fields", async (_req, res) => {
    try {
      const fields = await backlogService.getCustomFields();
      res.json(fields);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/backlog/statuses", async (_req, res) => {
    try {
      const statuses = await backlogService.getStatuses();
      res.json(statuses);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/backlog/issues/:key/form-context", async (req, res) => {
    const { key } = req.params;
    const { template } = req.query;
    try {
      let context: Record<string, string | number | boolean | any> = {};

      try {
        const fullIssue = await backlogService.getIssue(key);
        const flattenedFields = backlogService.extractCustomFields(fullIssue);
        context = { ...context, ...flattenedFields };
      } catch (e) {
        console.warn("Could not fetch full issue details for context mapping", e);
      }

      // Phase 22.11.2: 同 issue_key + 同 template_type の "最新文書" メタを context に同梱。
      //   admin-ui が課題を選んだとき「前回の発注書を読み込む」UI を出すために使う。
      //   form_data そのものは大きいので別 endpoint (/api/documents/by-number/:n) で
      //   取得させる方針 — ここでは識別子 / 日付 / リビジョン情報のみ返す。
      try {
        if (template && typeof template === "string") {
          const prev = await query(
            `SELECT id, document_number, base_document_number, revision,
                    drive_link, created_at, vendor_name_snapshot
               FROM documents
              WHERE issue_key = $1 AND template_type = $2
              ORDER BY created_at DESC
              LIMIT 1`,
            [key, template]
          );
          if (prev.rows[0]) {
            const r = prev.rows[0];
            context["_previousDocument"] = {
              id: Number(r.id),
              document_number: r.document_number,
              base_document_number: r.base_document_number || r.document_number,
              revision: Number(r.revision) || 0,
              drive_link: r.drive_link || "",
              created_at: r.created_at,
              vendor_name_snapshot: r.vendor_name_snapshot || "",
            };
          }
        }
      } catch (lookupErr) {
        console.warn(
          "[form-context] previous-document lookup failed (non-fatal):",
          lookupErr
        );
      }

      // Phase 7b: 発注書テンプレなら既存 capability_line_items を items[] として
      // プリセットする (フォーム側の LineItemTable がそのまま使える shape)。
      // Phase 22.21.82: planning_purchase_order テンプレ削除に伴い分岐から除去
      // Phase 23: order_items → contract_capabilities (record_type='purchase_order'),
      //   order_line_items → capability_line_items に置換。
      if (template === "purchase_order") {
        const orderHeader = await query(
          `SELECT id, amount_ex_tax, tax_rate
             FROM documents
            WHERE backlog_issue_key = $1
              AND record_type = 'purchase_order'`,
          [key]
        );
        if (orderHeader.rows.length > 0) {
          const orderItemId = orderHeader.rows[0].id;
          context["taxRate"] = orderHeader.rows[0].tax_rate || 10;
          context["grandTotalExTax"] = Number(orderHeader.rows[0].amount_ex_tax) || 0;
          // Phase E-2: condition_lines 優先の coverage-gated dual-read
          const lines = {
            rows: await readCapabilityLinesForInspectionDisplay(orderItemId),
          };
          context["items"] = lines.rows.map((r: any) => ({
            line_no: Number(r.line_no),
            item_name: r.item_name || "",
            spec: r.spec || "",
            unit_price: Number(r.unit_price) || 0,
            quantity: Number(r.quantity) || 0,
            amount_ex_tax: Number(r.amount_ex_tax) || 0,
            // Phase 13: calc_method + payment_terms 統一
            calc_method: r.calc_method || "FIXED",
            payment_terms: r.payment_terms || r.payment_method || "",
            // legacy 互換
            payment_method: r.payment_method || r.payment_terms || "",
            payment_date: r.payment_date || "",
            // Phase 17h: 業務明細ごとの納期
            delivery_date: r.delivery_date || "",
            // Phase 22.8: SUBSCRIPTION フィールド (FIXED/ROYALTY 行では undefined)
            cycle: r.cycle || undefined,
            term_start: r.term_start || undefined,
            term_end: r.term_end || undefined,
            billing_day: r.billing_day == null ? undefined : Number(r.billing_day),
          }));
        }
      }

      // Phase 22.21.82: inspection_certificate_detailed / _v2 削除に伴い分岐から除去
      if (template === "inspection_certificate") {
        // Phase 7c: 親 PO の明細 + 検収累計を取得 (Backlog 親子 issue 経由)。
        //   1. この issue の parentIssueId を Backlog から拾う
        //   2. parentIssueKey → contract_capabilities (record_type='purchase_order') を見つける
        //   3. capability_line_items を inspection availability 付きで返す
        // Phase 23: order_items → contract_capabilities, order_line_items → capability_line_items,
        //   delivery_line_items.order_line_item_id → capability_line_item_id に置換。
        try {
          const fullIssue = await backlogService.getIssue(key);
          let parentKey: string | null = null;
          if (fullIssue?.parentIssueId) {
            try {
              const parent = await backlogService.getIssue(
                String(fullIssue.parentIssueId)
              );
              parentKey = parent?.issueKey || null;
            } catch (_) {
              // parent fetch failed; fall through
            }
          }
          if (parentKey) {
            // Phase 23.6.12: contract_capabilities には description 列が無い
            //   (旧 order_items の名残)。下流の poRow.description 参照箇所も
            //   無いので SELECT から削除。これで PG が 500 で死ぬのを防ぐ。
            const poHeader = await query(
              `SELECT id, amount_ex_tax, tax_rate, backlog_issue_key,
                      contract_title, due_date, created_at
                 FROM documents
                WHERE backlog_issue_key = $1
                  AND record_type = 'purchase_order'`,
              [parentKey]
            );
            if (poHeader.rows.length > 0) {
              const poId = poHeader.rows[0].id;
              // Phase E-2: condition_lines 優先の coverage-gated dual-read
              const lines = {
                rows: await readCapabilityLinesForInspectionDisplay(poId),
              };
              const lineIds = lines.rows.map((l: any) => l.id);
              const inspMap: Record<number, { amt: number; qty: number }> = {};
              if (lineIds.length > 0) {
                const insp = await query(
                  `SELECT capability_line_item_id,
                          COALESCE(SUM(inspected_amount_ex_tax), 0) AS amt,
                          COALESCE(SUM(inspected_quantity),       0) AS qty
                     FROM delivery_line_items
                    WHERE capability_line_item_id = ANY($1::int[])
                    GROUP BY capability_line_item_id`,
                  [lineIds]
                );
                insp.rows.forEach((r: any) => {
                  inspMap[Number(r.capability_line_item_id)] = {
                    amt: Number(r.amt) || 0,
                    qty: Number(r.qty) || 0,
                  };
                });
              }

              // Phase 9c: 親 PO の document_number / 業務名 / 仕様 / 発注日
              //   - 発注番号 ← documents.template_type=purchase_order の最新行
              //   - 業務名 ← capability_line_items 1 行目の item_name
              //   - 仕様   ← capability_line_items 1 行目の spec
              //   - 発注日 ← contract_capabilities.created_at (due_date 優先)
              const docRow = await query(
                `SELECT document_number, form_data FROM documents
                  WHERE issue_key = $1
                    AND template_type LIKE '%purchase_order%'
                  ORDER BY created_at DESC LIMIT 1`,
                [parentKey]
              );
              const parentPoNumber = docRow.rows[0]?.document_number || "";
              const parentPoForm = docRow.rows[0]?.form_data || {};
              const poRow = poHeader.rows[0];
              const firstLine = lines.rows[0];

              context["parent_po_issue_key"] = parentKey;
              context["parent_po_id"] = poId;
              context["parent_po_number"] = parentPoNumber;
              // 件名: 発注書フォームで入力した件名(PROJECT_TITLE)を優先。無ければ contract_title。
              context["projectTitle"] =
                parentPoForm?.PROJECT_TITLE || poRow.contract_title || "";
              if (firstLine?.item_name) {
                context["description"] = firstLine.item_name;
              }
              if (firstLine?.spec) {
                context["spec"] = firstLine.spec;
              }
              context["orderDate"] = poRow.due_date || poRow.created_at || null;
              context["itemCount"] = String(lines.rows.length);
              context["itemNo"] = "1"; // 単発検収では明細 1 を default
              context["documentDate"] = new Date().toISOString().slice(0, 10);

              // Phase 9f: 親 PO 配下の既存検収件数 +1 を次回 deliveryNo として
              // セット。残量 > 0 なら isPartial=true。
              const deliveryAgg = await query(
                `SELECT COUNT(*) AS done_count,
                        COALESCE(SUM(delivered_amount), 0) AS done_amt
                   FROM delivery_events
                  WHERE capability_id = $1
                    AND backlog_issue_key <> $2`,
                [poId, key]
              );
              const doneCount = Number(deliveryAgg.rows[0]?.done_count) || 0;
              const doneAmt = Number(deliveryAgg.rows[0]?.done_amt) || 0;
              const orderTotalEx = Number(poRow.amount_ex_tax) || 0;
              context["deliveryNo"] = String(doneCount + 1);
              context["totalDeliveries"] = String(
                Math.max(doneCount + 1, Number(context["totalDeliveries"]) || 0)
              );
              context["isPartial"] = doneCount > 0 ? "分割" : "完了"; // 2 回目以降は分割扱い
              context["inspectedAmountStr"] = new Intl.NumberFormat(
                "ja-JP"
              ).format(doneAmt);
              context["totalOrderAmountStr"] = new Intl.NumberFormat(
                "ja-JP"
              ).format(orderTotalEx);
              context["pendingAmountStr"] = new Intl.NumberFormat(
                "ja-JP"
              ).format(Math.max(0, orderTotalEx - doneAmt));
              context["inspectedPct"] =
                orderTotalEx > 0
                  ? String(Math.min(100, Math.floor((doneAmt / orderTotalEx) * 100)))
                  : "0";

              context["order_lines_for_inspection"] = lines.rows.map((l: any) => {
                const ordAmt = Number(l.amount_ex_tax) || 0;
                const ordQty = Number(l.quantity) || 0;
                const i = inspMap[Number(l.id)] || { amt: 0, qty: 0 };
                return {
                  id: Number(l.id),
                  line_no: Number(l.line_no),
                  item_name: l.item_name || "",
                  spec: l.spec || "",
                  unit_price: Number(l.unit_price) || 0,
                  quantity: ordQty,
                  amount_ex_tax: ordAmt,
                  // 成果物帰属。受注者帰属かつ0円は検収書で「利用許諾料に含む」表示。
                  deliverable_ownership: l.deliverable_ownership || "発注者",
                  // Phase 23.0.4: 検収書 Excel / PDF 生成時に納品日列が空に
                  //   なる問題を解消するため delivery_date / payment_date を追加。
                  //   excelService.findParentLine が l.delivery_date を読む。
                  delivery_date: l.delivery_date || null,
                  payment_date: l.payment_date || null,
                  inspection: {
                    ordered_amount: ordAmt,
                    ordered_quantity: ordQty,
                    inspected_amount: i.amt,
                    inspected_quantity: i.qty,
                    remaining_amount: ordAmt - i.amt,
                    remaining_quantity: ordQty - i.qty,
                    overflow_amount: i.amt > ordAmt,
                    overflow_quantity: i.qty > ordQty,
                  },
                };
              });
            }
          }
        } catch (parentErr) {
          console.warn("parent PO lookup failed:", parentErr);
        }

        // Phase 22.21.78: vendor_rep カラムは Phase 22.13 で正式に追加済み。
        //   空のときだけ contact_name にフォールバックする COALESCE で取得し、
        //   PO 帳票 / 検収書の代表者欄に正しい値が出るようにする。
        // Phase 23: order_items → contract_capabilities (record_type='purchase_order'),
        //   delivery_events.order_item_id → capability_id に置換。
        // Phase 23.6.12: contract_capabilities には amount / description / spec /
        //   vendor_code は無い (旧 order_items の名残)。
        //   - oi.amount        → oi.amount_ex_tax
        //   - oi.description   → oi.contract_title
        //   - oi.spec          → capability_line_items 1 行目から取る
        //   - JOIN vendors は vendor_id 経由に変更
        const deliveryQuery = `
          SELECT de.*,
                 oi.amount_ex_tax  as order_amount,
                 oi.contract_title as item_desc,
                 (SELECT cli.spec FROM (${CLI_VIEW_SQL}) cli
                    WHERE cli.capability_id = oi.id
                    ORDER BY cli.line_no LIMIT 1) as item_spec,
                 v.vendor_name, v.vendor_code, v.trade_name, v.bank_name, v.branch_name, v.account_type,
                 v.account_number, v.account_holder_kana as account_holder,
                 v.entity_type as vendor_entity_type,
                 COALESCE(NULLIF(v.vendor_rep, ''), v.contact_name) as vendor_rep_name,
                 v.invoice_registration_number as vendor_tni,
                 lr.summary as order_title, lr.created_at as order_date,
                 ea.asset_number as linked_po_number, ea.file_link as linked_po_link,
                 (SELECT d.document_number FROM documents d
                    WHERE d.issue_key = oi.backlog_issue_key
                      AND d.template_type LIKE '%purchase_order%'
                    ORDER BY d.created_at DESC LIMIT 1) AS parent_po_number
          FROM delivery_events de
          LEFT JOIN documents oi
                 ON de.capability_id = oi.id
                AND oi.record_type = 'purchase_order'
          LEFT JOIN vendors v ON v.id = oi.vendor_id
          LEFT JOIN legal_requests lr ON de.backlog_issue_key = lr.backlog_issue_key
          LEFT JOIN external_assets ea ON de.linked_asset_id = ea.id
          WHERE de.backlog_issue_key = $1
          ORDER BY de.delivery_no DESC LIMIT 1
        `;
        const result = await query(deliveryQuery, [key]);
        if (result.rows.length > 0) {
          const row = result.rows[0];
          context["issueKey"] = key;
          context["itemNo"] = String(row.capability_id || row.order_item_id || "1");
          context["deliveryNo"] = String(row.delivery_no || "1");
          context["totalDeliveries"] = "1";
          context["itemCount"] = "1";
          context["orderDate"] = row.order_date || "";
          context["documentDate"] = new Date().toISOString().slice(0, 10);
          context["isPartial"] = row.delivery_no > 1 ? "分割" : "完了";
          // Phase 9c: 発注番号 (親 PO の document_number) を上書きしないよう、
          // 上の parent-by-Backlog 経路で既にセットされていれば温存。
          if (!context["parent_po_number"] && row.parent_po_number) {
            context["parent_po_number"] = row.parent_po_number;
          }

          context["counterparty"] = row.vendor_name || "";
          // Phase 9d: 法人/個人を select 「法人」/「個人」 文字列で保存
          const isCorp =
            (row.vendor_entity_type || "").toLowerCase() === "corporate" ||
            row.vendor_entity_type === "法人";
          context["COUNTERPARTY_IS_CORPORATION"] = isCorp ? "法人" : "個人";
          context["counterpartyRep"] = row.vendor_rep_name || "";
          // legacy フィールドも互換のため (旧テンプレ参照対策)
          context["counterpartyRepresentativeSama"] = row.vendor_rep_name
            ? `${row.vendor_rep_name} 様`
            : "";
          context["counterpartyTni"] = row.vendor_tni || row.trade_name || "";

          context["inspectorDept"] = "法務部";
          context["deliveredAt"] = row.delivered_at
            ? new Date(row.delivered_at).toLocaleDateString("ja-JP")
            : "";
          context["inspectionCompletedAt"] = new Date().toLocaleDateString("ja-JP");
          context["paymentDueDate"] = "";

          context["description"] = row.item_desc || "";
          context["spec"] = row.item_spec || "";
          context["isReducedTax"] = false;

          const amount = row.delivered_amount || 0;
          context["deliveredAmountStr"] = new Intl.NumberFormat("ja-JP").format(amount);
          context["taxRate"] = "10";
          context["taxAmountStr"] = new Intl.NumberFormat("ja-JP").format(
            Math.floor(amount * 0.1)
          );
          context["totalAmountStr"] = new Intl.NumberFormat("ja-JP").format(
            Math.floor(amount * 1.1)
          );

          context["inspectedPct"] = "100";
          context["inspectedAmountStr"] = context["totalAmountStr"];
          context["totalOrderAmountStr"] = new Intl.NumberFormat("ja-JP").format(
            row.order_amount || 0
          );
          context["pendingAmountStr"] = "0";

          context["bankName"] = row.bank_name || "";
          context["branchName"] = row.branch_name || "";
          context["accountType"] = row.account_type || "";
          context["accountNo"] = row.account_number || "";
          context["accountHolder"] = row.account_holder || "";
          context["linked_po_number"] = row.linked_po_number || "";
          context["linked_po_link"] = row.linked_po_link || "";
          context["paymentConditionSummary"] = "検収月の翌月末日払い";
        }
      } else if (
        // Phase 22.21.82: license_report テンプレ削除に伴い列挙から除去
        template === "royalty_statement" ||
        template === "individual_license_terms" ||
        template === "license_master" ||
        template === "intl_purchase_order"
      ) {
        // Phase 23: license_contracts → contract_capabilities (contract_category='license') に置換。
        // royalty_payments / manufacturing_events 側の license_contract_id は worker 担当の
        // マイグレーションで capability_id に置換予定だが、過渡期は alias で受ける想定で
        // ここでは contract_capabilities 側のみ切替える。
        const royaltyQuery = `
          SELECT lc.*, rp.total_amount as last_payment_amount, rp.period as last_period, me.product_name, me.msrp,
                 v.vendor_name, v.address as vendor_address, v.email as vendor_email, v.contact_name as vendor_contact,
                 ea.asset_number as linked_terms_number, ea.file_link as linked_terms_link
          FROM documents lc
          LEFT JOIN royalty_payments rp ON lc.id = rp.license_contract_id
          LEFT JOIN manufacturing_events me ON lc.id = me.license_contract_id
          LEFT JOIN vendors v ON (lc.licensor = v.vendor_name)
          LEFT JOIN external_assets ea ON lc.linked_asset_id = ea.id
          WHERE lc.contract_category = 'license'
            AND (lc.backlog_issue_key = $1 OR rp.backlog_issue_key = $1)
          ORDER BY rp.created_at DESC, me.created_at DESC LIMIT 1
        `;
        const result = await query(royaltyQuery, [key]);
        if (result.rows.length > 0) {
          const row = result.rows[0];

          context["Licensor_名称"] = row.licensor || "";
          context["Licensor_氏名会社名"] = row.licensor || "";
          context["Licensee_名称"] = "株式会社アークライト";

          context["CONTRACTOR_NAME"] = row.vendor_name || row.licensor || "";
          context["CONTRACTOR_ADDRESS"] = row.vendor_address || "";
          context["CONTRACTOR_EMAIL"] = row.vendor_email || "";
          context["PROJECT_TITLE"] = row.product_name || "";
          context["OF_NO"] = row.contract_number || key;
          context["OF_DATE"] = new Date().toLocaleDateString("ja-JP");
          context["CURRENCY"] = "USD";

          context["原著作物名"] = row.original_work || "";
          context["対象製品予定名"] = row.product_name || "";

          context["MSRP"] = String(row.msrp || "");
          context["基準価格"] = String(row.msrp || "");

          context["料率"] = String(
            row.royalty_rate ? (row.royalty_rate * 100).toFixed(2) : ""
          );
          context["契約書番号"] = row.contract_number || "";
          context["台帳ID"] = row.ledger_id || "";

          context["MG_AMOUNT"] = String(row.mg_amount || "");
          context["MG/AG"] = String(row.mg_amount || "");

          context["許諾期間注記"] = row.last_period || "";

          context["royaltyRatePct"] = row.royalty_rate
            ? `${(row.royalty_rate * 100).toFixed(1)}%`
            : "";
          context["msrpStr"] = row.msrp
            ? new Intl.NumberFormat("ja-JP").format(row.msrp)
            : "";
          context["linked_terms_number"] = row.linked_terms_number || "";
          context["linked_terms_link"] = row.linked_terms_link || "";

          const formula = `売上高 × ${
            row.royalty_rate ? (row.royalty_rate * 100).toFixed(1) : "0"
          }%`;
          context["金銭条件1_計算式"] = formula;
          context["金銭条件1_計算方式"] = row.royalty_rate > 0 ? "ROYALTY" : "FIXED";
          context["金銭条件1_料率"] = context["料率"];

          context["manufacturingIssueKey"] = key;
          context["licenseIssueKey"] = row.backlog_issue_key || "";
          context["licensor"] = row.licensor || "";
          context["licensee"] = "株式会社アークライト";
          context["originalWork"] = row.original_work || "";
          context["productName"] = row.product_name || "";
          context["edition"] = "通常版";
          context["completionDate"] = row.created_at
            ? new Date(row.created_at).toLocaleDateString("ja-JP")
            : "";

          context["quantity"] = String(row.manufacturing_qty || 0);
          context["sampleQuantity"] = "0";
          context["billableQuantity"] = String(row.manufacturing_qty || 0);

          const msrp = row.msrp || 0;
          const rate = row.royalty_rate || 0;
          const gross = Math.floor(msrp * (row.manufacturing_qty || 0) * rate);

          context["calcType"] = "manufacturing";
          context["grossRoyaltyStr"] = new Intl.NumberFormat("ja-JP").format(gross);

          const mg = row.mg_amount || 0;
          context["mgAmount"] = String(mg);
          context["mgRemaining"] = String(mg - gross > 0 ? mg - gross : 0);

          context["actualRoyalty"] = gross - mg > 0 ? gross - mg : 0;
          context["actualRoyaltyStr"] = new Intl.NumberFormat("ja-JP").format(
            context["actualRoyalty"] as number
          );

          context["taxRate"] = "10";
          context["taxAmount"] = new Intl.NumberFormat("ja-JP").format(
            Math.floor((context["actualRoyalty"] as number) * 0.1)
          );
          context["totalPaymentStr"] = new Intl.NumberFormat("ja-JP").format(
            Math.floor((context["actualRoyalty"] as number) * 1.1)
          );

          context["currency"] = "JPY";
          context["reportingDeadline"] = "";
          context["paymentDueDate"] = "";
          context["paymentConditionSummary"] = "四半期報告後の翌月末日払い";
        }
      }

      // Phase 7d/7e: 個別利用許諾条件書 & 利用許諾料計算書の両方で
      // capability_financial_conditions を構造化 rows として同梱する。
      // - individual_license_terms: FinancialConditionTable の編集ソース
      // - royalty_statement: 計算対象の condition を選ぶドロップダウン用
      // 既存の {{金銭条件1_*}} flat field 群は上の royaltyQuery 分岐で
      // 既に埋まっているので、こちらは追加情報。
      // Phase 23: license_contracts → contract_capabilities (contract_category='license'),
      //   license_financial_conditions → capability_financial_conditions に置換。
      if (
        template === "individual_license_terms" ||
        template === "royalty_statement"
      ) {
        try {
          // Phase 22.19: ledger_ref_id / material_ref_id / work_id も含めて取得
          //   schema 未追加環境 (worker 未デプロイ) では undefined_column で
          //   落ちるので catch + legacy SELECT に fallback。
          let lc: any;
          try {
            lc = await query(
              `SELECT id, ledger_ref_id, material_ref_id, work_id
                 FROM documents
                WHERE backlog_issue_key = $1
                  AND contract_category = 'license'`,
              [key]
            );
          } catch (colErr: any) {
            if (colErr && colErr.code === "42703") {
              lc = await query(
                `SELECT id FROM documents
                  WHERE backlog_issue_key = $1
                    AND contract_category = 'license'`,
                [key]
              );
            } else {
              throw colErr;
            }
          }
          if (lc.rows.length > 0) {
            const row = lc.rows[0];
            const lcId = row.id;
            // Phase 23: フロント互換のため license_contract_id key も維持しつつ
            //   新規 capability_id key も同時にセットする。
            context["license_contract_id"] = lcId;
            context["capability_id"] = lcId;
            // Phase 22.19: Ledger / Material / WorkID を form context に注入
            if (row.ledger_ref_id) {
              context["ledger_ref_id"] = Number(row.ledger_ref_id);
            }
            if (row.material_ref_id) {
              context["material_ref_id"] = Number(row.material_ref_id);
            }
            if (row.work_id) {
              context["work_id"] = row.work_id;
              context["WORK_ID"] = row.work_id;
            }
            // Phase E-2: condition_lines 優先の coverage-gated dual-read
            const conds = {
              rows: await readCapabilityFinancialRowsForDisplay(lcId),
            };
            context["financial_conditions"] = conds.rows.map((r: any) => ({
              id: Number(r.id),
              condition_no: Number(r.condition_no),
              region_language_label: r.region_language_label || "",
              calc_method: r.calc_method || "",
              rate_pct: r.rate_pct !== null ? Number(r.rate_pct) : undefined,
              base_price_label: r.base_price_label || "",
              calc_period: r.calc_period || "",
              calc_period_kind: r.calc_period_kind || undefined,
              calc_period_close_month:
                r.calc_period_close_month != null
                  ? Number(r.calc_period_close_month)
                  : undefined,
              currency: r.currency || "JPY",
              formula_text: r.formula_text || "",
              payment_terms: r.payment_terms || "",
              mg_amount: r.mg_amount !== null ? Number(r.mg_amount) : 0,
            }));

            // Phase 22.20-D: work_sublicensees を読み出して
            //   formData.サブライセンシー一覧 と同じ shape で返却。
            //   master が紐付いている場合は master_name / master_category を
            //   fallback として使う (inline 入力優先)。
            //   テーブル未追加環境では 42P01 を catch して空配列。
            try {
              // Phase 22.21.13: contract_date 追加。worker 未デプロイ環境では
              //   42703 で落ちるので 2 段階 fallback (新版 → 旧版)。
              // Phase 22.21.18: work_id を OR 条件で参照。lcId が違う行 でも
              //   work_id が一致すれば取得 → 「前回内容を引き継ぐ → 新規
              //   license_contracts 行」のようなフローでもサブライセンシーを
              //   復元できるようにする。row.work_id は context にも入っている。
              const workIdForLookup = row.work_id || "";
              let wsRes: any;
              try {
                wsRes = await query(
                  `SELECT ws.id, ws.sublicensee_id, ws.inline_name,
                          ws.category, ws.region, ws.language,
                          ws.payment_terms_label, ws.mg_ag_label, ws.rate_label,
                          ws.remarks, ws.contract_date, ws.sort_order, ws.work_id,
                          s.name AS master_name,
                          s.category AS master_category,
                          s.default_region AS master_region,
                          s.default_language AS master_language
                     FROM work_sublicensees ws
                     LEFT JOIN sublicensees s ON s.id = ws.sublicensee_id
                    WHERE ws.license_contract_id = $1
                       OR (ws.work_id IS NOT NULL AND ws.work_id <> ''
                           AND ws.work_id = $2)
                    ORDER BY ws.sort_order ASC, ws.id ASC`,
                  [lcId, workIdForLookup]
                );
              } catch (innerErr: any) {
                if (innerErr && innerErr.code === "42703") {
                  // work_id カラム未追加 → 第 1 段階 fallback (contract_date あり)
                  try {
                    wsRes = await query(
                      `SELECT ws.id, ws.sublicensee_id, ws.inline_name,
                              ws.category, ws.region, ws.language,
                              ws.payment_terms_label, ws.mg_ag_label, ws.rate_label,
                              ws.remarks, ws.contract_date, ws.sort_order,
                              NULL::text AS work_id,
                              s.name AS master_name,
                              s.category AS master_category,
                              s.default_region AS master_region,
                              s.default_language AS master_language
                         FROM work_sublicensees ws
                         LEFT JOIN sublicensees s ON s.id = ws.sublicensee_id
                        WHERE ws.license_contract_id = $1
                        ORDER BY ws.sort_order ASC, ws.id ASC`,
                      [lcId]
                    );
                  } catch (deepErr: any) {
                    if (deepErr && deepErr.code === "42703") {
                      // contract_date も無い超 legacy
                      wsRes = await query(
                        `SELECT ws.id, ws.sublicensee_id, ws.inline_name,
                                ws.category, ws.region, ws.language,
                                ws.payment_terms_label, ws.mg_ag_label, ws.rate_label,
                                ws.remarks, ws.sort_order,
                                NULL AS contract_date,
                                NULL::text AS work_id,
                                s.name AS master_name,
                                s.category AS master_category,
                                s.default_region AS master_region,
                                s.default_language AS master_language
                           FROM work_sublicensees ws
                           LEFT JOIN sublicensees s ON s.id = ws.sublicensee_id
                          WHERE ws.license_contract_id = $1
                          ORDER BY ws.sort_order ASC, ws.id ASC`,
                        [lcId]
                      );
                    } else {
                      throw deepErr;
                    }
                  }
                } else {
                  throw innerErr;
                }
              }
              context["サブライセンシー一覧"] = wsRes.rows.map((r: any) => ({
                id: Number(r.id),
                sublicensee_id: r.sublicensee_id
                  ? Number(r.sublicensee_id)
                  : undefined,
                区分: r.category || r.master_category || "",
                名称: r.inline_name || r.master_name || "",
                地域: r.region || r.master_region || "",
                言語: r.language || r.master_language || "",
                金銭条件: r.payment_terms_label || "",
                MGAG: r.mg_ag_label || "",
                料率: r.rate_label || "",
                // Phase 22.21.13: 契約締結日 (YYYY-MM-DD 文字列に正規化)
                契約締結日: r.contract_date
                  ? typeof r.contract_date === "string"
                    ? r.contract_date.slice(0, 10)
                    : new Date(r.contract_date).toISOString().slice(0, 10)
                  : "",
                備考: r.remarks || "",
              }));
            } catch (wsErr: any) {
              if (wsErr && (wsErr.code === "42P01" || wsErr.code === "42703")) {
                // テーブル / 列なし → worker 未デプロイ。空で返す。
                console.warn(
                  "[form-context] work_sublicensees テーブル未追加。空 list で返却。"
                );
              } else {
                console.warn("work_sublicensees lookup failed:", wsErr);
              }
            }
          }
        } catch (lcErr) {
          console.warn("capability_financial_conditions lookup failed:", lcErr);
        }
      }

      res.json(context);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/backlog/issues/:key/history", async (req, res) => {
    const { key } = req.params;
    try {
      const history: any[] = [];

      const docs = await query(
        "SELECT id, template_type, created_at, document_number FROM documents WHERE issue_key = $1 ORDER BY created_at ASC",
        [key]
      );
      docs.rows.forEach((d) => {
        history.push({
          id: `doc-${d.id}`,
          type: "document",
          label: `文書作成: ${d.template_type}`,
          date: d.created_at,
          ref: d.document_number,
          details: d,
        });
      });

      // Phase 23: order_items → contract_capabilities (record_type='purchase_order') に置換。
      // Phase 23.6.12: 旧 order_items.item_no / .amount は contract_capabilities
      //   には存在しない。document_number / contract_title / amount_ex_tax で
      //   置き換える。1 issue に複数 PO がぶら下がるケースのために id 順を
      //   line_no 代替として使う。
      const orders = await query(
        `SELECT id, document_number, contract_title, amount_ex_tax,
                created_at
           FROM documents
          WHERE backlog_issue_key = $1
            AND record_type = 'purchase_order'
          ORDER BY created_at ASC`,
        [key]
      );
      orders.rows.forEach((o, idx) => {
        history.push({
          id: `order-${o.id}`,
          type: "order",
          label: `発注登録: ${o.document_number || o.contract_title || `#${idx + 1}`}`,
          date: o.created_at,
          ref: o.document_number || `PO #${o.id}`,
          amount: Number(o.amount_ex_tax) || 0,
          details: o,
        });
      });

      // Phase 23: order_items → contract_capabilities, delivery_events.order_item_id → capability_id に置換。
      // Phase 23.6.12: oi.item_no は存在しないので document_number を表示用に使う。
      const deliveries = await query(
        `
        SELECT de.*, oi.document_number AS po_document_number
        FROM delivery_events de
        LEFT JOIN documents oi
               ON de.capability_id = oi.id
              AND oi.record_type = 'purchase_order'
        WHERE de.backlog_issue_key = $1 OR oi.backlog_issue_key = $2
        ORDER BY de.created_at ASC
      `,
        [key, key]
      );
      deliveries.rows.forEach((dev) => {
        history.push({
          id: `delivery-${dev.id}`,
          type: "delivery",
          label: `検収確認 [${(dev.status || "").toString().toUpperCase()}]`,
          date: dev.created_at,
          ref: `納品 #${dev.delivery_no}${
            dev.po_document_number ? ` (${dev.po_document_number})` : ""
          }`,
          details: dev,
        });
      });

      history.sort(
        (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
      );
      res.json(history);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // -------------------------------------------------------------------
  // /api/management/* — dashboard reads
  // -------------------------------------------------------------------

  app.get("/api/management/alerts", async (_req, res) => {
    try {
      const overdue = await query(
        `SELECT d.*, l.summary as issue_summary, l.counterparty
         FROM delivery_events d
         LEFT JOIN legal_requests l ON d.backlog_issue_key = l.backlog_issue_key
         WHERE d.status = 'pending' AND d.inspection_deadline < CURRENT_TIMESTAMP`
      );
      res.json({
        overdue: overdue.rows,
        totalAlerts: overdue.rowCount,
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/management/deliveries", async (_req, res) => {
    try {
      const result = await query(`
        SELECT d.*, r.counterparty, r.summary
        FROM delivery_events d
        LEFT JOIN legal_requests r ON d.backlog_issue_key = r.backlog_issue_key
        ORDER BY d.inspection_deadline ASC NULLS LAST
      `);
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/management/royalties", async (_req, res) => {
    try {
      const result = await query(`
        SELECT p.*, r.summary as project_name
        FROM royalty_payments p
        LEFT JOIN legal_requests r ON p.backlog_issue_key = r.backlog_issue_key
        ORDER BY p.period DESC, project_name ASC
      `);

      if (result.rows.length === 0) {
        return res.json([
          { id: "m1", period: "2026-01", project_name: "Sample Game A", total_amount: 500000, status: "paid" },
          { id: "m2", period: "2026-02", project_name: "Sample Game A", total_amount: 750000, status: "calculated" },
          { id: "m3", period: "2026-03", project_name: "Sample Game B", total_amount: 1200000, status: "calculated" },
        ]);
      }

      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/management/workflows", async (_req, res) => {
    try {
      const result = await query(`
        SELECT w.*, r.summary, r.counterparty, r.contract_type
        FROM issue_workflows w
        LEFT JOIN legal_requests r ON w.backlog_issue_key = r.backlog_issue_key
        ORDER BY w.updated_at DESC
      `);
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/management/documents", async (_req, res) => {
    try {
      const result = await query("SELECT * FROM documents ORDER BY created_at DESC");
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // Phase A (データ構造刷新): 課題詳細ページ向け — 1 課題に紐づく文書一覧。
  //   form_data は重く UI で不要なため返さない。lifecycle/採番系の列は
  //   worker initDb で追加されるため、未適用環境では 42703 フォールバックする
  //   (/api/management/assets と同じ流儀)。
  app.get("/api/issues/:issueKey/documents", async (req, res) => {
    try {
      const issueKey = String(req.params.issueKey || "").trim();
      if (!issueKey) return res.json([]);
      let result: any;
      try {
        result = await query(
          `SELECT id,
                  document_number,
                  template_type,
                  created_at,
                  created_by,
                  drive_link,
                  COALESCE(lifecycle_status, 'final') AS lifecycle_status,
                  COALESCE(is_primary, TRUE)          AS is_primary,
                  base_document_number,
                  COALESCE(revision, 0)               AS revision,
                  -- Phase F: 文書 → condition_events → condition_line.line_code を解決
                  --   (課題詳細から「条件明細を見る」リンクに使う)。
                  (SELECT cl.line_code
                     FROM condition_events ce
                     JOIN condition_lines cl ON cl.id = ce.condition_line_id
                    WHERE ce.document_id = documents.id
                    ORDER BY ce.id LIMIT 1)             AS line_code
             FROM documents
            WHERE issue_key = $1
            ORDER BY created_at DESC`,
          [issueKey]
        );
      } catch (err: any) {
        // 42703=列未追加(lifecycle_status 等) / 42P01=Phase F テーブル未作成
        //   (condition_events/condition_lines サブクエリ)。どちらの移行ウィンドウでも
        //   documents 単独の legacy 応答にフォールバックする。
        if (err && (err.code === "42703" || err.code === "42P01")) {
          console.warn(
            "[/api/issues/:issueKey/documents] schema migration 未適用 — legacy 形式で返却"
          );
          result = await query(
            `SELECT id, document_number, template_type, created_at, created_by, drive_link
               FROM documents
              WHERE issue_key = $1
              ORDER BY created_at DESC`,
            [issueKey]
          );
        } else {
          throw err;
        }
      }
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // -------------------------------------------------------------------
  // データ構造刷新 Phase F: 条件明細管理 UI 向け API。
  //   導出ビュー(condition_line_status_v / _balance_v / _schedule_v)+ 契約・
  //   取引先 JOIN。新スキーマ未適用環境では undefined_table(42P01)を空配列で返す。
  // -------------------------------------------------------------------
  app.get("/api/condition-lines", async (req, res) => {
    try {
      const where: string[] = [];
      const params: any[] = [];
      const add = (cond: string, val: any) => {
        params.push(val);
        where.push(cond.replace("?", `$${params.length}`));
      };
      if (req.query.status) add("s.status = ?", String(req.query.status));
      if (req.query.direction) add("cl.direction = ?", String(req.query.direction));
      if (req.query.scheme) add("cl.payment_scheme = ?", String(req.query.scheme));
      if (req.query.vendor_id) add("cc.vendor_id = ?", Number(req.query.vendor_id));
      if (req.query.capability_id) add("cl.capability_id = ?", Number(req.query.capability_id));
      if (req.query.q) {
        params.push(`%${String(req.query.q)}%`);
        where.push(
          `(cl.line_code ILIKE $${params.length} OR cl.subject ILIKE $${params.length} OR cl.condition_name ILIKE $${params.length})`
        );
      }
      // 重複対策(読取ガード): 既定は正本(is_primary)かつ final の契約の明細のみ返す。
      //   再発行で残る旧版(非正本/reissued)capability の condition_lines を隠し、
      //   Cockpit の重複表示を防ぐ(横断検索と同じ絞り込み)。include_history=1 で旧版も表示。
      if (String(req.query.include_history || "") !== "1") {
        where.push(`COALESCE(cc.is_primary, TRUE) = TRUE`);
        where.push(`COALESCE(cc.lifecycle_status, 'final') = 'final'`);
      }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      try {
        // 件名は subject 未設定の明細(Master/文書保存経路は condition_name にのみ
        // 書く)へフォールバック。取引先は 契約の vendor → 明細の相手方
        // (counterparty_vendor_id) → 文書の取引先名スナップショット の順で解決。
        const result = await query(
          `SELECT cl.id, cl.line_code,
                  COALESCE(NULLIF(cl.subject, ''), cl.condition_name) AS subject,
                  cl.payment_scheme, cl.direction,
                  cl.rights_attribution, cl.capability_id, cl.amount_ex_tax, cl.currency,
                  cl.delivery_date, cl.term_start, cl.term_end,
                  s.status, s.consumed_amount, s.remaining_amount, s.event_count,
                  b.mg_remaining, b.ag_remaining,
                  cc.contract_title, cc.document_number AS contract_number,
                  COALESCE(v.vendor_name, vcp.vendor_name, cd.vendor_name_snapshot) AS vendor_name,
                  COALESCE(v.vendor_code, vcp.vendor_code) AS vendor_code,
                  -- 対象作品名: cl.work_id(対象作品) 優先、無ければ source_work_id(原作)。
                  COALESCE(w.title, sw.title) AS work_title,
                  COALESCE(w.work_code, sw.work_code) AS work_code,
                  sch.has_overdue,
                  (SELECT d.document_number
                     FROM condition_events ce JOIN documents d ON d.id = ce.document_id
                    WHERE ce.condition_line_id = cl.id AND ce.voided_at IS NULL
                    ORDER BY ce.occurred_at DESC NULLS LAST, ce.event_no DESC
                    LIMIT 1) AS fulfilling_doc_number,
                  (SELECT COUNT(*)::int FROM condition_events ce
                    WHERE ce.condition_line_id = cl.id AND ce.voided_at IS NULL
                      AND ce.document_id IS NOT NULL) AS fulfilling_doc_count
             FROM condition_lines cl
             LEFT JOIN condition_line_status_v  s ON s.id = cl.id
             LEFT JOIN condition_line_balance_v b ON b.condition_line_id = cl.id
             LEFT JOIN documents cc ON cc.id = cl.capability_id
             LEFT JOIN vendors v ON v.id = cc.vendor_id
             LEFT JOIN vendors vcp ON vcp.id = cl.counterparty_vendor_id
             LEFT JOIN documents cd ON cd.id = COALESCE(cl.document_id, cl.capability_id)
             LEFT JOIN works w  ON w.id  = cl.work_id
             LEFT JOIN works sw ON sw.id = cl.source_work_id
             LEFT JOIN (
               SELECT condition_line_id, bool_or(overdue AND NOT issued) AS has_overdue
                 FROM condition_line_schedule_v GROUP BY condition_line_id
             ) sch ON sch.condition_line_id = cl.id
             ${whereSql}
            ORDER BY cl.line_code NULLS LAST, cl.id`,
          params
        );
        res.json(result.rows);
      } catch (err: any) {
        if (err && (err.code === "42P01" || err.code === "42703")) {
          console.warn("[/api/condition-lines] 新スキーマ未適用 — 空配列で返却");
          return res.json([]);
        }
        throw err;
      }
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/condition-lines/:lineCode", async (req, res) => {
    try {
      const lineCode = String(req.params.lineCode || "").trim();
      if (!lineCode) return res.status(400).json({ ok: false, error: "lineCode required" });
      try {
        // 件名/取引先は一覧と同じフォールバック(subject→condition_name、
        // 契約vendor→明細相手方→文書スナップショット)。cl.* の subject より
        // 後に置いた別名が行オブジェクトで優先される。
        const main = await query(
          `SELECT cl.*, s.status, s.consumed_amount, s.remaining_amount,
                  s.event_count, s.last_event_at,
                  b.mg_consumed, b.mg_remaining, b.ag_consumed, b.ag_remaining,
                  cc.contract_title, cc.document_number AS contract_number,
                  cc.structural_role, cc.parent_capability_id,
                  cc.record_type AS contract_record_type,
                  cc.drive_url AS contract_drive_link,
                  pcc.contract_title  AS parent_contract_title,
                  pcc.document_number AS parent_contract_number,
                  pcc.record_type     AS parent_record_type,
                  pcc.drive_url       AS parent_drive_link,
                  COALESCE(NULLIF(cl.subject, ''), cl.condition_name) AS subject,
                  COALESCE(v.vendor_name, vcp.vendor_name, cd.vendor_name_snapshot) AS vendor_name,
                  COALESCE(v.vendor_code, vcp.vendor_code) AS vendor_code,
                  w.work_code, w.title AS work_title
             FROM condition_lines cl
             LEFT JOIN condition_line_status_v  s ON s.id = cl.id
             LEFT JOIN condition_line_balance_v b ON b.condition_line_id = cl.id
             LEFT JOIN documents cc ON cc.id = cl.capability_id
             LEFT JOIN documents pcc ON pcc.id = cc.parent_capability_id
             LEFT JOIN vendors v ON v.id = cc.vendor_id
             LEFT JOIN vendors vcp ON vcp.id = cl.counterparty_vendor_id
             LEFT JOIN documents cd ON cd.id = COALESCE(cl.document_id, cl.capability_id)
             LEFT JOIN works w ON w.id = cl.work_id
            WHERE cl.line_code = $1
            LIMIT 1`,
          [lineCode]
        );
        if (!main.rows.length) {
          return res.status(404).json({ ok: false, error: "condition_line not found" });
        }
        const line = main.rows[0];
        // 有効/取消含む全イベント + 対の文書。
        const events = await query(
          `SELECT e.id, e.event_no, e.event_type, e.occurred_at, e.period,
                  e.amount_ex_tax, e.voided_at, e.void_reason, e.backlog_issue_key,
                  e.installment_id,
                  d.document_number, d.lifecycle_status, d.drive_link, d.issue_key
             FROM condition_events e
             LEFT JOIN documents d ON d.id = e.document_id
            WHERE e.condition_line_id = $1
            ORDER BY e.occurred_at NULLS LAST, e.event_no`,
          [line.id]
        );
        // 当期スケジュール(継続型のみ)。
        const schedule = await query(
          `SELECT expected_period, issued, overdue
             FROM condition_line_schedule_v
            WHERE condition_line_id = $1
            ORDER BY expected_period`,
          [line.id]
        );
        res.json({ ok: true, line, events: events.rows, schedule: schedule.rows });
      } catch (err: any) {
        if (err && (err.code === "42P01" || err.code === "42703")) {
          return res.status(404).json({ ok: false, error: "新スキーマ未適用" });
        }
        throw err;
      }
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/management/assets", async (req, res) => {
    try {
      // Phase 22.12: documents の base_document_number / revision / is_primary を JOIN。
      // Phase 22.21.66: contract_capabilities.contract_status / expiration_date も
      //   同時に JOIN し、Archive UI で 2 軸バッジ (★真 + 契約ステータス) を出せるように。
      //   asset_number = contract_capabilities.document_number で string match。
      // Phase 22.12.1: schema migration 未適用環境でも落ちないよう undefined_column フォールバック。
      let result: any;
      // Phase 23.1: include_history=1 で archived_draft / reissued も含める。
      //   default は documents.lifecycle_status='final' のみ。
      const includeHistory = String(req.query.include_history || "") === "1";
      try {
        result = await query(
          `SELECT ea.*,
                  d.base_document_number,
                  COALESCE(d.revision, 0) AS revision,
                  COALESCE(d.is_primary, TRUE) AS is_primary,
                  COALESCE(d.lifecycle_status, 'final') AS lifecycle_status,
                  d.superseded_by,
                  cc.contract_status,
                  cc.expiration_date  AS cc_expiration_date,
                  cc.effective_date   AS cc_effective_date
             FROM external_assets ea
             LEFT JOIN documents d
               ON d.document_number = ea.asset_number
             LEFT JOIN documents cc
               ON cc.document_number = ea.asset_number
                  OR cc.document_number = COALESCE(d.base_document_number, ea.asset_number)
            WHERE ${
              includeHistory
                ? "TRUE"
                : "COALESCE(d.lifecycle_status, 'final') = 'final'"
            }
            ORDER BY ea.created_at DESC`
        );
      } catch (err: any) {
        if (err && err.code === "42703") {
          console.warn(
            "[/api/management/assets] schema migration 未適用 — legacy 形式で返却"
          );
          result = await query(
            "SELECT * FROM external_assets ORDER BY created_at DESC"
          );
        } else {
          throw err;
        }
      }
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // -------------------------------------------------------------------
  // /api/master/* — read-only master data
  // -------------------------------------------------------------------

  app.get("/api/master/company-profile", async (_req, res) => {
    try {
      const result = await query(
        "SELECT * FROM app_settings WHERE key IN ('COMPANY_NAME', 'COMPANY_ADDRESS', 'COMPANY_REPRESENTATIVE', 'COMPANY_INVOICE_NO')"
      );
      const settings: Record<string, string> = {};
      result.rows.forEach((r) => (settings[r.key] = r.value));

      res.json({
        name: settings.COMPANY_NAME || process.env.COMPANY_NAME || "サンプル株式会社",
        address:
          settings.COMPANY_ADDRESS ||
          process.env.COMPANY_ADDRESS ||
          "東京都千代田区丸の内1-1-1",
        representative:
          settings.COMPANY_REPRESENTATIVE ||
          process.env.COMPANY_REPRESENTATIVE ||
          "代表取締役 山田 太郎",
        invoice_no:
          settings.COMPANY_INVOICE_NO ||
          process.env.COMPANY_INVOICE_NO ||
          "T1234567890123",
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/master/app-settings", async (_req, res) => {
    try {
      const result = await query("SELECT * FROM app_settings");
      const settings: Record<string, any> = {};
      result.rows.forEach((row) => {
        settings[row.key] = row.value;
      });
      res.json(settings);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // 全UIリニューアル A(§14 dead code 撤去): ここにあった認証なし SELECT* の
  //   GET /api/master/vendors, /api/master/vendors/:code, /api/master/staff は
  //   いずれも先行登録の primary(requireIapUser + listVendors/getVendor/staff query,
  //   §12 redact 済み)に shadowed され到達不能な死ルートだった。機密列を無認証で
  //   返す潜在リスクでもあったため物理削除。閲覧は primary(上部)/worker が担う。

  app.get("/api/master/contracts", async (_req, res) => {
    try {
      // Phase 22.21.91: 金銭条件 (capability_financial_conditions) を
      //   JSON 集約で同梱。worker 未デプロイで テーブルが無い環境では
      //   42P01 を握り潰してフォールバック SELECT に切り替える。
      let result: any;
      try {
        result = await query(
          `SELECT cc.id, cc.vendor_id, cc.external_asset_id, cc.record_type, cc.contract_category, cc.contract_type, cc.contract_title, cc.document_number, cc.contract_status, cc.effective_date, cc.expiration_date, cc.auto_renewal, cc.source_system, cc.legalon_url, cc.cloudsign_url, cc.drive_url, cc.document_url, cc.purpose_codes, cc.purchase_order_allowed, cc.license_condition_allowed, cc.publication_contract_allowed, cc.publication_condition_allowed, cc.condition_number, cc.original_work, cc.work_name, cc.product_name, cc.media, cc.territory, cc.language, cc.scope, cc.covered_service_categories, cc.covered_works, cc.covered_products, cc.covered_media, cc.covered_territory, cc.covered_language, cc.sublicense_allowed, cc.overseas_allowed, cc.translation_allowed, cc.ebook_allowed, cc.merchandising_allowed, cc.video_adaptation_allowed, cc.game_adaptation_allowed, cc.risk_flags, cc.legal_review_required, cc.scope_confidence, cc.reason_template, cc.caution_note, cc.created_at, cc.updated_at, cc.base_document_number, cc.revision, cc.is_primary, cc.superseded_by, cc.lifecycle_status, cc.is_active, cc.additional_parties, cc.renewal_notice_months, cc.alert_lead_months, cc.last_renewal_alert_at, cc.alert_slack_channels, cc.alert_slack_mentions, cc.ledger_code, cc.ledger_ref_id, cc.material_ref_id, cc.tax_rate, cc.amount_ex_tax, cc.amount_inc_tax, cc.tax_amount, cc.due_date, cc.issue_date_po, cc.legal_request_id, cc.backlog_issue_key, cc.flow_direction, cc.deliverable_ownership, cc.structural_role, cc.parent_capability_id, cc.template_family, v.vendor_name,
                  v.vendor_code AS vendor_code,
                  v.entity_type AS vendor_entity_type,
                  v.bank_name AS vendor_bank_name,
                  v.branch_name AS vendor_branch_name,
                  v.account_type AS vendor_account_type,
                  v.account_number AS vendor_account_number,
                  v.account_holder_kana AS vendor_account_holder_kana,
                  v.invoice_registration_number AS vendor_invoice_registration_number,
                  v.withholding_enabled AS vendor_withholding_enabled,
                  COALESCE(
                    (
                      SELECT array_agg(rr.ringi_number ORDER BY rr.ringi_number)
                        FROM documents d
                        JOIN ringi_documents rd ON rd.document_id = d.id
                        JOIN ringi_records rr ON rr.id = rd.ringi_id
                       WHERE d.document_number = cc.document_number
                    ),
                    '{}'::text[]
                  ) AS ringi_numbers,
                  -- データ構造刷新: 契約スコープ(複数可)。UI の複数選択チェックボックスが復元に使う。
                  COALESCE(
                    (SELECT array_agg(s.scope ORDER BY s.scope)
                       FROM contract_scopes s WHERE s.capability_id = cc.id),
                    '{}'::text[]
                  ) AS scopes,
                  -- Phase E-2: 純表示(status非依存) json_agg を condition_lines 優先の
                  --   coverage-gated dual-source 化 (sharedReads と対称)。新 json_agg は
                  --   「移行済み件数 = 旧件数 かつ >0」のときだけ行を返し、でなければ NULL→
                  --   COALESCE で旧 json_agg にフォールバック。
                  COALESCE(
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', cl.source_condition_id,
                                 'condition_no', cl.source_seq_no,
                                 'region_language_label', cl.subject,
                                 'region_territory', cl.region_territory,
                                 'region_language', cl.region_language,
                                 'calc_method', cl.calc_method,
                                 'rate_pct', cl.rate_pct,
                                 'base_price_label', cl.base_price_label,
                                 'calc_period', cl.calc_period,
                                 'calc_period_kind', cl.calc_period_kind,
                                 'calc_period_close_month', cl.calc_period_close_month,
                                 'currency', cl.currency,
                                 'formula_text', cl.formula_text,
                                 'payment_terms', cl.payment_terms,
                                 'mg_amount', cl.mg_amount,
                                 'ag_amount', COALESCE(cl.ag_amount, 0)
                               )
                               ORDER BY cl.source_seq_no ASC
                             )
                        FROM condition_lines cl
                       WHERE cl.source_condition_id IN (
                               SELECT id FROM condition_lines WHERE legacy_role = 'cfc' AND capability_id = cc.id)
                         AND (SELECT COUNT(*) FROM condition_lines x
                               WHERE x.source_condition_id IN (
                                 SELECT id FROM condition_lines WHERE legacy_role = 'cfc' AND capability_id = cc.id))
                             = (SELECT COUNT(*) FROM condition_lines y WHERE y.legacy_role = 'cfc' AND y.capability_id = cc.id)
                         AND (SELECT COUNT(*) FROM condition_lines y WHERE y.legacy_role = 'cfc' AND y.capability_id = cc.id) > 0
                    ),
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', cfc.id,
                                 'condition_no', cfc.condition_no,
                                 'region_language_label', cfc.region_language_label,
                                 'region_territory', cfc.region_territory,
                                 'region_language', cfc.region_language,
                                 'calc_method', cfc.calc_method,
                                 'rate_pct', cfc.rate_pct,
                                 'base_price_label', cfc.base_price_label,
                                 'calc_period', cfc.calc_period,
                                 'calc_period_kind', cfc.calc_period_kind,
                                 'calc_period_close_month', cfc.calc_period_close_month,
                                 'currency', cfc.currency,
                                 'formula_text', cfc.formula_text,
                                 'payment_terms', cfc.payment_terms,
                                 'mg_amount', cfc.mg_amount,
                                 'ag_amount', COALESCE(cfc.ag_amount, 0)
                               )
                               ORDER BY cfc.condition_no ASC
                             )
                        FROM (${CFC_VIEW_SQL}) cfc
                       WHERE cfc.capability_id = cc.id
                    ),
                    '[]'::json
                  ) AS financial_conditions,
                  COALESCE(
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', cl.source_line_item_id,
                                 'line_no', COALESCE(cl.source_seq_no, cl.line_no),
                                 'category', cl.category,
                                 'item_name', cl.subject,
                                 'spec', cl.spec,
                                 'calc_method', cl.calc_method,
                                 'payment_method', cl.payment_method,
                                 'payment_terms', cl.payment_terms,
                                 'quantity', cl.quantity,
                                 'unit_price', cl.unit_price,
                                 'amount_ex_tax', cl.amount_ex_tax,
                                 'delivery_date', cl.delivery_date,
                                 'payment_date', cl.payment_date,
                                 'cycle', cl.cycle,
                                 'billing_day', cl.billing_day,
                                 'term_start', cl.term_start,
                                 'term_end', cl.term_end,
                                 'fee_type', cl.fee_type
                               )
                               ORDER BY COALESCE(cl.source_seq_no, cl.line_no) ASC
                             )
                        FROM condition_lines cl
                       WHERE cl.capability_id = cc.id AND cl.source_line_item_id IS NOT NULL
                         AND (SELECT COUNT(*) FROM condition_lines x
                               WHERE x.capability_id = cc.id AND x.source_line_item_id IS NOT NULL)
                             = (SELECT COUNT(*) FROM condition_lines y WHERE y.legacy_role = 'cli' AND y.capability_id = cc.id)
                         AND (SELECT COUNT(*) FROM condition_lines y WHERE y.legacy_role = 'cli' AND y.capability_id = cc.id) > 0
                    ),
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', cli.id,
                                 'line_no', cli.line_no,
                                 'category', cli.category,
                                 'item_name', cli.item_name,
                                 'spec', cli.spec,
                                 'calc_method', cli.calc_method,
                                 'payment_method', cli.payment_method,
                                 'payment_terms', cli.payment_terms,
                                 'quantity', cli.quantity,
                                 'unit_price', cli.unit_price,
                                 'amount_ex_tax', cli.amount_ex_tax,
                                 'delivery_date', cli.delivery_date,
                                 'payment_date', cli.payment_date,
                                 'cycle', cli.cycle,
                                 'billing_day', cli.billing_day,
                                 'term_start', cli.term_start,
                                 'term_end', cli.term_end,
                                 'fee_type', cli.fee_type
                               )
                               ORDER BY cli.line_no ASC
                             )
                        FROM (${CLI_VIEW_SQL}) cli
                       WHERE cli.capability_id = cc.id
                    ),
                    '[]'::json
                  ) AS line_items,
                  COALESCE(
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', ce.id,
                                 'line_no', (ce.line_no-3000),
                                 'expense_name', ce.condition_name,
                                 'spec', ce.spec,
                                 'spent_date', ce.payment_date,
                                 'amount_inc_tax', ce.amount_ex_tax,
                                 'remarks', ce.notes
                               )
                               ORDER BY ce.line_no ASC
                             )
                        FROM condition_lines ce
                       WHERE ce.legacy_role = 'expense' AND ce.capability_id = cc.id
                    ),
                    '[]'::json
                  ) AS expenses,
                  COALESCE(
                    (
                      SELECT json_agg(
                               json_build_object(
                                 'id', cof.id,
                                 'line_no', (cof.line_no-2000),
                                 'fee_name', cof.condition_name,
                                 'amount', cof.amount_ex_tax,
                                 'remarks', cof.notes
                               )
                               ORDER BY cof.line_no ASC
                             )
                        FROM condition_lines cof
                       WHERE cof.legacy_role = 'other_fee' AND cof.capability_id = cc.id
                    ),
                    '[]'::json
                  ) AS other_fees
           FROM documents cc
           LEFT JOIN vendors v ON cc.vendor_id = v.id
           ORDER BY cc.id DESC`
        );
      } catch (err: any) {
        if (err && (err.code === "42P01" || err.code === "42703")) {
          console.warn(
            "[/api/master/contracts] capability_financial_conditions テーブル未追加。" +
              "worker を再デプロイして migration を実行してください。フォールバックで空配列を返します。"
          );
          result = await query(
            `SELECT cc.id, cc.vendor_id, cc.external_asset_id, cc.record_type, cc.contract_category, cc.contract_type, cc.contract_title, cc.document_number, cc.contract_status, cc.effective_date, cc.expiration_date, cc.auto_renewal, cc.source_system, cc.legalon_url, cc.cloudsign_url, cc.drive_url, cc.document_url, cc.purpose_codes, cc.purchase_order_allowed, cc.license_condition_allowed, cc.publication_contract_allowed, cc.publication_condition_allowed, cc.condition_number, cc.original_work, cc.work_name, cc.product_name, cc.media, cc.territory, cc.language, cc.scope, cc.covered_service_categories, cc.covered_works, cc.covered_products, cc.covered_media, cc.covered_territory, cc.covered_language, cc.sublicense_allowed, cc.overseas_allowed, cc.translation_allowed, cc.ebook_allowed, cc.merchandising_allowed, cc.video_adaptation_allowed, cc.game_adaptation_allowed, cc.risk_flags, cc.legal_review_required, cc.scope_confidence, cc.reason_template, cc.caution_note, cc.created_at, cc.updated_at, cc.base_document_number, cc.revision, cc.is_primary, cc.superseded_by, cc.lifecycle_status, cc.is_active, cc.additional_parties, cc.renewal_notice_months, cc.alert_lead_months, cc.last_renewal_alert_at, cc.alert_slack_channels, cc.alert_slack_mentions, cc.ledger_code, cc.ledger_ref_id, cc.material_ref_id, cc.tax_rate, cc.amount_ex_tax, cc.amount_inc_tax, cc.tax_amount, cc.due_date, cc.issue_date_po, cc.legal_request_id, cc.backlog_issue_key, cc.flow_direction, cc.deliverable_ownership, cc.structural_role, cc.parent_capability_id, cc.template_family, v.vendor_name,
                    v.vendor_code AS vendor_code,
                    v.entity_type AS vendor_entity_type,
                    v.bank_name AS vendor_bank_name,
                    v.branch_name AS vendor_branch_name,
                    v.account_type AS vendor_account_type,
                    v.account_number AS vendor_account_number,
                    v.account_holder_kana AS vendor_account_holder_kana,
                    v.invoice_registration_number AS vendor_invoice_registration_number,
                    v.withholding_enabled AS vendor_withholding_enabled,
                    '[]'::json AS financial_conditions,
                    '[]'::json AS line_items,
                    '[]'::json AS expenses,
                    '[]'::json AS other_fees
             FROM documents cc
             LEFT JOIN vendors v ON cc.vendor_id = v.id
             ORDER BY cc.id DESC`
          );
        } else {
          throw err;
        }
      }
      // データ構造刷新: 契約スコープ(複数可)を別クエリで付与。UI の複数選択
      //   チェックボックスの復元に使う。optional な contract_scopes を本体 SELECT に
      //   インライン化すると、未追加環境(42P01)で契約本体まで degraded fallback に
      //   巻き込まれ財務条件等が空になる。そのため独立クエリにし、テーブル不在時は
      //   scopes だけを空配列にして契約データは保持する。
      try {
        const sc = await query(
          `SELECT capability_id, array_agg(scope ORDER BY scope) AS scopes
             FROM contract_scopes GROUP BY capability_id`
        );
        const scopeMap = new Map<number, string[]>(
          sc.rows.map((r: any) => [Number(r.capability_id), r.scopes])
        );
        for (const row of result.rows) row.scopes = scopeMap.get(Number(row.id)) || [];
      } catch (scErr: any) {
        if (scErr && (scErr.code === "42P01" || scErr.code === "42703")) {
          for (const row of result.rows) row.scopes = [];
        } else {
          throw scErr;
        }
      }
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // Phase 22.21.91: 契約マスタ (contract_capabilities) の金銭条件だけを返す
  //   読み取り専用エンドポイント。利用許諾計算書フォームから master を
  //   選んだときに条件 1..3 を引いて financial_conditions[] に流し込む用途。
  //   応答 shape は /api/license-contracts/:id/financial-conditions と
  //   同じになるよう source='capability' を付与。
  app.get(
    "/api/master/contracts/:id/financial-conditions",
    async (req, res) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isFinite(id) || id <= 0) {
          return res.status(400).json({ error: "invalid id" });
        }
        // Phase E-2: condition_lines 優先の coverage-gated dual-read
        const result = {
          rows: await readCapabilityFinancialRowsForDisplay(id),
        };
        // source='capability' をつけることで、フロント側の radio handler が
        // license_financial_condition_id ではなく capability_financial_condition_id
        // を formData にセットできるようにする。
        res.json(
          result.rows.map((r: any) => ({
            ...r,
            id: Number(r.id),
            condition_no: Number(r.condition_no),
            rate_pct: r.rate_pct != null ? Number(r.rate_pct) : null,
            mg_amount: r.mg_amount != null ? Number(r.mg_amount) : 0,
            ag_amount: r.ag_amount != null ? Number(r.ag_amount) : 0,
            calc_period_close_month:
              r.calc_period_close_month != null
                ? Number(r.calc_period_close_month)
                : null,
            source: "capability",
          }))
        );
      } catch (err: any) {
        if (err && (err.code === "42P01" || err.code === "42703")) {
          // テーブル未追加 (worker 未デプロイ) なら空で返す
          return res.json([]);
        }
        console.error(
          "/api/master/contracts/:id/financial-conditions failed:",
          err
        );
        res.status(500).json({ error: String(err) });
      }
    }
  );

  // Phase 22.18: 原作 (ledgers) + 配下の素材 (materials) を 1 つの payload で返す。
  //   worker と同じ shape を出力するため、worker 未デプロイ環境では undefined_table
  //   で落ちる可能性があるが、その場合は空配列で返す (Slack 検索を巻き込まない)。
  app.get("/api/master/ledgers", async (_req, res) => {
    try {
      // Phase 22.20 / 22.21.7: default_rights_holder / default_credit_display /
      //   default_work_supplement / default_approval_target / default_approval_timing
      //   も含める。worker 未デプロイ環境で 42703 ならフォールバックを 2 段階で実行。
      let ledgers: any;
      try {
        // WM-01 Phase A(H-3b): 原作台帳の list を正本 works(licensed_in) 由来へ。
        //   work_code AS ledger_code / id = works.id。旧 ledgers テーブルは参照しない。
        //   原作メタ(title_kana/creator_name/publisher_name/division/alternative_titles)は
        //   0142(H-3a) で works へ backfill 済み。shape は従来の ledgers 応答と同一。
        ledgers = await query(
          `SELECT id, work_code AS ledger_code, title, title_kana, alternative_titles,
                  creator_name, publisher_name, remarks, is_active,
                  default_rights_holder, default_credit_display, default_work_supplement,
                  default_approval_target, default_approval_timing, division,
                  created_at, updated_at
             FROM works
            WHERE kind = 'licensed_in'
            ORDER BY work_code DESC`
        );
      } catch (err: any) {
        if (err && err.code === "42703") {
          // Phase 22.20 列はあるが 22.21.7 列がないケース → 22.20 SELECT に fallback
          try {
            ledgers = await query(
              `SELECT id, work_code AS ledger_code, title, title_kana, alternative_titles,
                      creator_name, publisher_name, remarks, is_active,
                      default_rights_holder, default_credit_display, default_work_supplement,
                      created_at, updated_at
                 FROM works
                WHERE kind = 'licensed_in'
                ORDER BY work_code DESC`
            );
          } catch (err2: any) {
            if (err2 && err2.code === "42703") {
              // legacy 環境 (Phase 22.20 列もない)
              ledgers = await query(
                `SELECT id, work_code AS ledger_code, title, title_kana, alternative_titles,
                        creator_name, publisher_name, remarks, is_active,
                        created_at, updated_at
                   FROM works
                  WHERE kind = 'licensed_in'
                  ORDER BY work_code DESC`
              );
            } else {
              throw err2;
            }
          }
        } else {
          throw err;
        }
      }
      const ids = ledgers.rows.map((l: any) => Number(l.id));
      const matsMap = new Map<number, any[]>();
      if (ids.length > 0) {
        // マテリアル一本化(0089/0090): 子素材は正準表 work_materials から取得。
        //   台帳(ledgers.id) ← works(licensed_in, work_code=ledger_code) ← work_materials。
        // territory/language(許諾地域・言語の枠。0117)と、当該マテリアルの根拠文書番号
        //   (condition_lines.source_material_id 経由の最新 license 器の文書番号)も返す。
        //   これが無いと個別利用許諾フォームで既存マテリアルを選んでも地域/言語/根拠文書が
        //   既定値(「1-1に準ずる」「本条件書(新規)」)に化け、登録内容と食い違う。
        let mats: any;
        try {
          mats = await query(
            `SELECT wm.id, w.id AS ledger_id, wm.material_no, wm.material_code, wm.material_name,
                    wm.material_type, wm.rights_holder_label AS rights_holder, wm.remarks,
                    wm.is_default, TRUE AS is_active, wm.material_role, wm.category_id,
                    wm.territory, wm.language,
                    mc.genre AS category_genre, mc.name AS category_name, mc.sort_order AS category_sort,
                    COALESCE(NULLIF(trim(wm.rights_holder_label), ''), mc.rights_holder_label) AS effective_rights_holder,
                    (SELECT cc2.document_number
                       FROM condition_lines cl2
                       JOIN documents cc2 ON cc2.id = cl2.capability_id
                      WHERE cl2.source_material_id = wm.id
                        AND cl2.transaction_kind = 'license'
                        AND COALESCE(cc2.source_system,'') <> 'master_register'
                      ORDER BY cl2.id DESC LIMIT 1) AS source_doc_number
               FROM work_materials wm
               JOIN works   w ON w.id = wm.work_id AND w.kind = 'licensed_in'
               LEFT JOIN material_categories mc ON mc.id = wm.category_id
              WHERE w.id = ANY($1::int[])
              ORDER BY w.id, COALESCE(mc.sort_order, 99), wm.material_no ASC NULLS LAST`,
            [ids]
          );
        } catch (matErr: any) {
          // territory/language 列が無い旧環境 → 従来 SELECT にフォールバック。
          if (matErr && matErr.code === "42703") {
            mats = await query(
              `SELECT wm.id, w.id AS ledger_id, wm.material_no, wm.material_code, wm.material_name,
                      wm.material_type, wm.rights_holder_label AS rights_holder, wm.remarks,
                      wm.is_default, TRUE AS is_active, wm.material_role, wm.category_id,
                      mc.genre AS category_genre, mc.name AS category_name, mc.sort_order AS category_sort,
                      COALESCE(NULLIF(trim(wm.rights_holder_label), ''), mc.rights_holder_label) AS effective_rights_holder
                 FROM work_materials wm
                 JOIN works   w ON w.id = wm.work_id AND w.kind = 'licensed_in'
                 LEFT JOIN material_categories mc ON mc.id = wm.category_id
                WHERE w.id = ANY($1::int[])
                ORDER BY w.id, COALESCE(mc.sort_order, 99), wm.material_no ASC NULLS LAST`,
              [ids]
            );
          } else {
            throw matErr;
          }
        }
        mats.rows.forEach((m: any) => {
          const lid = Number(m.ledger_id);
          if (!matsMap.has(lid)) matsMap.set(lid, []);
          matsMap.get(lid)!.push({
            ...m,
            id: Number(m.id),
            ledger_id: lid,
            material_no: Number(m.material_no),
            is_default: !!m.is_default,
            is_active: m.is_active !== false,
          });
        });
      }
      const rows = ledgers.rows.map((l: any) => ({
        ...l,
        id: Number(l.id),
        is_active: l.is_active !== false,
        materials: matsMap.get(Number(l.id)) || [],
      }));
      res.json(rows);
    } catch (err: any) {
      if (err && (err.code === "42703" || err.code === "42P01")) {
        console.warn(
          "[/api/master/ledgers] ledgers / materials テーブル未追加。" +
            "worker サービスを再デプロイして migration を実行してください。"
        );
        res.json([]); // フォールバック空
        return;
      }
      console.error("GET /api/master/ledgers failed:", err);
      res.status(500).json({ error: String(err) });
    }
  });

  // Phase 22.20-C: サブライセンシー マスター (read mirror)
  app.get("/api/master/sublicensees", async (_req, res) => {
    try {
      const result = await query(
        `SELECT id, name, name_kana, category, default_region, default_language,
                rights_holder, contact_email, contact_phone, remarks, is_active,
                created_at, updated_at
           FROM sublicensees
          ORDER BY name ASC`
      );
      res.json(
        result.rows.map((r: any) => ({
          ...r,
          id: Number(r.id),
          is_active: r.is_active !== false,
        }))
      );
    } catch (err: any) {
      if (err && (err.code === "42703" || err.code === "42P01")) {
        console.warn(
          "[/api/master/sublicensees] テーブル未追加。worker サービスを再デプロイしてください。"
        );
        res.json([]);
        return;
      }
      console.error("GET /api/master/sublicensees failed:", err);
      res.status(500).json({ error: String(err) });
    }
  });

  app.get("/api/master/rules", async (_req, res) => {
    try {
      const result = await query(
        "SELECT * FROM department_workflow_rules ORDER BY id ASC"
      );
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // -----------------------------------------------------------------
  // Phase 23.0 — 統一検索API (v2)。
  //   GET /api/contracts/search — フォームの親 picker 用 (record_types フィルタ)
  //   GET /api/contracts/:id    — 詳細 (line_items, financial_conditions,
  //                                expenses, other_fees, vendor, 検収集計)
  //
  //   Phase 23.1 で /api/order-items/* および /api/license-contracts/*
  //   の read-only mirror endpoints (list / by-issue / availability /
  //   royalty-history) は物理削除済み。新規実装は /api/contracts/* を使うこと。
  //   form-context など server 内部の SELECT 参照は Phase 23.6.2 で別途整理。
  // -----------------------------------------------------------------
  registerContractsV2(app, { query, requirePortalSecret });
  // 関連当事者取引(RPT)の読取 (/api/rpt/*)。書込は worker /rpt/*。
  registerRelatedPartyReads(app, { query, requirePortalSecret });
  // 新スキーマ(work-centric)read/write API。/api/v3/*。
  //   B3: 書込は IAP + admin ロール必須(D1: Search がマスター/新プラットフォーム所有)。
  registerWorkModelRoutes(app, {
    query,
    requireWrite: [
      requireIapUser({ renderErrorPage }),
      requireAppRole({ resourceLabel: "v3:write", allowedRoles: ["admin"], renderErrorPage }),
    ],
    // B1: read は IAP 認証で固める(全社参照だが要ログイン)。
    requireRead: [requireIapUser({ renderErrorPage })],
  });
  // ID統合(マージ)モジュール。/api/v3/merge/*。重複統合で外部キーを付替え孤立を防ぐ。
  //   書込(付替え/削除)は v3 と同じ admin 必須。preview も安全のため write 認証に揃える。
  registerEntityMergeRoutes(app, {
    query,
    requireWrite: [
      requireIapUser({ renderErrorPage }),
      requireAppRole({ resourceLabel: "merge:write", allowedRoles: ["admin"], renderErrorPage }),
    ],
    requireRead: [requireIapUser({ renderErrorPage })],
  });

  // B1: 作品中心モデルの閲覧ページ(Search 専用フロント)。/api/v3 を同一オリジンで読む。
  // 「作品モデル」= DB 直結(/api/v3/works/search)のポータルネイティブ作品検索。
  //   従来の admin-ui iframe 埋め込みを廃し、契約台帳の下(コンソール)に作品検索を置く。
  //   作品データの整理・編集は admin-ui(マスタ)側の作品モデルで行う。
  //   旧 URL /search/work は互換のため作品検索へリダイレクト。
  const renderWorkSearch = (req: any, res: any) => {
    try {
      res.type("html").send(
        workSearchPage({
          role: (req as any).userRole as Role,
          q: String(req.query.q || "").trim(),
        })
      );
    } catch (error) {
      console.error("/work-model failed:", error);
      res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
    }
  };
  app.get("/work-model", requireIapUser({ renderErrorPage }), attachAppRole(), requireScreen({ key: "work-model", renderErrorPage }), renderWorkSearch);
  app.get("/search/work", requireIapUser({ renderErrorPage }), attachAppRole(), (_req, res) => res.redirect(302, "/work-model"));

  // 条件明細(capability_line_items)の横断一覧・検索ページ。
  app.get("/master/conditions", requireIapUser({ renderErrorPage }), attachAppRole(), requireScreen({ key: "conditions", renderErrorPage }), (req, res) => {
    try {
      res.type("html").send(conditionsPage((req as any).userRole as Role));
    } catch (error) {
      console.error("/master/conditions failed:", error);
      res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
    }
  });

  // 条件明細(閲覧専用)。VIEW 側に公開しつつ、部署コード FIN(+admin)のみ閲覧可。
  //   編集(紐付け)は無効化し、検索・CSV のみ。
  app.get(
    "/view/conditions",
    requireIapUser({ renderErrorPage }),
    requireAdminOrDepartment({ departments: ["FIN"], renderErrorPage }),
    async (req, res) => {
      try {
        const role = (req as any).userRole as Role;
        const deptCode = await resolveDepartmentCode(req);
        res
          .type("html")
          .send(
            conditionsPage(role, {
              active: "conditions-fin",
              deptCode,
              canEdit: false,
            })
          );
      } catch (error) {
        console.error("/view/conditions failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // GET /api/conditions/search — 条件明細の検索 (支払日/納期/種類/取引先/担当/キーワード)
  //   admin または FIN 部署のみ(VIEW 側の閲覧専用ビューと整合)。
  //   設計 §5/§13: 統合検索 namespace /api/search/conditions にも同一実装を登録(DRY)。
  //   listConditions は vendor_name/code のみ返し機密(口座/反社/与信)を含まない。
  const conditionsSearchHandler = async (req: any, res: any) => {
    try {
      const q = req.query as Record<string, string>;
      const result = await listConditions({
        payment_from: q.payment_from,
        payment_to: q.payment_to,
        delivery_from: q.delivery_from,
        delivery_to: q.delivery_to,
        category: q.category,
        vendor: q.vendor,
        owner: q.owner,
        q: q.q,
        include_all: q.include_all === "1" || q.include_all === "true",
        limit: q.limit ? Number(q.limit) : undefined,
        offset: q.offset ? Number(q.offset) : undefined,
      });
      res.json({ ok: true, ...result });
    } catch (error: any) {
      console.error("conditions search failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  };
  app.get("/api/conditions/search", requireIapUser({ renderErrorPage }), requireAdminOrDepartment({ departments: ["FIN"], renderErrorPage }), conditionsSearchHandler);
  app.get("/api/search/conditions", requireIapUser({ renderErrorPage }), requireAdminOrDepartment({ departments: ["FIN"], renderErrorPage }), conditionsSearchHandler);

  // 全UIリニューアル A(ステップ2+3): 条件明細の紐付け更新(PUT /api/conditions/:id/links)は
  //   worker へ移設済み(ステップ1・本番反映済)。SSR ポータルの紐付け編集も閲覧専用化した
  //   ため、search-api の当該 write ルートを物理撤去。GET /api/conditions/search は維持。

  // POST /api/conditions/auto-link — 原作/作品/基本契約/稟議 を自動推定して紐付け。
  //   admin 専用(書込)。body: { ids?:number[], dryRun?:boolean(既定true), overwrite?:boolean }
  //   dryRun=true は提案のみ(書込なし)。既定は空欄のみ補完(手動設定を温存)。
  app.post(
    "/api/conditions/auto-link",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "conditions", renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        const b = req.body || {};
        const ids = Array.isArray(b.ids)
          ? b.ids.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n))
          : undefined;
        const result = await autoLinkConditions({
          ids,
          overwrite: b.overwrite === true,
          dryRun: b.dryRun !== false,
        });
        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("/api/conditions/auto-link failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // POST /api/conditions/auto-status — 状態フラグを実データから自動判定(完全同期)。
  //   admin 専用。body: { ids?:number[], dryRun?:boolean(既定true) }
  //   po_signed=締結済 / inspection_issued=検収満額 / payment_exported=Excel出力済。
  app.post(
    "/api/conditions/auto-status",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "conditions", renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        const b = req.body || {};
        const ids = Array.isArray(b.ids)
          ? b.ids.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n))
          : undefined;
        const result = await autoStatusConditions({ ids, dryRun: b.dryRun !== false });
        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("/api/conditions/auto-status failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // GET /api/conditions/ringi-options — 稟議ピッカー用一覧
  app.get(
    "/api/conditions/ringi-options",
    requireIapUser({ renderErrorPage }),
    async (_req, res) => {
      try {
        res.json(await listRingiOptions());
      } catch (error: any) {
        console.error("/api/conditions/ringi-options failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // GET /api/conditions/export — 条件明細を CSV 出力(全件 or ?ids=1,2,3 の選択)
  //   admin または FIN 部署のみ。
  app.get("/api/conditions/export", requireIapUser({ renderErrorPage }), requireAdminOrDepartment({ departments: ["FIN"], renderErrorPage }), async (req, res) => {
    try {
      const q = req.query as Record<string, string>;
      const ids = q.ids
        ? String(q.ids).split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
        : undefined;
      const csv = await exportConditionsCsv({
        payment_from: q.payment_from,
        payment_to: q.payment_to,
        delivery_from: q.delivery_from,
        delivery_to: q.delivery_to,
        category: q.category,
        vendor: q.vendor,
        owner: q.owner,
        q: q.q,
        ids,
        include_all: q.include_all === "1" || q.include_all === "true",
      });
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="conditions_${stamp}.csv"`
      );
      res.send(csv);
    } catch (error: any) {
      console.error("/api/conditions/export failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  // ── 分配構造マップ(作品中心)──────────────────────────────────
  app.get("/master/receivable-map", requireIapUser({ renderErrorPage }), attachAppRole(), requireScreen({ key: "receivable-map", renderErrorPage }), (req, res) => {
    try {
      res.type("html").send(receivableMapPage((req as any).userRole as Role));
    } catch (error) {
      console.error("/master/receivable-map failed:", error);
      res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
    }
  });
  app.get("/api/receivable-map/works", requireIapUser({ renderErrorPage }), async (_req, res) => {
    try {
      res.json({ ok: true, rows: await listMappableWorks() });
    } catch (error: any) {
      console.error("/api/receivable-map/works failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });
  app.get("/api/receivable-map", requireIapUser({ renderErrorPage }), async (req, res) => {
    try {
      const workId = Number((req.query as any).work);
      if (!Number.isFinite(workId)) return res.status(400).json({ ok: false, error: "work required" });
      res.json({ ok: true, ...(await getWorkDistribution(workId)) });
    } catch (error: any) {
      console.error("/api/receivable-map failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });
  // 派生系譜(多段)マップ
  app.get("/api/receivable-map/lineage", requireIapUser({ renderErrorPage }), async (req, res) => {
    try {
      const workId = Number((req.query as any).work);
      if (!Number.isFinite(workId)) return res.status(400).json({ ok: false, error: "work required" });
      res.json({ ok: true, ...(await getWorkLineage(workId)) });
    } catch (error: any) {
      console.error("/api/receivable-map/lineage failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });
  // タイトル(他社/改題)→作品 解決(利用報告の名寄せ)
  app.get("/api/receivable-map/resolve", requireIapUser({ renderErrorPage }), async (req, res) => {
    try {
      res.json({ ok: true, rows: await resolveWorksByTitle(String((req.query as any).q || "")) });
    } catch (error: any) {
      console.error("/api/receivable-map/resolve failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });
  /**
   * 誰の分を出すか（listPaymentDocuments と同じ決め方）。
   *   一般担当者 … 自分のメールに固定 / 管理者 … "all" | "unset" | 指定メール（未指定は自分）
   */
  function paymentStaffFilter(isAdmin: boolean, requesterEmail: string, staff: string): string {
    const requester = String(requesterEmail || "").trim().toLowerCase();
    if (!isAdmin) {
      if (!requester) throw new Error("ログインユーザーのメールアドレスを特定できません");
      return requester;
    }
    const s = String(staff || "").trim().toLowerCase();
    return s === "all" || s === "unset" ? s : s || requester;
  }

  /** V3 の支払 1 件を、一覧の行（V1 の文書と同じ形）にする。 */
  function v3ToListRow(r: V3PaymentRow) {
    const category = r.category === "利用許諾料計算書" ? "royalty_statement" : "inspection_certificate";
    return {
      source: "v3" as const,
      v3_payment_id: r.paymentId,
      v3_document_id: r.documentId,
      document_number: r.documentNo || r.paymentNo || `支払${r.paymentId}`,
      payment_no: r.paymentNo,
      template_type: category,
      category,
      category_label: r.category,
      entity: r.entity,
      po_number: "",
      vendor_name: r.vendorName,
      title: r.title,
      payment_date: r.paymentDate,
      inspector_email: r.ownerEmail || "",
      inspector_name: r.owner || "(担当者未設定)",
      excel_issued_at: null,
      drive_link: "",
      // PDF は V3 が ZIP に入れる（書類のある支払）。
      has_pdf: Boolean(r.documentId),
      net_transfer: r.netTransfer,
      contents: r.contents,
      flags: r.flags,
    };
  }

  // -------------------------------------------------------------------
  // 支払Excel発行 — 検収書/利用許諾料計算書を支払期日の期間で絞り、
  //   選択文書を ZIP(検収書PDF×N + 種別ごと Excel 1ファイル) でローカル DL。
  //   viewer は自分の担当分のみ / admin は全担当者・担当者未設定も扱える。
  // -------------------------------------------------------------------
  app.get(
    "/payments/excel-export",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "payment-exports", renderErrorPage }),
    (req, res) => {
      try {
        res.type("html").send(
          paymentExportPage(
            (req as any).userRole as Role,
            String((req as any).user?.email || "")
          )
        );
      } catch (error) {
        console.error("/payments/excel-export failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  app.get(
    "/api/payment-exports/list",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const role = await resolveAppRole(req);
        const from = String(req.query.from || "");
        const to = String(req.query.to || "");
        const requesterEmail = String((req as any).user?.email || "");
        const rows = await listPaymentDocuments({
          from,
          to,
          requesterEmail,
          isAdmin: role === "admin",
          staff: String(req.query.staff || ""),
        });
        // V3 で出した検収書・計算書の支払。V3 が落ちていても V1 の一覧は出す。
        let v3Rows: ReturnType<typeof v3ToListRow>[] = [];
        let v3Error: string | null = null;
        if (v3Enabled()) {
          try {
            const staffFilter = paymentStaffFilter(role === "admin", requesterEmail, String(req.query.staff || ""));
            v3Rows = (await listV3Payments(from, to, staffFilter)).map(v3ToListRow);
          } catch (error: any) {
            console.error("GET /api/payment-exports/list (v3) failed:", error);
            v3Error = String(error?.message || error);
          }
        }
        const all = [...rows.map((r) => ({ ...r, source: "v1" })), ...v3Rows].sort(
          (a, b) =>
            String(a.payment_date).localeCompare(String(b.payment_date)) ||
            String(a.document_number).localeCompare(String(b.document_number))
        );
        res.json({ ok: true, rows: all, v3: { enabled: v3Enabled(), error: v3Error } });
      } catch (error: any) {
        console.error("GET /api/payment-exports/list failed:", error);
        const msg = String(error?.message || error);
        res.status(/YYYY-MM-DD|期間|特定できません/.test(msg) ? 400 : 500).json({ ok: false, error: msg });
      }
    }
  );

  // admin の担当者フィルタ / 担当者設定用のスタッフ選択肢。
  app.get(
    "/api/payment-exports/staff-options",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "payment-exports:staff-options",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    async (_req, res) => {
      try {
        res.json({ ok: true, rows: await listPaymentStaffOptions() });
      } catch (error: any) {
        console.error("GET /api/payment-exports/staff-options failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // 担当者未設定の文書へ担当者を設定 (admin のみ)。
  app.post(
    "/api/payment-exports/assign",
    requireIapUser({ renderErrorPage }),
    requireAppRole({
      resourceLabel: "payment-exports:assign",
      allowedRoles: ["admin"],
      renderErrorPage,
    }),
    express.json({ limit: "64kb" }),
    async (req, res) => {
      try {
        const v3DocumentId = Number(req.body?.v3DocumentId || 0);
        if (v3DocumentId > 0) {
          // V3 の書類の社内担当者（経理提出用。PDF には出ない）。
          await assignV3Owner(v3DocumentId, String(req.body?.staff_email || ""), String((req as any).user?.email || ""));
          console.log(
            JSON.stringify({
              evt: "payment_export_assign_v3",
              document_id: v3DocumentId,
              staff_email: String(req.body?.staff_email || ""),
              user: (req as any).user?.email || null,
              ts: new Date().toISOString(),
            })
          );
          return res.json({ ok: true, updated: [String(v3DocumentId)], skipped: [] });
        }
        const documentNumbers: string[] = Array.isArray(req.body?.documentNumbers)
          ? req.body.documentNumbers
          : [];
        const result = await assignInspector(
          documentNumbers,
          String(req.body?.staff_email || "")
        );
        console.log(
          JSON.stringify({
            evt: "payment_export_assign",
            updated: result.updated,
            skipped: result.skipped,
            staff_email: String(req.body?.staff_email || ""),
            user: (req as any).user?.email || null,
            ts: new Date().toISOString(),
          })
        );
        res.json({ ok: true, ...result });
      } catch (error: any) {
        console.error("POST /api/payment-exports/assign failed:", error);
        const msg = String(error?.message || error);
        res.status(/必須|見つかりません/.test(msg) ? 400 : 500).json({ ok: false, error: msg });
      }
    }
  );

  // 選択文書を ZIP(検収書PDF×N + Excel) でダウンロード。
  //   出力のたびに excel_issued_at = NOW() へ更新 (前回発行日として表示)。
  app.post(
    "/api/payment-exports/export",
    requireIapUser({ renderErrorPage }),
    express.json({ limit: "256kb" }),
    async (req, res) => {
      try {
        const role = await resolveAppRole(req);
        const documentNumbers: string[] = Array.isArray(req.body?.documentNumbers)
          ? req.body.documentNumbers
          : [];
        const v3PaymentIds: number[] = Array.isArray(req.body?.v3PaymentIds)
          ? req.body.v3PaymentIds.map(Number).filter((n: number) => n > 0)
          : [];
        if (v3PaymentIds.length) {
          // V3 の支払は V3 が組んだ ZIP をそのまま返す（V3 の経理提出と同じ中身）。
          // V1 の文書と混ぜると Excel の作りが2通りになるので、分けて出してもらう。
          if (documentNumbers.length) {
            return res.status(400).json({
              ok: false,
              error: "V1 の文書と V3 の支払は別々に発行してください（ZIP の作りが違うため）",
            });
          }
          const requesterEmail = String((req as any).user?.email || "");
          const bundle = await fetchV3Bundle(v3PaymentIds, {
            from: String(req.body?.from || ""),
            to: String(req.body?.to || ""),
            // 一般担当者は自分の担当分だけ（V3 側でも同じ絞り込みを通す）。
            staffFilter: paymentStaffFilter(role === "admin", requesterEmail, role === "admin" ? "all" : ""),
          });
          console.log(
            JSON.stringify({
              evt: "payment_export_zip_v3",
              count: bundle.count,
              pdf_failed: bundle.pdfFailures,
              user: requesterEmail || null,
              ts: new Date().toISOString(),
            })
          );
          res.setHeader("Content-Type", "application/zip");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="payment_export.zip"; filename*=UTF-8''${encodeURIComponent(bundle.fileName)}`
          );
          res.setHeader("X-Pdf-Failures", String(bundle.pdfFailures));
          return res.send(bundle.buffer);
        }
        const bundle = await buildExportBundle(documentNumbers, {
          requesterEmail: String((req as any).user?.email || ""),
          isAdmin: role === "admin",
        });

        // ZIP を組み立てる前に発行済みマーク (前回発行日)。ストリーミング中の
        // 中断でもマークは残るが、参照用フラグなので許容する。
        await markExcelIssued(bundle.issuedNumbers);

        console.log(
          JSON.stringify({
            evt: "payment_export_zip",
            count: bundle.issuedNumbers.length,
            pdf_ok: bundle.pdfFiles.length,
            pdf_failed: bundle.pdfFailures.length,
            user: (req as any).user?.email || null,
            ts: new Date().toISOString(),
          })
        );

        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="payment_export.zip"; filename*=UTF-8''${encodeURIComponent(bundle.zipName)}`
        );
        res.setHeader("X-Pdf-Failures", String(bundle.pdfFailures.length));

        const archive = archiver("zip", { zlib: { level: 6 } });
        archive.on("error", (err: any) => {
          console.error("[payment-exports/export] archive error:", err);
          try { res.destroy(err); } catch {}
        });
        archive.pipe(res);
        for (const f of bundle.excelFiles) archive.append(f.buffer, { name: f.name });
        for (const f of bundle.pdfFiles) archive.append(f.buffer, { name: f.name });
        if (bundle.pdfFailures.length > 0) {
          const lines = bundle.pdfFailures
            .map((f) => `${f.document_number}\t${f.reason}`)
            .join("\n");
          archive.append(Buffer.from("文書番号\t理由\n" + lines, "utf8"), {
            name: "PDF未取得一覧.txt",
          });
        }
        await archive.finalize();
      } catch (error: any) {
        console.error("POST /api/payment-exports/export failed:", error);
        if (!res.headersSent) {
          const msg = String(error?.message || error);
          const status = Number(error?.status) || (/必須|見つかりません|生成できません|200 件/.test(msg) ? 400 : 500);
          res.status(status).json({ ok: false, error: msg });
        } else {
          try { res.destroy(); } catch {}
        }
      }
    }
  );

  // -------------------------------------------------------------------
  // 支払対象契約検索 (Phase 28) — 発注書 / 単独契約書 / 利用許諾条件書を
  //   検索し、検収書・計算書の発行状況を確認する read-only ページ。
  //   スコープ: admin=全件 / viewer=依頼者(legal_requests→staff)の
  //   department_code が自分と一致する契約のみ。部署未解決の契約は
  //   admin にしか見えない。手続き(起票)は Slack 側 — ここには置かない。
  // -------------------------------------------------------------------
  const PAYMENT_CONTRACT_TYPES = [
    "purchase_order",
    "master_contract",
    "license_condition",
    "publication_condition",
  ];

  async function listPaymentContracts(opts: {
    q: string;
    type: string;
    pendingOnly: boolean;
    isAdmin: boolean;
    deptCode: string | null;
  }): Promise<any[]> {
    // viewer で部署コード未設定なら何も見せない (スタッフマスタ整備を促す)。
    if (!opts.isAdmin && !opts.deptCode) return [];

    const params: any[] = [];
    const where: string[] = [
      `cc.record_type = ANY('{${PAYMENT_CONTRACT_TYPES.join(",")}}')`,
      `COALESCE(cc.is_primary, TRUE) = TRUE`,
      `COALESCE(cc.lifecycle_status, 'final') = 'final'`,
      `cc.document_number IS NOT NULL AND cc.document_number <> ''`,
    ];
    if (opts.type && PAYMENT_CONTRACT_TYPES.includes(opts.type)) {
      params.push(opts.type);
      where.push(`cc.record_type = $${params.length}`);
    }
    if (opts.q) {
      params.push(`%${opts.q}%`);
      const p = `$${params.length}`;
      where.push(
        `(cc.document_number ILIKE ${p} OR cc.contract_title ILIKE ${p}` +
          ` OR v.vendor_name ILIKE ${p} OR v.vendor_code ILIKE ${p})`
      );
    }
    if (!opts.isAdmin) {
      params.push(opts.deptCode);
      where.push(`st.department_code = $${params.length}`);
    }

    const r = await query(
      `SELECT * FROM (
         SELECT cc.record_type, cc.document_number, cc.contract_title,
                cc.contract_status, cc.effective_date, cc.expiration_date,
                v.vendor_name, v.vendor_code,
                d.issue_key,
                st.staff_name AS requester_name,
                st.department_code AS requester_dept,
                (SELECT COUNT(*)::int FROM condition_lines cl
                  WHERE cl.capability_id = cc.id) AS line_count,
                (SELECT COUNT(*)::int FROM condition_lines cl
                  WHERE cl.capability_id = cc.id
                    AND EXISTS (
                      SELECT 1 FROM condition_events ce
                       WHERE ce.condition_line_id = cl.id
                         AND ce.voided_at IS NULL
                         AND ce.event_type = 'inspection')) AS inspected_count,
                (SELECT COUNT(*)::int FROM documents dx
                  WHERE dx.issue_key = d.issue_key
                    AND dx.template_type = 'inspection_certificate'
                    AND COALESCE(dx.lifecycle_status, 'final') = 'final') AS inspection_doc_count,
                (SELECT COUNT(*)::int FROM documents dx
                  WHERE dx.issue_key = d.issue_key
                    AND dx.template_type IN ('royalty_statement', 'license_calculation_sheet')
                    AND COALESCE(dx.lifecycle_status, 'final') = 'final') AS calc_doc_count,
                cc.updated_at
           FROM documents cc
           LEFT JOIN vendors v ON v.id = cc.vendor_id
           LEFT JOIN LATERAL (
             SELECT dd.issue_key FROM documents dd
              WHERE dd.document_number = cc.document_number
              ORDER BY dd.created_at DESC LIMIT 1
           ) d ON TRUE
           LEFT JOIN legal_requests lr ON lr.backlog_issue_key = d.issue_key
           LEFT JOIN staff st ON st.slack_user_id = lr.slack_user_id
          WHERE ${where.join(" AND ")}
       ) t
       ${opts.pendingOnly ? "WHERE t.line_count > t.inspected_count" : ""}
       ORDER BY t.updated_at DESC NULLS LAST
       LIMIT 300`,
      params
    );
    return r.rows;
  }

  app.get(
    "/payments/contracts",
    requireIapUser({ renderErrorPage }),
    attachAppRole(),
    requireScreen({ key: "payment-contracts", renderErrorPage }),
    async (req, res) => {
      try {
        const deptCode = await resolveDepartmentCode(req);
        res
          .type("html")
          .send(paymentContractsPage((req as any).userRole as Role, deptCode));
      } catch (error) {
        console.error("/payments/contracts failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // ── 法務依頼 資料アップロード ──────────────────────────────────────────────
  //   依頼者 (IAP 認証済みの全メンバー) が Slack /法務依頼 の課題番号を指定して
  //   資料を格納する。Drive への書込は worker /api/attachments/by-issue へ
  //   portal-secret 付きで中継し、IAP のメールをアップロード者として引き渡す。
  // 認可は /search/vendor と同じ「署名URL or IAP」方式。Slack の DM /
  // モーダルからのリンクは IAP を経由しない run.app 直 URL のため、
  // requireIapUser だけだと 401 になる (2026-07-16 事業部報告)。署名リンクは
  // `u=<依頼者メール>` を resourceId に束縛して発行する (slackGateway 参照)
  // ので、署名検証を通った u はアップロード者として信頼できる。
  const attachmentUploadResource = (req: express.Request) => {
    const u = String(req.query.u || "").trim().toLowerCase();
    return u ? `upload:${u}` : "upload";
  };
  const attachmentUploadAuthQs = (req: express.Request): string => {
    const qs: string[] = [];
    for (const k of ["u", "exp", "sig", "token"]) {
      if (req.query[k]) qs.push(`${k}=${encodeURIComponent(String(req.query[k]))}`);
    }
    return qs.join("&");
  };
  app.get(
    "/attachments/upload",
    requireSignedUrlOrIap({ resourceId: attachmentUploadResource, renderErrorPage }),
    attachAppRole(),
    async (req, res) => {
      try {
        const deptCode = await resolveDepartmentCode(req);
        const uploaderEmail =
          String((req as any).user?.email || "") ||
          String(req.query.u || "").trim().toLowerCase();
        res.type("html").send(
          attachmentUploadPage(
            (req as any).userRole as Role,
            deptCode,
            String(req.query.issue || ""),
            uploaderEmail,
            attachmentUploadAuthQs(req)
          )
        );
      } catch (error) {
        console.error("/attachments/upload failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // 課題検索 (選択リスト用)。露出は最小フィールドに絞る — 依頼詳細や
  // 添付一覧はこの EP からは返さない (全メンバーが検索できるため)。
  app.get(
    "/api/attachment-upload/issues",
    requireSignedUrlOrIap({ resourceId: attachmentUploadResource, renderErrorPage }),
    async (req, res) => {
      try {
        const q = String(req.query.q || "").trim();
        if (!q) return res.json({ ok: true, rows: [] });
        const like = `%${q}%`;
        const r = await query(
          `SELECT lr.backlog_issue_key AS issue_key,
                  lr.summary,
                  lr.counterparty,
                  lr.created_at
             FROM legal_requests lr
            WHERE lr.merged_into_issue_key IS NULL
              AND (lr.backlog_issue_key ILIKE $1
                   OR lr.summary ILIKE $1
                   OR lr.counterparty ILIKE $1)
            ORDER BY lr.created_at DESC
            LIMIT 20`,
          [like]
        );
        res.json({ ok: true, rows: r.rows });
      } catch (error: any) {
        console.error("GET /api/attachment-upload/issues failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // multipart はここでは解釈せず、リクエストストリームごと worker へ転送する
  // (search-api に multer を足さない)。アップロード者メールはブラウザ入力
  // でなく IAP 認証結果から取ってヘッダで渡す。
  app.post(
    "/api/attachment-upload",
    requireSignedUrlOrIap({ resourceId: attachmentUploadResource, renderErrorPage }),
    async (req, res) => {
      try {
        // IAP 経由なら IAP のメール、署名リンク経由なら署名に束縛された u。
        const email =
          String((req as any).user?.email || "") ||
          String(req.query.u || "").trim().toLowerCase();
        const base = DOCUMENT_WORKER_URL.replace(/\/+$/, "");
        const headers: Record<string, string> = {
          "content-type": String(
            req.headers["content-type"] || "application/octet-stream"
          ),
          "x-lb-uploader-email": email,
        };
        if (process.env.LB_PORTAL_SECRET) {
          headers["x-lb-portal-secret"] = process.env.LB_PORTAL_SECRET;
        }
        const upstream = await fetch(`${base}/api/attachments/by-issue`, {
          method: "POST",
          headers,
          body: req as any,
          // Node fetch でリクエストボディをストリームで送るのに必須。
          duplex: "half",
        } as any);
        const text = await upstream.text();
        res
          .status(upstream.status)
          .type(upstream.headers.get("content-type") || "application/json")
          .send(text);
      } catch (error: any) {
        console.error("POST /api/attachment-upload failed:", error);
        res.status(502).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  app.get(
    "/api/payment-contracts/list",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const role = await resolveAppRole(req);
        const rows = await listPaymentContracts({
          q: String(req.query.q || "").trim(),
          type: String(req.query.type || "").trim(),
          pendingOnly: String(req.query.pending || "") === "1",
          isAdmin: role === "admin",
          deptCode: await resolveDepartmentCode(req),
        });
        res.json({ ok: true, rows });
      } catch (error: any) {
        console.error("GET /api/payment-contracts/list failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  app.get(
    "/api/payment-contracts/export.csv",
    requireIapUser({ renderErrorPage }),
    async (req, res) => {
      try {
        const role = await resolveAppRole(req);
        const rows = await listPaymentContracts({
          q: String(req.query.q || "").trim(),
          type: String(req.query.type || "").trim(),
          pendingOnly: String(req.query.pending || "") === "1",
          isAdmin: role === "admin",
          deptCode: await resolveDepartmentCode(req),
        });
        const TYPE_JP: Record<string, string> = {
          purchase_order: "発注書",
          master_contract: "単独契約書",
          license_condition: "利用許諾条件書",
          publication_condition: "出版等利用許諾条件書",
        };
        const escCsv = (v: any) => {
          const s = String(v == null ? "" : v);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const header = [
          "種別", "契約番号", "件名", "取引先", "取引先コード",
          "明細数", "検収済明細数", "検収書発行数", "計算書発行数",
          "依頼者", "依頼部署", "課題キー", "契約ステータス",
        ];
        const lines = [header.join(",")];
        for (const r of rows) {
          lines.push(
            [
              TYPE_JP[r.record_type] || r.record_type,
              r.document_number, r.contract_title, r.vendor_name, r.vendor_code,
              r.line_count, r.inspected_count, r.inspection_doc_count, r.calc_doc_count,
              r.requester_name, r.requester_dept, r.issue_key, r.contract_status,
            ].map(escCsv).join(",")
          );
        }
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="payment_contracts.csv"'
        );
        res.send("﻿" + lines.join("\n"));
      } catch (error: any) {
        console.error("GET /api/payment-contracts/export.csv failed:", error);
        res.status(500).json({ ok: false, error: String(error?.message || error) });
      }
    }
  );

  // 作品タイトル別名(名寄せ)CRUD
  app.get("/api/works/:id/aliases", requireIapUser({ renderErrorPage }), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) return res.status(400).json({ ok: false, error: "invalid id" });
      res.json({ ok: true, rows: await listWorkAliases(id) });
    } catch (error: any) {
      console.error("/api/works/:id/aliases GET failed:", error);
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });
  // 全UIリニューアル A(ステップ2+3): 作品別名の write(POST /api/works/:id/aliases,
  //   DELETE /api/work-aliases/:id)は worker へ移設済み(ステップ1・本番反映済)。
  //   SSR ポータルの別名編集 UI も撤去し閲覧専用化したため、search-api の当該 write
  //   ルートを物理撤去。閲覧 GET /api/works/:id/aliases は read として維持。


  // -------------------------------------------------------------------
  // /api/dashboard/*
  // -------------------------------------------------------------------

  app.get("/api/dashboard/stats", async (_req, res) => {
    try {
      const issues = await backlogService.getIssues();
      const docs = await query(
        "SELECT issue_key, template_type, created_at FROM documents"
      );

      const stats = {
        totalIssues: issues.length,
        totalDocuments: docs.rowCount,
        byStatus: {} as Record<string, number>,
        recentActivity: docs.rows.slice(0, 5),
        issueDetails: issues.map((i) => {
          const relatedDocs = docs.rows.filter((d) => d.issue_key === i.issueKey);
          return {
            ...i,
            documentCount: relatedDocs.length,
            lastDocDate:
              relatedDocs.length > 0 ? relatedDocs[0].created_at : null,
          };
        }),
      };

      issues.forEach((i) => {
        const s = i.status?.name || "Unknown";
        stats.byStatus[s] = (stats.byStatus[s] || 0) + 1;
      });

      res.json(stats);
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // ===================================================================
  // 法務ポータル(GAS 移植・DB 化)
  //   viewer 可: /portal /guide /c/:cat /g/:key /exec(browse)
  //   admin   : /admin/guides /api/portal/*(console)
  //   各ガイド本文(/g/:key)は DB の現行版を portalRender で変換して配信。
  //   差し替え(版追加・公開切替)は worker(release/worker)が所有(pass2)。
  // ===================================================================

  // ポータルトップ(カテゴリ一覧 + 入口)
  app.get(
    "/portal",
    requireIapUser({ renderErrorPage }),
    requireScreen({ key: "guide-portal", renderErrorPage }),
    async (req, res) => {
      try {
        const [cats, guides] = await Promise.all([
          listGuideCategories(),
          listPortalGuides(),
        ]);
        const countByCat: Record<string, number> = {};
        for (const g of guides) {
          if (g.isOverview || !g.categoryKey) continue;
          countByCat[g.categoryKey] = (countByCat[g.categoryKey] || 0) + 1;
        }
        const isAdmin = (req as any).userRole === "admin";
        res.type("html").send(renderPortalPage(cats, countByCat, isAdmin));
      } catch (error) {
        console.error("/portal failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // ご利用案内(overview)
  app.get(
    "/guide",
    requireIapUser({ renderErrorPage }),
    requireScreen({ key: "guide-portal", renderErrorPage }),
    async (req, res) => {
      try {
        const html = await renderPortalGuideHtml("guide");
        if (html) return res.type("html").send(html);
        const g = await getPortalGuideByKey("guide");
        if (!g) return res.status(404).type("html").send(guideNotFoundPage());
        const isAdmin = (req as any).userRole === "admin";
        return res.status(404).type("html").send(renderNotReadyPage(g, null, isAdmin));
      } catch (error) {
        console.error("/guide failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // カテゴリページ
  app.get(
    "/c/:cat",
    requireIapUser({ renderErrorPage }),
    requireScreen({ key: "guide-portal", renderErrorPage }),
    async (req, res) => {
      try {
        const cats = await listGuideCategories();
        const cat = cats.find((c) => c.catKey === req.params.cat);
        if (!cat) return res.status(404).type("html").send(guideNotFoundPage());
        const guides = await guidesInGuideCategory(cat.catKey);
        const isAdmin = (req as any).userRole === "admin";
        res.type("html").send(renderCategoryPage(cat, guides, isAdmin));
      } catch (error) {
        console.error("/c/:cat failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // 各ガイド(本文)
  app.get(
    "/g/:key",
    requireIapUser({ renderErrorPage }),
    requireScreen({ key: "guide-portal", renderErrorPage }),
    async (req, res) => {
      try {
        const key = String(req.params.key);
        const html = await renderPortalGuideHtml(key);
        if (html) return res.type("html").send(html);
        const g = await getPortalGuideByKey(key);
        if (!g) return res.status(404).type("html").send(guideNotFoundPage());
        if (g.linkPath) return res.redirect(302, g.linkPath); // リンク型ガイド(検索等)
        const cats = await listGuideCategories();
        const cat = cats.find((c) => c.catKey === g.categoryKey) || null;
        const isAdmin = (req as any).userRole === "admin";
        return res.status(404).type("html").send(renderNotReadyPage(g, cat, isAdmin));
      } catch (error) {
        console.error("/g/:key failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // 旧 GAS 互換: /exec?page=KEY → /g/KEY(page=portal/未指定は /portal)
  app.get("/exec", (req, res) => {
    const key = String(req.query.page || "").trim();
    if (!key || key === "portal") return res.redirect(302, "/portal");
    return res.redirect(302, `/g/${encodeURIComponent(key)}`);
  });

  // 管理: ガイド一覧(read)。差し替えは pass2(worker)で本画面を編集可能化。
  app.get(
    "/admin/guides",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "admin:guides", allowedRoles: ["admin"], renderErrorPage }),
    async (_req, res) => {
      try {
        const [rows, categories] = await Promise.all([
          listPortalGuidesForAdmin(),
          listGuideCategories(),
        ]);
        res.type("html").send(adminGuidesPage({ rows, categories }));
      } catch (error) {
        console.error("/admin/guides failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // 管理読取 API(将来の編集 UI / admin-ui 連携用)
  app.get(
    "/api/portal/categories",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:categories", allowedRoles: ["admin"], renderErrorPage }),
    async (_req, res) => {
      try {
        res.json(await listGuideCategories());
      } catch (error) {
        res.status(500).json({ error: String(error) });
      }
    }
  );
  app.get(
    "/api/portal/guides",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides", allowedRoles: ["admin"], renderErrorPage }),
    async (_req, res) => {
      try {
        res.json(await listPortalGuidesForAdmin());
      } catch (error) {
        res.status(500).json({ error: String(error) });
      }
    }
  );

  // ガイドのメタ更新(admin): カテゴリ付け替え・並び順。
  app.patch(
    "/api/portal/guides/:key",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides:update", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        await updatePortalGuide(String(req.params.key), req.body || {});
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );

  // 管理: カテゴリ管理ページ(admin)
  app.get(
    "/admin/guides/categories",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "admin:guide-categories", allowedRoles: ["admin"], renderErrorPage }),
    async (_req, res) => {
      try {
        const categories = await listPortalCategoriesForAdmin();
        res.type("html").send(adminCategoriesPage({ categories }));
      } catch (error) {
        console.error("/admin/guides/categories failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // カテゴリ 書込 API(admin)。search-api 内で直接 DB 書込(vendor 取込等と同様)。
  app.post(
    "/api/portal/categories",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:categories:create", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        await createPortalCategory(req.body || {});
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );
  app.patch(
    "/api/portal/categories/:catKey",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:categories:update", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        await updatePortalCategory(String(req.params.catKey), req.body || {});
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );
  app.delete(
    "/api/portal/categories/:catKey",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:categories:delete", allowedRoles: ["admin"], renderErrorPage }),
    async (req, res) => {
      try {
        await deletePortalCategory(String(req.params.catKey));
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );

  // ── ガイド本文の差し替え(pass2, admin) ──────────────────────────
  // 新版アップロード(HTML は最大 ~165KB のガイドがあるため json limit を拡大)。
  app.post(
    "/api/portal/guides/:key/versions",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides:version", allowedRoles: ["admin"], renderErrorPage }),
    express.json({ limit: "8mb" }),
    async (req, res) => {
      try {
        const user = (req as any).user as { email?: string | null } | undefined;
        const versionNo = await addPortalGuideVersion(
          String(req.params.key),
          String((req.body && req.body.html) || ""),
          user?.email || "admin",
          (req.body && req.body.comment) || null
        );
        res.json({ ok: true, versionNo });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );
  // 公開トグル
  app.post(
    "/api/portal/guides/:key/status",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides:status", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        await setPortalGuideStatus(String(req.params.key), (req.body && req.body.status) === "published" ? "published" : "draft");
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );
  // 版ロールバック
  app.post(
    "/api/portal/guides/:key/rollback",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides:rollback", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        await rollbackPortalGuideVersion(String(req.params.key), Number(req.body && req.body.versionNo));
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );

  // 現行版の HTML ダウンロード(admin)。原文(GAS 由来・変換前)をそのまま返し、
  //   ブラウザに添付ファイルとして保存させる(<a href download> で取得)。
  app.get(
    "/api/portal/guides/:key/download",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:guides:download", allowedRoles: ["admin"], renderErrorPage }),
    async (req, res) => {
      try {
        const key = String(req.params.key);
        const raw = await getPortalGuideRawHtml(key);
        if (!raw) {
          return res.status(404).json({ ok: false, error: "現行版(本文)がありません" });
        }
        const safeKey = key.replace(/[^A-Za-z0-9_-]/g, "_");
        const filename = `${safeKey}_v${raw.versionNo}.html`;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        res.send(raw.html);
      } catch (error) {
        console.error("/api/portal/guides/:key/download failed:", error);
        res.status(500).json({ ok: false, error: String(error) });
      }
    }
  );

  // 管理: ガイド詳細(差し替え・版管理)ページ。
  //   /admin/guides/categories より後に登録(:key が "categories" を拾わないように)。
  app.get(
    "/admin/guides/:key",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "admin:guide-detail", allowedRoles: ["admin"], renderErrorPage }),
    async (req, res) => {
      try {
        const key = String(req.params.key);
        const guide = await getPortalGuideByKey(key);
        if (!guide) return res.status(404).type("html").send(renderErrorPage("Not Found", `guide '${key}' が見つかりません`, 404));
        const versions = await listPortalGuideVersions(key);
        res.type("html").send(adminGuideDetailPage({ guide, versions }));
      } catch (error) {
        console.error("/admin/guides/:key failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );

  // ── 外部アドレス許可(管理者設定) ───────────────────────────────
  app.get(
    "/admin/access",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "admin:access", allowedRoles: ["admin"], renderErrorPage }),
    async (_req, res) => {
      try {
        const rows = await listAllowedEmails();
        res.type("html").send(adminAccessPage({ rows }));
      } catch (error) {
        console.error("/admin/access failed:", error);
        res.status(500).type("html").send(renderErrorPage("Server Error", String(error), 500));
      }
    }
  );
  app.post(
    "/api/portal/access",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:access:add", allowedRoles: ["admin"], renderErrorPage }),
    express.json(),
    async (req, res) => {
      try {
        const user = (req as any).user as { email?: string | null } | undefined;
        await addAllowedEmail(
          String((req.body && req.body.email) || ""),
          (req.body && req.body.note) || null,
          user?.email || "admin"
        );
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );
  app.delete(
    "/api/portal/access/:email",
    requireIapUser({ renderErrorPage }),
    requireAppRole({ resourceLabel: "api:portal:access:del", allowedRoles: ["admin"], renderErrorPage }),
    async (req, res) => {
      try {
        await removeAllowedEmail(String(req.params.email));
        res.json({ ok: true });
      } catch (error: any) {
        res.status(400).json({ ok: false, error: error?.message || String(error) });
      }
    }
  );

  app.listen(PORT, () => {
    console.log(`[search-api] listening on :${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Fatal error starting search-api:", err);
  process.exit(1);
});
