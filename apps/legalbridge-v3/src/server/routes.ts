import { MatterLedgerService } from "./matters/ledger-service.js";
import { settledEventWarnings } from "./conditions/settled-line.js";
import { licenseFeeKindLabel } from "./conditions/license-draft.js";
import express, { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { dateStr, int, inTransaction, str, type Transactable } from "./core/db.js";
import { DomainError, statusFor } from "./core/errors.js";
import { isDbTimeout, isPoolTimeout, poolState } from "./db/pool.js";
import { recordAudit } from "./core/audit.js";
import { buildZip, safeFileName, type ZipEntry } from "./core/zip.js";
import { buildBackup } from "./ops/backup.js";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { matterLinesText, parseMonthlyReport, reportWarnings } from "./conditions/monthly-report.js";
import { settleHours } from "./conditions/time-settlement.js";
import { requireRole, requireWritable } from "./auth.js";
import { ConditionRepository } from "./conditions/repository.js";
import { ConditionWriteService, pubExclusivityProblem } from "./conditions/write-service.js";
import { ConditionEventService, EVENT_TYPES } from "./conditions/event-service.js";
import { ConditionScheduleService, TRIGGER_KINDS, EVENT_TYPE_BY_TRIGGER,
         generateLines } from "./conditions/schedule-service.js";
import { MatterWriteService } from "./matters/write-service.js";
import { MatterLinkService, CONDITION_KINDS_BY_MATTER } from "./matters/link-service.js";
import { ConditionExportService } from "./conditions/export.js";
import { ClosingService } from "./closing/service.js";
import { ClosingCloseService } from "./closing/close-service.js";
import { LinkService } from "./links/service.js";
import { RELATIONS, type EntityKind } from "./links/relations.js";
import { DOCUMENT_STYLES } from "./matters/flow.js";
import { CONDITION_USAGE_TYPES, type ConditionUsageType } from "./core/condition-usage.js";
import { BUSINESS_LINE_VALUES } from "./matters/title.js";
import { isStatementTemplate } from "./documents/template-context.js";
import { WorkWriteService } from "./works/write-service.js";
import { LegacyCleanupRepository } from "./ops/legacy-cleanup.js";
import { LeftoverService } from "./ops/leftovers-service.js";
import { TidyService } from "./ops/tidy-service.js";
import { HomeStationsService } from "./ops/home-stations.js";
import { DeskService, WORK_CATEGORIES, type DeskRoot, type WorkCategory } from "./desk/desk-service.js";
import { ContractBandService } from "./matters/contract-band.js";
import { ConditionWorkService } from "./conditions/work-assign.js";
import { tally } from "./ops/leftovers.js";
import { PartyWriteService } from "./parties/write-service.js";
import { PartyMergeService } from "./parties/merge-service.js";
import { DocumentPartyService, SuccessionService, DOCUMENT_PARTY_ROLES } from "./parties/multi-party.js";
import { MatterRepository } from "./matters/repository.js";
import { MatterMergeService } from "./matters/merge-service.js";
import { MatterGridService } from "./matters/grid-service.js";
import { DriftService } from "./matters/drift-service.js";
import { ConditionBundleService } from "./conditions/bundle-service.js";
import { MatterGraphService } from "./matters/graph-service.js";
import { WorkCreditService } from "./works/credits.js";
import { WorkMatrixService } from "./works/matrix.js";
import { settlementGroups, settlesEvents } from "./documents/settlement-docs.js";
import { settlementEventRows } from "./documents/settlement-conditions.js";
import { draftInputFromOrder, OrderSettlementService } from "./documents/from-order.js";
import { WorkRepository } from "./works/repository.js";
import { checkAgainstEnvelope } from "./works/envelope.js";
import { DocumentRepository } from "./documents/repository.js";
import { PubCollectedLists } from "./documents/pub-collected-store.js";
import { DocumentIssueService } from "./documents/issue-service.js";
import { DocumentSendService } from "./documents/send-service.js";
import { MailDraftService } from "./documents/mail-draft.js";
import { DocumentBatchService, templateCsv } from "./documents/batch-service.js";
import { SettledBatchService } from "./documents/settled-batch-service.js";
import { templateCsv as settledTemplateCsv } from "./documents/settled-batch.js";
import { SettledExportService } from "./documents/settled-export.js";
import { diffSettled } from "./documents/settled-diff.js";
import { rawRows } from "./documents/settled-batch.js";
import { MatterTeardownService } from "./documents/teardown-service.js";
import { AGREEMENT_DOMAINS, AgreementService, termInputForCondition } from "./agreements/service.js";
import { PartyAgreementMapService } from "./agreements/party-map.js";
import { listPartyTerms, termsDraftFor } from "./agreements/party-terms.js";
import { EMPTY_SHARE_IMPACT, shareImpact, workRateConditionIds } from "./royalty/share-impact.js";
import { MasterMergeService } from "./agreements/master-merge.js";
import { AGREEMENT_CSV_HEADERS, agreementCsvValues } from "./agreements/csv.js";
import { STATEMENT_MODELS } from "./royalty/statement-model.js";
import { termHistory } from "./agreements/term-history.js";
import { ConditionDuplicateService } from "./conditions/duplicates.js";
import { ChromiumPdfRenderer, MemoryPdfRenderer, type PdfRenderer } from "./documents/pdf-renderer.js";
import { DocumentStorageService } from "./documents/storage-service.js";
import { GoogleDriveStorage, MemoryDriveStorage, type DriveStorage } from "./documents/drive-storage.js";
import { LocalFileStorage } from "./documents/local-file-storage.js";
import { IMPORT_KINDS } from "./documents/import-kinds.js";
import { normalizeArrearsOptions, normalizeRoles, ROLE_DEFS, SETTLEMENT_MODE_DEFS } from "./documents/roles.js";
import { hasRoleTable, replaceRoles, rolesOf } from "./documents/role-store.js";
import { DocumentRoleApplyService } from "./documents/role-apply.js";
import { PdfStore } from "./documents/pdf-store.js";
import { listTemplateCatalog, sampleHtml } from "./documents/template-catalog.js";
import { DocumentImportService } from "./documents/import-service.js";
import { GoogleMatterDriveFolderService, LocalMatterDriveFolderService } from "./documents/drive-folder.js";
import { MatterFolderStorageService } from "./matters/drive-folder-service.js";
import { MatterCommunicationService, driveIdFromUrl, recordCommunication } from "./matters/communication-service.js";
import { config } from "./config.js";
import { verifySlackSignature } from "./integrations/signature.js";
import { RoyaltyStatementService } from "./royalty/statement-service.js";
import { RoyaltyLedgerService, WORK_LINEAGE_UP_SQL } from "./royalty/ledger-service.js";
import { RoundOverviewService } from "./royalty/round-overview.js";
import { RoyaltyReceiptService } from "./royalty/receipts.js";
import { ReceiptSettleService } from "./royalty/receipt-settle.js";
import { RoyaltyMapService } from "./royalty/map-service.js";
import { WorkRightsFlowService } from "./works/rights-flow.js";
import { WorkBoardService } from "./works/board.js";
import { WorkTimelineService } from "./works/timeline.js";
import { WorkRightsMatrixService } from "./works/rights-matrix.js";
import { RightsOverviewService } from "./works/rights-matrix-overview.js";
import { fileSafe, RightsMatrixReportService } from "./works/rights-matrix-report.js";
import { WorkStructureCheckService } from "./works/structure-check.js";
import { EDITION_RELATIONS, WorkEditionService, type EditionRelation } from "./works/editions.js";
import { PubLedgerService } from "./royalty/pub-ledger.js";
import { ReleaseReportService } from "./royalty/release-reports.js";
import { PubLumpService } from "./conditions/pub-lump-service.js";
import { hasLump, lumpProblem, readPubFeeMode } from "./documents/pub-lump.js";
import { ConditionCheckService } from "./conditions/check-service.js";
import { PAYMENT_STAGES, USAGE_TYPES } from "./royalty/usage-type.js";
import { bundleLinesFor, bundleTotals } from "./royalty/bundle.js";
import { loadDistribution, loadShares } from "./royalty/shares.js";
import { AnnualCloseService } from "./royalty/annual-closes.js";
import { StatementPeriodReissueService } from "./royalty/statement-reissue.js";
import { IndividualPayDayService } from "./conditions/individual-pay-day.js";
import { TermDefaultService } from "./conditions/term-default.js";
import { NoticeFillService } from "./documents/notice-fill.js";
import { StatementMergeService } from "./royalty/statement-merge.js";
import { MissingContractsService } from "./documents/missing-contracts.js";
import { UnsentBundlesService } from "./documents/unsent-bundles.js";
import { PER_MAIL as UNSENT_PER_MAIL, UnsentSendPlanner, type UnsentMailPurpose } from "./documents/unsent-send.js";
import { inContractRef, withInContract } from "./royalty/in-contract.js";
import { citeContractRef, loadCounterpartyNos, refNoModeOf } from "./documents/cite-no.js";
import { PUB_STATEMENT_KEY, StatementIssuer } from "./royalty/statement-issue.js";
import { applyLineLabels, stageNotesOf } from "./documents/royalty-patch.js";
import { conditionContracts, contractCandidates } from "./conditions/contracts.js";
import { undeliverableEmails } from "./integrations/mail-domain.js";
import { issueDocumentSet } from "./documents/document-set.js";
import { PaymentService } from "./payments/service.js";
import { PaymentAllocationService } from "./payments/allocation-service.js";
import { PartyRepository } from "./parties/repository.js";
import { OpsRepository } from "./ops/repository.js";
import { SEARCH_TARGETS, SearchRepository, normalizeQuery, type SearchTarget } from "./search/repository.js";
import { ExportRepository, DATASETS, type Dataset } from "./exports/repository.js";
import { filename, toCsv, withBom } from "./exports/csv.js";
import { AccountingExportLedger, AccountingExportRepository } from "./exports/accounting-repository.js";
import {
  ACCOUNTING_COLUMNS, BREAKDOWN_COLUMNS, totalRow, sheetRows,
  V1_ACCOUNTING_HEADERS, v1AccountingCells, v1FileStem, v1SheetName, mergeByPayee
} from "./exports/accounting.js";
import { buildXlsx } from "./exports/xlsx.js";
import { buildAccountingBundle, combinedAccountingSheets } from "./exports/accounting-bundle.js";
import { draftSublicenseNotice } from "./documents/sublicense-notice.js";
import { FEE_AMENDMENT_KEY, applyFeeAmendment, assertFeeAmendmentApplicable, draftFeeAmendment, previewFeeAmendment, updateFeeAmendmentDraft } from "./documents/fee-amendment.js";
import { XLS_MIME, toXls, withXlsBom, xlsFilename } from "./exports/xls.js";
import { PaymentReportRepository } from "./exports/payment-report.js";
import { PaymentReportDocService } from "./paydocs/payment-report-service.js";
import { tokyoDate } from "./documents/delivery.js";
import { ImportService, IMPORT_SPECS, type ImportKind } from "./imports/service.js";
import { EbookSalesImportService, readRows as readEbookSalesRows } from "./imports/ebook-sales.js";
import { MonitoringRepository } from "./monitoring/repository.js";
import { ReceivableRepository } from "./monitoring/receivables.js";
import { ContractCheckRepository } from "./monitoring/contract-check.js";
import { AUDIT_CSV, AuditReportRepository, isAuditCsvSection, parsePeriod } from "./monitoring/audit-report.js";
import { DailyJob } from "./jobs/daily.js";
import { buildCompletionView, IntakeFieldError, parseSubmission } from "./integrations/slack-intake.js";
import { SlackCommandHandler } from "./integrations/slack-commands.js";
import { LegalSearchService } from "./search/legal-search.js";
import {
  buildAdapters, buildBacklogReader, buildDispatch, buildMailSource, buildSlackViews, currentAllowlist, googleLogin, impersonateSourceOption } from "./integrations/factory.js";
import { IntakeRepository, type IntakeTab } from "./intake/repository.js";
import { intakeViewHtml } from "./intake/view-page.js";
import { WorkbenchPlanService } from "./workbench/plan-service.js";
import { DealsService } from "./deals/service.js";
import { MANUAL_EVENT_TYPES, OrdersService } from "./orders/service.js";
import { ChromiumPageFit, NoPageFit } from "./documents/page-fit.js";
import { pageFitMessage } from "./documents/page-fit-core.js";
import { bizLink } from "./orders/biz-page.js";
import { OrderAlertJob } from "./jobs/order-alert.js";
import { NotificationService } from "./notifications/service.js";
import { GoogleSheetsReader, parseSaleLedgerSettings, SALE_LEDGER_KEY, SaleLedgerSync } from "./integrations/sale-ledger.js";
import { ORDER_ALERT_KEY, parseOrderAlertSettings, withLegalCcList } from "./ops/order-alert-settings.js";
import { LINE_FIELDS, ORDER_FIELDS } from "./orders/ledger.js";
import { PayDocsService } from "./paydocs/service.js";
import { periodicLines, periodicLinesByCount } from "./conditions/write-service.js";
import { payDateFromTerms } from "./conditions/payment-terms.js";
import { SETTLEMENT_CYCLE_MONTHS } from "./conditions/settlement-mode.js";
import { IntakeRequestService } from "./intake/request-service.js";
import { DailyTaskRepository, type DailyTab } from "./tasks/repository.js";
import { TaskWriteService } from "./tasks/write-service.js";
import { BacklogPullJob } from "./intake/backlog-pull.js";
import { FlowNoticeJob } from "./matters/flow-notice.js";
import { RequestProgressNoticeJob } from "./intake/progress-notice.js";
import { MailIntakeJob } from "./jobs/mail-intake.js";
import { BacklogService } from "./integrations/backlog-service.js";
import type { IntegrationChannel } from "./integrations/gate.js";
import { parseCompanyProfile } from "./ops/company-profile-schema.js";
import { DELIVERY_ALERT_KEY, parseDeliveryAlertSettings } from "./ops/delivery-alert-settings.js";
import { MAIL_TEMPLATES_KEY, parseMailTemplates, readMailTemplates, mailPurposeOptions, type MailPurpose } from "./ops/mail-templates.js";
import { DISPATCH_ALLOWLIST_KEY, parseDispatchAllowlist } from "./ops/dispatch-allowlist.js";
import { DeliveryAlertJob, tokyoToday } from "./jobs/delivery-alert.js";
import { RingiService, type RingiTarget } from "./ringi/service.js";
import { RptService } from "./rpt/service.js";
import { RequesterUploadService } from "./intake/upload-service.js";
import { SnippetService } from "./snippets/service.js";
import { PeriodicService } from "./periodic/service.js";
import { setRevenueInitialOffset } from "./conditions/series-options.js";
import { StoreEventService } from "./store-events/service.js";

const asyncRoute =
  (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { handler(req, res).catch(next); };

/**
 * 1 枚の文書に載せる実績の上限。出版の電子の計算書は 書店 × 月 × 作品 の行で実績が立ち、作品 18 点・1 年で
 * 500 を超える（ARC-ROY-2026-1042 は 541）。200 で切っていたので、まとめて締めるで出した計算書の訂正版が作れなかった。
 */
const MAX_DOC_EVENTS = 5000;

export function createRoutes(database: Transactable) {
  const router = Router();

  /**
   * 経路に入っている番号は、数でなければその場で 400 にする。
   *
   * これまでは Number(req.params.id) が NaN のまま SQL まで届き、
   * 500「サーバ内部でエラーが発生しました」になっていた。打ち間違いや、
   * 貼り損ねたコマンド（.../conditions/…/void）が「サーバの不具合」に
   * 見えてしまい、どこが悪いのか読めない。
   *
   * ここに挙げない経路の名前（kind・relation・templateKey・key・name・
   * source・dataset・fileId・targetId）は数とは限らないので触らない。
   */
  for (const name of ["id", "eventId", "conditionId", "matterId", "documentId",
                      "scheduleId", "partId", "contactId", "creditId"]) {
    router.param(name, (_request, _response, next, value) => {
      if (/^\d+$/.test(String(value))) return next();
      next(new DomainError("VALIDATION",
        `${name} は番号で指定してください（受け取った値：${String(value).slice(0, 40)}）`));
    });
  }

  const conditions = new ConditionRepository(database);
  const conditionWrites = new ConditionWriteService(database);
  const conditionExport = new ConditionExportService(database);
  const conditionEvents = new ConditionEventService(database);
  const conditionSchedules = new ConditionScheduleService(database);
  const closing = new ClosingService(database);
  const closingClose = new ClosingCloseService(database);
  const matters = new MatterRepository(database);
  const works = new WorkRepository(database);
  const documents = new DocumentRepository(database);
  const { issues, pdf, pdfs } = pdfServicesFor(database);

  const drive = buildDrive();
  const storage = new DocumentStorageService(database, drive, pdf, pdfs);
  const documentImports = new DocumentImportService(database, drive);
  const royalty = new RoyaltyStatementService(database);
  /**
   * 計算書の明細の行。対象契約・契約番号はイン側（作者との）基本契約・個別契約にする
   * （royalty/in-contract.ts）。アウト側の契約は作者の知らない契約なので出さない。
   */
  const statementLines = async (
    previews: Array<Parameters<typeof bundleLinesFor>[0]>,
    /** 文書フォームで選んだ基本契約と個別契約番号（manual_inputs._termsNo）。 */
    chosen: { agreementId?: number | null; manualInputs?: Record<string, unknown> } = {}
  ) => {
    const termsNo = String(chosen.manualInputs?._termsNo ?? "").trim() || null;
    // 番号の出し方（当社／相手方／両方。A-072）。
    const mode = refNoModeOf(chosen.manualInputs?._refNoMode);
    const nos = mode === "ours" ? new Map<string, string>() : await loadCounterpartyNos(database,
      { agreementIds: [chosen.agreementId], conditionIds: previews.map((p) => p.condition.id), numbers: [termsNo] });
    const out: ReturnType<typeof bundleLinesFor> = [];
    for (const p of previews) {
      const ref = citeContractRef(mode, nos, await inContractRef(database, p.condition.id,
        { masterAgreementId: chosen.agreementId ?? null, termsNo, payeePartyId: p.payee?.partyId ?? null }));
      out.push(...withInContract(bundleLinesFor(p), ref));
    }
    return out;
  };
  // 計算書を 1 枚出す共通の手順。文書作成フォームと支払文書処理の「まとめて締める」が使う。
  const statementIssuer = new StatementIssuer(database, { royalty, issues });
  closingClose.useStatements(statementIssuer);
  const royaltyLedger = new RoyaltyLedgerService(database);
  const payments = new PaymentService(database);
  const allocations = new PaymentAllocationService(database);
  const parties = new PartyRepository(database);
  const matterWrites = new MatterWriteService(database);
  const matterLinks = new MatterLinkService(database);
  const links = new LinkService(database);
  const workWrites = new WorkWriteService(database);
  const workCredits = new WorkCreditService(database);
  const partyWrites = new PartyWriteService(database);
  const partyMerge = new PartyMergeService(database);
  // 複数当事者（文書の関係当事者・契約の地位承継）。parties/multi-party.ts
  const documentParties = new DocumentPartyService(database);
  const successions = new SuccessionService(database);
  const matterMerge = new MatterMergeService(database);
  const matterGraph = new MatterGraphService(database);
  const receivables = new ReceivableRepository(database);
  const contractCheck = new ContractCheckRepository(database);
  const agreements = new AgreementService(database);
  // 巻き直しで、適用日が先のとき：条件明細は「適用日からの改訂」として予約する（条件の書き込みの道を借りる）。
  const repaperDeps = {
    scheduleRevision: (...args: Parameters<typeof conditionWrites.scheduleRevisionIn>) => conditionWrites.scheduleRevisionIn(...args)
  };
  const agreementMap = new PartyAgreementMapService(database);
  const search = new SearchRepository(database);
  const exports = new ExportRepository(database);
  const paymentReport = new PaymentReportRepository(database);
  const paymentReportDoc = new PaymentReportDocService(database);
  const accounting = new AccountingExportRepository(database);
  const accountingLedger = new AccountingExportLedger(database);
  const imports = new ImportService(database);
  const ebookSales = new EbookSalesImportService(database, conditionEvents);
  const ops = new OpsRepository(database);
  const snippets = new SnippetService(database);
  const ringi = new RingiService(database);
  const rpt = new RptService(database);
  const monitoring = new MonitoringRepository(database);
  const auditReport = new AuditReportRepository(database);

  // 外部連携は factory で組む。/internal 側と同じものを使う。
  const adapters = buildAdapters();
  const dispatch = buildDispatch(database, adapters);
  const communications = new MatterCommunicationService(database, dispatch);
  const sends = new DocumentSendService(database);
  const batches = new DocumentBatchService(database, issues, communications, pdf, pdfs);
  // 検収まで終わっている過去の取引をまとめて入れる（遡及）。名寄せは
  // 発注書の一括作成と同じものを使うので、その束を渡す。
  const settledBatches = new SettledBatchService(
    database, issues, conditionEvents, payments, batches);
  const mailSource = buildMailSource();
  const dailyJob = new DailyJob(database, dispatch);
  const deliveryAlertJob = deliveryAlerts(database, dispatch);
  const mailJob = new MailIntakeJob(database, mailSource);
  const backlog = new BacklogService(database, dispatch, {
    host: config.backlogHost, issueTypeId: config.backlogIssueTypeId
  });
  // 依頼の受付箱（docs/v3-request-inbox.md）。
  const intakeRepo = new IntakeRepository(database);
  const uploads = buildUploads(database, drive);
  const intakeRequests = new IntakeRequestService(database, dispatch, {
    backlogIssueTypeId: config.backlogIssueTypeId,
    uploadLink: (requestId) => uploads.link("r", requestId).url
  });
  // 作業テーブル（デイリータスク・案件の中の作業。A-064）。
  const dailyTasks = new DailyTaskRepository(database, intakeRepo);
  // 作業テーブル（文書を作る・登録する・繋ぐ 1 枚の画面）の材料。
  const workbench = new WorkbenchPlanService(database, { matters, conditions, documents, agreements, intake: intakeRepo });
  router.get("/workbench/plan", asyncRoute(async (req, res) => {
    const q = z.object({
      taskId: z.coerce.number().int().positive().optional(),
      requestId: z.coerce.number().int().positive().optional(),
      matterId: z.coerce.number().int().positive().optional(),
      partyId: z.coerce.number().int().positive().optional(),
      workIds: z.string().optional(),
      // 取引管理の回から（決済文書を作る）。
      conditionId: z.coerce.number().int().positive().optional(),
      scheduleId: z.coerce.number().int().positive().optional(),
      eventId: z.coerce.number().int().positive().optional(),
      conditionIds: z.string().optional(),
      pattern: z.enum(["game_in", "game_out", "pub_in", "pub_out", "service", "other"]).optional(),
      // 文書の画面から（訂正版・下敷き）。
      documentId: z.coerce.number().int().positive().optional(),
      documentMode: z.enum(["revise", "derive"]).optional()
    }).parse(req.query);
    res.json(await workbench.plan({
      taskId: q.taskId ?? null, requestId: q.requestId ?? null, matterId: q.matterId ?? null, partyId: q.partyId ?? null,
      conditionId: q.conditionId ?? null, scheduleId: q.scheduleId ?? null, eventId: q.eventId ?? null,
      conditionIds: String(q.conditionIds ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0),
      workIds: String(q.workIds ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0),
      pattern: q.pattern ?? null,
      documentId: q.documentId ?? null, documentMode: q.documentMode ?? null
    }));
  }));
  // 支払文書（A-074）：回ごとの 起点 → 文書 → 送付 → 受領 → 支払 を 1 本の表で。
  const paydocs = new PayDocsService(database);
  const idList = z.array(z.coerce.number().int().positive()).min(1).max(500);
  router.get("/paydocs", asyncRoute(async (req, res) => {
    const q = z.object({
      view: z.enum(["todo", "all", "past"]).default("todo"),
      tile: z.enum(["wait", "make", "draft", "unsent", "await", "overdue", "nopay"]).optional(),
      trigger: z.enum(["active", "passive"]).optional(),
      templateKey: z.string().trim().max(60).optional(),
      month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      partyId: z.coerce.number().int().positive().optional(),
      matterId: z.coerce.number().int().positive().optional(),
      workId: z.coerce.number().int().positive().optional(),
      conditionId: z.coerce.number().int().positive().optional(),
      q: z.string().trim().max(100).optional()
    }).parse(req.query);
    res.json(await paydocs.list({ ...q, tile: q.tile ?? null, trigger: q.trigger ?? null }));
  }));
  router.get("/paydocs/by-work", asyncRoute(async (req, res) => {
    const { ids } = z.object({ ids: z.string().max(2000) }).parse(req.query);
    const workIds = ids.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 300);
    const counts = await paydocs.countsByWork(workIds);
    res.json({ works: [...counts.entries()].map(([id, c]) => ({ id, ...c })) });
  }));
  router.post("/paydocs/sent", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentIds: idList, via: z.string(), on: z.string().optional().nullable(),
                         memo: z.string().max(500).optional().nullable() }).parse(req.body ?? {});
    res.json(await paydocs.markSent(b.documentIds, b, actor(res)));
  }));
  router.post("/paydocs/sent/clear", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentId: z.coerce.number().int().positive(), reason: z.string().max(500).optional().nullable() })
      .parse(req.body ?? {});
    res.json(await paydocs.clearSent(b.documentId, b.reason ?? null, actor(res)));
  }));
  router.post("/paydocs/received", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentIds: idList, via: z.string(), on: z.string().optional().nullable(),
                         memo: z.string().max(500).optional().nullable() }).parse(req.body ?? {});
    res.json(await paydocs.recordReceipt(b.documentIds, b, actor(res)));
  }));
  router.post("/paydocs/received/clear", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentId: z.coerce.number().int().positive(), reason: z.string().max(500).optional().nullable() })
      .parse(req.body ?? {});
    res.json(await paydocs.clearReceipt(b.documentId, b.reason ?? null, actor(res)));
  }));
  router.post("/paydocs/inbound", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentId: z.coerce.number().int().positive(), inbound: z.boolean() }).parse(req.body ?? {});
    res.json(await paydocs.setInbound(b.documentId, b.inbound, actor(res)));
  }));
  router.get("/paydocs/past", asyncRoute(async (req, res) => {
    const { cutoff } = z.object({ cutoff: z.string().optional() }).parse(req.query);
    const preview = await paydocs.pastPreview(cutoff ?? null);
    res.json({ ...preview, sample: await paydocs.pastSample(preview.cutoff, 30) });
  }));
  router.post("/paydocs/past", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ cutoff: z.string().optional().nullable(), receipt: z.boolean().default(true) }).parse(req.body ?? {});
    res.json(await paydocs.markPast(b, actor(res)));
  }));
  router.get("/paydocs/plan-candidates", asyncRoute(async (req, res) => {
    const q = z.object({ workId: z.coerce.number().int().positive().optional(),
                         partyId: z.coerce.number().int().positive().optional() }).parse(req.query);
    res.json({ candidates: await paydocs.planCandidates(q) });
  }));
  router.post("/paydocs/plans", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      conditionId: z.coerce.number().int().positive(), plannedOn: z.string(),
      quantity: z.coerce.number().nonnegative().optional().nullable(), label: z.string().max(200).optional().nullable(),
      note: z.string().max(500).optional().nullable(), sourceDocumentId: z.coerce.number().int().positive().optional().nullable()
    }).parse(req.body ?? {});
    res.json(await paydocs.addPlan(b, actor(res)));
  }));
  router.post("/paydocs/plans/:id/drop", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    res.json(await paydocs.dropPlan(id, actor(res)));
  }));
  // 取引管理：条件明細 × 回 を 1 本の表で（予定 → 実績 → 決済文書 → 支払）。
  const deals = new DealsService(database);
  router.get("/deals", asyncRoute(async (req, res) => {
    const q = z.object({
      view: z.enum(["due", "late", "pay", "all"]).default("due"),
      partyId: z.coerce.number().int().positive().optional(),
      matterId: z.coerce.number().int().positive().optional(),
      workId: z.coerce.number().int().positive().optional(),
      conditionId: z.coerce.number().int().positive().optional(),
      orderId: z.coerce.number().int().positive().optional(),
      orderIds: z.string().regex(/^\d+(,\d+)*$/).optional(),
      kind: z.enum(["service", "license"]).optional(),
      q: z.string().trim().max(100).optional()
    }).parse(req.query);
    res.json(await deals.list({ partyId: q.partyId ?? null, matterId: q.matterId ?? null, workId: q.workId ?? null,
                                conditionId: q.conditionId ?? null, orderId: q.orderId ?? null,
                                orderIds: q.orderIds ? q.orderIds.split(",").map(Number).slice(0, 50) : null,
                                kind: q.kind ?? null, q: q.q ?? null }, q.view));
  }));
  /**
   * 期間で決まる型の回を、周期と契約期間から並べる（A-071）。
   * 以前は「算定期間を並べる」の画面で周期と開始日を手で選んでいた。型に周期を持たせたので、
   * 回は型から出す。金額は定額・定期課金なら 1 回あたりの額、料率は 0（報告が来るまで決まらない）。
   * 既に回があるときは何もしない（延長で足すのは条件の改訂から）。
   */
  router.post("/deals/schedule", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { conditionId } = z.object({ conditionId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      const c = await conditions.find(conditionId);
      if (!c) throw new DomainError("NOT_FOUND", `条件 ${conditionId} が見つかりません`);
      if (c.settlementMode !== "term_bound" || !c.settlementCycle) {
        throw new DomainError("VALIDATION", "回を型から並べられるのは「期間で決まる」型だけです。条件の決済の型を確かめてください");
      }
      if (!c.termStart || !c.termEnd) throw new DomainError("VALIDATION", "契約期間（開始・終了）を条件に入れてから並べてください");
      const existing = await database.query("SELECT count(*)::int AS n FROM condition_schedules WHERE condition_id = $1", [conditionId]);
      if (Number((existing.rows[0] as { n: number }).n) > 0) {
        throw new DomainError("CONFLICT", "この条件には既に回が並んでいます。延長で足すときは条件の改訂（期間）から");
      }
      const months = SETTLEMENT_CYCLE_MONTHS[c.settlementCycle];
      const amount = c.pricingModel === "fixed" || c.pricingModel === "subscription" ? (c.flatAmount ?? 0) : 0;
      const lines = periodicLines(c.termStart, c.termEnd, months, amount, c.name)
        .map((l) => ({ ...l, payOn: payDateFromTerms(l.dueOn ?? "", c.paymentTerms) }));
      if (!lines.length) throw new DomainError("VALIDATION", "契約期間から回を組めませんでした（開始日と終了日を確かめてください）");
      const result = await conditionSchedules.replace(conditionId, lines, actor(res));
      res.status(201).json({ lines: lines.length, result });
    }));
  // 発注台帳（docs/v3-outsourcing-orders.md）：台帳に欄・未定事項・経過を積み、いつでもその時点で発注書を出す。
  // 発行は文書の決定と同じもの（PDF の作り置きも同じ）を使う。
  // 1 ページ目が収まるかは PDF と同じ Chromium で測る（PDF を描かない環境では測らない）。
  const pageFitChecker = process.env.PDF_RENDERER === "memory" ? new NoPageFit() : new ChromiumPageFit();
  const orders = new OrdersService(database, pdfServicesFor(database).issues, pageFitChecker);
  const orderId = (req: Request) => z.coerce.number().int().positive().parse(req.params.id);
  router.get("/orders/catalog", (_req, res) => {
    res.json({ lineFields: LINE_FIELDS, orderFields: ORDER_FIELDS, manualEventTypes: MANUAL_EVENT_TYPES });
  });
  router.get("/orders", asyncRoute(async (req, res) => {
    const q = z.object({
      state: z.enum(["open", "drafting", "active", "closed", "void"]).optional(),
      q: z.string().trim().max(100).optional(),
      partyId: z.coerce.number().int().positive().optional()
    }).parse(req.query);
    res.json(await orders.list({ state: q.state ?? null, q: q.q ?? null, partyId: q.partyId ?? null }));
  }));
  router.post("/orders", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      title: z.string().trim().min(1).max(200),
      style: z.enum(["evolving", "fixed"]).optional(),
      counterpartyId: z.coerce.number().int().positive().optional().nullable(),
      matterId: z.coerce.number().int().positive().optional().nullable(),
      agreementId: z.coerce.number().int().positive().optional().nullable(),
      contactEmail: z.string().trim().max(200).optional().nullable(),
      contactStaffId: z.coerce.number().int().positive().optional().nullable(),
      conditionIds: z.array(z.coerce.number().int().positive()).max(100).optional()
    }).parse(req.body ?? {});
    res.status(201).json(await orders.create(b, actor(res)));
  }));
  // 条件から台帳を作る（「発注書を作る」の入口。相手先ごとに 1 冊）。
  router.post("/orders/from-conditions", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(200),
      matterId: z.coerce.number().int().positive().optional().nullable(),
      // 過去の発注を整理して取り込むとき：件名と、もとの発注書の番号（文字だけの引用）・日付。
      title: z.string().trim().max(200).optional().nullable(),
      supersedesDocumentNo: z.string().trim().max(100).optional().nullable(),
      supersedesIssuedOn: z.string().date().optional().nullable()
    }).parse(req.body ?? {});
    res.status(201).json({ orders: await orders.createFromConditions(b.conditionIds, b.matterId ?? null, actor(res),
      { title: b.title ?? null, supersedesDocumentNo: b.supersedesDocumentNo ?? null, supersedesIssuedOn: b.supersedesIssuedOn ?? null }) });
  }));
  // 過去の発注を整理して取り込む：条件明細の一覧（相手先か案件で）。文書には頼らず条件明細を直接読む。
  router.get("/orders/reorg/conditions", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const q = z.object({ partyId: z.coerce.number().int().positive().optional(), matterId: z.coerce.number().int().positive().optional(),
                         documentId: z.coerce.number().int().positive().optional(), agreementId: z.coerce.number().int().positive().optional(),
                         orderId: z.coerce.number().int().positive().optional() }).parse(req.query);
    res.json({ conditions: await orders.reorgConditions({ partyId: q.partyId ?? null, matterId: q.matterId ?? null,
                                                           documentId: q.documentId ?? null, agreementId: q.agreementId ?? null,
                                                           orderId: q.orderId ?? null }) });
  }));
  // 既存の発注書と、業務委託の単体契約から探す（番号・件名・相手先）。選んだものの条件明細を表に出し、発注書は番号を引用する。
  router.get("/orders/reorg/sources", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "");
    const [documents, found] = await Promise.all([orders.reorgDocuments(q), orderSettlement.search(q)]);
    res.json({
      sources: [
        ...documents.map((d) => ({ kind: "document" as const, ...d })),
        ...found.filter((x) => x.source === "agreement").map((a) => ({ kind: "agreement" as const, id: a.id, documentNo: a.documentNo,
          title: a.title, counterparty: a.counterparty, counterpartyId: null, issuedOn: a.issuedOn, conditions: null }))
      ]
    });
  }));
  // その表の上で条件明細を直す（画面を移らない）。実績・支払があっても、その場で上書きする（2026-12-02 の決定。監査に残す）。
  router.patch("/orders/reorg/conditions/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const b = z.object({
      name: z.string().trim().min(1).max(300).optional(),
      contractForm: z.string().trim().max(60).nullable().optional(),
      pricingModel: z.enum(["fixed", "unit_rate", "revenue_rate", "subscription"]).optional(),
      ratePct: z.coerce.number().min(0).max(100).nullable().optional(),
      unitAmount: z.coerce.number().int().min(0).nullable().optional(),
      quantity: z.coerce.number().nullable().optional(),
      unitLabel: z.string().trim().max(20).nullable().optional(),
      flatAmount: z.coerce.number().int().min(0).nullable().optional(),
      deliveryDue: z.string().date().nullable().optional(),
      termStart: z.string().date().nullable().optional(),
      termEnd: z.string().date().nullable().optional(),
      deliverableOwnership: z.enum(["orderer", "contractor"]).nullable().optional(),
      spec: z.string().trim().max(4000).nullable().optional(),
      periodUnitLabel: z.string().trim().max(20).nullable().optional(),
      // レベニューシェアで、初回の算定からイニシャルを差し引くか（系列の選択。251）。
      initialOffset: z.boolean().optional(),
      // 定期払いの、契約期間内の回数。期間（開始〜終了）をこの回数に分けて、予定の回を組み直す。
      periodCount: z.coerce.number().int().min(1).max(120).optional()
    }).parse(req.body ?? {});
    const { ratePct, periodUnitLabel, periodCount, initialOffset, ...rest } = b;
    if (initialOffset !== undefined) await setRevenueInitialOffset(database, id, initialOffset, actor(res));
    const patch = { ...rest, ...(ratePct === undefined ? {} : { ratePpm: ratePct === null ? null : Math.round(ratePct * 10000) }) };
    if (Object.keys(patch).length) {
      await conditionWrites.updateEconomics(id, patch, actor(res), null, { inPlace: true, allowPaid: true });
    }
    if (periodUnitLabel !== undefined) {
      await database.query("UPDATE conditions SET period_unit_label = $2 WHERE id = $1", [id, periodUnitLabel || null]);
    }
    if (periodCount !== undefined) {
      // 金額・期間を直したあとの値で組む。実績の付いた回が外れる組み方は、予定の側（replace）が断る。
      const c = (await database.query(
        "SELECT name, pricing_model, flat_amount, term_start::text AS term_start, term_end::text AS term_end FROM conditions WHERE id = $1", [id])).rows[0] as
        Record<string, any> | undefined;
      if (!c) return res.status(404).json({ error: "条件明細が見つかりません" });
      // 定期払いの条件と、定額の条件（業務委託の登録で「定期払い」にした条件は 定額 ＋ 予定の回 で持つ）。
      if (!["subscription", "fixed"].includes(String(c.pricing_model))) {
        return res.status(400).json({ error: "回数は、算定方式が 定期払い か 固定（定額）の条件にだけ入れられます" });
      }
      // 改訂前の版があると、実績の付いた回が旧版に残っている。ここで組み直すと回が二重になるので断る。
      const older = (await database.query(
        `SELECT count(*)::int AS n FROM conditions x JOIN conditions c ON COALESCE(x.series_id, x.id) = COALESCE(c.series_id, c.id)
          WHERE c.id = $1 AND x.id <> c.id AND x.status <> 'void'`, [id])).rows[0] as { n?: number } | undefined;
      if (Number(older?.n ?? 0) > 0) {
        return res.status(400).json({ error: "この条件明細は改訂されていて、実績の付いた回が前の版に残っています。回数はここでは組み直せません（条件明細の「予定」で回を足し引きしてください）" });
      }
      const amount = Number(c.flat_amount);
      if (!c.term_start || !c.term_end) return res.status(400).json({ error: "回数を入れるには、期間の開始と終了が要ります" });
      if (!(amount > 0)) return res.status(400).json({ error: "回数を入れるには、1 回あたりの額（定額）が要ります" });
      const lines = periodicLinesByCount(String(c.term_start).slice(0, 10), String(c.term_end).slice(0, 10), periodCount, amount, String(c.name ?? ""));
      if (!lines.length) return res.status(400).json({ error: "期間の開始・終了を確かめてください" });
      await conditionSchedules.replace(id, lines, actor(res));
    }
    res.json({ ok: true });
  }));
  // 既存の発注書から台帳を起こす（是正して新しい書式で出し直す）。文書の id か書類番号で指す。
  router.post("/orders/from-document", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      documentId: z.coerce.number().int().positive().optional().nullable(),
      documentNo: z.string().trim().max(100).optional().nullable()
    }).parse(req.body ?? {});
    let documentId = b.documentId ?? null;
    if (!documentId && b.documentNo) {
      const r = await database.query("SELECT id FROM documents WHERE upper(document_no) = upper($1) AND status <> 'void' ORDER BY id DESC LIMIT 1",
        [b.documentNo]);
      documentId = (r.rows[0] as { id?: number } | undefined)?.id ?? null;
      if (!documentId) throw new DomainError("NOT_FOUND", `発注書 ${b.documentNo} が見つかりません`);
    }
    if (!documentId) throw new DomainError("VALIDATION", "発注書の書類番号を入れてください");
    res.status(201).json(await orders.createFromDocument(Number(documentId), actor(res)));
  }));
  router.get("/orders/:id", asyncRoute(async (req, res) => { res.json(await orders.get(orderId(req))); }));
  // 台帳から元の作業へ戻る（案件・デイリータスク・作品台帳）。
  router.get("/orders/:id/origins", asyncRoute(async (req, res) => { res.json(await orders.origins(orderId(req))); }));
  // 案件の発注台帳（案件の画面の「台帳でタスクを進める」）。
  router.get("/matters/:id/order-ledgers", asyncRoute(async (req, res) => {
    res.json(await orders.forMatter(z.coerce.number().int().positive().parse(req.params.id)));
  }));
  // 旧文書（引き継ぐ過去の文書）を台帳に付ける・外す。候補は相手先の文書から探す。
  router.get("/orders/:id/legacy-candidates", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json({ documents: await orders.legacyCandidates(orderId(req), String(req.query.q ?? "")) });
  }));
  router.put("/orders/:id/legacy-document", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ documentNo: z.string().trim().max(60).nullable(), issuedOn: z.string().date().nullable().optional() }).parse(req.body ?? {});
    await orders.setLegacyDocument(orderId(req), { documentNo: b.documentNo || null, issuedOn: b.issuedOn ?? null }, actor(res));
    res.json({ ok: true });
  }));
  router.patch("/orders/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      title: z.string().trim().max(200).optional(),
      style: z.enum(["evolving", "fixed"]).optional(),
      contactEmail: z.string().trim().max(200).optional().nullable(),
      contactStaffId: z.coerce.number().int().positive().optional().nullable(),
      directorRule: z.string().trim().max(2000).optional().nullable(),
      counterpartyId: z.coerce.number().int().positive().optional().nullable(),
      matterId: z.coerce.number().int().positive().optional().nullable(),
      agreementId: z.coerce.number().int().positive().optional().nullable(),
      kind: z.enum(["standard", "director"]).optional()
    }).parse(req.body ?? {});
    res.json(await orders.update(orderId(req), b, actor(res)));
  }));
  // 発注書の名義（受注者）を変える（締結の前だけ）。版を無効にして、全文の発注書を出し直せる状態にする。
  router.post("/orders/:id/rename", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ partyId: z.coerce.number().int().positive(), reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
    res.json(await orders.rename(orderId(req), b, actor(res)));
  }));
  router.post("/orders/:id/lines", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(100) }).parse(req.body ?? {});
    res.json(await orders.addLines(orderId(req), b.conditionIds, actor(res)));
  }));
  router.post("/orders/:id/lines/:conditionId/remove", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const conditionId = z.coerce.number().int().positive().parse(req.params.conditionId);
      res.json(await orders.removeLine(orderId(req), conditionId, actor(res)));
    }));
  router.post("/orders/:id/fields", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      conditionId: z.coerce.number().int().positive().optional().nullable(),
      key: z.string().trim().min(1).max(60),
      state: z.enum(["set", "open", "blank"]),
      value: z.unknown().optional(),
      reason: z.string().trim().max(500).optional().nullable(),
      dueOn: z.string().trim().max(10).optional().nullable(),
      basis: z.string().trim().max(500).optional().nullable()
    }).parse(req.body ?? {});
    res.json(await orders.setField(orderId(req), b, actor(res)));
  }));
  router.post("/orders/:id/fields/batch", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const field = z.object({
      conditionId: z.coerce.number().int().positive().optional().nullable(),
      key: z.string().trim().min(1).max(60),
      state: z.enum(["set", "open", "blank"]),
      value: z.unknown().optional(),
      reason: z.string().trim().max(500).optional().nullable(),
      dueOn: z.string().trim().max(10).optional().nullable()
    });
    const b = z.object({ fields: z.array(field).min(1).max(500), basis: z.string().trim().max(500).optional().nullable() })
      .parse(req.body ?? {});
    res.json(await orders.setFields(orderId(req), b.fields, b.basis ?? null, actor(res)));
  }));
  router.post("/orders/:id/events", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      type: z.enum(["submission", "change_request", "consult_request", "final_notice", "note"]),
      conditionId: z.coerce.number().int().positive().optional().nullable(),
      occurredOn: z.string().trim().max(10),
      detail: z.record(z.string(), z.unknown()).optional()
    }).parse(req.body ?? {});
    res.status(201).json(await orders.addEvent(orderId(req), b, actor(res)));
  }));
  router.post("/orders/:id/events/:eventId/void", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const eventId = z.coerce.number().int().positive().parse(req.params.eventId);
      const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      res.json(await orders.voidEvent(orderId(req), eventId, reason, actor(res)));
    }));
  router.post("/orders/:id/deemed-receipts", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await orders.deemReceipts(orderId(req), actor(res)));
  }));
  router.post("/orders/:id/void", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
    res.json(await orders.voidOrder(orderId(req), reason, actor(res)));
  }));
  // 事業部の入力ページのリンク（発注者の担当者に送る。30 日）。
  router.get("/orders/:id/biz-link", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const id = orderId(req);
    await orders.get(id);
    res.json(bizLink({ secret: config.uploadSigningSecret, publicBaseUrl: config.publicBaseUrl }, id));
  }));
  router.get("/orders/:id/outlook", asyncRoute(async (req, res) => {
    const k = String(req.query.paperKind ?? "auto");
    res.json(await orders.outlook(orderId(req), k === "supplement" || k === "change" ? k : "auto"));
  }));
  router.post("/orders/:id/issue", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      category: z.string().trim().max(40).optional().nullable(),
      reason: z.string().trim().max(2000).optional().nullable(),
      cost: z.string().trim().max(1000).optional().nullable(),
      // 補充・変更の書面の出し方（auto＝差分のとおり）。
      paperKind: z.enum(["auto", "supplement", "change"]).optional()
    }).parse(req.body ?? {});
    const { paperKind, ...change } = b;
    res.json(await orders.issue(orderId(req), actor(res), change, "legal", { paperKind: paperKind ?? "auto" }));
  }));
  // メールの CC から拾った提出の候補（orders/mail-candidates.ts）。人が確かめて提出にするか、見送る。
  router.post("/orders/:id/mail-candidates/:cid/accept", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      conditionId: z.coerce.number().int().positive(),
      occurredOn: z.string().date(),
      stage: z.enum(["review", "final_candidate"]).optional(),
      note: z.string().trim().max(1000).optional().nullable()
    }).parse(req.body ?? {});
    res.json(await orders.acceptMailCandidate(orderId(req), z.coerce.number().int().positive().parse(req.params.cid), b, actor(res)));
  }));
  router.post("/orders/:id/mail-candidates/:cid/dismiss", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({ reason: z.string().trim().max(500).optional().nullable() }).parse(req.body ?? {});
    res.json(await orders.dismissMailCandidate(orderId(req), z.coerce.number().int().positive().parse(req.params.cid), b.reason ?? null, actor(res)));
  }));
  // 売買基本契約の台帳（GAS のスプレッドシート）を契約の台帳に取り込む（integrations/sale-ledger.ts）。
  // 定期実行は /internal/jobs/sale-ledger-sync。試しに見るは書かない。
  router.get("/jobs/sale-ledger-sync/preview", requireRole("admin", "legal"),
    asyncRoute(async (_req, res) => { res.json(await saleLedger(database).run({ preview: true })); }));
  router.post("/jobs/sale-ledger-sync", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (_req, res) => { res.json(await saleLedger(database).run({ actor: actor(res) })); }));
  // 発注台帳のアラート（jobs/order-alert.ts）。定期実行は /internal/jobs/order-alert（平日朝）。
  router.post("/jobs/order-alert", requireRole("admin"),
    asyncRoute(async (_req, res) => { res.json(await orderAlerts(database, dispatch).run()); }));
  router.get("/jobs/order-alert/preview", requireRole("admin", "legal"),
    asyncRoute(async (_req, res) => { res.json(await orderAlerts(database, dispatch).run({ preview: true })); }));
  // アプリの中の通知（画面の鈴）。自分宛てと、法務なら法務の全員宛て。
  const notifications = new NotificationService(database);
  const isLegalUser = (res: Response) => ["legal", "admin"].includes(String(res.locals.currentUser?.role ?? ""));
  router.get("/notifications", asyncRoute(async (_req, res) => {
    res.json(await notifications.list(actor(res), isLegalUser(res)));
  }));
  router.post("/notifications/read", asyncRoute(async (req, res) => {
    const b = z.object({ ids: z.array(z.coerce.number().int().positive()).max(500).optional().nullable() }).parse(req.body ?? {});
    res.json(await notifications.markRead(actor(res), isLegalUser(res), b.ids ?? null));
  }));
  // 通知に付いたメールの下書きを送る（法務が押す）。宛先は下書きのまま、件名・本文は直してから送れる。
  router.post("/notifications/:id/send-mail", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const b = z.object({
      subject: z.string().max(300).optional().nullable(),
      body: z.string().max(20000).optional().nullable()
    }).parse(req.body ?? {});
    res.json(await notifications.sendMail(id, actor(res), b, async (mail, who) => {
      // 文書を付ける下書き（補充の書面）は、その文書の PDF を添付して文書の送付として送る（案件があればやり取りにも残る）。
      if (mail.documentId) {
        const { document, attachment } = await pdfOf(mail.documentId);
        const out = document.matterId
          ? (await communications.sendEmail(document.matterId, {
              to: mail.to, cc: mail.cc, subject: mail.subject, body: mail.body, documentId: mail.documentId, attachment
            }, who)).outcome
          : await dispatch.dispatch({
              channel: "gmail", targetType: "document", targetId: mail.documentId, actor: who,
              request: { recipient: mail.to.join(", "), cc: mail.cc, subject: mail.subject, body: mail.body, attachment }
            });
        if (out.sent && mail.orderId) {
          // 台帳の経過にも残す（いつ・誰に交付したか）。完了・無効の台帳では残さない。
          await orders.addEvent(mail.orderId, { type: "note", occurredOn: tokyoToday(), via: "legal",
            detail: { note: `${document.documentNo ?? "書面"} をメールで送付（${[...mail.to, ...mail.cc.map((c) => `CC ${c}`)].join("、")}）` } }, who)
            .catch(() => undefined);
        }
        return { sent: out.sent, reason: out.sent ? null : (out.gate?.reasons ?? []).join("・") || null };
      }
      const out = await dispatch.dispatch({
        channel: "gmail", targetType: mail.orderId ? "order" : "notification", targetId: mail.orderId ?? id, actor: who,
        request: { recipient: mail.to[0], cc: [...mail.to.slice(1), ...mail.cc], subject: mail.subject, body: mail.body }
      });
      return { sent: out.sent, reason: out.sent ? null : (out.gate?.reasons ?? []).join("・") || null };
    }));
  }));
  const taskWrites = new TaskWriteService(database,
    (requestId, text, actor) => intakeRequests.notifyRequester(requestId, text, actor));
  const backlogPull = new BacklogPullJob(database, buildBacklogReader(), () => ({
    mode: config.integrationModes.backlog, readOnly: config.readOnly
  }));
  const matterFolders = new MatterFolderStorageService(
    database,
    config.driveMatterParentFolderId
      ? new GoogleMatterDriveFolderService({ keyFilePath: config.driveKeyFilePath || undefined,
                                             impersonate: (process.env.DRIVE_IMPERSONATE_SA ?? "").trim() || undefined,
                                             ...impersonateSourceOption() })
      : new LocalMatterDriveFolderService(),
    config.driveMatterParentFolderId
  );
  const actor = (res: Response) => res.locals.currentUser?.email ?? "unknown";

  // ---- 案件（制御レイヤー） ----
  // ---- 関連（画面と画面をつなぐハブ）----
  //
  // どの画面からでも同じ関連を読み書きできるようにする。案件から条件を
  // 繋げるのに条件から案件を繋げない、という片側だけの穴を塞ぐための1本。
  const ENTITY_KINDS = Object.keys(RELATIONS) as EntityKind[];
  const entityKind = (value: string): EntityKind => {
    if (!ENTITY_KINDS.includes(value as EntityKind)) {
      throw new DomainError("NOT_FOUND", `${value} という種類はありません`);
    }
    return value as EntityKind;
  };

  router.get("/links/:kind/:id", asyncRoute(async (req, res) => {
    res.json({ relations: await links.view(entityKind(String(req.params.kind)), Number(req.params.id)) });
  }));

  router.get("/links/:kind/:id/:relation/candidates", asyncRoute(async (req, res) => {
    res.json({ candidates: await links.candidates(
      entityKind(String(req.params.kind)), Number(req.params.id), String(req.params.relation),
      String(req.query.q ?? "")) });
  }));

  const attachLinkSchema = z.object({ targetId: z.coerce.number().int().positive() });
  router.post("/links/:kind/:id/:relation",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { targetId } = attachLinkSchema.parse(req.body ?? {});
      res.json(await links.attach(entityKind(String(req.params.kind)), Number(req.params.id),
        String(req.params.relation), targetId, actor(res)));
    }));

  router.delete("/links/:kind/:id/:relation/:targetId",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await links.detach(entityKind(String(req.params.kind)), Number(req.params.id),
        String(req.params.relation), Number(req.params.targetId), actor(res)));
    }));

  // ---- 契約（合意）----
  //
  // 条件は契約の明細であって、それ自体が契約書ではない。器である契約に
  // 画面が無かったので、条件が独立した書類のように見えていた。
  router.get("/agreements", asyncRoute(async (req, res) => {
    res.json({ agreements: await agreements.list({
      keyword: String(req.query.q ?? ""),
      partyId: req.query.partyId ? Number(req.query.partyId) : null,
      executedOnly: String(req.query.executed ?? "") === "1"
    }) });
  }));

  /** 条件登録の候補。締結済みの基本契約・単体契約だけ。 */
  router.get("/parties/:id/agreements", asyncRoute(async (req, res) => {
    res.json({ agreements: await agreements.candidatesFor(Number(req.params.id)) });
  }));

  // ---- 取引先 ⇔ 基本契約のマップ ----
  //
  // 取引先ごとに 基本契約 → 補助文書・解除合意 の木を出し、木にならないもの
  // （親なし・相手先違い・種別なし・基本契約の重複）をその場で付け替える。
  router.get("/agreement-map/parties", asyncRoute(async (req, res) => {
    res.json({ parties: await agreementMap.parties({
      keyword: String(req.query.q ?? ""),
      issuesOnly: String(req.query.issues ?? "") === "1"
    }) });
  }));

  router.get("/agreement-map/parties/:id", asyncRoute(async (req, res) => {
    const map = await agreementMap.forParty(Number(req.params.id));
    if (!map) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(map);
  }));

  /**
   * 作者（取引先）の出版の条件：その人が相手先の条件と、共著の取り分に入っている条件（A-068）。
   * その人宛ての条件書が出ているかの印つき（取引先⇔基本契約 › 条件から条件書を作る）。
   */
  router.get("/agreement-map/parties/:id/terms-conditions", asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const list = await listPartyTerms(database, id);
    if (!list) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(list);
  }));

  /**
   * 選んだ条件で、その人宛ての条件書の下書きを作る。共著の条件が入っていれば受取人宛て（_payeePartyId）。
   * 基本契約はその人のもの（termsDraftFor）。中身は文書の画面で直して決定する。
   */
  router.post("/agreement-map/parties/:id/terms-draft",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const body = z.object({
        templateKey: z.string().trim().regex(/^pub_license_terms/, "出版の条件書のひな形を選んでください"),
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500)
      }).parse(req.body ?? {});
      const list = await listPartyTerms(database, id);
      if (!list) return res.status(404).json({ error: "取引先が見つかりません" });
      const plan = termsDraftFor(list, body.conditionIds);
      if (plan.conditionIds.length !== new Set(body.conditionIds).size) {
        throw new DomainError("VALIDATION", "この人の出版の条件ではない条件明細が入っています。一覧を読み直してください");
      }
      const made = await issues.createDraft({
        templateKey: body.templateKey, conditionIds: plan.conditionIds, agreementId: plan.agreementId,
        manualInputs: plan.manualInputs
      }, actor(res));
      res.status(201).json({ id: made.id, payee: plan.payee, works: plan.works, agreementId: plan.agreementId });
    }));

  /**
   * 一括修正用の CSV。全件（partyId を渡せばその取引先の分）。
   * 表計算で直して、運用 → 取込（基本契約）で戻す。
   */
  router.get("/agreement-map/export.csv", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const partyId = Number(req.query.partyId) > 0 ? Number(req.query.partyId) : null;
    const rows = await agreementMap.exportRows({ partyId });
    const csv = toCsv(AGREEMENT_CSV_HEADERS.map((h) => ({ header: h, value: (r: typeof rows[number]) => agreementCsvValues(r)[h] })), rows);
    res.type("text/csv; charset=utf-8")
       .set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename("基本契約"))}`)
       .send(withBom(csv));
  }));

  /** 文書フォームの選択肢（基本契約・発注書番号・個別契約番号）。 */
  router.get("/agreement-map/parties/:id/document-refs", asyncRoute(async (req, res) => {
    // 選んだ条件（カンマ区切り）。検収書の発注番号に、条件につながっている発注書を出す。
    const conditionIds = String(req.query.conditionIds ?? "").split(",")
      .map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    const refs = await agreementMap.documentRefs(Number(req.params.id), conditionIds);
    if (!refs) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(refs);
  }));

  // 単体契約 → 基本契約の下の個別契約（条件明細は基本契約へ）。その逆。
  router.post("/agreement-map/agreements/:id/demote", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      // 親は既にある基本契約（masterId）か、繋いでいる基本契約の文書（masterDocumentId。契約を起こす）。
      const body = z.object({
        masterId: z.coerce.number().int().positive().optional(),
        masterDocumentId: z.coerce.number().int().positive().optional()
      }).refine((b) => Boolean(b.masterId) !== Boolean(b.masterDocumentId), "基本契約か基本契約の文書を1つ選んでください")
        .parse(req.body ?? {});
      res.json(await agreementMap.demoteToIndividual(Number(req.params.id),
        body.masterId ?? { masterDocumentId: body.masterDocumentId! }, actor(res)));
    }));
  // 発注書を条件明細に紐づける（発注書が条件を持つ。契約に載っていない条件は基本契約へ）。
  router.post("/agreement-map/orders/link", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        documentId: z.coerce.number().int().positive(),
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(200),
        // 基本契約を選んだとき（null は「基本契約なし＝発注書の約款」）。省けば自動で決める。
        masterId: z.coerce.number().int().positive().nullable().optional(),
        // 付け替え：この発注書から外す条件と、選んだ条件を別の発注書から外すか。
        removeConditionIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
        detachOtherOrders: z.boolean().optional()
      }).parse(req.body ?? {});
      res.json(await agreementMap.linkOrder(input.documentId, input.conditionIds, actor(res), {
        ...("masterId" in (req.body ?? {}) ? { masterId: input.masterId ?? null } : {}),
        removeConditionIds: input.removeConditionIds, detachOtherOrders: input.detachOtherOrders
      }));
    }));
  // 契約として登録された発注書を文書に寄せる（発注書は文書として持つ）。
  router.post("/agreement-map/agreements/:id/to-order-document", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      // 基本契約が何本もあるときは人が選ぶ（null は基本契約なし）。省けば 1 本なら自動、何本もあれば断る。
      const body = z.object({ masterId: z.coerce.number().int().positive().nullable().optional() }).parse(req.body ?? {});
      res.json(await agreementMap.orderAgreementToDocument(Number(req.params.id), actor(res),
        "masterId" in (req.body ?? {}) ? { masterId: body.masterId ?? null } : {}));
    }));
  // 基本契約なしの発注書を、基本契約の下に入れる（発注書の条件明細を基本契約に載せる）。
  router.post("/agreement-map/orders/:id/master", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const body = z.object({ agreementId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await agreementMap.orderUnderMaster(Number(req.params.id), body.agreementId, actor(res)));
    }));
  // 契約に繋がっていない基本契約書・条件書から契約を立てる（番号・件名は文書のまま）。
  router.post("/agreement-map/documents/:id/agreement", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const body = z.object({
        as: z.enum(["master", "standalone", "supplement"]).nullable().optional(),
        // 個別契約の親（基本契約）。省けば同じ取引先・向きの基本契約から選ぶ。
        parentId: z.coerce.number().int().positive().nullable().optional(),
        // 文書から相手先が引けないときに使う取引先（取引先の画面で見ている取引先）。
        partyId: z.coerce.number().int().positive().nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await agreementMap.agreementFromDocument(Number(req.params.id), actor(res),
        { as: body.as ?? null, parentId: body.parentId ?? null, partyId: body.partyId ?? null }));
    }));
  // 基本契約の二重作成を 1 本に寄せる。試算 → 統合 → 下の決定済み文書を訂正版で出し直す。agreements/master-merge.ts
  const masterMerge = new MasterMergeService(database, {
    reissue: (id, reason, who) => issues.reissue(id, reason, who),
    issue: (id, who, extra) => issues.issue(id, who, extra)
  });
  router.get("/agreement-map/merge-masters/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await masterMerge.preview(Number(req.query.fromId), Number(req.query.intoId)));
  }));
  router.post("/agreement-map/merge-masters", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ fromId: z.coerce.number().int().positive(), intoId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await masterMerge.merge(input.fromId, input.intoId, actor(res)));
    }));
  // 基本契約を差し替える：いまある契約（基本契約でなければ基本契約にする）か文書（基本契約を立てる）へ、1 回で寄せる。
  router.get("/agreement-map/agreements/:id/replace-master/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await masterMerge.replacePreview(Number(req.params.id)));
  }));
  router.post("/agreement-map/agreements/:id/replace-master", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({
        intoId: z.coerce.number().int().positive().optional(),
        documentId: z.coerce.number().int().positive().optional(),
        agreementNo: z.string().trim().max(60).nullable().optional(),
        title: z.string().trim().max(200).nullable().optional()
      }).refine((x) => Boolean(x.intoId) !== Boolean(x.documentId), "差し替え先の契約か文書を1つ選んでください").parse(req.body ?? {});
      res.json(await masterMerge.replace(Number(req.params.id),
        b.intoId ? { intoId: b.intoId } : { documentId: b.documentId!, agreementNo: b.agreementNo ?? null, title: b.title ?? null }, actor(res)));
    }));
  router.post("/agreement-map/merge-masters/reissue", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ documentIds: z.array(z.coerce.number().int().positive()).min(1).max(200) }).parse(req.body ?? {});
      res.json(await masterMerge.reissue(input.documentIds, actor(res)));
    }));
  router.get("/agreement-map/agreements/:id/documents", asyncRoute(async (req, res) => {
    res.json({ documents: await agreementMap.agreementDocuments(Number(req.params.id)) });
  }));
  // 契約の文書を、登録済みの別の文書で差し替える（元の文書は差し替え済み。条件明細は新しい文書にも載せる）。
  router.post("/agreement-map/agreements/:id/replace-document", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const body = z.object({
        replacesIds: z.array(z.coerce.number().int().positive()).min(1).max(20),
        documentId: z.coerce.number().int().positive(),
        reason: z.string().max(500),
        alignNumber: z.boolean().optional()
      }).parse(req.body ?? {});
      res.json(await agreementMap.replaceDocument(Number(req.params.id), body, actor(res)));
    }));
  // 契約の番号を、この契約の文書の番号にそろえる（差し替えのあと番号だけ古いまま、を直す）。
  router.post("/agreement-map/agreements/:id/align-number", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const body = z.object({ documentId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await agreementMap.alignAgreementNumber(Number(req.params.id), body.documentId, actor(res)));
    }));
  router.get("/agreement-map/agreements/:id/master-documents", asyncRoute(async (req, res) => {
    res.json({ documents: await agreementMap.masterDocuments(Number(req.params.id)) });
  }));
  // マッピングのポップアップの検索（作品・取引先・条件名・番号・件名）。
  router.get("/agreement-map/search", asyncRoute(async (req, res) => {
    const q = z.object({
      type: z.enum(["condition", "contract", "master", "settlement", "payment"]),
      q: z.string().max(200).optional(),
      partyId: z.coerce.number().int().positive()
    }).parse(req.query);
    res.json({ items: await agreementMap.search(q.type, q.q ?? "", q.partyId) });
  }));
  // マッピング：条件明細をまとめて個別契約・単体契約に載せる（null は外す）。
  router.post("/agreement-map/conditions/assign", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        agreementId: z.coerce.number().int().positive().nullable()
      }).parse(req.body ?? {});
      res.json(await agreementMap.assignConditions(input.conditionIds, input.agreementId, actor(res)));
    }));
  router.post("/agreement-map/agreements/:id/promote", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await agreementMap.promoteToStandalone(Number(req.params.id), actor(res)));
    }));

  router.patch("/agreement-map/agreements/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        kind: z.enum(["master", "standalone", "supplement", "termination", "document"]).optional(),
        domain: z.enum(AGREEMENT_DOMAINS).nullable().optional(),
        // null は向きなし（文書だけの契約のときだけ。NDA・覚書など）。
        direction: z.enum(["in", "out"]).nullable().optional(),
        parentId: z.coerce.number().int().positive().nullable().optional(),
        counterpartyId: z.coerce.number().int().positive().optional(),
        executedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        // 有効期間（適用日）。開始と終了。null で消す。
        effectiveOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        // 件名（文書から立てた契約の件名が文書の名前のまま違っているとき直す）。
        title: z.string().trim().min(1).max(200).optional(),
        // 変更の理由（まき直し・更新・訂正など）。契約の版に残る。
        reason: z.string().trim().max(300).nullable().optional()
      }).parse(req.body ?? {});
      await agreementMap.remap(Number(req.params.id), input, actor(res));
      res.json({ ok: true });
    }));

  const agreementBody = z.object({
    counterpartyId: z.coerce.number().int().positive(),
    // null は向きなし（文書だけの契約のときだけ。NDA・覚書など）。
    direction: z.enum(["in", "out"]).nullable(),
    kind: z.enum(["master", "standalone", "supplement", "termination", "document"]),
    domain: z.enum(AGREEMENT_DOMAINS).nullable().optional(),
    parentId: z.coerce.number().int().positive().nullable().optional(),
    title: z.string().trim().min(1).max(200),
    // 外部で付けた契約番号（移行前の紙の契約）。空ならシステムが採番する。
    agreementNo: z.string().trim().max(60).nullable().optional(),
    status: z.enum(["draft", "negotiating", "executed"]).nullable().optional(),
    executedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    effectiveOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    autoRenewal: z.boolean().nullable().optional(),
    renewalMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
    renewalNoticeMonths: z.coerce.number().int().min(0).max(36).nullable().optional(),
    counterpartyRefNo: z.string().trim().max(100).nullable().optional(),
    sourceUrl: z.string().trim().max(2000).nullable().optional()
  });

  router.post("/agreements", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = agreementBody.parse(req.body ?? {});
      res.status(201).json(await agreements.create(input, actor(res)));
    }));

  router.patch("/agreements/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = agreementBody.partial()
        .extend({ reason: z.string().trim().max(300).nullable().optional() }).parse(req.body ?? {});
      await agreements.update(Number(req.params.id), input, actor(res));
      res.json({ ok: true });
    }));

  // 契約の記録の版（だれが・いつ・なぜ・何を変えたか）。/agreements/:id より前に置く必要は無い（道が違う）。
  router.get("/agreements/:id/versions", asyncRoute(async (req, res) => {
    res.json(await agreements.versions(Number(req.params.id)));
  }));

  // 契約の巻き直し（209）。この契約が置き換えた旧契約・この契約を置き換えた新契約。
  router.get("/agreements/:id/repaper", asyncRoute(async (req, res) => {
    res.json(await agreements.repaperLinks(Number(req.params.id)));
  }));
  // いまの基本契約・単体契約を、新しい契約で置き換える。
  router.post("/agreements/:id/repaper", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();
      const input = z.object({
        title: z.string().trim().max(200).nullable().optional(),
        agreementNo: z.string().trim().max(60).nullable().optional(),
        executedOn: date, effectiveOn: date, expiresOn: date,
        autoRenewal: z.boolean().nullable().optional(),
        renewalMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
        renewalNoticeMonths: z.coerce.number().int().min(0).max(36).nullable().optional(),
        sourceUrl: z.string().trim().max(2000).nullable().optional(),
        reason: z.string().trim().max(300).nullable().optional(),
        carryOver: z.boolean().optional(),
        // 単体契約を、基本契約＋個別契約に切り替える（新契約を基本契約で立てる）。
        toMaster: z.boolean().optional(),
        domain: z.enum(AGREEMENT_DOMAINS).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await agreements.repaper(Number(req.params.id), input, actor(res), repaperDeps));
    }));
  // 条件書だけの巻き直し（基本契約はそのまま）：材料（下の条件明細・決定済みの条件書）と、載せる条件の用意。
  router.get("/agreements/:id/repaper/terms", asyncRoute(async (req, res) => {
    res.json(await agreements.termsRepaperPlan(Number(req.params.id)));
  }));
  router.post("/agreements/:id/repaper/terms", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();
      const input = z.object({
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        effectiveOn: date, expiresOn: date,
        reason: z.string().trim().max(300).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await agreements.termsRepaper(Number(req.params.id), input, actor(res), repaperDeps));
    }));
  // あとから合わせる：巻き直した新契約（適用日が先）の下の「いまの版」を、適用日からの改訂にする。
  router.post("/agreements/:id/repaper/align", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await agreements.align(Number(req.params.id), actor(res), repaperDeps));
    }));

  router.post("/agreements/:id/execute", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
                               note: z.string().max(500).nullable().optional() }).parse(req.body ?? {});
      await agreements.execute(Number(req.params.id), input, actor(res));
      res.json({ ok: true });
    }));

  router.post("/agreements/:id/decline", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                               note: z.string().max(500).nullable().optional() }).parse(req.body ?? {});
      await agreements.decline(Number(req.params.id), input, actor(res));
      res.json({ ok: true });
    }));

  router.post("/agreements/:id/renew", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                               newEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                               refAgreementId: z.coerce.number().int().positive().nullable().optional(),
                               note: z.string().max(500).nullable().optional() }).parse(req.body ?? {});
      await agreements.renew(Number(req.params.id), input, actor(res));
      res.json({ ok: true });
    }));

  const terminateBody = z.object({
    on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scope: z.enum(["whole", "conditions"]),
    conditionIds: z.array(z.coerce.number().int().positive()).optional()
  });
  router.post("/agreements/:id/terminate/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await agreements.terminatePlan(Number(req.params.id), terminateBody.parse(req.body ?? {})));
    }));
  router.post("/agreements/:id/terminate", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = terminateBody.extend({
        reason: z.string().trim().min(1).max(500),
        sourceUrl: z.string().trim().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await agreements.terminate(Number(req.params.id), input, actor(res)));
    }));

  router.get("/agreements/:id", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const found = await agreements.find(id);
    if (!found) return res.status(404).json({ error: "契約が見つかりません" });
    // 明細（条件）はこの契約の中身。まとめて出す。
    const lines = await database.query(
      `SELECT c.id, c.condition_no, c.name, c.kind, c.status, c.direction, c.currency,
              c.pricing_model, c.rate_ppm, c.flat_amount, c.mg_amount, c.ag_amount,
              c.term_start, c.term_end, c.effective_from,
              -- 基本契約は複数の作品に及ぶ。どの作品の条件なのかが見えないと、
              -- 契約の画面から及ぶ範囲が読めない。
              c.work_id, w.work_code, w.title AS work_title, wp.name AS part_name
         FROM conditions c
         LEFT JOIN works w       ON w.id = c.work_id
         LEFT JOIN work_parts wp ON wp.id = c.work_part_id
        WHERE c.agreement_id = $1
        ORDER BY w.title NULLS LAST, c.id`, [id]);
    // この契約が及ぶ作品。条件をまとめ直したもの（契約は作品を直接持たない）。
    const works = await database.query(
      `SELECT w.id, w.work_code, w.title,
              count(*)::int AS condition_count,
              count(*) FILTER (WHERE c.status = 'active')::int AS active_count
         FROM conditions c JOIN works w ON w.id = c.work_id
        WHERE c.agreement_id = $1
        GROUP BY w.id, w.work_code, w.title
        ORDER BY w.title`, [id]);
    res.json({
      agreement: found.agreement,
      parent: found.parent,
      children: found.children,
      history: found.history,
      conditions: (lines.rows as Array<Record<string, any>>).map((c) => ({
        id: Number(c.id), conditionNo: c.condition_no ?? null, name: String(c.name),
        kind: String(c.kind), status: String(c.status), direction: String(c.direction),
        currency: String(c.currency), pricingModel: String(c.pricing_model),
        ratePct: c.rate_ppm === null ? null : Number(c.rate_ppm) / 10000,
        flatAmount: c.flat_amount === null ? null : Number(c.flat_amount),
        mgAmount: c.mg_amount === null ? null : Number(c.mg_amount),
        agAmount: c.ag_amount === null ? null : Number(c.ag_amount),
        termStart: dateStr(c.term_start),
        termEnd: dateStr(c.term_end),
        effectiveFrom: dateStr(c.effective_from),
        work: c.work_id
          ? { id: Number(c.work_id), code: c.work_code ?? null,
              title: String(c.work_title ?? ""), part: c.part_name ?? null }
          : null
      })),
      works: (works.rows as Array<Record<string, any>>).map((w) => ({
        id: Number(w.id), code: w.work_code ?? null, title: String(w.title),
        conditionCount: Number(w.condition_count), activeCount: Number(w.active_count)
      }))
    });
  }));

  router.get("/matters", asyncRoute(async (req, res) => {
    const kind = req.query.kind as "work" | "outsourcing" | "single" | undefined;
    const parent = req.query.parentId === undefined ? undefined
      : req.query.parentId === "" || req.query.parentId === "null" ? null
      : Number(req.query.parentId);
    res.json({ matters: await matters.list({
      keyword: String(req.query.q ?? ""),
      kind: kind && ["work", "outsourcing", "single"].includes(kind) ? kind : undefined,
      openOnly: req.query.open === "1",
      parentId: parent === undefined || (parent !== null && !Number.isFinite(parent)) ? undefined : parent
    }) });
  }));

  // 案件の統合（A-029）。下見 → 実行 → 取り消し。/matters/:id より前に置く。
  const matterMergeSchema = z.object({
    fromId: z.coerce.number().int().positive(),
    intoId: z.coerce.number().int().positive(),
    acknowledge: z.coerce.boolean().optional()
  });
  router.get("/matters/merge/preview", asyncRoute(async (req, res) => {
    const { fromId, intoId } = matterMergeSchema.parse(req.query ?? {});
    res.json(await matterMerge.preview(fromId, intoId));
  }));
  router.post("/matters/merge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { fromId, intoId, acknowledge } = matterMergeSchema.parse(req.body ?? {});
      res.json(await matterMerge.merge(fromId, intoId, actor(res), { acknowledge: acknowledge === true }));
    }));
  router.post("/matters/:id/unmerge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterMerge.unmerge(Number(req.params.id), actor(res)));
    }));

  /**
   * 繋がりの整理。案件を軸に条件（改訂の全版）・実績・文書・支払を一式で返し、
   * 機械的に見つかる不整合を名指しする。直す操作は既存の API で行う。
   */
  router.get("/matters/:id/graph", asyncRoute(async (req, res) => {
    res.json(await matterGraph.graph(Number(req.params.id)));
  }));

  router.get("/matters/:id", asyncRoute(async (req, res) => {
    const matter = await matters.find(Number(req.params.id));
    if (!matter) return res.status(404).json({ error: "案件が見つかりません" });
    res.json(matter);
  }));

  router.post("/matters/:id/drive-folder",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterFolders.ensure(Number(req.params.id), actor(res)));
    }));

  // 案件から Backlog の課題を立てる。受信側が案件を特定するための
  // 紐づけ（matter_links）はここでしか作られない。
  const backlogSchema = z.object({ note: z.string().trim().max(2000).optional() });
  router.post("/matters/:id/backlog",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { note } = backlogSchema.parse(req.body ?? {});
      res.json(await backlog.createIssue(Number(req.params.id), actor(res), { note }));
    }));

  // Backlog で先に立っている課題を案件に繋ぐ。移行前から Backlog で
  // 進めている案件は、こちらから立てる余地がない。
  const backlogLinkSchema = z.object({ issueKey: z.string().trim().min(3).max(60) });
  router.post("/matters/:id/backlog/link",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { issueKey } = backlogLinkSchema.parse(req.body ?? {});
      res.json(await backlog.link(Number(req.params.id), issueKey, actor(res)));
    }));

  // 間違った課題に繋いだときの直し方。課題そのものは消さない。
  router.delete("/matters/:id/backlog/:issueKey",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await backlog.unlink(
        Number(req.params.id), String(req.params.issueKey), actor(res)));
    }));

  // 案件の進み具合。段階は保存せず、揃っているものから導く。
  // 案件台帳（docs/v3-matter-task-unification.md §7）。一覧・案件 1 件・工程（見えている行の分だけ）。
  const matterLedger = new MatterLedgerService(database, matterLinks);
  const ledgerQuery = z.object({
    status: z.enum(["todo", "open", "waiting", "blocked", "late", "done", "all"]).optional(),
    scale: z.enum(["light", "full"]).optional(),
    owner: z.coerce.number().int().positive().optional(),
    q: z.string().trim().max(200).optional()
  });
  router.get("/matter-ledger", asyncRoute(async (req, res) => {
    const q = ledgerQuery.parse(req.query ?? {});
    res.json(await matterLedger.list({ status: q.status ?? null, scale: q.scale ?? null,
                                       ownerStaffId: q.owner ?? null, q: q.q ?? null }));
  }));
  router.get("/matter-ledger/stages", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map(Number).filter((x) => Number.isInteger(x) && x > 0);
    res.json({ stages: await matterLedger.stages(ids) });
  }));
  router.get("/matter-ledger/:id", asyncRoute(async (req, res) => {
    res.json(await matterLedger.find(Number(req.params.id)));
  }));

  router.get("/matters/:id/flow", asyncRoute(async (req, res) => {
    res.json(await matterLinks.flow(Number(req.params.id)));
  }));

  /**
   * 工程表。条件1本を1行に、予定・発注書・実績・検収書・支払を畳んで返す。
   * 段ごとに引くと、条件36本の案件で問い合わせが200回近くになる。
   */
  // 作品台帳の「条件ごと」：作品 1 点の条件を案件をまたいで 1 行ずつ（列は案件の工程表と同じ）。
  router.get("/works/:id/grid", asyncRoute(async (req, res) => {
    res.json({ rows: await new MatterGridService(database).rowsForWork(Number(req.params.id)) });
  }));

  // マップの「契約のみ（条件なし）」の帯（matters/contract-band.ts）。案件・取引先・作品の切り口で同じ形。
  const contractBand = new ContractBandService(database);
  router.get("/matters/:id/contracts", asyncRoute(async (req, res) => {
    res.json({ rows: await contractBand.rows({ matterId: Number(req.params.id) }) });
  }));
  router.get("/parties/:id/contracts", asyncRoute(async (req, res) => {
    res.json({ rows: await contractBand.rows({ partyId: Number(req.params.id) }) });
  }));
  router.get("/works/:id/contracts", asyncRoute(async (req, res) => {
    res.json({ rows: await contractBand.rows({ workId: Number(req.params.id) }) });
  }));
  // 選んだ条件を作品に入れる（途中から作品を立ててカテゴライズする。conditions/work-assign.ts）。
  router.post("/conditions/assign-work", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        workId: z.coerce.number().int().positive()
      }).parse(req.body ?? {});
      res.json(await new ConditionWorkService(database).assign(b.conditionIds, b.workId, actor(res)));
    }));

  // 作業台の「取引先」の切り口：取引先 1 社の条件を案件をまたいで 1 行ずつ（列は案件の工程表と同じ）。
  router.get("/parties/:id/grid", asyncRoute(async (req, res) => {
    res.json({ rows: await new MatterGridService(database).rowsForParty(Number(req.params.id)) });
  }));

  router.get("/matters/:id/grid", asyncRoute(async (req, res) => {
    const grid = new MatterGridService(database);
    const id = Number(req.params.id);
    const [rows, parties] = await Promise.all([grid.rows(id), grid.parties(id)]);
    res.json({ rows, parties });
  }));

  /**
   * 金額の直し。条件と、そこから出した文書・実績・支払の食い違いだけを集める。
   *
   * matterId を付けるとその案件の中だけ。付けなければ全社（念のための確認）。
   * 判定は工程表の札と同じ drift.ts。
   */
  /**
   * 取り残しの件数だけ。ホームの札に出す。
   *
   * 一覧と同じ組み立てをするので、ホームの /summary に混ぜると他の数字まで
   * 待たされる（実データで 0.02 秒が 0.17 秒になった）。別に引いて、札だけ
   * あとから埋まるようにする。
   */
  router.get("/drift/count", asyncRoute(async (_req, res) => {
    res.json({ count: (await new DriftService(database).rows(null)).length });
  }));

  router.get("/drift", asyncRoute(async (req, res) => {
    const raw = String(req.query.matterId ?? "").trim();
    const matterId = raw === "" ? null : Number(raw);
    if (matterId !== null && !Number.isInteger(matterId)) {
      throw new DomainError("VALIDATION", "案件の指定が正しくありません");
    }
    const service = new DriftService(database);
    const [rows, drafts] = await Promise.all([service.rows(matterId), service.drafts(matterId)]);
    res.json({ rows, drafts });
  }));

  // 案件に条件・文書を繋ぐ。読む処理はあったが書く処理が無く、
  // 案件の条件タブは常に空だった。
  // まとめて繋げる。1件ずつしか送れず、10本の条件を付けるのに10回押していた。
  const attachSchema = z.object({
    conditionId: z.number().int().positive().optional(),
    // 出版は作品 80 点・条件 170 本で1案件になる。
    conditionIds: z.array(z.number().int().positive()).max(500).optional()
  }).refine((v) => v.conditionId !== undefined || (v.conditionIds?.length ?? 0) > 0,
    { message: "条件を選んでください" });
  router.post("/matters/:id/conditions",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = attachSchema.parse(req.body ?? {});
      const ids = input.conditionIds?.length ? input.conditionIds : [input.conditionId as number];
      res.json(await matterLinks.attachConditions(Number(req.params.id), ids, actor(res)));
    }));

  router.delete("/matters/:id/conditions/:conditionId",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterLinks.detachCondition(
        Number(req.params.id), Number(req.params.conditionId), actor(res)));
    }));

  /**
   * 条件の側から案件に付ける。案件が無ければその場で作る。
   *
   * 繋ぐ操作が案件の画面にしか無かったので、条件を作った直後に付けられず、
   * 付いていない条件が溜まっていた。参照の向きは変えない（案件→条件）。
   */
  const conditionMatterSchema = z.object({
    matterId: z.coerce.number().int().positive().nullable().optional(),
    title: z.string().trim().max(200).optional(),
    // この条件から出した文書のうち、まだ案件が無いものも一緒に寄せる。
    withDocuments: z.boolean().default(true)
  });
  router.post("/conditions/:id/matters",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = conditionMatterSchema.parse(req.body ?? {});
      res.status(201).json(await matterLinks.linkFromCondition(
        Number(req.params.id), input, actor(res)));
    }));

  router.delete("/conditions/:id/matters/:matterId",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterLinks.detachCondition(
        Number(req.params.matterId), Number(req.params.id), actor(res)));
    }));

  // mode：attach（この案件の文書に。他の案件に付いていれば CONFLICT）／reference（参照。元の案件に残す）／move（付け替え）
  const attachDocSchema = z.object({ documentId: z.number().int().positive(), mode: z.enum(["attach", "reference", "move"]).optional() });
  router.post("/matters/:id/documents",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { documentId, mode } = attachDocSchema.parse(req.body ?? {});
      res.json(await matterLinks.attachDocument(Number(req.params.id), documentId, actor(res), mode ?? "attach"));
    }));
  // 文書を契約の記録に繋ぐ（基本契約書を「既にある文書」として使うとき。案件には付けない）。
  router.post("/agreements/:id/documents", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { documentId } = z.object({ documentId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await agreements.attachDocument(Number(req.params.id), documentId, actor(res)));
    }));

  router.delete("/matters/:id/documents/:documentId",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterLinks.detachDocument(
        Number(req.params.id), Number(req.params.documentId), actor(res)));
    }));

  // 取引モデルごとに使える条件の種類と、進め方の選択肢。
  // 取引モデルが「何を扱うか」、進め方が「どうやって文書を作るか」を決める。
  router.get("/matter-kinds", (_req, res) => {
    res.json({ kinds: CONDITION_KINDS_BY_MATTER, documentStyles: DOCUMENT_STYLES });
  });

  router.get("/matters/:id/drive-files", asyncRoute(async (req, res) => {
    res.json({ files: await matterFolders.listFiles(Number(req.params.id)) });
  }));

  // ---- 条件 ----
  router.get("/conditions", asyncRoute(async (req, res) => {
    // id を並べて引く（文書の画面で、作者の条件の一覧から選んだ条件を載せる）。一覧の形で返す。
    if (typeof req.query.ids === "string") {
      const ids = [...new Set(req.query.ids.split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v > 0))].slice(0, 500);
      return res.json({ conditions: await conditions.findMany(ids) });
    }
    const direction = req.query.direction as "in" | "out" | undefined;
    res.json({ conditions: await conditions.list({
      keyword: String(req.query.q ?? ""),
      direction: direction === "in" || direction === "out" ? direction : undefined,
      kind: req.query.kind ? String(req.query.kind) : undefined,
      workId: req.query.workId ? Number(req.query.workId) : undefined,
      // 案件。文書の作成フォームの「この案件の条件だけ」が渡す。受けていなかったので全社の条件が並んでいた。
      matterId: req.query.matterId ? Number(req.query.matterId) : undefined,
      // 相手先（統合を辿る）。取引を進める（支払）で相手の条件を並べる。
      counterpartyId: req.query.counterpartyId ? Number(req.query.counterpartyId) : undefined,
      // 出版の条件書は作品 80 点・条件 170 本で1通になる。既定の 200 では
      // 台帳の新しい順に切られて、載せたい条件が候補に出てこない。
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      includeVoid: String(req.query.void ?? "") === "1"
    }) });
  }));

  // 許諾期間の入っていない条件に「3 年・3 年ごとに自動更新」を入れ、決定済みの条件書を訂正版で出し直す。
  // 試算してから直す。conditions/term-default.ts。/conditions/:id より前に置く（:id に取られる）。
  const termDefault = new TermDefaultService(database, {
    reissue: (id, reason, who) => issues.reissue(id, reason, who),
    issue: (id, who, extra) => issues.issue(id, who, extra)
  });
  router.get("/conditions/term-default", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await termDefault.preview());
  }));
  router.post("/conditions/term-default", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(2000) }).parse(req.body ?? {});
      res.status(201).json(await termDefault.run(input.conditionIds, actor(res)));
    }));
  // 通知先の空いた契約書（出版の基本契約書・条件書）を、通知先を入れて訂正版で出し直す。documents/notice-fill.ts
  const noticeFill = new NoticeFillService(database, {
    reissue: (id, reason, who) => issues.reissue(id, reason, who),
    issue: (id, who, extra) => issues.issue(id, who, extra)
  });
  const staffIdOf = (v: unknown) => z.coerce.number().int().positive().nullable().optional().parse(v === "" ? null : v) ?? null;
  router.get("/notice-fill", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await noticeFill.preview(staffIdOf(req.query.ownerStaffId)));
  }));
  // 文書 1 枚の確認（送る流れの ③ 確かめる）：通知先・担当者の欄が空いていないか。
  router.get("/documents/:id/notice-check", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await noticeFill.previewOne(Number(req.params.id), staffIdOf(req.query.ownerStaffId)));
  }));
  router.post("/notice-fill", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        documentIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        ownerStaffId: z.coerce.number().int().positive().nullable().optional()
      }).parse(req.body ?? {});
      res.json(await noticeFill.run(input.documentIds, input.ownerStaffId ?? null, actor(res)));
    }));
  router.get("/conditions/term-default/reissue", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await termDefault.reissueTargets());
  }));
  router.post("/conditions/term-default/reissue", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        documentIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        reason: z.string().trim().max(500).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await termDefault.reissue(input.documentIds, actor(res), input.reason));
    }));
  /**
   * 条件を CSV で書き出す。見出しは取込（license_conditions）と同じなので、
   * 書き出して直してそのまま取り込める。絞り込みは一覧と同じものを受ける。
   *
   * ※ router.get("/conditions/:id") より前に置くこと。後ろだと :id="export"
   *    として扱われて 404 になる。
   */
  router.get("/conditions/export", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    // 種類の群（license＝利用許諾 / service＝業務委託など）。列が違うので別々に出す。
    const group = String(req.query.group ?? "license") === "service" ? "service" : "license";
    const csv = await conditionExport.run({
      group,
      keyword: String(req.query.q ?? ""),
      direction: req.query.direction as "in" | "out" | undefined,
      kind: req.query.kind ? String(req.query.kind) : undefined,
      workId: req.query.workId ? Number(req.query.workId) : undefined,
      matterId: req.query.matterId ? Number(req.query.matterId) : undefined,
      includeVoid: String(req.query.void ?? "") === "1",
      limit: req.query.limit ? Number(req.query.limit) : undefined
    });
    const day = new Date().toISOString().slice(0, 10);
    res.type("text/csv; charset=utf-8")
       .set("Content-Disposition", `attachment; filename="conditions-${group}-${day}.csv"`)
       // Excel が UTF-8 と分かるように BOM を付ける（無いと日本語が化ける）。
       .send(`\ufeff${csv}`);
  }));

  // 選んだ条件の取り分（共著。A-068）。文書作成で「受取人」を選ぶ材料。:id より前に置く。
  /**
   * 文書の作成フォーム用：選んだ条件のうち「初版の利用許諾料を委託報酬として支払済み」の利用許諾条件と、
   * その対価を兼ねる明細（台帳の対応）。明細の行ごとの「対象」スイッチの初期値に使う（A-085）。
   */
  router.get("/conditions/fee-covers", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
    if (!ids.length) { res.json({ licenses: [] }); return; }
    // 発注書に載る利用許諾条件は、選んだ委託料の行と同じ相手先・作品のもの（文書の文脈と同じ引き方）。
    // 利用許諾条件そのものを選んでいなくても出るように、選んだ条件の 相手先 × 作品 で引く。
    const r = await database.query(
      `WITH picked AS (SELECT id, counterparty_id, work_id FROM conditions WHERE id = ANY($1::bigint[]))
       SELECT c.id, c.condition_no, c.name, c.usage_type,
              COALESCE((SELECT array_agg(f.service_condition_id ORDER BY f.service_condition_id)
                          FROM condition_fee_covers f WHERE f.license_condition_id = c.id), '{}') AS covers
         FROM conditions c
        WHERE c.kind = 'license' AND c.license_fee_basis = 'in_lieu' AND c.status IN ('active', 'draft', 'scheduled')
          AND (c.id IN (SELECT id FROM picked)
               OR EXISTS (SELECT 1 FROM picked p WHERE p.counterparty_id = c.counterparty_id AND p.work_id = c.work_id))
        ORDER BY c.id`, [ids]);
    res.json({ licenses: r.rows.map((row: any) => ({
      id: Number(row.id), conditionNo: row.condition_no ?? null, name: String(row.name ?? ""), usageType: row.usage_type ?? null,
      covers: ((row.covers ?? []) as unknown[]).map(Number)
    })) });
  }));

  router.get("/conditions/shares", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    const out = [];
    for (const id of ids) {
      out.push({ id, shares: await loadShares(database, id), distribution: await loadDistribution(database, id) });
    }
    // 条件の相手先（代表）。条件書の受取人の欄から、代表その人を外すのに使う（代表宛ては「相手先宛て」）。
    const owners = ids.length
      ? (await database.query("SELECT id, counterparty_id FROM conditions WHERE id = ANY($1::bigint[])", [ids])).rows as Array<{ id: unknown; counterparty_id: unknown }>
      : [];
    const ownerOf = new Map(owners.map((o) => [Number(o.id), o.counterparty_id == null ? null : Number(o.counterparty_id)]));
    res.json({ conditions: out.map((c) => ({ ...c, counterpartyId: ownerOf.get(c.id) ?? null })) });
  }));

  /**
   * 業務委託の条件と、付随する利用許諾条件（2026-12-05）。受注者帰属の委託料には、同じ作品 × 受注者の利用許諾条件（IN）が付く
   * （発注書の「利用許諾条件」の表と同じ引き方。初版の利用許諾料を兼ねる対応 condition_fee_covers も）。
   * 委託料の画面では付随する利用許諾条件を、利用許諾条件の画面では対象の委託料を並べる。
   */
  router.get("/conditions/:id/companions", asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const r = await database.query(
      `WITH me AS (SELECT id, kind, direction, work_id, counterparty_id, deliverable_ownership FROM conditions WHERE id = $1)
       SELECT c.id, c.condition_no, c.name, c.kind, c.status, c.usage_type, c.license_fee_basis, c.deliverable_ownership,
              c.rate_ppm, c.flat_amount,
              EXISTS (SELECT 1 FROM condition_fee_covers f
                       WHERE (f.license_condition_id = c.id AND f.service_condition_id = me.id)
                          OR (f.service_condition_id = c.id AND f.license_condition_id = me.id)) AS covers
         FROM conditions c, me
        WHERE c.id <> me.id AND c.status IN ('active', 'draft', 'scheduled')
          AND (
            -- 委託料（受注者帰属）→ 同じ作品 × 受注者の利用許諾条件（IN）
            (me.kind = 'service' AND c.kind = 'license' AND c.direction = 'in'
             AND ((me.deliverable_ownership = 'contractor' AND c.work_id = me.work_id AND c.counterparty_id = me.counterparty_id)
                  OR EXISTS (SELECT 1 FROM condition_fee_covers f WHERE f.license_condition_id = c.id AND f.service_condition_id = me.id)))
            -- 利用許諾条件（IN）→ 同じ作品 × 受注者の受注者帰属の委託料
            OR (me.kind = 'license' AND me.direction = 'in' AND c.kind = 'service'
             AND ((c.deliverable_ownership = 'contractor' AND c.work_id = me.work_id AND c.counterparty_id = me.counterparty_id)
                  OR EXISTS (SELECT 1 FROM condition_fee_covers f WHERE f.service_condition_id = c.id AND f.license_condition_id = me.id))))
        ORDER BY c.condition_no NULLS LAST, c.id
        LIMIT 50`, [id]);
    res.json({ companions: (r.rows as Array<Record<string, any>>).map((x) => ({
      id: Number(x.id), conditionNo: x.condition_no ?? null, name: String(x.name ?? ""), kind: String(x.kind), status: String(x.status),
      usageType: x.usage_type ?? null, licenseFeeBasis: x.license_fee_basis ?? null, covers: x.covers === true,
      // 計算方法の呼び名（一括・一括＋ロイヤリティ・ロイヤリティ・業務委託料に含む）。利用許諾条件だけ。
      feeLabel: String(x.kind) === "license" ? licenseFeeKindLabel({
        licenseFeeBasis: x.license_fee_basis ?? null,
        ratePct: x.rate_ppm == null ? null : Number(x.rate_ppm) / 10000,
        flatAmount: x.flat_amount == null ? null : Number(x.flat_amount) }) : null
    })) });
  }));

  router.get("/conditions/:id", asyncRoute(async (req, res) => {
    const detail = await conditions.find(Number(req.params.id));
    if (!detail) return res.status(404).json({ error: "条件が見つかりません" });
    // 更新履歴。自分の規則が無ければ親の契約の規則を借りる。契約が解除されていれば同じ日で切れる。
    const parentAgreement = detail.agreementId ? (await agreements.find(detail.agreementId))?.agreement ?? null : null;
    const termEvents = (await agreements.eventsFor(database, "condition", [detail.id])).get(detail.id) ?? [];
    const history = termHistory(termInputForCondition(detail, parentAgreement, termEvents));
    // OUT条件なら、作品の権利包絡と照合した結果を添える。
    let envelopeCheck = null;
    if (detail.direction === "out" && detail.work) {
      const envelope = await works.envelope(detail.work.id);
      if (envelope) envelopeCheck = { envelope, check: checkAgainstEnvelope(detail, envelope) };
    }
    res.json({ ...detail, envelopeCheck, termHistory: history });
  }));

  const reasonSchema = z.object({ reason: z.string().trim().min(1).max(1000) });
  router.post("/documents/:id/void", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await issues.void(Number(req.params.id), reason, actor(res)));
    }));
  /**
   * 無効化を取り消す。
   *
   * 無効化は取り違えると相手に出した記録が消える操作なのに、戻す道が
   * 無かった。同じ業務を複数人に出した検収書は明細が完全に同じで、違うのは
   * 相手先・発注番号・振込先だけ。明細だけを見て重複と判じると、本物を
   * 消してしまう（実際に3枚消した）。
   */
  router.post("/documents/:id/unvoid", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await issues.unvoid(Number(req.params.id), reason, actor(res)));
    }));
  // 作り直し。間違った条件を指していたときは、ここで差し替える。
  // 発行済みの文書自体は書き換えない（出したものの記録なので）。
  const reissueSchema = reasonSchema.extend({
    conditionIds: z.array(z.number().int().positive()).max(500).optional()
  });
  router.post("/documents/:id/reissue", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, conditionIds } = reissueSchema.parse(req.body ?? {});
      res.status(201).json(await issues.reissue(
        Number(req.params.id), reason, actor(res), conditionIds));
    }));

  /**
   * 下敷きにして次を作る。発注書から検収書、契約書から覚書、同じ発注のもう1枚。
   * 前の文書は退かない（訂正版とは別の入口）。
   */
  const deriveSchema = z.object({
    templateKey: z.string().trim().min(1).max(60).nullable().optional(),
    conditionIds: z.array(z.coerce.number().int().positive()).max(200).optional()
  });
  router.post("/documents/:id/derive", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = deriveSchema.parse(req.body ?? {});
      res.status(201).json(await issues.derive(Number(req.params.id), input, actor(res)));
    }));

  /**
   * 発注書から検収書・役務提供完了通知書を作る（documents/from-order.ts）。
   * 載せる条件は発注書に結んだ条件だけ。実費・手数料は、かかった／かからなかったを入れて実額だけを載せる。
   */
  const orderSettlement = new OrderSettlementService(database);
  router.get("/orders/search", asyncRoute(async (req, res) => {
    res.json({ orders: await orderSettlement.search(String(req.query.q ?? "")) });
  }));
  router.get("/orders/:id/settlement-plan", asyncRoute(async (req, res) => {
    res.json(await orderSettlement.plan(Number(req.params.id)));
  }));
  const orderDraftSchema = z.object({
    templateKey: z.enum(["inspection_certificate", "service_completion_notice", "intl_inspection_certificate"]).nullable().optional(),
    eventIds: z.array(z.coerce.number().int().positive()).max(500).default([]),
    extras: z.array(z.object({
      conditionId: z.coerce.number().int().positive().nullable(),
      kind: z.enum(["expense", "fee"]),
      name: z.string().trim().max(200).default(""),
      status: z.enum(["incurred", "skip", "none"]),
      amount: z.coerce.number().int().min(0).nullable().optional(),
      spentOn: z.string().date().nullable().optional(),
      remarks: z.string().trim().max(1000).nullable().optional()
    })).max(100).default([])
  });
  const settlementDraft = async (plan: Awaited<ReturnType<typeof orderSettlement.plan>>, body: unknown, who: string) => {
    const draft = draftInputFromOrder(plan, orderDraftSchema.parse(body ?? {}));
    const made = await issues.createDraft({
      templateKey: draft.templateKey, conditionIds: draft.conditionIds,
      matterId: draft.matterId, agreementId: draft.agreementId, manualInputs: draft.manualInputs
    }, who);
    return { id: made.id, templateKey: draft.templateKey, conditionIds: draft.conditionIds, eventIds: draft.eventIds };
  };
  router.post("/orders/:id/settlement-draft", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      orderDraftSchema.parse(req.body ?? {});
      res.status(201).json(await settlementDraft(await orderSettlement.plan(Number(req.params.id)), req.body, actor(res)));
    }));
  // 単体契約（業務委託契約書に条件が直接付いたもの）から検収書・役務提供完了通知書を作る。中身は発注書からと同じ。
  router.get("/agreements/:id/settlement-plan", asyncRoute(async (req, res) => {
    res.json(await orderSettlement.planForAgreement(Number(req.params.id)));
  }));
  router.post("/agreements/:id/settlement-draft", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      orderDraftSchema.parse(req.body ?? {});
      res.status(201).json(await settlementDraft(await orderSettlement.planForAgreement(Number(req.params.id)), req.body, actor(res)));
    }));

  // 日次の点検。画面を開かないと気づけないものを決まった時刻に洗い出す。
  // Cloud Scheduler から叩く。通知はゲートを通すので、off なら送らない。
  const jobSchema = z.object({
    notifyChannel: z.enum(["slack", "gmail"]).optional(),
    notifyTo: z.string().trim().max(300).optional()
  });
  router.post("/jobs/daily", requireRole("admin"),
    asyncRoute(async (req, res) => {
      res.json(await dailyJob.run(jobSchema.parse(req.body ?? {})));
    }));
  // 洗い出しだけ見る（通知しない）。画面から今の状態を確かめるのに使う。
  router.get("/jobs/daily/preview", asyncRoute(async (_req, res) => {
    res.json(await dailyJob.run());
  }));

  // 納期アラート。定期実行は /internal/jobs/delivery-alert（Cloud Scheduler、平日朝）。
  router.post("/jobs/delivery-alert", requireRole("admin"),
    asyncRoute(async (_req, res) => { res.json(await deliveryAlertJob.run()); }));
  // 今日なら何を誰に送るか（送らない）。設定画面の確認用。
  router.get("/jobs/delivery-alert/preview", requireRole("admin", "legal"),
    asyncRoute(async (_req, res) => { res.json(await deliveryAlertJob.run({ preview: true })); }));

  // ---- 依頼者の資料アップロード（A-055）----
  // 依頼者に渡す署名付きリンク（30 日有効）と、上がった資料の一覧。
  // アップロードそのものは /internal/upload（依頼者は V3 に入れないので認証の外）。
  for (const [path, target] of [["intake", "r"], ["matters", "m"]] as const) {
    router.get(`/${path}/:id/uploads`, asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      res.json({ uploads: await uploads.list(target === "m" ? { matterId: id } : { requestId: id }) });
    }));
    router.post(`/${path}/:id/upload-link`, requireRole("admin", "legal"),
      asyncRoute(async (req, res) => { res.json(uploads.link(target, Number(req.params.id))); }));
  }

  // ---- 依頼の受付箱（docs/v3-request-inbox.md）----
  // 届いた依頼は案件にせず受付箱に入れ、法務が受け付けたときに案件を立てる（繋ぐ）。
  router.get("/intake/counts", asyncRoute(async (_req, res) => {
    res.json(await intakeRepo.counts());
  }));
  router.get("/intake", asyncRoute(async (req, res) => {
    const tab = String(req.query.state ?? "new");
    if (!["new", "on_hold", "updated", "all", "direct"].includes(tab)) {
      throw new DomainError("VALIDATION", "state は new / on_hold / updated / all / direct のいずれかです");
    }
    res.json({ items: await intakeRepo.list(tab as IntakeTab) });
  }));
  router.get("/intake/:id", asyncRoute(async (req, res) => {
    res.json(await intakeRepo.find(Number(req.params.id)));
  }));
  // 依頼の原票を別タブで見る（読むだけの 1 枚）。作業テーブルで条件明細を登録しながら見比べる。
  router.get("/intake/:id/view", asyncRoute(async (req, res) => {
    const d = await intakeRepo.find(Number(req.params.id));
    res.type("html").send(intakeViewHtml({ request: d.request, replies: d.replies, conditions: d.conditions }));
  }));
  const intakeKind = z.enum(["work", "outsourcing", "single"]);
  const intakeDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();
  const intakeManualSchema = z.object({
    title: z.string().trim().min(1).max(300),
    kind: intakeKind.nullable().optional(),
    detail: z.string().trim().max(8000).nullable().optional(),
    counterpartyName: z.string().trim().max(300).nullable().optional(),
    dueOn: intakeDate,
    requesterName: z.string().trim().max(200).nullable().optional(),
    requesterSlackId: z.string().trim().max(40).nullable().optional()
  });
  router.post("/intake", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.createManual(intakeManualSchema.parse(req.body ?? {}), actor(res)));
    }));
  const intakeAcceptSchema = z.object({
    mode: z.enum(["new", "existing", "direct"]),
    // 軽微（デイリータスク）のときだけ使う。検収書・計算書は対象の番号から条件を引き当てる。
    purpose: z.enum(["inspection", "royalty", "template", "other"]).nullable().optional(),
    targetDocNo: z.string().trim().max(100).nullable().optional(),
    conditionIds: z.array(z.coerce.number().int().positive()).max(50).nullable().optional(),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    // 案件にせず処理のときは依頼の内容から決まるので要らない。
    kind: intakeKind.optional(),
    title: z.string().trim().max(300).nullable().optional(),
    counterpartyId: z.coerce.number().int().positive().nullable().optional(),
    ownerStaffId: z.coerce.number().int().positive().nullable().optional(),
    dueOn: intakeDate,
    // 依頼者（事業部の担当者）のメール。空なら依頼から当てる。
    requesterEmail: z.string().trim().max(200).nullable().optional()
  });
  router.post("/intake/:id/accept", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = intakeAcceptSchema.parse(req.body ?? {});
      if (input.mode !== "direct" && !input.kind) {
        throw new DomainError("VALIDATION", "依頼の種類を選んでください");
      }
      res.json(await intakeRequests.accept(
        Number(req.params.id), { ...input, kind: input.kind ?? "single" }, actor(res)));
    }));
  // ---- デイリータスクにした依頼（A-058・A-064）の繋ぎ：文書・許諾料の回 ----
  // 担当・期日・状態・完了は作業テーブル（/tasks/:id）で扱う。
  router.post("/intake/:id/documents", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        documentId: z.coerce.number().int().positive().nullable().optional(),
        documentNo: z.string().trim().max(100).nullable().optional()
      }).parse(req.body ?? {});
      if (!input.documentId && !input.documentNo) throw new DomainError("VALIDATION", "文書番号を入れてください");
      res.json(await intakeRequests.linkDocument(Number(req.params.id), input, actor(res)));
    }));
  // 条件明細を依頼に繋ぐ（作業テーブルから。登録した条件・この相手先の既存の条件）。
  router.post("/intake/:id/conditions", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(100) }).parse(req.body ?? {});
      res.json(await intakeRequests.linkConditions(Number(req.params.id), input.conditionIds, actor(res)));
    }));
  router.delete("/intake/:id/documents/:documentId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.unlinkDocument(
        Number(req.params.id), Number(req.params.documentId), actor(res)));
    }));
  // 許諾料の回に繋ぐ・外す（A-060）。回は予定明細の行か実績で指す。
  const roundLinkSchema = z.object({
    scheduleIds: z.array(z.coerce.number().int().positive()).max(100).optional(),
    eventIds: z.array(z.coerce.number().int().positive()).max(100).optional()
  });
  router.post("/intake/:id/rounds", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.linkRounds(Number(req.params.id), roundLinkSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.post("/intake/:id/rounds/unlink", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.linkRounds(Number(req.params.id), roundLinkSchema.parse(req.body ?? {}), actor(res), true));
    }));
  router.post("/intake/:id/duplicate", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { duplicateOfId } = z.object({ duplicateOfId: z.coerce.number().int().positive() })
        .parse(req.body ?? {});
      res.json(await intakeRequests.duplicate(Number(req.params.id), duplicateOfId, actor(res)));
    }));
  router.post("/intake/:id/hold", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, until } = z.object({
        reason: z.string().trim().min(1).max(2000), until: intakeDate
      }).parse(req.body ?? {});
      res.json(await intakeRequests.hold(Number(req.params.id), reason, until ?? null, actor(res)));
    }));
  router.post("/intake/:id/dismiss", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = z.object({ reason: z.string().trim().min(1).max(2000) }).parse(req.body ?? {});
      res.json(await intakeRequests.dismiss(Number(req.params.id), reason, actor(res)));
    }));
  router.post("/intake/:id/reopen", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.reopen(Number(req.params.id), actor(res)));
    }));
  router.post("/intake/:id/seen", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await intakeRequests.markSeen(Number(req.params.id), actor(res)));
    }));
  router.get("/matters/:id/intake", asyncRoute(async (req, res) => {
    res.json({ items: await intakeRepo.forMatter(Number(req.params.id)) });
  }));

  // ---- 作業テーブル（A-064）。デイリータスクの一覧・件数・詳細と、作業の状態変更・案件に移す ----
  // 案件の中の作業の一覧は案件の詳細（GET /matters/:id の tasks）。状態の変更はここを共用する。
  const assigneeOf = (q: unknown) => {
    const n = Number(q);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  router.get("/tasks/counts", asyncRoute(async (req, res) => {
    res.json(await dailyTasks.counts(assigneeOf(req.query.assignee)));
  }));
  router.get("/tasks", asyncRoute(async (req, res) => {
    const tab = String(req.query.tab ?? "open");
    if (!["open", "wait", "late", "done", "all"].includes(tab)) {
      throw new DomainError("VALIDATION", "tab は open / wait / late / done / all のいずれかです");
    }
    res.json({ items: await dailyTasks.list(tab as DailyTab, assigneeOf(req.query.assignee)) });
  }));
  router.get("/tasks/:id", asyncRoute(async (req, res) => {
    res.json(await dailyTasks.find(Number(req.params.id)));
  }));
  const taskPatchSchema = z.object({
    status: z.enum(["todo", "doing", "blocked", "done"]).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    assigneeStaffId: z.coerce.number().int().positive().nullable().optional(),
    dueOn: intakeDate,
    // 依頼者のメール（元の依頼に持つ）。文書のメールの下書きの宛先になる。
    requesterEmail: z.string().trim().max(200).nullable().optional(),
    // 作業のメモ。途中経過・相手とのやり取りの覚え。
    memo: z.string().max(8000).nullable().optional()
  });
  router.patch("/tasks/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await taskWrites.update(Number(req.params.id), taskPatchSchema.parse(req.body ?? {}), actor(res)));
    }));
  const taskMoveSchema = z.object({
    mode: z.enum(["new", "existing"]),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    kind: intakeKind.nullable().optional(),
    title: z.string().trim().max(300).nullable().optional(),
    ownerStaffId: z.coerce.number().int().positive().nullable().optional()
  });
  router.post("/tasks/:id/move", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await taskWrites.moveToMatter(Number(req.params.id), taskMoveSchema.parse(req.body ?? {}), actor(res)));
    }));
  // Backlog を読みに行く。手で1回動かして結果を見るためのもの。
  // 定期実行は /internal/jobs/backlog-pull（Cloud Scheduler）。
  router.post("/jobs/backlog-pull", requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const since = (req.body ?? {}).since;
      res.json(await backlogPull.run({ since: typeof since === "string" && since ? since : null }));
    }));

  // 工程の節目を依頼者に知らせる。手で1回動かして結果を見るためのもの。
  // 定期実行は /internal/jobs/flow-notice（Cloud Scheduler）。
  // 決定済みで PDF をまだ置いていない文書を描いて置く（A-065 の入れ始めに古い文書ぶんを埋める）。
  router.post("/jobs/pdf-warm", requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
      const ids = await pdfs.missing(limit);
      const done: number[] = []; const failed: number[] = [];
      for (const id of ids) (await pdfs.warm(id) ? done : failed).push(id);
      res.json({ done, failed, remaining: (await pdfs.missing(1)).length > 0 });
    }));
  router.post("/jobs/flow-notice", requireRole("admin"), requireWritable,
    asyncRoute(async (_req, res) => {
      res.json(await flowNoticeJob(database, dispatch, communications, matterLinks, intakeRequests).run());
    }));

  // 受信メールの取り込み。手で1回動かして結果を見るためのもの。
  // 定期実行は /internal/jobs/mail-intake（Cloud Scheduler）。
  router.post("/jobs/mail-intake", requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const limit = Number((req.body ?? {}).limit);
      res.json(await mailJob.run({ limit: Number.isFinite(limit) ? limit : undefined }));
    }));

  // 経理提出用の帳票（V1 互換レイアウト）。列名も順番も V1 から変えない。
  const accountingSchema = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    basis: z.enum(["due", "paid"]).optional(),
    includeExported: z.coerce.boolean().optional()
  });

  // ローカル予備系へのバックアップ（ops/backup.ts）。v3 の定義と全部の表の中身、本番のアプリの版を 1 つの ZIP で。
  // 口座番号・連絡先を含む本番の写しなので admin だけ。読むだけ（予備系の読み取り専用でも落とせる）。
  router.get("/backup/download", requireRole("admin"), asyncRoute(async (_req, res) => {
    let clientBuiltAt: string | null = null;
    try {
      clientBuiltAt = statSync(fileURLToPath(new URL("../../client/index.html", import.meta.url))).mtime.toISOString();
    } catch { /* 画面を載せていない（テスト・開発）ときは空 */ }
    const backup = await buildBackup(database, {
      schema: config.databaseSchema, actor: actor(res),
      app: { gitSha: str(process.env.GIT_SHA), revision: str(process.env.APP_REVISION || process.env.K_REVISION), clientBuiltAt }
    });
    // 誰がいつ落としたかを残す（中身は書かない）。読み取り専用の予備系では書けないので、残せなくても落とす。
    try {
      await inTransaction(database, (client) => recordAudit(client, {
        actor: actor(res), action: "backup.download", targetType: "job",
        detail: { filename: backup.filename, bytes: backup.zip.length, gitSha: backup.manifest.app.gitSha,
                  tables: backup.manifest.tables.length,
                  rows: backup.manifest.tables.reduce((n, t) => n + t.rows, 0) }
      }));
    } catch { /* 読み取り専用 */ }
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-disposition", `attachment; filename="${backup.filename}"`);
    res.setHeader("cache-control", "no-store");
    res.end(Buffer.from(backup.zip));
  }));

  // 画面で中身を確かめてから出す。要確認が残ったまま出さないため。
  //
  // 氏名（カナ）に振込口座の名義カナが載る。口座の情報は admin・legal しか
  // 見られない決まりなので、この帳票も同じところで止める。
  router.get("/exports/accounting", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
    res.json(await accounting.build(accountingSchema.parse(req.query)));
  }));

  // 社内の担当者（経理提出用）を付け替える。紙（PDF）には出さない。
  // 台帳から出した計算書は案件に繋がっておらず、担当者が「未設定」の束に落ちる。
  // 書類を作り直さずに、経理提出の画面からここで担当を持たせる。
  router.put("/documents/:id/account-owner", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const { staffId } = z.object({ staffId: z.coerce.number().int().positive().nullable() }).parse(req.body ?? {});
    if (staffId !== null) {
      const found = await database.query("SELECT id FROM staff WHERE id = $1", [staffId]);
      if (!found.rows.length) throw new DomainError("NOT_FOUND", `担当者 ${staffId} が見つかりません`);
    }
    await assignAccountOwner(database, id, staffId, actor(res));
    res.json({ ok: true, staffId });
  }));

  // 相手方が付けた文書番号の控え（A-072）。当社番号とは別に持ち、引用するときに選べる。
  // 決定済みの文書にもあとから控えられる（相手方の番号は相手方の文書が届いてから分かる）。
  router.put("/documents/:id/counterparty-no", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const { counterpartyDocNo } = z.object({ counterpartyDocNo: z.string().trim().max(120).nullable() }).parse(req.body ?? {});
    const value = counterpartyDocNo?.trim() || null;
    const r = await database.query(
      `UPDATE documents SET counterparty_doc_no = $2 WHERE id = $1
       RETURNING document_no, (SELECT counterparty_doc_no FROM documents WHERE id = $1) AS before`, [id, value]);
    if (!r.rows.length) throw new DomainError("NOT_FOUND", `文書 ${id} が見つかりません`);
    await recordAudit(database, {
      actor: actor(res), action: "document.counterparty_no", targetType: "document", targetId: id,
      detail: { documentNo: (r.rows[0] as { document_no: string | null }).document_no, counterpartyDocNo: value }
    });
    res.json({ ok: true, counterpartyDocNo: value });
  }));

  // 束ね1つ分の Excel。groupKey は preview の key をそのまま渡す。
  router.get("/exports/accounting.xls", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
    const query = accountingSchema.parse(req.query);
    const result = await accounting.build(query);
    const wanted = String(req.query.groupKey ?? "");
    const groups = wanted ? result.groups.filter((g) => g.key === wanted) : result.groups;
    if (!groups.length) return res.status(404).json({ error: "対象の束がありません" });

    const breakdown = req.query.layout === "breakdown";
    // 束ごとに合計行を挟む。V1 も束ごとに1ファイルだった。
    // 内訳一覧は 1 支払 1 行のまま。経理提出用は 9 組目から続きの行へ。
    const rows = groups.flatMap((g) => [...(breakdown ? g.rows : sheetRows(g.rows)), totalRow(g)]);
    const label = breakdown ? "内訳一覧" : "経理提出用";
    const sheet = groups.length === 1
      ? `${label}_${groups[0].paymentDate || "期日未設定"}`
      : label;

    res.setHeader("content-type", `${XLS_MIME}; charset=utf-8`);
    res.setHeader("content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(xlsFilename([
        label, groups.length === 1 ? groups[0].owner : null,
        groups.length === 1 ? groups[0].paymentDate : `${query.from}_${query.to}`
      ]))}`);
    res.send(withXlsBom(toXls(sheet, breakdown ? BREAKDOWN_COLUMNS : ACCOUNTING_COLUMNS, rows)));
  }));

  /**
   * 経理提出用（V1 形式）。経理へ渡している実物と同じ形で出す。
   *   ・種別 × 個人／法人 ごとに 1 ファイル（束の中をさらに分ける）
   *   ・xlsx（シート名「検収書(個人)」、ファイル名「検収書_個人_<支払日>.xlsx」、52 列）
   *   ・withPdf=1（既定）なら各文書の PDF と一緒に zip にする。PDF を作れなかった
   *     支払は「PDF未生成.txt」に並べ、件数を X-Pdf-Failures で返す
   * 出力済みの記録はしない（画面の「出力済みにする」で別に付ける）。
   */
  const v1Schema = accountingSchema.extend({
    groupKey: z.string().min(1).max(400),
    category: z.enum(["検収書", "利用許諾料計算書"]),
    entity: z.enum(["個人", "法人"]),
    withPdf: z.enum(["1", "0"]).optional().default("1"),
    // 支払先ごとに 1 行、支払内容を 1 組（締めの回の名前）にまとめる。画面の「支払先ごとに 1 行」の印。
    merge: z.enum(["1", "0"]).optional().default("0")
  });
  router.get("/exports/accounting/v1", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
    const query = v1Schema.parse(req.query);
    const result = await accounting.build(query);
    const group = result.groups.find((g) => g.key === query.groupKey);
    if (!group) return res.status(404).json({ error: "対象の束がありません（読み込み直してください）" });
    const rows = group.rows.filter((r) => r.category === query.category && r.entity === query.entity);
    if (!rows.length) {
      return res.status(404).json({ error: `この束に${query.category}（${query.entity}）の支払はありません` });
    }

    const stem = v1FileStem(query.category, query.entity, group.paymentDate);
    // xlsx の行だけ支払先ごとにまとめる。PDF は元の支払（書類）ごとに全部入れる。
    const xlsx = buildXlsx([{
      name: v1SheetName(query.category, query.entity),
      rows: [V1_ACCOUNTING_HEADERS, ...sheetRows(query.merge === "1" ? mergeByPayee(rows) : rows).map(v1AccountingCells)]
    }]);
    const disposition = (name: string) =>
      `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    res.setHeader("cache-control", "no-store");
    if (query.withPdf === "0") {
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("content-disposition", disposition(`${stem}.xlsx`));
      return res.send(xlsx);
    }

    const entries: ZipEntry[] = [{ name: `${stem}.xlsx`, data: xlsx }];
    const missing: string[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      const label = row.documentNo ?? row.paymentNo ?? `支払${row.paymentId}`;
      if (!row.documentId) { missing.push(`${label}（元になった書類がありません）`); continue; }
      if (seen.has(row.documentId)) continue;
      seen.add(row.documentId);
      try {
        const doc = await documents.find(row.documentId);
        entries.push({
          name: `${doc?.documentNo ?? row.documentNo ?? `document-${row.documentId}`}.pdf`,
          data: await pdfs.ensure(row.documentId)
        });
      } catch {
        missing.push(`${label}（PDF を作れませんでした）`);
      }
    }
    if (missing.length) {
      entries.push({
        name: "PDF未生成.txt",
        data: Buffer.from(`PDF を同梱できなかった支払：\r\n${missing.join("\r\n")}\r\n`, "utf8")
      });
    }
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-disposition", disposition(`${stem}.zip`));
    res.setHeader("x-pdf-failures", String(missing.length));
    res.send(Buffer.from(buildZip(entries)));
  }));

  /**
   * 期間の支払を全部まとめて 1 つにする（画面の「全部まとめて」）。束（支払日 × 社内担当 × 通貨）と
   * V1 のファイル（種別 × 個人／法人 × 支払日）で二重に分かれて何本にもなるのを避ける。
   *   format=xlsx … 1 つの xlsx（layout=sheets：種別 × 個人／法人ごとのシート／one：1 シート）
   *   format=zip  … V1 の xlsx（種別 × 個人／法人 × 支払日）と全部の PDF を 1 つの zip に
   */
  const combinedSchema = accountingSchema.extend({
    format: z.enum(["xlsx", "zip"]).optional().default("zip"),
    layout: z.enum(["sheets", "one"]).optional().default("sheets"),
    withPdf: z.enum(["1", "0"]).optional().default("1"),
    // 支払先ごとに 1 行、支払内容を 1 組にまとめる（作品ごとの組を並べない）。mergeByPayee を見よ。
    merge: z.enum(["1", "0"]).optional().default("0"),
    // 社内担当で絞る（束の担当者の名前。「(担当者未設定)」も選べる）。空なら全員。
    owner: z.string().trim().max(200).optional()
  });
  router.get("/exports/accounting/combined", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
    const query = combinedSchema.parse(req.query);
    const result = await accounting.build(query);
    const rows = result.groups.filter((g) => !query.owner || g.owner === query.owner).flatMap((g) => g.rows);
    if (!rows.length) {
      return res.status(404).json({ error: query.owner ? `この期間に ${query.owner} の支払はありません` : "この期間に出す支払はありません" });
    }
    const disposition = (name: string) =>
      `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    res.setHeader("cache-control", "no-store");
    if (query.format === "xlsx") {
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("content-disposition", disposition(`経理提出用_${query.owner ? `${query.owner}_` : ""}${query.from}_${query.to}.xlsx`));
      return res.send(buildXlsx(combinedAccountingSheets(rows, query.layout, { merge: query.merge === "1" })));
    }
    const bundle = await buildAccountingBundle(rows, { pdf: async (id) => await pdfs.ensure(id) },
      { withPdf: query.withPdf !== "0", stem: `経理提出用_${query.owner ? `${query.owner}_` : ""}${query.from}_${query.to}`,
        merge: query.merge === "1" });
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-disposition", disposition(bundle.name));
    res.setHeader("x-pdf-failures", String(bundle.missing.length));
    res.send(Buffer.from(bundle.data));
  }));

  const markSchema = z.object({ paymentIds: z.array(z.number().int().positive()).min(1).max(1000),
                                batchKey: z.string().trim().max(200).optional() });
  router.post("/exports/accounting/mark", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { paymentIds, batchKey } = markSchema.parse(req.body ?? {});
      res.json({ recorded: await accountingLedger.markExported(paymentIds, batchKey ?? "", actor(res)) });
    }));

  router.post("/exports/accounting/unmark", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { paymentIds } = markSchema.parse(req.body ?? {});
      res.json({ removed: await accountingLedger.unmark(paymentIds, actor(res)) });
    }));

  // 支払を条件へ割り当てる。これが無いと「どの取り決めに対する支払か」が
  // 追えず、債権の未収も出せない。
  router.get("/payments/:id/allocation-candidates", asyncRoute(async (req, res) => {
    res.json({ candidates: await allocations.candidates(Number(req.params.id)) });
  }));
  const allocationSchema = z.object({
    lines: z.array(z.object({
      conditionId: z.coerce.number().int().positive(),
      eventId: z.coerce.number().int().positive().nullable().optional(),
      amount: z.coerce.number().int()
    })).max(100)
  });
  router.put("/payments/:id/allocations", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { lines } = allocationSchema.parse(req.body ?? {});
      res.json(await allocations.replace(Number(req.params.id), lines, actor(res)));
    }));

  // 債権マップ。許諾で得るはずの額と入った額の差。
  router.get("/monitoring/receivables", asyncRoute(async (_req, res) => {
    res.json(await receivables.map());
  }));

  // 契約チェック。依頼の前に自分で確かめる。読み取りだけなので誰でも使える。
  router.get("/contract-check", asyncRoute(async (req, res) => {
    res.json(await contractCheck.check(String(req.query.q ?? "")));
  }));

  // 名寄せ。参照は付け替えず、統合先まで辿って解決する。
  router.get("/parties/merge/candidates", asyncRoute(async (_req, res) => {
    res.json({ candidates: await partyMerge.candidates() });
  }));
  const mergeSchema = z.object({
    fromId: z.coerce.number().int().positive(),
    intoId: z.coerce.number().int().positive()
  });
  router.get("/parties/merge/preview", asyncRoute(async (req, res) => {
    const { fromId, intoId } = mergeSchema.parse(req.query ?? {});
    res.json(await partyMerge.preview(fromId, intoId));
  }));
  router.post("/parties/merge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { fromId, intoId } = mergeSchema.parse(req.body ?? {});
      res.json(await partyMerge.merge(fromId, intoId, actor(res)));
    }));
  router.post("/parties/:id/unmerge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await partyMerge.unmerge(Number(req.params.id), actor(res)));
    }));

  // CSV の一括取込。必ず先に試算（dryRun）を通す。
  // ---- 電子書籍売上の取込（A-069。docs/royalty-shares.md §5）----
  // 1. ファイル（XLSX / CSV）を行に直す。書かない。
  router.post("/imports/ebook-sales/parse",
    requireRole("admin", "legal"),
    express.raw({ type: () => true, limit: "26mb" }),
    asyncRoute(async (req, res) => {
      const filename = String(req.query.filename ?? "").trim() || null;
      res.json(readEbookSalesRows(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { filename }));
    }));
  const ebookRowSchema = z.object({
    sheet: z.string().max(200), line: z.coerce.number().int(),
    month: z.string().regex(/^\d{4}-\d{2}$/),
    // 報告月（シート名の月）。古い画面から来る行には無いので、無ければ販売月で持つ。
    reportMonth: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional().default(null),
    storeCompany: z.string().max(200).nullable(), store: z.string().max(200).nullable(),
    title: z.string().trim().min(1).max(400), volume: z.string().max(20).nullable().optional().default(null),
    authors: z.string().max(400).nullable(),
    cid: z.string().max(60).nullable(),
    listPrice: z.coerce.number().int().min(0), storeRatePct: z.coerce.number().nullable(),
    downloads: z.coerce.number().int().min(0), netAmount: z.coerce.number().nullable(),
    royaltyInFile: z.coerce.number().nullable()
  });
  const ebookRowsSchema = z.object({ rows: z.array(ebookRowSchema).min(1).max(20000) });
  // 登録する販売月の範囲（両端を含む）。外の行は「範囲外」で登録しない（支払済みの月を二重に払わない）。
  const ebookRangeSchema = {
    fromMonth: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional(),
    toMonth: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional(),
    // 月の基準：販売月／報告月／ハイブリッド（範囲と回は報告月、計算書の月は販売月）。
    basis: z.enum(["sales", "report", "hybrid"]).nullable().optional()
  };
  // 2. 突合（作品・条件・登録済み）。書かない。
  router.post("/imports/ebook-sales/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const { rows, fromMonth, toMonth, basis } = ebookRowsSchema.extend(ebookRangeSchema).parse(req.body ?? {});
      res.json(await ebookSales.preview(rows, { fromMonth, toMonth, basis }));
    }));
  // 3. 登録。突合をもう一度通し、登録できる行だけ実績にする。
  router.post("/imports/ebook-sales/commit", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = ebookRowsSchema.extend({ onlyKeys: z.array(z.string().max(500)).max(5000).optional(), ...ebookRangeSchema })
        .parse(req.body ?? {});
      res.status(201).json(await ebookSales.commit(input.rows, actor(res),
        { onlyKeys: input.onlyKeys, fromMonth: input.fromMonth, toMonth: input.toMonth, basis: input.basis }));
    }));
  // CID → 作品 を決める（覚える）。
  router.put("/imports/ebook-sales/codes", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        cid: z.string().trim().min(1).max(60), workId: z.coerce.number().int().positive(),
        title: z.string().trim().max(400).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await ebookSales.mapCode(input.cid, input.workId, input.title ?? null, actor(res)));
    }));

  router.get("/imports", asyncRoute(async (_req, res) => {
    res.json({ specs: IMPORT_SPECS });
  }));
  // 登録済みの出版作品（作品＋紙・電子の条件＋取り分＋CID）を取込と同じ列で書き出す。
  // 直して「登録済みに当てる」で取り込める。
  router.get("/imports/pub-works/export.csv", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const csv = await imports.exportPubWorks();
    res.type("text/csv; charset=utf-8")
       .set("Content-Disposition", `attachment; filename="${filename("pub_works")}"`)
       .send(withBom(csv));
  }));
  // 登録済みの取引先（口座を含む）を取込と同じ列で書き出す。直して「登録済みに当てる」で取り込める。
  // 口座番号が載るので admin / legal だけ（口座の欄を直せるのと同じ人）。
  router.get("/imports/parties/export.csv", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const csv = await imports.exportParties();
    res.type("text/csv; charset=utf-8")
       .set("Content-Disposition", `attachment; filename="${filename("parties")}"`)
       .send(withBom(csv));
  }));
  // 登録済みの作品（1 作品 1 行）を取込と同じ列で書き出す。直して「登録済みに当てる」で取り込める。
  router.get("/imports/works/export.csv", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const csv = await imports.exportWorks();
    res.type("text/csv; charset=utf-8")
       .set("Content-Disposition", `attachment; filename="${filename("works")}"`)
       .send(withBom(csv));
  }));
  const importSchema = z.object({
    kind: z.enum(["parties", "works", "license_conditions", "service_conditions", "agreements", "pub_works", "game_works", "existing_contracts"]),
    csv: z.string().min(1).max(2_000_000),
    dryRun: z.boolean(),
    // create（新しく作る）か update（既存に当てる）か。既定は create。
    mode: z.enum(["create", "update"]).optional()
  });
  router.post("/imports", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = importSchema.parse(req.body ?? {});
      res.json(await imports.run({ ...input, kind: input.kind as ImportKind, actor: actor(res) }));
    }));

  // 支払報告書。相手先ごとに期間内の支払を明細と合計で出す。
  const reportSchema = z.object({
    from: z.string().date(),
    to: z.string().date(),
    basis: z.enum(["due", "paid"]).optional(),
    partyId: z.coerce.number().int().positive().optional()
  });
  router.get("/reports/payments", asyncRoute(async (req, res) => {
    const q = reportSchema.parse(req.query ?? {});
    res.json(await paymentReport.build(q));
  }));

  // 支払報告書（文書）。許諾者・受注者 1 件の、期間内の検収書・計算書を支払日と明細つきで 1 通に
  // まとめる（paydocs/payment-report-doc.ts）。読むだけ。番号は振らない。
  const reportDocSchema = z.object({
    partyId: z.coerce.number().int().positive(),
    from: z.string().date(),
    to: z.string().date(),
    basis: z.enum(["pay", "paid", "issued"]).optional(),
    exclude: z.string().regex(/^[0-9,]*$/).optional(),
    remarks: z.string().max(2000).optional()
  });
  const reportDocInput = (query: unknown) => {
    const q = reportDocSchema.parse(query ?? {});
    return {
      partyId: q.partyId, from: q.from, to: q.to, basis: q.basis,
      excludeIds: (q.exclude ?? "").split(",").filter(Boolean).map(Number),
      remarks: q.remarks ?? null
    };
  };
  const todayTokyo = () => tokyoDate(new Date()) ?? new Date().toISOString().slice(0, 10);
  router.get("/reports/payment-statement", asyncRoute(async (req, res) => {
    res.json(await paymentReportDoc.build(reportDocInput(req.query)));
  }));
  router.get("/reports/payment-statement/html", asyncRoute(async (req, res) => {
    const { html } = await paymentReportDoc.render(reportDocInput(req.query), todayTokyo());
    res.type("html").send(html);
  }));
  router.get("/reports/payment-statement/pdf", asyncRoute(async (req, res) => {
    const input = reportDocInput(req.query);
    const { html, report } = await paymentReportDoc.render(input, todayTokyo());
    const buffer = await pdf.render(html);
    const name = `支払報告書_${report.party.name}_${input.from}_${input.to}.pdf`;
    res.type("application/pdf")
       .setHeader("content-disposition",
         `attachment; filename="payment-report-${input.partyId}-${input.from}.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(buffer);
  }));

  // 一覧の全件出力。画面の一覧には上限があるので、経理提出や
  // V1 との突き合わせにはこちらを使う。
  router.get("/exports", asyncRoute(async (_req, res) => {
    res.json({ datasets: DATASETS });
  }));
  router.get("/exports/:dataset.csv", asyncRoute(async (req, res) => {
    const dataset = String(req.params.dataset) as Dataset;
    if (!DATASETS.some((d) => d.key === dataset)) {
      throw new DomainError("NOT_FOUND", `出力できない一覧です: ${dataset}`);
    }
    const { csv, rows } = await exports.csv(dataset);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(filename(dataset))}`);
    res.setHeader("x-row-count", String(rows));
    res.send(withBom(csv));
  }));

  // 横断検索。2文字未満は引かない（全件走査になるだけで役に立たない）。
  // type を付けるとその種類だけを多めに引く（画面の「もっと見る」）。
  router.get("/search", asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    if (normalizeQuery(q).length < 2) return res.json({ query: q, results: [], more: {} });
    const type = String(req.query.type ?? "");
    const targets = SEARCH_TARGETS.includes(type as SearchTarget) ? [type as SearchTarget] : undefined;
    const found = await search.find(q, { targets, limitPerType: targets ? 40 : 6 });
    res.json({ query: q, ...found });
  }));

  // ---------------------------------------------------------------------
  // 新規登録
  //   V3 で新しく始める取引はここから入る。移行してきたデータの編集経路
  //   （patch 系）と同じ検証規則を通す。
  // ---------------------------------------------------------------------

  const partySchema = z.object({
    name: z.string().trim().min(1).max(300),
    kind: z.enum(["corporate", "individual"]),
    nameKana: z.string().trim().max(300).nullable().optional(),
    aliases: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
    invoiceNo: z.string().trim().max(40).nullable().optional(),
    corporateNo: z.string().trim().max(40).nullable().optional(),
    withholding: z.boolean().optional(),
    // 非居住者と租税条約（A-057）。源泉の税率の出し方が変わる。
    residency: z.enum(["resident", "non_resident"]).optional(),
    residenceCountry: z.string().trim().max(100).nullable().optional(),
    treatyRatePct: z.coerce.number().min(0).max(20.42).nullable().optional(),
    treatyDocsReceivedOn: z.string().trim().max(10).nullable().optional(),
    treatyNote: z.string().trim().max(1000).nullable().optional(),
    // 書類の頭書き・宛先に出る連絡先。入れる口が無く、移行と CSV 取込で
    // 入ったきりだった。
    address: z.string().trim().max(500).nullable().optional(),
    phone: z.string().trim().max(60).nullable().optional(),
    email: z.string().trim().max(200).nullable().optional(),
    partyCode: z.string().trim().max(40).nullable().optional(),
    // 代表者（法人）。宛名・署名欄に出す。
    representativeTitle: z.string().trim().max(60).nullable().optional(),
    representativeName: z.string().trim().max(200).nullable().optional(),
    // 登録と同時に入れる主担当（法人）。
    primaryContact: z.object({
      name: z.string().trim().max(200).nullable().optional(),
      email: z.string().trim().max(300).nullable().optional(),
      department: z.string().trim().max(200).nullable().optional()
    }).nullable().optional(),
    allowDuplicate: z.boolean().optional()
  });
  router.post("/parties", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { allowDuplicate, ...input } = partySchema.parse(req.body ?? {});
      res.status(201).json(await partyWrites.create(input, actor(res), { allowDuplicate }));
    }));

  /**
   * 取引先を直す。登録はできても直せず、名前の誤りも住所の欠けも SQL でしか
   * 直せなかった。書類の宛名・頭書き・インボイス番号はここから出る。
   */
  const partyPatchSchema = partySchema
    .omit({ allowDuplicate: true, primaryContact: true })
    .partial()
    .extend({ status: z.enum(["active", "archived"]).optional() });
  router.patch("/parties/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await partyWrites.update(
        Number(req.params.id), partyPatchSchema.parse(req.body ?? {}), actor(res)));
    }));

  const contactSchema = z.object({
    role: z.string().trim().min(1).max(40),
    name: z.string().trim().max(200).nullable().optional(),
    email: z.string().trim().email().max(300).nullable().optional(),
    phone: z.string().trim().max(60).nullable().optional(),
    department: z.string().trim().max(200).nullable().optional()
  });
  /**
   * 取引先の口座。読むのも直すのも admin / legal だけ。
   *
   * 取引先の詳細（誰でも見られる）は銀行名・支店名・種別しか返さない。
   * 口座番号と名義はこの経路にだけ出す。
   */
  const bankSchema = z.object({
    bankName: z.string().trim().max(120).nullable().optional(),
    branchName: z.string().trim().max(120).nullable().optional(),
    accountType: z.string().trim().max(20).nullable().optional(),
    accountNumber: z.string().trim().max(40).nullable().optional(),
    accountHolderKana: z.string().trim().max(200).nullable().optional(),
    // 海外送金（A-051）。空は NULL（write-service が揃える）。
    accountScope: z.enum(["domestic", "overseas"]).nullable().optional(),
    accountHolderName: z.string().trim().max(200).nullable().optional(),
    swiftBic: z.string().trim().toUpperCase()
      .refine((v) => v === "" || /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(v),
        "SWIFT/BIC は英数字 8 桁か 11 桁です").nullable().optional(),
    iban: z.string().trim().toUpperCase().transform((v) => v.replace(/\s+/g, ""))
      .refine((v) => v === "" || /^[A-Z]{2}[0-9]{2}[A-Z0-9]{8,30}$/.test(v),
        "IBAN の形式が違います（国コード2文字＋数字2桁＋最大30桁）").nullable().optional(),
    routingNumber: z.string().trim().max(40).nullable().optional(),
    bankCountry: z.string().trim().toUpperCase()
      .refine((v) => v === "" || /^[A-Z]{2}$/.test(v), "国は 2 文字の国コードです（例 US）")
      .nullable().optional(),
    bankAddress: z.string().trim().max(300).nullable().optional(),
    currency: z.string().trim().toUpperCase()
      .refine((v) => v === "" || /^[A-Z]{3}$/.test(v), "通貨は 3 文字のコードです（例 USD）")
      .nullable().optional(),
    intermediaryBankSwift: z.string().trim().toUpperCase()
      .refine((v) => v === "" || /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(v),
        "中継銀行の SWIFT/BIC は英数字 8 桁か 11 桁です").nullable().optional(),
    intermediaryBankName: z.string().trim().max(200).nullable().optional()
  });
  router.get("/parties/:id/bank-account",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await parties.bankAccount(Number(req.params.id)));
    }));
  router.put("/parties/:id/bank-account",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = bankSchema.parse(req.body ?? {});
      res.json(await partyWrites.saveBankAccount(Number(req.params.id), input, actor(res)));
    }));

  router.put("/parties/:id/contacts", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await partyWrites.upsertContact(
        Number(req.params.id), contactSchema.parse(req.body ?? {}), actor(res)));
    }));
  // 連絡先は 1 行 = 1 人（A-032）。役割は印で複数付く。
  const contactItemSchema = z.object({
    name: z.string().trim().max(200).nullable().optional(),
    department: z.string().trim().max(200).nullable().optional(),
    email: z.string().trim().max(300).nullable().optional()
      .refine((v) => !v || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), "メールの形が違います"),
    phone: z.string().trim().max(60).nullable().optional(),
    roles: z.array(z.enum(["primary", "signer", "billing"])).max(3).optional()
  });
  router.post("/parties/:id/contacts", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await partyWrites.addContact(
        Number(req.params.id), contactItemSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.patch("/parties/:id/contacts/:contactId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await partyWrites.updateContact(
        Number(req.params.id), Number(req.params.contactId), contactItemSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.delete("/parties/:id/contacts/:contactId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await partyWrites.removeContact(Number(req.params.id), Number(req.params.contactId), actor(res)));
    }));

  const workSchema = z.object({
    title: z.string().trim().min(1).max(300),
    kind: z.enum(["own", "source_ip", "derivative"]).optional(),
    titleKana: z.string().trim().max(300).nullable().optional(),
    businessLine: z.string().trim().max(120).nullable().optional(),
    status: z.enum(["planning", "in_production", "released", "archived"]).optional(),
    remarks: z.string().trim().max(2000).nullable().optional(),
    workCode: z.string().trim().max(40).nullable().optional(),
    parentWorkId: z.coerce.number().int().positive().nullable().optional(),
    copyrightNotice: z.string().trim().max(300).nullable().optional(),
    thirdPartyRights: z.string().trim().max(600).nullable().optional(),
    sourceTitle: z.string().trim().max(300).nullable().optional(),
    // 原作（複数）。二次利用の作品（シリーズのグッズなど）を作るとき、配下の書籍をまとめて付ける。
    sourceWorkIds: z.array(z.coerce.number().int().positive()).max(500).nullable().optional()
  });
  router.post("/works", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await workWrites.create(workSchema.parse(req.body ?? {}), actor(res)));
    }));

  const partSchema = z.object({
    name: z.string().trim().min(1).max(300),
    partType: z.string().trim().max(60).optional(),
    partRole: z.enum(["core", "sub"]).nullable().optional(),
    royaltyBearing: z.boolean().optional(),
    remarks: z.string().trim().max(2000).nullable().optional(),
    partNo: z.coerce.number().int().positive().nullable().optional()
  });
  router.post("/works/:id/parts", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await workWrites.addPart(
        Number(req.params.id), partSchema.parse(req.body ?? {}), actor(res)));
    }));

  const matterSchema = z.object({
    // 件名は軸（作品／事業区分・相手先・業務名）から組めるので任意。その他案件は必須（サービス側で確認）。
    title: z.string().trim().max(300).nullable().optional(),
    kind: z.enum(["work", "outsourcing", "single"]),
    workId: z.coerce.number().int().positive().nullable().optional(),
    // 作品を複数扱う案件。先頭が軸の作品（workId があればそちら）。
    workIds: z.array(z.coerce.number().int().positive()).max(100).nullable().optional(),
    businessLine: z.enum(BUSINESS_LINE_VALUES).nullable().optional(),
    businessName: z.string().trim().max(300).nullable().optional(),
    production: z.boolean().nullable().optional(),
    parentId: z.coerce.number().int().positive().nullable().optional(),
    documentStyle: z.enum(["counterparty_review", "own_draft", "own_template"])
      .nullable().optional(),
    ownerStaffId: z.coerce.number().int().positive().nullable().optional(),
    counterpartyId: z.coerce.number().int().positive().nullable().optional(),
    requesterEmail: z.string().trim().email().max(300).nullable().optional(),
    dueOn: z.string().date().nullable().optional(),
    remarks: z.string().trim().max(4000).nullable().optional(),
    matterNo: z.string().trim().max(40).nullable().optional()
  });
  router.post("/matters", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await matterWrites.create(matterSchema.parse(req.body ?? {}), actor(res)));
    }));

  // 進め方は後から決まることが多い（相手方から文書が来て初めて他社レビューだと分かる）ので、
  // 登録時だけでなく後からも入れられるようにする。既存案件は全部未設定なのでここが唯一の入口。
  const docStyleSchema = z.object({
    documentStyle: z.enum(["counterparty_review", "own_draft", "own_template"]).nullable()
  });
  router.patch("/matters/:id/document-style", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { documentStyle } = docStyleSchema.parse(req.body ?? {});
      res.json(await matterWrites.changeDocumentStyle(
        Number(req.params.id), documentStyle, actor(res)));
    }));

  /**
   * 取引モデル。案件が扱うものを決めるので、作るときに間違えると後戻りできなかった。
   * 繋がっている条件が新しいモデルで使えないときは断る（理由と条件番号を返す）。
   */
  const matterKindSchema = z.object({ kind: z.enum(["work", "outsourcing", "single"]) });

  // A-044 案件の軸（作品／事業区分・業務名／制作委託の有無／件名の手入力）。
  const matterAxisSchema = z.object({
    title: z.string().trim().max(300).nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    businessLine: z.enum(BUSINESS_LINE_VALUES).nullable().optional(),
    businessName: z.string().trim().max(300).nullable().optional(),
    production: z.boolean().nullable().optional()
  });
  // 案件を立てずに取引を進めるときの文脈（相手先と作品から組む。案件の詳細と同じ形）。
  router.get("/trade/context", asyncRoute(async (req, res) => {
    const partyId = Number(req.query.partyId);
    if (!Number.isInteger(partyId) || partyId <= 0) throw new DomainError("VALIDATION", "相手先を選んでください");
    const workIds = String(req.query.workIds ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const context = await matters.tradeContext({ partyId, workIds });
    if (!context) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(context);
  }));

  // 案件の作品を足す・外す（ライセンスで数作品をまとめて扱う案件。infra/v3/156）。
  router.post("/matters/:id/works", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { workId } = z.object({ workId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await matterWrites.addWork(Number(req.params.id), workId, actor(res)));
    }));
  router.delete("/matters/:id/works/:workId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterWrites.removeWork(Number(req.params.id), Number(req.params.workId), actor(res)));
    }));

  router.patch("/matters/:id/axis", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterWrites.updateAxis(
        Number(req.params.id), matterAxisSchema.parse(req.body ?? {}), actor(res)));
    }));

  // 親子（プロジェクト → 作品 → 補助の業務委託 まで、孫を許す）。
  const matterParentSchema = z.object({
    parentId: z.coerce.number().int().positive().nullable()
  });
  router.patch("/matters/:id/parent", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { parentId } = matterParentSchema.parse(req.body ?? {});
      res.json(await matterWrites.setParent(Number(req.params.id), parentId, actor(res)));
    }));

  // 関連（並列。どちらの案件も独立したまま）。
  const matterRelationSchema = z.object({ matterId: z.coerce.number().int().positive() });
  router.post("/matters/:id/relations", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { matterId } = matterRelationSchema.parse(req.body ?? {});
      res.json(await matterWrites.relate(Number(req.params.id), matterId, actor(res)));
    }));
  router.delete("/matters/:id/relations/:otherId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await matterWrites.relate(
        Number(req.params.id), Number(req.params.otherId), actor(res), true));
    }));
  router.patch("/matters/:id/kind", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { kind } = matterKindSchema.parse(req.body ?? {});
      res.json(await matterWrites.changeKind(Number(req.params.id), kind, actor(res)));
    }));

  /**
   * 案件の担当者。検収書の【ご連絡先】はここから部署・氏名・メールを差す。
   * 作るときにしか決められず、あとから直せなかった。
   */
  const matterOwnerSchema = z.object({
    ownerStaffId: z.coerce.number().int().positive().nullable()
  });
  router.patch("/matters/:id/owner", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { ownerStaffId } = matterOwnerSchema.parse(req.body ?? {});
      res.json(await matterWrites.changeOwner(Number(req.params.id), ownerStaffId, actor(res)));
    }));

  const matterStatusSchema = z.object({
    status: z.enum(["todo", "open", "waiting", "blocked", "done", "canceled"]),
    blockedReason: z.string().trim().max(1000).nullable().optional()
  });
  // 軽微 ⇔ 通常（案件台帳）。
  router.patch("/matters/:id/scale", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { scale } = z.object({ scale: z.enum(["light", "full"]) }).parse(req.body ?? {});
      res.json(await matterWrites.changeScale(Number(req.params.id), scale, actor(res)));
    }));
  router.patch("/matters/:id/status", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { status, blockedReason } = matterStatusSchema.parse(req.body ?? {});
      res.json(await matterWrites.changeStatus(
        Number(req.params.id), status, actor(res), blockedReason));
    }));

  const taskSchema = z.object({
    title: z.string().trim().min(1).max(300),
    taskType: z.string().trim().max(60).nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    assigneeStaffId: z.coerce.number().int().positive().nullable().optional(),
    dueAt: z.string().datetime({ offset: true }).nullable().optional()
  });
  router.post("/matters/:id/tasks", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await matterWrites.addTask(
        Number(req.params.id), taskSchema.parse(req.body ?? {}), actor(res)));
    }));

  /** 利用形態（A-027）。条件書・計算書の製品名・許諾セットがこれを見る。 */
  const usageTypeSchema = z.enum(
    CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]])
    .nullable().optional();
  /** 再許諾ごとの別途合意（A-033）。covered=不要／required=要。 */
  const sublicenseConsentSchema = z.enum(["covered", "required"]).nullable().optional();
  /** 再許諾の種類（翻訳版／その他）。出版の再許諾の条件だけ。 */
  const sublicenseKindSchema = z.enum(["translation", "other"]).nullable().optional();
  /** 許諾料の扱い（A-048）。separate=別途／included=業務委託報酬に含む／free=無償／in_lieu=保証利用許諾料が制作対価を兼ねる（A-075）。 */
  const licenseFeeBasisSchema = z.enum(["separate", "included", "free", "in_lieu"]).nullable().optional();
  /**
   * 自動更新（A-039）。期間そのものは termStart / termEnd。
   * 更新した回数は持たない（終了日・単位・基準日から数える）。
   */
  // 準委任の時間精算（A-073）。要る値の組み合わせはサービス側（normalizeTimeSettlement）で確かめる。
  const timeSettlementFields = {
    timeSettlement: z.boolean().nullable().optional(),
    hoursIncluded: z.coerce.number().min(0).max(999999).nullable().optional(),
    overageUnitAmount: z.coerce.number().int().min(0).nullable().optional(),
    shortfallUnitAmount: z.coerce.number().int().min(0).nullable().optional()
  };
  // 決済の型（A-071）。要る値の組み合わせはサービス側（normalizeSettlementRule）で確かめる。
  const settlementRuleFields = {
    settlementMode: z.enum(["once", "fixed_count", "term_bound", "open"]).nullable().optional(),
    settlementCount: z.coerce.number().int().min(1).max(1000).nullable().optional(),
    settlementCycle: z.enum(["month", "quarter", "half_year", "year"]).nullable().optional(),
    settlementGraceDays: z.coerce.number().int().min(0).max(3650).nullable().optional()
  };
  const renewalFields = {
    autoRenew: z.boolean().nullable().optional(),
    renewMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
    renewStoppedOn: z.string().date().nullable().optional()
  };
  const conditionSchema = z.object({
    matterId: z.coerce.number().int().positive().optional(),
    // 作品に紐づく許諾（IN）は空でよい（作品名｜取引モデル で付く）。それ以外は必須（サービス側で確かめる）。
    name: z.string().trim().max(300).default(""),
    sublicensee: z.string().trim().max(200).nullable().optional(),
    targetPartyId: z.coerce.number().int().positive().nullable().optional(),
    publisherSublicense: z.boolean().nullable().optional(),
    publisherSublicensee: z.string().trim().max(200).nullable().optional(),
    purpose: z.string().trim().max(200).nullable().optional(),
    direction: z.enum(["in", "out"]),
    kind: z.enum(["license", "product", "service", "expense", "fee"]),
    counterpartyId: z.coerce.number().int().positive(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    workPartId: z.coerce.number().int().positive().nullable().optional(),
    exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
    sublicensable: z.boolean().nullable().optional(),
    sublicenseConsent: sublicenseConsentSchema,
    sublicenseKind: sublicenseKindSchema,
    licenseFeeBasis: licenseFeeBasisSchema,
    rewardLabel: z.string().trim().max(60).nullable().optional(),
    royaltyExemptFirstCopies: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    royaltyExemptLaterPct: z.coerce.number().min(0).max(100).nullable().optional(),
    creditNotice: z.string().trim().max(600).nullable().optional(),
    creditFromWork: z.boolean().nullable().optional(),
    firstEditionPrice: z.coerce.number().int().min(0).nullable().optional(),
    firstEditionCopies: z.coerce.number().int().min(0).nullable().optional(),
    firstEditionRatePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    confirmWithinDays: z.coerce.number().int().min(1).max(60).nullable().optional(),
    priceBasis: z.enum(["list", "supply", "receipts"]).nullable().optional(),
    ...renewalFields,
    termStart: z.string().date().nullable().optional(),
    termEnd: z.string().date().nullable().optional(),
    // 納期。いつまでに納めるか。契約期間の終了日とは別。
    deliveryDue: z.string().date().nullable().optional(),
    currency: z.string().trim().length(3).optional(),
    pricingModel: z.enum(["fixed", "unit_rate", "revenue_rate", "subscription", "none"]).optional(),
    ratePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    unitAmount: z.coerce.number().int().nullable().optional(),
    // 個数。単価と組。入れておけば単価×個数が定額の既定値になる。
    quantity: z.coerce.number().nullable().optional(),
    flatAmount: z.coerce.number().int().nullable().optional(),
    mgAmount: z.coerce.number().int().nullable().optional(),
    agAmount: z.coerce.number().int().nullable().optional(),
    taxCategory: z.enum(["taxable", "reduced", "exempt", "included"]).optional(),
    paymentTerms: z.string().trim().max(500).nullable().optional(),
    // 契約形式（請負・委任など）。支払条件とは別の欄。
    contractForm: z.string().trim().max(60).nullable().optional(),
    ...timeSettlementFields,
    cycle: z.string().trim().max(60).nullable().optional(),
    ...settlementRuleFields,
    notes: z.string().trim().max(4000).nullable().optional(),
    spec: z.string().trim().max(4000).nullable().optional(),
    deliverableOwnership: z.enum(["orderer", "contractor"]).nullable().optional(),
    // 外部で出した発注書の番号。V3 で出した発注書があればそちらを優先する。
    orderNo: z.string().trim().max(60).nullable().optional(),
    conditionNo: z.string().trim().max(40).nullable().optional(),
    scopes: z.array(z.object({
      scopeType: z.enum(["region", "language", "media", "channel"]),
      label: z.string().trim().min(1).max(120),
      code: z.string().trim().max(40).nullable().optional()
    })).max(200).optional(),
    usageType: usageTypeSchema
  });
  router.post("/conditions", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = conditionSchema.parse(req.body ?? {});
      // 出版（紙・電子）の作者の条件は独占区分が要る（画面からの登録。条件書の一覧に「—」で出る）。
      { const exclusive = pubExclusivityProblem(input); if (exclusive) throw new DomainError("VALIDATION", exclusive); }
      res.status(201).json(await conditionWrites.create(
        { ...input, scopes: input.scopes?.map((s) => ({ ...s, code: s.code ?? null })) },
        actor(res)));
    }));

  /**
   * 出版の条件を作品1点ぶん（紙・電子）まとめて登録する。
   * 出版条件書の一覧は、ここで作った2本を1行に畳んで出す。
   */
  const lumpInstallmentSchema = z.object({
    amount: z.coerce.number().positive(),
    payRule: z.enum(["after_release", "on_date"]),
    payOn: z.string().date().nullable().optional()
  });
  const publishingTermsSchema = z.object({
    ratePct: z.coerce.number().min(0).max(100),
    exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
    // 電子の集計のしかた（年 1 回・年 2 回・年 4 回）。pub-digital-cycle.ts。
    cycle: z.enum(["year", "half_year", "quarter"]).nullable().optional(),
    startMonth: z.coerce.number().int().min(1).max(12).nullable().optional(),
    payMonth: z.coerce.number().int().min(1).max(12).nullable().optional(),
    payDay: z.union([z.literal("end"), z.coerce.number().int().min(1).max(28)]).nullable().optional(),
    // 電子の算定の基礎（配信価格 × ダウンロード数／受領額）。
    priceBasis: z.enum(["list", "receipts"]).nullable().optional(),
    // 版元（対象の許諾先）。版元ごとに料率が違うときだけ。空は一律。
    targetPartyId: z.coerce.number().int().positive().nullable().optional(),
    // 版元からさらに再許諾している（チェック）と、その再許諾先（手入力）。241
    publisherSublicense: z.boolean().nullable().optional(),
    publisherSublicensee: z.string().trim().max(200).nullable().optional(),
    // 払い方と一括の回（244）。一括だけなら料率は 0 でよい。登録のあと PubLumpService で保存する。
    feeMode: z.enum(["royalty", "lump", "lump_advance", "lump_separate"]).nullable().optional(),
    lumpInstallments: z.array(lumpInstallmentSchema).max(24).nullable().optional()
  }).nullable().optional();
  const publishingTranslationSchema = z.object({
    ratePct: z.coerce.number().min(0).max(100),
    exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
    consent: sublicenseConsentSchema,
    kind: sublicenseKindSchema,
    sublicensee: z.string().trim().max(200).nullable().optional(),
    targetPartyId: z.coerce.number().int().positive().nullable().optional(),
    purpose: z.string().trim().max(200).nullable().optional()
  }).nullable().optional();
  const publishingSetSchema = z.object({
    matterId: z.coerce.number().int().positive().nullable().optional(),
    // 空なら 作品名｜紙出版 のように規則で付ける。作品が無いときだけ必須（サービス側で確かめる）。
    title: z.string().trim().max(300).nullable().optional(),
    counterpartyId: z.coerce.number().int().positive(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    termStart: z.string().date().nullable().optional(),
    termEnd: z.string().date().nullable().optional(),
    ...renewalFields,
    currency: z.string().trim().length(3).optional(),
    taxCategory: z.enum(["taxable", "reduced", "exempt", "included"]).optional(),
    paymentTerms: z.string().trim().max(300).nullable().optional(),
    notes: z.string().trim().max(4000).nullable().optional(),
    scopes: z.array(z.object({
      scopeType: z.enum(["region", "language", "channel"]),
      label: z.string().trim().min(1).max(120),
      code: z.string().trim().max(40).nullable().optional()
    })).max(200).optional(),
    print: publishingTermsSchema,
    digital: publishingTermsSchema,
    sublicense: z.object({
      ratePct: z.coerce.number().min(0).max(100),
      exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
      sublicensee: z.string().trim().max(200).nullable().optional(),
      targetPartyId: z.coerce.number().int().positive().nullable().optional(),
      purpose: z.string().trim().max(200).nullable().optional()
    }).nullable().optional(),
    // 翻訳版の再許諾（A-033）。紙・電子で率が違うので別々。相手先は決まっていなくてよい。
    translationPrint: publishingTranslationSchema,
    translationDigital: publishingTranslationSchema
  });
  const pubLumpForSet = new PubLumpService(database, conditionWrites);
  router.post("/conditions/publishing-set", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = publishingSetSchema.parse(req.body ?? {});
      // 出版（紙・電子）は独占区分が要る（画面からの登録。CSV の取込は止めない）。
      for (const [label, t] of [["紙", input.print], ["電子", input.digital]] as const) {
        if (t && t.exclusivity !== "exclusive" && t.exclusivity !== "non_exclusive") {
          throw new DomainError("VALIDATION", `${label}：出版の条件は独占・非独占を選んでください（条件書の一覧に「—」で出てしまいます）`);
        }
      }
      // 払い方（一括払い。244）。条件を作る前に確かめる（作ってから断ると、作った条件だけが残る）。
      const lumps = ([["print", "紙", input.print], ["digital", "電子", input.digital]] as const)
        .filter(([, , t]) => t && hasLump(readPubFeeMode(t.feeMode)))
        .map(([key, label, t]) => ({
          key, label, mode: readPubFeeMode(t!.feeMode),
          installments: (t!.lumpInstallments ?? []).map((r, i) => ({ seq: i + 1, amount: r.amount, payRule: r.payRule, payOn: r.payOn ?? null }))
        }));
      for (const l of lumps) {
        const t = input[l.key]!;
        const problem = lumpProblem(l.mode, l.installments, t.ratePct > 0);
        if (problem) throw new DomainError("VALIDATION", `${l.label}：${problem}`);
      }
      if (lumps.length && !(await pubLumpForSet.ready())) {
        throw new DomainError("CONFLICT", "一括払いの表がまだありません（infra/v3/244 を当ててください）");
      }
      const created = await conditionWrites.createPublishingSet(
        { ...input, scopes: input.scopes?.map((s) => ({ ...s, code: s.code ?? null })) },
        actor(res));
      for (const l of lumps) {
        const id = created[l.key]?.id;
        if (id) await pubLumpForSet.save(id, { mode: l.mode, installments: l.installments }, actor(res));
      }
      res.status(201).json(created);
    }));

  /**
   * 許諾の条件を作品1点ぶん、利用形態ごとにまとめて登録する。
   * 個別利用許諾条件書（自社製造・再許諾・他社販売）はこれで3本を1回で作る。
   */
  const licenseSetSchema = publishingSetSchema.omit({
    print: true, digital: true, sublicense: true, translationPrint: true, translationDigital: true
  }).extend({
    workPartId: z.coerce.number().int().positive().nullable().optional(),
    sublicensable: z.boolean().nullable().optional(),
    sublicenseConsentDefault: z.enum(["covered", "required"]).nullable().optional(),
    statementTiming: z.enum(["periodic", "event"]).nullable().optional(),
    // 決済の型（A-071）。束で 1 つ。
    settlementMode: z.enum(["once", "fixed_count", "term_bound", "open"]).nullable().optional(),
    settlementCycle: z.enum(["month", "quarter", "half_year", "year"]).nullable().optional(),
    rows: z.array(z.object({
      usageType: z.enum(
        CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]]),
      pricingModel: z.enum(["revenue_rate", "fixed"]).nullable().optional(),
      flatAmount: z.coerce.number().int().min(0).nullable().optional(),
      // 率は「含む」「無償」のとき空でよい（サービス側で 0 にする）。
      ratePct: z.coerce.number().min(0).max(100).default(0),
      exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
      mgAmount: z.coerce.number().int().min(0).nullable().optional(),
      agAmount: z.coerce.number().int().min(0).nullable().optional(),
      sublicensee: z.string().trim().max(200).nullable().optional(),
      targetPartyId: z.coerce.number().int().positive().nullable().optional(),
      purpose: z.string().trim().max(200).nullable().optional(),
      sublicenseConsent: sublicenseConsentSchema,
      sublicenseKind: sublicenseKindSchema,
      licenseFeeBasis: licenseFeeBasisSchema,
      // 算定の基礎（再許諾・他社販売）。受領額 × 料率／単価 × 数量 × 料率。
      priceBasis: z.enum(["list", "receipts"]).nullable().optional()
    })).min(1).max(20)
  });
  /** 業務委託の条件を業務1つぶん（委託料＋実費＋手数料）まとめて登録する。 */
  const serviceSetSchema = z.object({
    matterId: z.coerce.number().int().positive().nullable().optional(),
    title: z.string().trim().min(1).max(300),
    counterpartyId: z.coerce.number().int().positive(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    termStart: z.string().date().nullable().optional(),
    termEnd: z.string().date().nullable().optional(),
    currency: z.string().trim().length(3).optional(),
    taxCategory: z.enum(["taxable", "reduced", "exempt", "included"]).optional(),
    paymentTerms: z.string().trim().max(300).nullable().optional(),
    contractForm: z.string().trim().max(60).nullable().optional(),
    deliverableOwnership: z.enum(["orderer", "contractor"]).nullable().optional(),
    ...timeSettlementFields,
    rows: z.array(z.object({
      kind: z.enum(["service", "expense", "fee"]),
      name: z.string().trim().max(300).nullable().optional(),
      pricingModel: z.enum(["fixed", "unit_rate", "subscription", "revenue_rate"]).optional(),
      // ロイヤリティ型（レベニューシェア）の料率（%）。金額は実績の売上に料率を掛けて出る。
      ratePct: z.coerce.number().gt(0).max(100).nullable().optional(),
      // レベニューシェアで、初回の算定からイニシャルを差し引くか（既定は差し引く）。過去の発注書の取り込みで false にする。
      initialOffset: z.boolean().optional(),
      flatAmount: z.coerce.number().int().min(0).nullable().optional(),
      unitAmount: z.coerce.number().int().min(0).nullable().optional(),
      quantity: z.coerce.number().nullable().optional(),
      unitLabel: z.string().trim().max(20).nullable().optional(),
      spec: z.string().trim().max(4000).nullable().optional(),
      notes: z.string().trim().max(2000).nullable().optional(),
      deliveryDue: z.string().date().nullable().optional(),
      contractForm: z.string().trim().max(60).nullable().optional(),
      deliverableOwnership: z.enum(["orderer", "contractor"]).nullable().optional(),
      workId: z.coerce.number().int().positive().nullable().optional(),
      taxCategory: z.enum(["taxable", "reduced", "exempt", "included"]).nullable().optional(),
      rewardLabel: z.string().trim().max(60).nullable().optional(),
      // 行の構成要素（A-078）。既存のパートか、この行の品目名で新しく作る役割。
      workPartId: z.coerce.number().int().positive().nullable().optional(),
      newPartRole: z.enum(["core", "sub"]).nullable().optional(),
      ...timeSettlementFields
    })).min(1).max(60),
    license: z.object({
      mode: z.enum(["separate", "included", "free", "in_lieu", "none"]),
      workId: z.coerce.number().int().positive().nullable().optional(),
      // 利用許諾条件を載せる契約（出版基本契約）。未指定なら束の基本契約、null なら載せない。
      agreementId: z.coerce.number().int().positive().nullable().optional(),
      usageType: z.enum(
        CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]]).nullable().optional(),
      ratePct: z.coerce.number().min(0).max(100).nullable().optional(),
      flatAmount: z.coerce.number().int().min(0).nullable().optional(),
      termStart: z.string().date().nullable().optional(),
      termEnd: z.string().date().nullable().optional(),
      scopes: z.array(z.object({
        scopeType: z.enum(["region", "language"]), label: z.string().trim().min(1).max(100),
        code: z.string().trim().max(20).nullable().optional()
      })).max(100).optional(),
      // 制作対価を利用許諾料で払う発注（A-075）。要る値の組み合わせはサービス側で確かめる。
      rates: z.array(z.object({
        usageType: z.enum(CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]]),
        ratePct: z.coerce.number().min(0).max(100),
        exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional()
      })).max(10).nullable().optional(),
      exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
      // 利用許諾料の支払条件（A-106）。in_lieu なら 2 版目以降の分。
      paymentTerms: z.string().trim().max(300).nullable().optional(),
      // 初版の算定の基礎（見込み。A-077）。仮計算額が行の合計と合うかはサービス側で確かめる。
      firstEdition: z.object({
        price: z.coerce.number().int().min(0), copies: z.coerce.number().int().min(0),
        ratePct: z.coerce.number().min(0).max(100),
        exemptCopies: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
        priceBasis: z.enum(["list", "supply", "receipts"]).nullable().optional()
      }).nullable().optional(),
      confirmWithinDays: z.coerce.number().int().min(1).max(60).nullable().optional(),
      payOn: z.string().date().nullable().optional(),
      exemptLaterPct: z.coerce.number().min(0).max(100).nullable().optional(),
      // クレジット表記（A-076）。作品の表記を引用するか、この条件で文言を持つ。
      creditNotice: z.string().trim().max(600).nullable().optional(),
      creditFromWork: z.boolean().nullable().optional(),
      // 再許諾の可否（A-079）。
      sublicense: z.enum(["no", "consent", "covered"]).nullable().optional()
    }).nullable().optional(),
    payment: z.object({
      mode: z.enum(["per_delivery", "periodic", "lump"]),
      periodicFrom: z.string().date().nullable().optional(),
      periodicTo: z.string().date().nullable().optional(),
      everyMonths: z.coerce.number().int().min(1).max(24).nullable().optional(),
      // 契約期間内の回数（単位が月のとき。入れたら「何か月ごと」より先に効く）。
      count: z.coerce.number().int().min(1).max(120).nullable().optional(),
      // 定期払いの単位（月・半期・日・任意の区間）。日は行の金額が日額、任意の区間は ranges の区間ごとに 1 回。
      periodUnit: z.enum(["month", "half_year", "day", "range"]).nullable().optional(),
      ranges: z.array(z.object({ from: z.string().date(), to: z.string().date() })).max(120).nullable().optional(),
      // 単位の呼び名（週・四半期・1開催 など。自由な言葉）。紙の根拠の行に出す。
      periodUnitLabel: z.string().trim().max(20).nullable().optional()
    }).nullable().optional()
  });
  router.post("/conditions/service-set", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = serviceSetSchema.parse(req.body ?? {});
      const made = await conditionWrites.createServiceSet({
        ...input,
        license: input.license
          ? { ...input.license, scopes: input.license.scopes?.map((s) => ({ ...s, code: s.code ?? null })) }
          : null
      }, actor(res));
      // 行ごとの「イニシャルを差し引かない」（系列の選択。251）。行と作った条件は同じ並び。
      for (const [i, row] of input.rows.entries()) {
        const c = made.conditions[i];
        if (row.initialOffset === false && c) await setRevenueInitialOffset(database, c.id, false, actor(res));
      }
      res.status(201).json(made);
    }));

  // すでにある業務委託の条件（受注者帰属）から、利用許諾条件を 1 本立てる（発注台帳の明細の「＋ 利用許諾条件を作る」）。
  // 計算方法は 4 択（一括・一括＋ロイヤリティ・ロイヤリティ＝separate、業務委託料に含む＝included）。
  // 同じ 作品 × パート × 受注者 × 利用形態 の生きた条件があれば作らない（existed=true で返す）。
  router.post("/conditions/:id/service-license", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        mode: z.enum(["separate", "included"]),
        agreementId: z.coerce.number().int().positive().nullable().optional(),
        usageType: z.enum(
          CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]]).nullable().optional(),
        ratePct: z.coerce.number().min(0).max(100).nullable().optional(),
        flatAmount: z.coerce.number().int().min(0).nullable().optional(),
        termStart: z.string().date().nullable().optional(),
        termEnd: z.string().date().nullable().optional(),
        scopes: z.array(z.object({
          scopeType: z.enum(["region", "language"]), label: z.string().trim().min(1).max(100),
          code: z.string().trim().max(20).nullable().optional()
        })).max(100).optional(),
        exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
        paymentTerms: z.string().trim().max(300).nullable().optional(),
        creditNotice: z.string().trim().max(600).nullable().optional(),
        creditFromWork: z.boolean().nullable().optional(),
        sublicense: z.enum(["no", "consent", "covered"]).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await conditionWrites.createServiceLicense(Number(req.params.id), {
        ...input, scopes: input.scopes?.map((s) => ({ ...s, code: s.code ?? null }))
      }, actor(res)));
    }));

  // すでにある委託料（初版の利用許諾料を報酬として払う形）から、利用許諾条件（紙・電子）を立てる。
  // 同じ 作品 × パート × 受注者 × 利用形態 の生きた条件があれば作らない（existed=true で返す）。
  router.post("/conditions/:id/in-lieu-licenses", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        rates: z.array(z.object({
          usageType: z.enum(CONDITION_USAGE_TYPES.map((t) => t.value) as [ConditionUsageType, ...ConditionUsageType[]]),
          ratePct: z.coerce.number().min(0).max(100),
          exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional()
        })).min(1).max(10),
        exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
        exemptLaterPct: z.coerce.number().min(0).max(100).nullable().optional(),
        paymentTerms: z.string().trim().max(300).nullable().optional(),
        digitalPaymentTerms: z.string().trim().max(300).nullable().optional(),
        termStart: z.string().date().nullable().optional(),
        termEnd: z.string().date().nullable().optional(),
        autoRenew: z.boolean().nullable().optional(),
        renewMonths: z.coerce.number().int().min(1).max(600).nullable().optional(),
        agreementId: z.coerce.number().int().positive().nullable().optional(),
        sublicense: z.enum(["no", "consent", "covered"]).nullable().optional(),
        creditNotice: z.string().trim().max(600).nullable().optional(),
        creditFromWork: z.boolean().nullable().optional(),
        scopes: z.array(z.object({
          scopeType: z.enum(["region", "language"]), label: z.string().trim().min(1).max(100),
          code: z.string().trim().max(20).nullable().optional()
        })).max(100).optional()
      }).parse(req.body ?? {});
      res.status(201).json(await conditionWrites.createInLieuLicenses(Number(req.params.id), {
        ...input, scopes: input.scopes?.map((s) => ({ ...s, code: s.code ?? null }))
      }, actor(res)));
    }));

  router.post("/conditions/license-set", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = licenseSetSchema.parse(req.body ?? {});
      res.status(201).json(await conditionWrites.createLicenseSet(
        { ...input, scopes: input.scopes?.map((s) => ({ ...s, code: s.code ?? null })) },
        actor(res)));
    }));

  const paymentSchema = z.object({
    // 相手先か条件のどちらか。条件を渡せば相手先・通貨・向きは条件から決まる。
    partyId: z.coerce.number().int().positive().nullable().optional(),
    conditionId: z.coerce.number().int().positive().nullable().optional(),
    eventId: z.coerce.number().int().positive().nullable().optional(),
    direction: z.enum(["in", "out"]).nullable().optional(),
    amount: z.coerce.number().int().min(0),
    currency: z.string().trim().length(3).nullable().optional(),
    taxAmount: z.coerce.number().int().min(0).optional(),
    withholdingAmount: z.coerce.number().int().min(0).optional(),
    basisReceivedOn: z.string().date().nullable().optional(),
    dueOn: z.string().date().nullable().optional(),
    note: z.string().trim().max(2000).nullable().optional()
  });
  // 実績から支払を立てる（検収書はまだ無くてよい。支払の期日が先に決まり、検収書はそれを印字する）。
  // 未払いの支払の源泉を、立替金（非課税・不課税）を除く規則で計算し直す（payments/service.ts）。
  // dryRun で直す予定だけ返す。支払済み・手で直した源泉・割当が合わない支払は触らない。
  router.post("/payments/recompute-withholding", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({
        dueOn: z.string().date().nullable().optional(),
        paymentIds: z.array(z.coerce.number().int().positive()).max(2000).nullable().optional(),
        dryRun: z.boolean().optional()
      }).parse(req.body ?? {});
      res.json(await payments.recomputeWithholding({ dueOn: b.dueOn ?? null, paymentIds: b.paymentIds ?? null }, actor(res), b.dryRun === true));
    }));
  router.post("/payments/from-events", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        eventIds: z.array(z.coerce.number().int().positive()).min(1).max(200),
        dueOn: z.string().date().nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await payments.createFromEvents(input.eventIds, actor(res), { dueOn: input.dueOn ?? undefined }));
    }));
  router.post("/payments", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await payments.create(paymentSchema.parse(req.body ?? {}), actor(res)));
    }));

  const counterpartySchema = z.object({ partyId: z.coerce.number().int().positive() });
  router.patch("/conditions/:id/counterparty",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { partyId } = counterpartySchema.parse(req.body ?? {});
      res.json(await conditionWrites.changeCounterparty(Number(req.params.id), partyId, actor(res)));
    }));

  const economicsSchema = z.object({
    name: z.string().trim().min(1).max(300).optional(),
    currency: z.string().trim().toUpperCase().length(3).optional(),
    ratePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    flatAmount: z.coerce.number().int().nullable().optional(),
    unitAmount: z.coerce.number().int().nullable().optional(),
    quantity: z.coerce.number().nullable().optional(),
    mgAmount: z.coerce.number().int().nullable().optional(),
    agAmount: z.coerce.number().int().nullable().optional(),
    termStart: z.string().date().nullable().optional(),
    termEnd: z.string().date().nullable().optional(),
    // 納期。いつまでに納めるか。契約期間の終了日とは別。
    deliveryDue: z.string().date().nullable().optional(),
    paymentTerms: z.string().trim().max(300).nullable().optional(),
    contractForm: z.string().trim().max(60).nullable().optional(),
    ...timeSettlementFields,
    taxCategory: z.enum(["taxable", "reduced", "exempt", "included"]).optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
    sublicenseConsent: sublicenseConsentSchema,
    sublicenseKind: sublicenseKindSchema,
    targetPartyId: z.coerce.number().int().positive().nullable().optional(),
    publisherSublicense: z.boolean().nullable().optional(),
    publisherSublicensee: z.string().trim().max(200).nullable().optional(),
    licenseFeeBasis: licenseFeeBasisSchema,
    rewardLabel: z.string().trim().max(60).nullable().optional(),
    royaltyExemptFirstCopies: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    royaltyExemptLaterPct: z.coerce.number().min(0).max(100).nullable().optional(),
    creditNotice: z.string().trim().max(600).nullable().optional(),
    creditFromWork: z.boolean().nullable().optional(),
    firstEditionPrice: z.coerce.number().int().min(0).nullable().optional(),
    firstEditionCopies: z.coerce.number().int().min(0).nullable().optional(),
    firstEditionRatePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    confirmWithinDays: z.coerce.number().int().min(1).max(60).nullable().optional(),
    priceBasis: z.enum(["list", "supply", "receipts"]).nullable().optional(),
    ...renewalFields,
    spec: z.string().trim().max(4000).nullable().optional(),
    deliverableOwnership: z.enum(["orderer", "contractor"]).nullable().optional(),
    orderNo: z.string().trim().max(60).nullable().optional(),
    usageType: usageTypeSchema,
    ...settlementRuleFields,
    reportDueDays: z.coerce.number().int().min(0).max(366).nullable().optional(),
    // 直接編集のときだけ通る（サービス側で確かめる）。
    kind: z.enum(["license", "product", "service", "expense", "fee"]).optional(),
    pricingModel: z.enum(["fixed", "unit_rate", "revenue_rate", "subscription", "none"]).optional()
  });
  // effectiveFrom に未来の日付を渡すと「予約された改訂」になる。
  // 契約変更を締結した日に記録できないと、適用開始日まで人が覚えているしかない。
  // inPlace は台帳の整理用。実績や文書があっても改訂にせず、その場で書き換える
  // （支払が立っている条件は断る）。
  router.patch("/conditions/:id",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { effectiveFrom, inPlace, ...patch } = economicsSchema.extend({
        effectiveFrom: z.string().date().nullable().optional(),
        inPlace: z.boolean().optional()
      }).parse(req.body ?? {});
      // 出版の条件は独占区分が要る（空のままでは保存しない。条件書の一覧に「—」で出る）。
      const before = await conditions.find(Number(req.params.id));
      if (before) {
        const exclusive = pubExclusivityProblem({ direction: before.direction, kind: before.kind,
          usageType: patch.usageType !== undefined ? patch.usageType : before.usageType,
          exclusivity: patch.exclusivity !== undefined ? patch.exclusivity : before.exclusivity });
        if (exclusive) throw new DomainError("VALIDATION", exclusive);
      }
      res.json(await conditionWrites.updateEconomics(
        Number(req.params.id), patch, actor(res), effectiveFrom ?? null, { inPlace: inPlace === true }));
    }));

  // 契約期間の更新。1本でもまとめてでも。支払が立っていれば改訂になる。
  router.post("/conditions-renew-term", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        ids: z.array(z.coerce.number().int().positive()).min(1).max(100),
        newEnd: z.string().date(),
        reason: z.string().trim().max(500).nullable().optional()
      }).parse(req.body ?? {});
      const done: Array<{ id: number; conditionNo: string | null; mode: string; from: string | null; to: string }> = [];
      const failed: Array<{ id: number; error: string }> = [];
      for (const id of input.ids) {
        try { done.push(await conditionWrites.renewTerm(id, input.newEnd, actor(res), input.reason ?? null)); }
        catch (e) { failed.push({ id, error: e instanceof Error ? e.message : String(e) }); }
      }
      res.json({ done, failed });
    }));

  // 無効化 → 削除の2段階。無効化は理由必須で、参照があってもできる。
  // 削除は無効化済みで、何も指していないものだけ。
  router.post("/conditions/:id/close", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      res.json(await conditionWrites.close(Number(req.params.id), input.reason, actor(res)));
    }));
  // 過去分として完了（まとめて）。完了扱いとは別の状態（closed_kind = archived。199）。取り消しは reopen。
  router.post("/conditions/archive", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        reason: z.string().trim().max(500).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await conditionWrites.archive(b.conditionIds, b.reason ?? "", actor(res)));
    }));
  router.post("/conditions/:id/reopen", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await conditionWrites.reopen(Number(req.params.id), actor(res)));
    }));

  router.post("/conditions/:id/void", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await conditionWrites.void(Number(req.params.id), reason, actor(res)));
    }));
  router.post("/conditions/:id/unvoid", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await conditionWrites.unvoid(Number(req.params.id), reason, actor(res)));
    }));
  router.delete("/conditions/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await conditionWrites.remove(Number(req.params.id), actor(res)));
    }));

  // 改訂の履歴。契約変更で金額を直すと版が増える。どれが生きているかを返す。
  router.get("/conditions/:id/revisions", asyncRoute(async (req, res) => {
    res.json({ revisions: await conditions.revisions(Number(req.params.id)) });
  }));

  // 予定明細。毎月28万円の1年契約なら12行並ぶ。
  // 状態は保存せず、実績と支払の割当から導く。
  router.get("/conditions/:id/schedules", asyncRoute(async (req, res) => {
    res.json({ ...await conditionSchedules.list(Number(req.params.id)),
               triggers: TRIGGER_KINDS, eventTypes: EVENT_TYPES,
               eventTypeByTrigger: EVENT_TYPE_BY_TRIGGER });
  }));

  const scheduleLine = z.object({
    seq: z.coerce.number().int().min(1).max(999),
    label: z.string().trim().max(120).nullable().optional(),
    triggerKind: z.enum(["on_execution", "on_delivery", "on_inspection", "periodic"]),
    plannedAmount: z.coerce.number().int(),
    // 発生予定日。実績にするときの発生日の既定値になる。
    dueOn: z.string().date().nullable().optional(),
    // 支払期日。支払条件から導けなければ空のまま。
    payOn: z.string().date().nullable().optional(),
    // その回の契約形式。空なら条件のものを継ぐ。
    contractForm: z.string().trim().max(60).nullable().optional(),
    // 役務提供期間。定期払いの回で使う。終了日は締め日の既定値になる。
    serviceFrom: z.string().date().nullable().optional(),
    serviceTo: z.string().date().nullable().optional()
  });
  router.put("/conditions/:id/schedules",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { lines } = z.object({ lines: z.array(scheduleLine).max(200) }).parse(req.body ?? {});
      res.json(await conditionSchedules.replace(
        Number(req.params.id),
        lines.map((l) => ({
          ...l, label: l.label ?? null, dueOn: l.dueOn ?? null, payOn: l.payOn ?? null,
          contractForm: l.contractForm ?? null,
          serviceFrom: l.serviceFrom ?? null, serviceTo: l.serviceTo ?? null
        })),
        actor(res)));
    }));

  // 定期の明細を組み立てる。保存はせず、並びを返すだけ（画面で直してから保存する）。
  const generateSchema = z.object({
    startOn: z.string().date(),
    count: z.coerce.number().int().min(1).max(120),
    everyMonths: z.coerce.number().int().min(1).max(12).optional(),
    // 料率は 0 で組める（金額は売上報告が来てから入る）。
    amount: z.coerce.number().int().min(0),
    triggerKind: z.enum(["on_execution", "on_delivery", "on_inspection", "periodic"]).optional(),
    labelSuffix: z.string().trim().max(20).optional(),
    // 画面で上書きしたいときだけ。既定は条件の支払条件。
    paymentTerms: z.string().trim().max(300).nullable().optional()
  });
  router.post("/conditions/:id/schedules/generate",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = generateSchema.parse(req.body ?? {});
      // 支払条件は条件が持っている。画面から入れ直させない。
      const condition = await conditions.find(Number(req.params.id));
      res.json({ lines: generateLines({
        startOn: input.startOn, count: input.count,
        everyMonths: input.everyMonths ?? 1, amount: input.amount,
        triggerKind: input.triggerKind ?? "periodic", labelSuffix: input.labelSuffix,
        paymentTerms: input.paymentTerms ?? condition?.paymentTerms ?? null,
        partyKind: condition?.counterparty?.kind ?? null,
        // 契約形式も条件が持っている。組んだ全回に同じものを入れる。
        contractForm: condition?.contractForm ?? null
      }) });
    }));

  // ---- 支払文書処理 ----
  //
  // 定期課金も料率も、予定 → 実績 → 決済文書 → 支払 の4手で進む。これまでは
  // その4手が4つの画面に散っていて、「今月どこまで済んだか」を見る場所が
  // 無かった。読むだけの経路を3本置く（書くのは既存の入口のまま）。

  const scopeOf = (query: Record<string, unknown>) => {
    const num = (name: string) => {
      const raw = String(query[name] ?? "").trim();
      if (!raw) return null;
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) {
        throw new DomainError("VALIDATION", `${name} は番号で指定してください`);
      }
      return value;
    };
    return {
      workId: num("workId"), partyId: num("partyId"), matterId: num("matterId"),
      conditionId: num("conditionId"), q: String(query.q ?? "").trim() || null
    };
  };

  // 条件を探す。作品・取引先・案件・語のどれからでも同じ形で返る。
  router.get("/closing/candidates", asyncRoute(async (req, res) => {
    res.json({ rows: await closing.candidates(scopeOf(req.query as Record<string, unknown>)) });
  }));

  // 1つの条件の回。予定の無い実績も同じ表に混ぜて返す（見落とさないため）。
  router.get("/closing/conditions/:id", asyncRoute(async (req, res) => {
    res.json(await closing.periods(Number(req.params.id)));
  }));

  // まとめて締める。何が起きるかを先に出してから実行する。
  const closeSchema = z.object({
    scheduleIds: z.array(z.coerce.number().int().positive()).min(1).max(200),
    // 相手先ごとに1枚にまとめる。省略すれば条件ごと（これまでどおり）。
    bundle: z.enum(["condition", "party"]).optional(),
    // 締める前に直した実績の額（回の id → 額・理由）。
    overrides: z.record(z.string(), z.object({
      amount: z.coerce.number().positive().nullable().optional(),
      note: z.string().max(500).nullable().optional(),
      // 紙の「品目・成果物」に出す名前（定期払い（月次）の画面で直したもの）。
      deliverable: z.string().max(300).nullable().optional()
    })).optional(),
    // 作る文書の担当者（計算書の「担当」・検収書の検収者）。省けば案件の担当。
    ownerStaffId: z.coerce.number().int().positive().nullable().optional()
  });
  // 定期払い（月次）：相手先 × 条件 × 月 のマス目。紙の品目名の型と行の並びを条件の系列に持たせる。
  const periodic = new PeriodicService(database);
  router.get("/periodic/board", asyncRoute(async (req, res) => {
    const q = z.object({ partyId: z.coerce.number().int().positive().optional(), q: z.string().trim().max(100).optional() }).parse(req.query);
    res.json(await periodic.board({ partyId: q.partyId ?? null, q: q.q ?? null }));
  }));
  router.put("/periodic/settings/:conditionId", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = z.object({
      itemTemplate: z.string().trim().max(300).nullable().optional(),
      sortOrder: z.coerce.number().int().min(0).max(9999).nullable().optional()
    }).parse(req.body ?? {});
    res.json(await periodic.saveSetting(Number(req.params.conditionId), b, actor(res)));
  }));
  router.post("/closing/preview",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const { scheduleIds, ...options } = closeSchema.parse(req.body ?? {});
      res.json(await closingClose.preview(scheduleIds, options));
    }));

  // 1件でも止まったら終わり、にはしない。できたものはでき、落ちたものは
  // 理由を返す。途中で止めると、どこまで進んだのか画面から読めなくなる。
  router.post("/closing/run",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { scheduleIds, ...options } = closeSchema.parse(req.body ?? {});
      res.json(await closingClose.run(scheduleIds, actor(res), options));
    }));

  // 月の表からこぼれるもの（締め日を過ぎた回・予定の無い実績）。
  router.get("/closing/strays", asyncRoute(async (req, res) => {
    res.json(await closing.strays(scopeOf(req.query as Record<string, unknown>)));
  }));

  // 料率なのに算定期間が1回も並んでいない条件。ここから1本ずつ並べる。
  router.get("/closing/royalty-gaps", asyncRoute(async (_req, res) => {
    res.json({ rows: await closing.royaltyGaps() });
  }));

  // 月の表。締め日がその月に入る回を全部。
  router.get("/closing", asyncRoute(async (req, res) => {
    const month = String(req.query.month ?? "").trim()
      || new Date().toISOString().slice(0, 7);
    res.json(await closing.month(month, scopeOf(req.query as Record<string, unknown>)));
  }));

  // 実績（条件明細の数値）。記録は消さず、取り消しは void で残す。
  // 検収書がそのまま使う項目。実績に入れておけば文書を作るとき人が入れずに済む。
  const inspectionFields = {
    // 権利の使い方。利用許諾料計算書はこれで算定の形が決まる。
    usageType: z.enum(["in_house", "sublicense", "oem"]).nullable().optional(),
    outConditionId: z.coerce.number().int().positive().nullable().optional(),
    // この報告の言語・地域（A-061）。表示名の並び。
    languages: z.array(z.string().trim().min(1).max(60)).max(30).nullable().optional(),
    regions: z.array(z.string().trim().min(1).max(60)).max(60).nullable().optional(),
    /** どの当社作品の売上か（A-027）。自社製造・自社販売の計算書の製品名になる。 */
    workId: z.coerce.number().int().positive().nullable().optional(),
    /** 基準価格（自社販売）／受領価格1個あたり（他社販売）。 */
    unitAmount: z.coerce.number().int().nullable().optional(),
    /** その回の料率（百万分率）。空ならイン条件の料率。 */
    ratePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
    /** 入金区分。前金・後金に分かれる契約で、どちらの入金かを持つ。 */
    paymentStage: z.enum(["advance", "balance"]).nullable().optional(),
    /** 受領額・受領価格が税込か。海外からの受領は税込で来る。 */
    taxIncluded: z.boolean().nullable().optional(),
    // 契約形式と役務提供期間。空なら予定の回・条件から継ぐ。
    contractForm: z.string().trim().max(60).nullable().optional(),
    serviceFrom: z.string().date().nullable().optional(),
    serviceTo: z.string().date().nullable().optional(),
    deliverable: z.string().trim().max(2000).nullable().optional(),
    inspectedOn: z.string().date().nullable().optional(),
    inspectorDept: z.string().trim().max(120).nullable().optional(),
    inspectorName: z.string().trim().max(120).nullable().optional(),
    // 時間精算の回（A-073）。実績時間と月次業務報告書の受領日。役務提供完了通知書に出る。
    hours: z.coerce.number().min(0).max(999999).nullable().optional(),
    reportReceivedOn: z.string().date().nullable().optional()
  };

  /**
   * 月次業務報告書（Excel）を読む（A-073）。実績入力の欄を埋めるための読み取りだけで、何も書かない。
   * 実績時間・提出日・案件別の実績・経費明細を返し、Excel の設定値（基本枠・基本報酬・基準単価）が
   * 条件明細と違えば警告する（正は条件明細）。回（scheduleId）を渡せば対象月も突き合わせる。
   */
  router.post("/conditions/:id/report-import",
    requireRole("admin", "legal"),
    express.raw({ type: () => true, limit: "26mb" }),
    asyncRoute(async (req, res) => {
      const condition = await conditions.find(Number(req.params.id));
      if (!condition) throw new DomainError("NOT_FOUND", `条件 ${req.params.id} が見つかりません`);
      const scheduleId = req.query.scheduleId ? Number(req.query.scheduleId) : null;
      const round = scheduleId
        ? ((await database.query("SELECT service_from, service_to, planned_amount FROM condition_schedules WHERE id = $1 AND condition_id = $2",
                                  [scheduleId, condition.id])).rows[0] as { service_from: unknown; service_to: unknown; planned_amount?: unknown } | undefined)
        : undefined;
      let report;
      try {
        report = parseMonthlyReport(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      } catch (e) {
        throw new DomainError("VALIDATION", `月次業務報告書として読めません：${(e as Error).message}`);
      }
      const warnings = reportWarnings(report, condition,
        round ? { serviceFrom: dateStr(round.service_from), serviceTo: dateStr(round.service_to) } : null);
      // この回に立てる実績の額（正は条件明細）。時間精算の条件は 基本（月額）＋超過 − 控除、そうでなければ予定の額。
      const planned = round?.planned_amount !== undefined && round?.planned_amount !== null ? Number(round.planned_amount) : (condition.flatAmount ?? 0);
      const hours = condition.timeSettlement
        ? settleHours({ timeSettlement: true, hoursIncluded: condition.hoursIncluded ?? 0, overageUnitAmount: condition.overageUnitAmount ?? null,
                        shortfallUnitAmount: condition.shortfallUnitAmount ?? null }, planned, report.actualHours)
        : null;
      const settlement = { timeSettlement: condition.timeSettlement, planned, amount: hours ? hours.total : planned,
                           overageHours: hours?.overageHours ?? 0, overageAmount: hours?.overageAmount ?? 0,
                           shortfallHours: hours?.shortfallHours ?? 0, shortfallAmount: hours?.shortfallAmount ?? 0 };
      if (!condition.timeSettlement && report.extraFee !== null && Math.round(report.extraFee) > 0) {
        warnings.push(`Excel の追加報酬 ${Math.round(report.extraFee).toLocaleString("ja-JP")} 円は、この条件では計算しません（時間精算の条件ではないので、予定の額で立てます）`);
      }
      res.json({ report, warnings, matterLines: matterLinesText(report), settlement });
    }));

  // 予定明細を実績に移す。予定と実績を繋ぐのは condition_events.schedule_id
  // だけで、これまで書く処理が無かった。
  const recordSchema = z.object({
    occurredOn: z.string().date().nullable().optional(),
    amount: z.coerce.number().int().nullable().optional(),
    eventType: z.enum(["manufacturing", "sales", "sublicense_receipt",
                       "inspection", "delivery", "service_period", "adjustment"]).optional(),
    note: z.string().trim().max(2000).nullable().optional(),
    /** 予定と違う額にした理由。検収書の変更履歴に出る。 */
    varianceNote: z.string().trim().max(2000).nullable().optional(),
    quantity: z.coerce.number().nullable().optional(),
    ...inspectionFields
  });
  router.post("/conditions/:id/schedules/:scheduleId/record",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = recordSchema.parse(req.body ?? {});
      res.status(201).json(await conditionSchedules.record(
        Number(req.params.id), Number(req.params.scheduleId), input, actor(res)));
    }));

  // この条件（改訂の全版）に立っている支払（取り消し以外）と、どの実績に割り当てたか。
  // 作品台帳・案件の「条件ごと」のポップアップが開くたびに引き直す（表の行は開いた時点のもので、
  // 立てたばかりの支払や、行の 1 件に丸めた支払が落ちることがあった）。
  router.get("/conditions/:id/payments", asyncRoute(async (req, res) => {
    const r = await database.query(
      `SELECT y.id, y.payment_no, y.status, y.due_on, y.paid_on, y.note, y.amount,
              array_remove(array_agg(DISTINCT al.event_id), NULL) AS event_ids
         FROM conditions c
         JOIN conditions x ON COALESCE(x.series_id, x.id) = COALESCE(c.series_id, c.id)
         JOIN payment_allocations al ON al.condition_id = x.id
         JOIN payments y ON y.id = al.payment_id
        WHERE c.id = $1 AND y.status <> 'canceled'
        GROUP BY y.id
        ORDER BY (y.status = 'paid'), y.due_on NULLS LAST, y.id`, [Number(req.params.id)]);
    res.json({ payments: (r.rows as any[]).map((y) => ({
      id: Number(y.id), paymentNo: y.payment_no ?? null, status: String(y.status), amount: Number(y.amount ?? 0),
      dueOn: dateStr(y.due_on), paidOn: dateStr(y.paid_on),
      note: y.note ?? null, eventIds: (Array.isArray(y.event_ids) ? y.event_ids : []).map(Number)
    })) });
  }));
  router.get("/conditions/:id/events", asyncRoute(async (req, res) => {
    res.json({
      events: await conditionEvents.list(Number(req.params.id)),
      types: EVENT_TYPES,
      // 権利の使い方と、その形で要る欄。画面はこれを見て欄を出し分ける。
      usageTypes: USAGE_TYPES,
      paymentStages: PAYMENT_STAGES
    });
  }));

  /**
   * 許諾したアウト条件を探す。
   *
   * 再許諾・他社販売の実績は「誰に許諾した分か」が要る。作品で絞って
   * 相手先の名前で引く。見つからなければ画面から条件明細の登録へ飛ばす。
   */
  router.get("/conditions/:id/out-candidates", asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    const like = `%${q}%`;
    // 実績の使い方（再許諾／自社製造・他社販売）。OUT 条件が別の形態を
    // 持っていれば候補から外す（選んでも登録で止まる）。形態なしの旧い OUT は残す。
    const usage = ["sublicense", "oem"].includes(String(req.query.usage ?? ""))
      ? String(req.query.usage) : "";
    const r = await database.query(
      `SELECT c.id, c.condition_no, c.name, c.status,
              -- 他社販売の受領価格は、許諾したアウト条件が決めている。
              -- 単価を持つ条件なら、実績の欄の既定値にする。
              c.pricing_model, c.unit_amount, c.currency, c.usage_type,
              p.name AS party_name, c.counterparty_id, w.title AS work_title,
              (SELECT string_agg(sc.label, '・' ORDER BY sc.scope_type, sc.sort_order, sc.label)
                 FROM condition_scopes sc WHERE sc.condition_id = c.id) AS scopes,
              -- 実績の言語・地域を選ぶ候補（A-061）
              (SELECT array_agg(sc.label ORDER BY sc.sort_order, sc.label)
                 FROM condition_scopes sc WHERE sc.condition_id = c.id AND sc.scope_type = 'language') AS languages,
              (SELECT array_agg(sc.label ORDER BY sc.sort_order, sc.label)
                 FROM condition_scopes sc WHERE sc.condition_id = c.id AND sc.scope_type = 'region') AS regions
         FROM conditions c
         LEFT JOIN parties p ON p.id = c.counterparty_id
         LEFT JOIN works   w ON w.id = c.work_id
        WHERE c.direction = 'out'
          AND c.status IN ('active', 'draft', 'scheduled')
          -- 作品では絞らない。並び順で寄せるだけにする。
          --
          -- 絞ると、作品を入れ忘れた許諾やシリーズ単位で登録した許諾が候補から
          -- 消える。消えたことは画面から読めないので、「アウト条件が1件も無い」
          -- のか「作品が違って隠れている」のかが分からないまま手が止まる。
          AND ($1 = '' OR c.name ILIKE $3 OR c.condition_no ILIKE $3
               OR p.name ILIKE $3 OR w.title ILIKE $3)
          AND ($4 = '' OR c.usage_type IS NULL OR c.usage_type NOT IN ('sublicense', 'oem')
               OR c.usage_type = $4)
        ORDER BY (c.work_id IS NOT DISTINCT FROM $2::bigint) DESC,
                 -- 次に、この作品から派生した作品（言語版など）の許諾。
                 (COALESCE($2::bigint = ANY(${WORK_LINEAGE_UP_SQL("c.work_id")}), false)) DESC,
                 (c.usage_type IS NOT DISTINCT FROM NULLIF($4, '')) DESC,
                 c.condition_no NULLS LAST, c.id
        LIMIT 50`,
      [q, await workIdOfCondition(Number(req.params.id)), like, usage]);
    // 許諾（OUT）の条件が1件も無いのか、探した言葉に当たらないだけなのかを
    // 画面が言い分けられるようにする。0件の理由が分からないと次の手が決まらない。
    const total = await database.query(
      `SELECT count(*)::int AS n FROM conditions
        WHERE direction = 'out' AND status IN ('active', 'draft', 'scheduled')`);
    res.json({
      total: Number((total.rows[0] as { n: number }).n ?? 0),
      conditions: (r.rows as Array<Record<string, any>>).map((c) => ({
        id: Number(c.id), conditionNo: str(c.condition_no), name: String(c.name ?? ""),
        status: String(c.status), partyName: str(c.party_name), partyId: int(c.counterparty_id),
        workTitle: str(c.work_title), scopes: str(c.scopes),
        pricingModel: String(c.pricing_model ?? "none"), unitAmount: int(c.unit_amount),
        usageType: str(c.usage_type),
        languages: Array.isArray(c.languages) ? c.languages.map(String) : [],
        regions: Array.isArray(c.regions) ? c.regions.map(String) : []
      }))
    });
  }));

  /** その条件の作品。アウト条件の候補を同じ作品に寄せるために使う。 */
  const workIdOfCondition = async (conditionId: number): Promise<number | null> => {
    const r = await database.query(
      "SELECT work_id FROM conditions WHERE id = $1", [conditionId]);
    const row = r.rows[0] as { work_id: number | null } | undefined;
    return row?.work_id ? Number(row.work_id) : null;
  };

  const eventSchema = z.object({
    eventType: z.enum(["manufacturing", "sales", "sublicense_receipt",
                       "inspection", "delivery", "service_period", "adjustment"]),
    occurredOn: z.string().date(),
    period: z.string().trim().max(60).nullable().optional(),
    quantity: z.coerce.number().nullable().optional(),
    sampleQuantity: z.coerce.number().nullable().optional(),
    grossAmount: z.coerce.number().int().nullable().optional(),
    deductions: z.coerce.number().int().min(0).optional(),
    // 利用形態のある実績は、実額を算定して入れるので渡さなくてよい。
    amount: z.coerce.number().int().default(0),
    note: z.string().trim().max(1000).nullable().optional(),
    // どの予定の回か。分納の支払日はここが繋がっていないと空になる。
    scheduleId: z.coerce.number().int().positive().nullable().optional(),
    // 予定との差分と次のアクション（A-030）。業務委託の実績で使う。
    expectedQuantity: z.coerce.number().nullable().optional(),
    expectedAmount: z.coerce.number().int().nullable().optional(),
    varianceNote: z.string().trim().max(2000).nullable().optional(),
    followUp: z.enum(["wait", "settle_short", "as_is"]).nullable().optional(),
    followUpDueOn: z.string().date().nullable().optional(),
    ...inspectionFields
  });
  /**
   * 実費・手数料を後から足す（交通費の漏れなど）。
   *
   * 実費・手数料の実績は、その種類の条件に付く。発注のときに実費の条件を作って
   * いなかったら「条件を作る → 実績を足す」の往復になる。委託料の条件から
   * 相手先・契約・通貨・期間・案件・作品を写して条件を作り、実績まで一度に立てる。
   * 金額は経費なら税込（非課税で受ける）。
   */
  router.post("/conditions/:id/extras",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        kind: z.enum(["expense", "fee"]),
        name: z.string().trim().min(1).max(200),
        amount: z.coerce.number().int().positive(),
        occurredOn: z.string().date(),
        note: z.string().trim().max(1000).nullable().optional()
      }).parse(req.body ?? {});
      const baseId = Number(req.params.id);
      const base = (await database.query(
        `SELECT c.id, c.kind, c.direction, c.counterparty_id, c.agreement_id, c.currency, c.term_start, c.term_end,
                c.tax_category, c.work_id,
                (SELECT ml.matter_id FROM matter_links ml
                  WHERE ml.target_type = 'condition' AND ml.target_ref = c.id::text ORDER BY ml.id LIMIT 1) AS matter_id
           FROM conditions c WHERE c.id = $1`, [baseId])).rows[0] as Record<string, any> | undefined;
      if (!base) throw new DomainError("NOT_FOUND", `条件 ${baseId} が見つかりません`);
      if (!["service", "expense", "fee"].includes(String(base.kind))) {
        throw new DomainError("VALIDATION", "実費・手数料を足せるのは業務委託の条件（委託料・実費・手数料）からです");
      }
      const who = actor(res);
      const made = await conditionWrites.create({
        matterId: base.matter_id ? Number(base.matter_id) : null,
        name: input.name, direction: base.direction === "out" ? "out" : "in", kind: input.kind,
        counterpartyId: Number(base.counterparty_id),
        agreementId: base.agreement_id ? Number(base.agreement_id) : null,
        workId: base.work_id ? Number(base.work_id) : null,
        currency: String(base.currency ?? "JPY"), pricingModel: "fixed", flatAmount: input.amount,
        // 経費は税込の実費なので消費税を重ねない。手数料は元の条件と同じ扱い（海外は税込）。
        taxCategory: input.kind === "expense" ? "exempt" : base.tax_category === "included" ? "included" : "taxable",
        termStart: dateStr(base.term_start), termEnd: dateStr(base.term_end),
        notes: [input.kind === "expense" ? "税込の実費" : "", input.note ?? "", `後から足した（${baseId} の業務）`]
          .filter(Boolean).join("／")
      }, who);
      const event = await conditionEvents.add(made.id, {
        eventType: "inspection", occurredOn: input.occurredOn, amount: input.amount,
        note: [input.name, input.note].filter(Boolean).join("／")
      }, who);
      res.status(201).json({ conditionId: made.id, conditionNo: made.conditionNo, eventId: event.id });
    }));

  router.post("/conditions/:id/events",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await conditionEvents.add(
        Number(req.params.id), eventSchema.parse(req.body ?? {}), actor(res)));
    }));

  /**
   * 管理者が実績を直す（A-041）。中身だけを直し、前後の値と理由を監査に残す。
   * 条件・文書・状態は動かさない（繋ぎ直しと取り消しの操作が持っている）。
   */
  const eventAmendSchema = z.object({
    reason: z.string().trim().min(1).max(500),
    amount: z.coerce.number().int().nullable().optional(),
    grossAmount: z.coerce.number().int().nullable().optional(),
    deductions: z.coerce.number().int().nullable().optional(),
    unitAmount: z.coerce.number().int().nullable().optional(),
    quantity: z.coerce.number().nullable().optional(),
    sampleQuantity: z.coerce.number().nullable().optional(),
    occurredOn: z.string().date().nullable().optional(),
    inspectedOn: z.string().date().nullable().optional(),
    serviceFrom: z.string().date().nullable().optional(),
    serviceTo: z.string().date().nullable().optional(),
    period: z.string().trim().max(60).nullable().optional(),
    deliverable: z.string().trim().max(2000).nullable().optional(),
    inspectorDept: z.string().trim().max(120).nullable().optional(),
    inspectorName: z.string().trim().max(120).nullable().optional(),
    hours: z.coerce.number().min(0).max(999999).nullable().optional(),
    reportReceivedOn: z.string().date().nullable().optional(),
    varianceNote: z.string().trim().max(2000).nullable().optional(),
    followUp: z.string().trim().max(2000).nullable().optional(),
    followUpDueOn: z.string().date().nullable().optional(),
    note: z.string().trim().max(2000).nullable().optional(),
    languages: z.array(z.string().trim().min(1).max(60)).max(30).nullable().optional(),
    regions: z.array(z.string().trim().min(1).max(60)).max(60).nullable().optional()
  });
  router.patch("/conditions/:id/events/:eventId",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, ...patch } = eventAmendSchema.parse(req.body ?? {});
      res.json(await conditionEvents.amend(
        Number(req.params.id), Number(req.params.eventId), patch, reason, actor(res)));
    }));

  /**
   * 工程表の「まとめて直す」（条件1本を段をまたいで直す）。
   *
   * 条件・予定・実績・支払を1回で送る。断られると分かっているもの（無効な
   * 条件・支払が立っている実績の金額）は、何も書く前に止める。
   * 実績と支払は A-041 と同じ扱いなので admin だけ。
   */
  const bundlePayment = z.object({
    id: z.coerce.number().int(),
    dueOn: z.string().date().nullable().optional(),
    basisReceivedOn: z.string().date().nullable().optional(),
    paidOn: z.string().date().nullable().optional(),
    note: z.string().trim().max(2000).nullable().optional()
  });
  const conditionBundleSchema = z.object({
    reason: z.string().trim().min(1).max(500),
    condition: economicsSchema.optional(),
    schedules: z.array(scheduleLine).max(200).optional(),
    event: z.object({ id: z.coerce.number().int() }).and(eventAmendSchema.omit({ reason: true })).optional(),
    // 実績を何件でも（検収の数量・金額を回ごとに）。
    events: z.array(z.object({ id: z.coerce.number().int() }).and(eventAmendSchema.omit({ reason: true }))).max(50).optional(),
    // 実績の金額を直す前に取り消す支払（支払済みは断る）。
    cancelPayment: z.object({ id: z.coerce.number().int() }).optional(),
    // 複数回の条件：回ごとに立っている支払をまとめて取り消す。
    cancelPayments: z.array(z.object({ id: z.coerce.number().int() })).max(50).optional(),
    payment: bundlePayment.optional(),
    // 複数回の条件：回ごとの支払日をまとめて直す。
    payments: z.array(bundlePayment).max(50).optional(),
    // 訂正版を作る決定済みの文書。作るのは下書きまで（決定も送信もしない）。複数回なら回ごとの検収書。
    reissue: z.array(z.coerce.number().int()).max(50).optional()
  });
  // 試算。保存と同じ段を 1 トランザクションの中で流して前後を読み、最後に取り消す（何も残らない）。
  router.post("/conditions/:id/bundle/preview",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, schedules, ...rest } = conditionBundleSchema.extend({ reason: z.string().trim().max(500).optional() })
        .parse(req.body ?? {});
      const parts = (db: Transactable) => ({
        conditions: new ConditionWriteService(db), schedules: new ConditionScheduleService(db),
        events: new ConditionEventService(db), payments: new PaymentService(db), documents: new DocumentIssueService(db)
      });
      res.json(await new ConditionBundleService(database, parts(database)).preview(Number(req.params.id), {
        ...rest,
        schedules: schedules?.map((l) => ({
          ...l, label: l.label ?? null, dueOn: l.dueOn ?? null, payOn: l.payOn ?? null,
          contractForm: l.contractForm ?? null,
          serviceFrom: l.serviceFrom ?? null, serviceTo: l.serviceTo ?? null
        }))
      }, reason ?? "", actor(res), parts));
    }));
  router.patch("/conditions/:id/bundle",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, schedules, ...rest } = conditionBundleSchema.parse(req.body ?? {});
      const bundle = new ConditionBundleService(database, {
        conditions: conditionWrites, schedules: conditionSchedules,
        events: conditionEvents, payments, documents: issues
      });
      res.json(await bundle.apply(Number(req.params.id), {
        ...rest,
        schedules: schedules?.map((l) => ({
          ...l, label: l.label ?? null, dueOn: l.dueOn ?? null, payOn: l.payOn ?? null,
          contractForm: l.contractForm ?? null,
          serviceFrom: l.serviceFrom ?? null, serviceTo: l.serviceTo ?? null
        }))
      }, reason, actor(res)));
    }));

  router.post("/conditions/:id/events/:eventId/void",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await conditionEvents.void(
        Number(req.params.id), Number(req.params.eventId), reason, actor(res)));
    }));

  const scopesSchema = z.object({
    scopes: z.array(z.object({
      scopeType: z.enum(["region", "language", "media", "channel"]),
      label: z.string().trim().min(1).max(120),
      code: z.string().trim().max(20).nullable().optional()
    })).max(200)
  });
  // 実績から文書を作る。検収書がこれにあたる。
  //
  // 下書き・発行・紐付けはそれぞれ別のトランザクションで走る（既存の発行経路を
  // 壊さないため）。途中で落ちたときは、できたところまでを返す。発行済みの文書に
  // 後から紐づけ直せるように、link だけの経路も別に置いてある。
  const eventDocSchema = z.object({
    templateKey: z.string().trim().min(1).max(120),
    eventIds: z.array(z.coerce.number().int().positive()).min(1).max(200),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    manualInputs: z.record(z.string(), z.unknown()).optional()
  });
  router.post("/conditions/:id/event-documents",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = eventDocSchema.parse(req.body ?? {});
      const conditionId = Number(req.params.id);
      // 実績を渡さないと、検収書の納品日・検収日・明細が条件の総額 1 行になる。
      const draft = await issues.createDraft({
        templateKey: input.templateKey, conditionIds: [conditionId],
        matterId: input.matterId ?? null, manualInputs: input.manualInputs ?? {},
        eventIds: input.eventIds
      }, actor(res));
      // 発行は必須項目が埋まっていないと弾かれる。下書きを残すと、
      // 押し直すたびに使われない行が積もるので、その場で捨てる。
      let issued;
      try {
        issued = await issues.issue(draft.id, actor(res));
      } catch (error) {
        await issues.void(draft.id, "発行できなかったため破棄", actor(res)).catch(() => undefined);
        throw error;
      }
      // 実績を結ぶのは検収書・計算書だけ。発注書を実績から作っても占有しない。
      const linked = settlesEvents(input.templateKey)
        ? await conditionEvents.linkDocument(conditionId, input.eventIds, issued.id, actor(res))
        : { linked: 0, documentNo: issued.documentNo };
      res.status(201).json({ document: issued, ...linked });
    }));

  // 発行済みの文書に実績を後から紐づける。上の経路が途中で落ちたときの復旧口。
  const linkDocSchema = z.object({
    documentId: z.coerce.number().int().positive(),
    eventIds: z.array(z.coerce.number().int().positive()).min(1).max(200)
  });
  router.post("/conditions/:id/events/link-document",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = linkDocSchema.parse(req.body ?? {});
      res.json(await conditionEvents.linkDocument(
        Number(req.params.id), input.eventIds, input.documentId, actor(res)));
    }));

  // 結びつけを外す。移行文書を結び直す作業では取り違えが起きるので、直せる道を残す。
  router.post("/conditions/:id/events/unlink-document",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = linkDocSchema.parse(req.body ?? {});
      res.json(await conditionEvents.unlinkDocument(
        Number(req.params.id), input.eventIds, input.documentId, actor(res)));
    }));

  router.put("/conditions/:id/scopes",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { scopes } = scopesSchema.parse(req.body ?? {});
      res.json(await conditionWrites.replaceScopes(
        Number(req.params.id),
        scopes.map((s) => ({ ...s, code: s.code ?? null })),
        actor(res)));
    }));

  // 共著の取り分（A-068。docs/royalty-shares.md）。条件の全体率を受取人ごとに何 % に分けるか。
  const sharesSchema = z.object({
    shares: z.array(z.object({
      partyId: z.coerce.number().int().positive(),
      /** 百万分率。60% は 600000。 */
      sharePpm: z.coerce.number().int().min(1).max(1_000_000),
      note: z.string().trim().max(200).nullable().optional(),
      /** 許諾者経由で払う（221）。当社からこの人に払わず、許諾者の計算書・支払に乗せる。 */
      viaCounterparty: z.boolean().nullable().optional()
    })).max(20),
    /** 分配を誰がするか（A-070）。direct=当社が受取人ごとに払う / representative=代表が分配。空は direct。 */
    distribution: z.enum(["direct", "representative"]).nullable().optional(),
    /** 同じ作品の他の料率の許諾条件（紙・電子）にも同じ按分を入れる。 */
    applyToWork: z.boolean().optional()
  });
  /** 取り分を変えると古くなる決定済みの条件書・計算書（royalty/share-impact.ts）。work=1 なら同じ作品の料率条件も。 */
  const shareImpactIds = async (id: number, work: boolean) => (work ? [id, ...await workRateConditionIds(database, id)] : [id]);
  router.get("/conditions/:id/share-impact", asyncRoute(async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    res.json(await shareImpact(database, await shareImpactIds(id, String(req.query.work ?? "") === "1")));
  }));
  router.put("/conditions/:id/shares",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { shares, distribution, applyToWork } = sharesSchema.parse(req.body ?? {});
      const id = Number(req.params.id);
      const result = await conditionWrites.replaceShares(id, shares, actor(res), distribution ?? null,
                                                         { applyToWork: applyToWork === true });
      res.json({ ...result, impact: await shareImpact(database, await shareImpactIds(id, applyToWork === true)) });
    }));

  // ---- 作品 ----
  router.get("/works", asyncRoute(async (req, res) => {
    // limit は既定 200（上限 500）。シリーズの書籍をまとめて選ぶ画面は、絞った語で多めに引く。
    const limit = Number(req.query.limit);
    res.json({ works: await works.list(String(req.query.q ?? ""), Number.isFinite(limit) && limit > 0 ? limit : undefined) });
  }));

  // 移行データの棚卸し。消してよいものを人が選ぶための材料。
  const legacyCleanup = new LegacyCleanupRepository(database);
  router.get("/cleanup/legacy", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const [conditions, works] = await Promise.all([legacyCleanup.conditions(), legacyCleanup.works()]);
    res.json({ conditions, works });
  }));

  /**
   * 修正の残骸の片づけ。
   *
   * 直す作業が残した途中の産物（出していない下書き・取り消した実績・無効に
   * した条件）を拾って並べる。捨てるのは選ばれたものだけで、何かが指して
   * いるものは断る。出した文書と取り消した支払は対象にしない（記録なので）。
   */
  const leftovers = () => new LeftoverService(database, {
    documents: issues, events: conditionEvents, conditions: conditionWrites
  });
  router.get("/cleanup/leftovers", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const items = await leftovers().list();
    res.json({ items, tally: tally(items) });
  }));

  const disposeSchema = z.object({
    reason: z.string().trim().min(1).max(500),
    picks: z.array(z.object({
      kind: z.enum(["draft", "event", "condition"]),
      id: z.coerce.number().int()
    })).min(1).max(200)
  });
  // 消す操作なので管理者だけ。条件の削除（既存の2段階）と同じ重さにする。
  router.post("/cleanup/leftovers/dispose", requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, picks } = disposeSchema.parse(req.body ?? {});
      res.json({ results: await leftovers().dispose(picks, reason, actor(res)) });
    }));

  // 台帳。作品と原作（Core Logic）の系譜を1回で返す。
  // 作品の統合の下見（/works/:id より前に置く）。
  router.get("/works/merge/preview", asyncRoute(async (req, res) => {
    const { fromId, intoId } = z.object({
      fromId: z.coerce.number().int().positive(), intoId: z.coerce.number().int().positive()
    }).parse(req.query ?? {});
    res.json(await workWrites.mergePreview(fromId, intoId));
  }));
  router.get("/works/tree", asyncRoute(async (req, res) => {
    res.json(await works.tree(String(req.query.q ?? ""), String(req.query.archived ?? "") === "1"));
  }));

  // ---- 許諾料の台帳（作品 › 利用許諾計算。docs/royalty-ledger.md）----
  // 作品を許諾している作家の一覧。
  router.get("/works/:id/royalty", asyncRoute(async (req, res) => {
    res.json(await royaltyLedger.forWork(Number(req.params.id)));
  }));
  // 回と文書（docs/royalty-ledger.md §9）。条件の行 × 回のマス、回号・計算書・支払・条件書。
  const roundOverview = new RoundOverviewService(database);
  // 監査 › 条件の点検（docs/navigation.md §6）。重複・決済の型が空・根拠の文書なし・作者に届かない許諾。
  router.get("/conditions-check", asyncRoute(async (_req, res) => {
    res.json(await new ConditionCheckService(database).run());
  }));
  // 重複した条件をまとめる（寄せる条件の報告・予定の行・依頼を残す条件へ移し、寄せる条件を無効にする）。
  router.post("/conditions-check/merge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        keepId: z.coerce.number().int().positive(),
        dropIds: z.array(z.coerce.number().int().positive()).min(1).max(20)
      }).parse(req.body ?? {});
      res.json(await new ConditionCheckService(database).merge(input.keepId, input.dropIds, actor(res)));
    }));
  // 作品 › 権利とお金の流れ（docs/navigation.md §5）。作者（IN）・作品の系譜・許諾先（OUT）とその対応、直近 12 か月のお金。
  // 実績マップ（ボードゲームの許諾料。docs/royalty-map.md）。作品ごとの 取引モデル × 相手先 × いつの分。
  const royaltyMap = new RoyaltyMapService(database, conditionEvents);
  router.get("/works/:id/royalty-map", asyncRoute(async (req, res) => {
    res.json(await royaltyMap.forWork(Number(req.params.id)));
  }));
  router.post("/royalty-map/entries", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      workId: z.coerce.number().int().positive(),
      usageType: z.enum(["in_house", "oem", "sublicense"]),
      outConditionId: z.coerce.number().int().positive().nullable().optional(),
      occurredOn: z.string().date(),
      period: z.string().trim().max(60).nullable().optional(),
      scheduleDue: z.string().date().nullable().optional(),
      languages: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      regions: z.array(z.string().trim().min(1).max(60)).max(40).optional(),
      edition: z.string().trim().max(60).nullable().optional(),
      quantity: z.coerce.number().min(0).nullable().optional(),
      sampleQuantity: z.coerce.number().min(0).nullable().optional(),
      unitAmount: z.coerce.number().int().min(0).nullable().optional(),
      grossAmount: z.coerce.number().int().min(0).nullable().optional(),
      // 再許諾の MSRP × 料率 × 個数（unitAmount＝MSRP）。再許諾先との料率（%）。
      outRatePct: z.coerce.number().gt(0).max(100).nullable().optional(),
      payDueOn: z.string().date().nullable().optional(),
      feeKind: z.enum(["royalty", "advance"]).nullable().optional(),
      taxIncluded: z.boolean().nullable().optional(),
      note: z.string().trim().max(1000).nullable().optional()
    }).parse(req.body ?? {});
    res.status(201).json(await royaltyMap.addEntry({ ...input, outConditionId: input.outConditionId ?? null }, actor(res)));
  }));
  router.get("/royalty-map/authors/:partyId", asyncRoute(async (req, res) => {
    res.json(await royaltyMap.authorUnbilled(Number(req.params.partyId)));
  }));
  router.get("/works/:id/rights-flow", asyncRoute(async (req, res) => {
    res.json(await new WorkRightsFlowService(database, royaltyReceipts).forWork(Number(req.params.id)));
  }));
  // 作品台帳の「経過」（works/timeline.ts）。監査記録から、この作品・条件・文書・支払・計算書の出来事を新しい順に。
  router.get("/works/:id/timeline", asyncRoute(async (req, res) => {
    const q = z.object({
      before: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().positive().max(300).optional(),
      kind: z.enum(["work", "condition", "document", "payment", "statement"]).optional()
    }).parse(req.query ?? {});
    res.json(await new WorkTimelineService(database).forWork(Number(req.params.id),
      { before: q.before ?? null, limit: q.limit, kind: q.kind ?? null }));
  }));
  // 作品台帳の帯と「この作品の作業」（works/board.ts）。権利の流れ・文書・支払文書から、やることだけを集める。
  router.get("/works/:id/board", asyncRoute(async (req, res) => {
    const flows = new WorkRightsFlowService(database, royaltyReceipts);
    res.json(await new WorkBoardService(database, {
      flow: (id) => flows.forWork(id),
      documents: (q) => documents.list({ ...q, limit: 500 }),
      pay: async (id) => (await paydocs.countsByWork([id])).get(id) ?? null
    }).forWork(Number(req.params.id)));
  }));
  // 変更合意書（報酬額の変更。fee-amendment.ts）。支払済み・検収済みの定額の条件の報酬を後から増減する。
  const amendLinesSchema = z.array(z.object({
    conditionId: z.coerce.number().int().positive(),
    afterMinor: z.coerce.number().int().min(0).default(0),
    // 単価×数量の条件：変更後の単価（円）と数量。合計はその積（fee-amendment.ts）。
    afterUnitMinor: z.coerce.number().int().min(0).nullable().optional(),
    afterQuantity: z.coerce.number().positive().max(1e9).nullable().optional(),
    // 定期払い・レベニューシェアの条件：変える回（支払済みの実績）。その回だけを変える。
    eventId: z.coerce.number().int().positive().nullable().optional(),
    reason: z.string().trim().max(200)
  })).min(1).max(50);
  const amendDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().or(z.literal(""));
  router.get("/fee-amendments/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    // eventIds は conditionIds と同じ並び（定期払い・レベニューシェアの回。ほかは 0 か空）。
    const input = z.object({ conditionIds: z.string().regex(/^\d+(,\d+)*$/),
                             eventIds: z.string().regex(/^\d*(,\d*)*$/).optional() }).parse(req.query ?? {});
    const ids = input.conditionIds.split(",").map(Number).slice(0, 50);
    const evs = (input.eventIds ?? "").split(",").map((x) => (Number(x) > 0 ? Number(x) : null));
    res.json(await previewFeeAmendment(database, ids, evs));
  }));
  router.post("/fee-amendments", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      lines: amendLinesSchema, effectiveOn: amendDateSchema, dueOn: amendDateSchema,
      note: z.string().trim().max(500).nullable().optional()
    }).parse(req.body ?? {});
    res.status(201).json(await draftFeeAmendment(database, issues, {
      lines: input.lines, effectiveOn: input.effectiveOn || null, dueOn: input.dueOn || null, note: input.note ?? null
    }, actor(res)));
  }));
  router.put("/fee-amendments/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      lines: amendLinesSchema, effectiveOn: amendDateSchema, dueOn: amendDateSchema,
      note: z.string().trim().max(500).nullable().optional()
    }).parse(req.body ?? {});
    res.json(await updateFeeAmendmentDraft(database, Number(req.params.id), {
      lines: input.lines, effectiveOn: input.effectiveOn ?? undefined, dueOn: input.dueOn ?? undefined, note: input.note ?? undefined
    }));
  }));
  // 作品 › 権利とお金の流れ：再許諾・他社販売（OEM）の通知書／承諾書の下書きを作る（作者宛て。sublicense-notice.ts）。
  // 作者の条件の事前承諾が「不要」なら通知書、それ以外は承諾書。kind で選び直せる。
  router.post("/sublicense-notices", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      inConditionId: z.coerce.number().int().positive(),
      outConditionId: z.coerce.number().int().positive().nullable().optional(),
      kind: z.enum(["notice", "consent"]).nullable().optional()
    }).parse(req.body ?? {});
    res.status(201).json(await draftSublicenseNotice(database, issues,
      { inConditionId: input.inConditionId, outConditionId: input.outConditionId ?? null, kind: input.kind ?? null }, actor(res)));
  }));
  // 作品 › 許諾地域×許諾言語の表。行＝地域・列＝言語・マス＝許諾（OUT）と、作者から取った範囲との照合。
  // 作品をまたぐ 許諾地域 × 許諾言語 の一覧。行＝作品・列＝言語、地域は選ぶ（選ばなければ全地域を畳む）。
  router.get("/works-rights-matrix", asyncRoute(async (req, res) => {
    const input = z.object({
      region: z.string().trim().max(80).optional(),
      q: z.string().trim().max(200).optional(),
      category: z.enum(["publishing", "game", "other"]).optional(),
      party: z.coerce.number().int().positive().optional(),
      show: z.enum(["granted", "issues", "open", "all"]).optional(),
      ended: z.enum(["0", "1", "true", "false"]).optional()
    }).parse(req.query ?? {});
    res.json(await new RightsOverviewService(database).overview({
      includeEnded: input.ended === "1" || input.ended === "true", region: input.region || null, q: input.q || null,
      category: input.category ?? null, partyId: input.party ?? null, show: input.show ?? "granted"
    }));
  }));
  router.get("/works/:id/rights-matrix", asyncRoute(async (req, res) => {
    const includeEnded = req.query.ended === "1" || req.query.ended === "true";
    res.json(await new WorkRightsMatrixService(database, (id) => works.envelope(id)).forWork(Number(req.params.id), includeEnded));
  }));
  // 許諾地域・許諾言語レポート（ひな形 rights_matrix_report。works/rights-matrix-report.ts、docs/rights-matrix-report.md）。
  // 画面の表と同じ集計・同じ絞り込みを紙にする。読むだけで、番号は振らない。
  const rightsReport = () => new RightsMatrixReportService(
    database, new WorkRightsMatrixService(database, (id) => works.envelope(id)), new RightsOverviewService(database));
  const rightsReportFlags = z.object({
    ended: z.enum(["0", "1", "true", "false"]).optional(),
    party: z.coerce.number().int().positive().optional(),
    remarks: z.string().max(2000).optional()
  });
  const sendPdf = async (res: express.Response, html: string, asciiName: string, name: string) => {
    const buffer = await pdf.render(html);
    res.type("application/pdf")
       .setHeader("content-disposition", `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(buffer);
  };
  const workReport = async (req: express.Request) => {
    const q = rightsReportFlags.parse(req.query ?? {});
    return rightsReport().renderWork(Number(req.params.id), {
      includeEnded: q.ended === "1" || q.ended === "true", partyId: q.party ?? null, remarks: q.remarks ?? null
    });
  };
  router.get("/works/:id/rights-matrix/report/html", asyncRoute(async (req, res) => {
    res.type("html").send((await workReport(req)).html);
  }));
  router.get("/works/:id/rights-matrix/report/pdf", asyncRoute(async (req, res) => {
    const { html, matrix } = await workReport(req);
    await sendPdf(res, html, `rights-matrix-${matrix.work.id}-${matrix.today}.pdf`,
      `許諾地域・許諾言語レポート_${fileSafe(matrix.work.title)}_${matrix.today}.pdf`);
  }));
  const overviewReportInput = z.object({
    region: z.string().trim().max(80).optional(),
    q: z.string().trim().max(200).optional(),
    category: z.enum(["publishing", "game", "other"]).optional(),
    show: z.enum(["granted", "issues", "open", "all"]).optional()
  }).and(rightsReportFlags);
  const overviewReport = async (req: express.Request) => {
    const q = overviewReportInput.parse(req.query ?? {});
    return rightsReport().renderOverview({
      includeEnded: q.ended === "1" || q.ended === "true", region: q.region || null, q: q.q || null,
      category: q.category ?? null, partyId: q.party ?? null, show: q.show ?? "granted", remarks: q.remarks ?? null
    });
  };
  router.get("/works-rights-matrix/report/html", asyncRoute(async (req, res) => {
    res.type("html").send((await overviewReport(req)).html);
  }));
  router.get("/works-rights-matrix/report/pdf", asyncRoute(async (req, res) => {
    const { html, overview } = await overviewReport(req);
    await sendPdf(res, html, `rights-matrix-overview-${overview.today}.pdf`, `許諾地域・許諾言語レポート_作品一覧_${overview.today}.pdf`);
  }));
  // 作品の刊行物（版元・ISBN・刊行日・本体価格。docs/work-editions.md、infra/v3/193）。
  const workEditions = new WorkEditionService(database);
  const editionBody = z.object({
    // 紙／電子（222）。空は紙。
    media: z.enum(["print", "digital"]).nullable().optional(),
    // 電子の CID（書店ごと）。渡せばこの組に入れ直す。
    cids: z.array(z.object({ cid: z.string().trim().min(1).max(100), store: z.string().trim().max(100).nullable().optional() })).max(50).nullable().optional(),
    publisherPartyId: z.coerce.number().int().positive().nullable().optional(),
    relation: z.enum(EDITION_RELATIONS as [EditionRelation, ...EditionRelation[]]).optional(),
    isbn: z.string().max(40).nullable().optional(),
    editionTitle: z.string().max(500).nullable().optional(),
    publishedOn: z.string().max(10).nullable().optional(),
    listPrice: z.coerce.number().int().min(0).nullable().optional(),
    outConditionId: z.coerce.number().int().positive().nullable().optional(),
    notes: z.string().max(2000).nullable().optional()
  });
  router.get("/works/:id/editions", asyncRoute(async (req, res) => {
    res.json(await workEditions.list(Number(req.params.id)));
  }));
  router.post("/works/:id/editions", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.status(201).json(await workEditions.create(Number(req.params.id), editionBody.parse(req.body ?? {}), actor(res)));
  }));
  router.put("/work-editions/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await workEditions.update(Number(req.params.id), editionBody.parse(req.body ?? {}), actor(res)));
  }));
  router.delete("/work-editions/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await workEditions.remove(Number(req.params.id), actor(res)));
  }));
  router.get("/works/:id/round-overview", asyncRoute(async (req, res) => {
    res.json(await roundOverview.forWork(Number(req.params.id)));
  }));
  // 入金と作者への支払（docs/royalty-ledger.md §10）。取引先からの入金（OUT）から作者（IN）ごとの報告を起こす。
  const royaltyReceipts = new RoyaltyReceiptService(database, conditionEvents);
  router.get("/royalty-receipts", asyncRoute(async (req, res) => {
    const input = z.object({
      from: z.string().date().optional(), to: z.string().date().optional(),
      outConditionId: z.coerce.number().int().positive().optional(),
      workId: z.coerce.number().int().positive().optional(),
      paymentId: z.coerce.number().int().positive().optional(),
      state: z.enum(["unreported", "mismatch", "waiting", "issued", "none", "open"]).optional()
    }).parse(req.query);
    res.json(await royaltyReceipts.list(input));
  }));
  // 入金から計算書（支払文書 › 入金から計算書）。入金の記録 → 報告 → 計算書 → 支払 を 1 回で（royalty/receipt-settle.ts）。
  const receiptSettle = new ReceiptSettleService(database, {
    receipts: royaltyReceipts, payments, issuer: statementIssuer, events: conditionEvents
  });
  // 作者ごとの契約の選び直し（基本契約・個別契約番号）。紙の「対象契約」「契約番号」に出る。
  const contractChoiceSchema = z.array(z.object({
    conditionId: z.coerce.number().int().positive(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    termsNo: z.string().trim().max(60).nullable().optional()
  })).max(30).nullable().optional();
  const settleSchema = z.object({
    paymentId: z.coerce.number().int().positive().nullable().optional(),
    outConditionId: z.coerce.number().int().positive().nullable().optional(),
    workId: z.coerce.number().int().positive().nullable().optional(),
    usageType: z.enum(["sublicense", "oem", "in_house"]).nullable().optional(),
    amount: z.coerce.number().int().min(0).nullable().optional(),
    quantity: z.coerce.number().min(0).nullable().optional(),
    unitAmount: z.coerce.number().int().min(0).nullable().optional(),
    sampleQuantity: z.coerce.number().min(0).nullable().optional(),
    paidOn: z.string().date().nullable().optional(),
    taxIncluded: z.coerce.boolean().nullable().optional(),
    paymentStage: z.enum(["advance", "balance"]).nullable().optional(),
    languages: z.array(z.string().trim().min(1).max(60)).max(20).nullable().optional(),
    regions: z.array(z.string().trim().min(1).max(60)).max(20).nullable().optional(),
    note: z.string().trim().max(2000).nullable().optional(),
    authors: z.array(z.coerce.number().int().positive()).max(30).nullable().optional(),
    contracts: contractChoiceSchema,
    statementNotes: z.string().trim().max(4000).nullable().optional(),
    draftOnly: z.coerce.boolean().nullable().optional(),
    withPayment: z.coerce.boolean().nullable().optional(),
    dueOn: z.string().date().nullable().optional()
  });
  router.get("/royalty-settle/licensees", asyncRoute(async (req, res) => {
    res.json({ parties: await receiptSettle.licensees(String(req.query.q ?? "")) });
  }));
  router.get("/royalty-settle/outs", asyncRoute(async (req, res) => {
    const { partyId } = z.object({ partyId: z.coerce.number().int().positive() }).parse(req.query);
    res.json(await receiptSettle.outsOf(partyId));
  }));
  // 複数の入金（前金と後金、別の取引先）を作者ごとに 1 枚へ。receipts が無ければ 1 件として扱う。
  const settleManySchema = z.object({
    receipts: z.array(settleSchema).min(1).max(20),
    authors: z.array(z.coerce.number().int().positive()).max(30).nullable().optional(),
    contracts: contractChoiceSchema,
    statementNotes: z.string().trim().max(4000).nullable().optional(),
    draftOnly: z.coerce.boolean().nullable().optional(),
    withPayment: z.coerce.boolean().nullable().optional(),
    dueOn: z.string().date().nullable().optional()
  });
  const manyOf = (body: unknown) => {
    const b = (body ?? {}) as { receipts?: unknown };
    if (Array.isArray(b.receipts)) return settleManySchema.parse(b);
    const one = settleSchema.parse(b);
    return { receipts: [one], authors: one.authors, contracts: one.contracts, statementNotes: one.statementNotes, draftOnly: one.draftOnly, withPayment: one.withPayment, dueOn: one.dueOn };
  };
  router.post("/royalty-settle/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const input = manyOf(req.body);
    const many = await receiptSettle.previewMany(input);
    // 1 件のときは従来の形（受け手の互換）。
    res.json(input.receipts.length === 1 && !Array.isArray((req.body as any)?.receipts)
      ? many.receipts[0] : many);
  }));
  router.post("/royalty-settle", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.status(201).json(await receiptSettle.settleMany(manyOf(req.body), actor(res)));
  }));
  router.post("/royalty-receipts/reports", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        paymentId: z.coerce.number().int().positive(),
        outConditionId: z.coerce.number().int().positive(),
        entries: z.array(z.object({
          conditionId: z.coerce.number().int().positive(),
          grossAmount: z.coerce.number().int().positive().nullable().optional(),
          quantity: z.coerce.number().min(0).nullable().optional(),
          unitAmount: z.coerce.number().int().min(0).nullable().optional(),
          sampleQuantity: z.coerce.number().min(0).nullable().optional(),
          taxIncluded: z.boolean().nullable().optional(),
          paymentStage: z.enum(["advance", "balance"]).nullable().optional(),
          languages: z.array(z.string().trim().min(1).max(60)).max(20).nullable().optional(),
          regions: z.array(z.string().trim().min(1).max(60)).max(20).nullable().optional(),
          note: z.string().trim().max(2000).nullable().optional()
        })).min(1).max(30)
      }).parse(req.body ?? {});
      res.status(201).json(await royaltyReceipts.createReports(input, actor(res)));
    }));
  router.get("/royalty-rounds", asyncRoute(async (req, res) => {
    const input = z.object({
      from: z.string().date().optional(), to: z.string().date().optional(),
      partyId: z.coerce.number().int().positive().optional(),
      workId: z.coerce.number().int().positive().optional(),
      kind: z.enum(["period", "event"]).optional(),
      openOnly: z.enum(["1", "true", "0", "false"]).optional()
    }).parse(req.query);
    res.json(await roundOverview.cross({ ...input, openOnly: input.openOnly === "1" || input.openOnly === "true" }));
  }));
  // 台帳。workId を付ければ作家 × その作品、付けなければ作家 × 全作品。
  /** 取引モデル（利用形態）ごとの計算書の出し分け表。運用の画面が見せる。 */
  router.get("/royalty/statement-models", (_req, res) => {
    res.json({ models: STATEMENT_MODELS });
  });

  router.get("/royalty-ledger", asyncRoute(async (req, res) => {
    const input = z.object({
      partyId: z.coerce.number().int().positive(),
      workId: z.coerce.number().int().positive().nullable().optional()
    }).parse(req.query ?? {});
    res.json(await royaltyLedger.ledger(input.partyId, input.workId ?? null));
  }));
  // 今期は無し（その回は報告が来なかった）。DELETE で取り消す。
  const ledgerSkipSchema = z.object({
    conditionId: z.coerce.number().int().positive(),
    scheduleId: z.coerce.number().int().positive(),
    reason: z.string().trim().max(500).nullable().optional()
  });
  router.post("/royalty-ledger/skips", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = ledgerSkipSchema.parse(req.body ?? {});
      res.json(await royaltyLedger.skip(input.conditionId, input.scheduleId, input.reason ?? null, actor(res)));
    }));
  router.delete("/royalty-ledger/skips", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = ledgerSkipSchema.parse(req.query ?? {});
      res.json(await royaltyLedger.skip(input.conditionId, input.scheduleId, null, actor(res), true));
    }));
  // 条件明細の基本契約・個別契約（条件書）。付け替えは /links（条件の合意・条件の文書）で。
  router.get("/conditions/:id/contracts", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    res.json({ ...(await conditionContracts(database, id)), candidates: await contractCandidates(database, id) });
  }));
  // 許諾先（OUT 条件）から見た報告。台帳で入れた実績は IN 条件に付くので、OUT の画面はここから引く。
  router.get("/conditions/:id/out-reports", asyncRoute(async (req, res) => {
    res.json(await royaltyLedger.outReports(Number(req.params.id)));
  }));
  // 許諾先（OUT 条件）からの発売前の報告（infra/v3/242）。利用許諾料計算書の詳細書類（別紙）に出る。
  const releaseReports = new ReleaseReportService(database);
  const releaseReportBody = z.object({
    editionLabel: z.string().max(200).nullable().optional(),
    brandName: z.string().max(200).nullable().optional(),
    territory: z.string().max(500).nullable().optional(),
    reportedOn: z.string().max(10).nullable().optional(),
    note: z.string().max(2000).nullable().optional()
  });
  router.get("/conditions/:id/release-reports", asyncRoute(async (req, res) => {
    res.json(await releaseReports.list(Number(req.params.id)));
  }));
  router.post("/conditions/:id/release-reports", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.status(201).json(await releaseReports.create(Number(req.params.id), releaseReportBody.parse(req.body ?? {}), actor(res)));
  }));
  router.put("/release-reports/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await releaseReports.update(Number(req.params.id), releaseReportBody.parse(req.body ?? {}), actor(res)));
  }));
  router.delete("/release-reports/:id", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await releaseReports.remove(Number(req.params.id), actor(res)));
  }));
  // 出版（紙・電子）の作者の条件の一括払い（infra/v3/244）。払い方と一括の回。計算方式・定額・前払保証も合わせて書く。
  const pubLump = new PubLumpService(database, conditionWrites);
  router.get("/conditions/:id/pub-lump", asyncRoute(async (req, res) => {
    res.json(await pubLump.get(Number(req.params.id)));
  }));
  router.put("/conditions/:id/pub-lump", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const body = z.object({
      mode: z.enum(["royalty", "lump", "lump_advance", "lump_separate"]),
      installments: z.array(z.object({
        amount: z.coerce.number().positive(),
        payRule: z.enum(["after_release", "on_date"]),
        payOn: z.string().date().nullable().optional()
      })).max(24).default([])
    }).parse(req.body ?? {});
    res.json(await pubLump.save(Number(req.params.id), body, actor(res)));
  }));
  // 報告を直す。決定した計算書に載った報告は admin だけ（直したあと、台帳から訂正版を出し直す）。
  // 載っていない報告は legal も直せる（前金・後金、税込・税抜の付け違いなど）。
  router.post("/royalty-ledger/corrections", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionId: z.coerce.number().int().positive(),
        eventId: z.coerce.number().int().positive(),
        reason: z.string().trim().min(1).max(500),
        quantity: z.coerce.number().nullable().optional(),
        unitAmount: z.coerce.number().int().nullable().optional(),
        grossAmount: z.coerce.number().int().nullable().optional(),
        sampleQuantity: z.coerce.number().min(0).nullable().optional(),
        occurredOn: z.string().date().nullable().optional(),
        languages: z.array(z.string().trim().min(1).max(60)).max(30).nullable().optional(),
        regions: z.array(z.string().trim().min(1).max(60)).max(60).nullable().optional(),
        taxIncluded: z.boolean().nullable().optional(),
        paymentStage: z.enum(["advance", "balance"]).nullable().optional(),
        note: z.string().trim().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.correct(
        { ...input, isAdmin: res.locals.currentUser?.role === "admin" }, conditionEvents, actor(res)));
    }));
  // 予定の行（A-062）。この許諾先・言語・地域から from 以降の回に報告が来るはず。
  router.post("/royalty-ledger/plans", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionId: z.coerce.number().int().positive(),
        outConditionId: z.coerce.number().int().positive().nullable().optional(),
        languages: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
        regions: z.array(z.string().trim().min(1).max(60)).max(60).optional(),
        fromOn: z.string().date(),
        note: z.string().trim().max(500).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await royaltyLedger.plan({
        conditionId: input.conditionId, outConditionId: input.outConditionId ?? null,
        languages: input.languages ?? [], regions: input.regions ?? [], fromOn: input.fromOn, note: input.note ?? null
      }, actor(res)));
    }));
  router.delete("/royalty-ledger/plans/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await royaltyLedger.unplan(Number(req.params.id), actor(res)));
    }));
  // 古い空の回をまとめて報告なしにする。before より前の締めで、実績の無い回だけ。
  router.post("/royalty-ledger/skips/before", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        partyId: z.coerce.number().int().positive(),
        workId: z.coerce.number().int().positive().nullable().optional(),
        before: z.string().date()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.skipBefore(input.partyId, input.workId ?? null, input.before, actor(res)));
    }));
  // 計算書の出し方（条件）と、作家の計算書のまとめ方（取引先）。null で既定に戻す。
  // 出版の条件に年 1 回の締め（時限式の回）をまとめて立てる（docs/royalty-shares.md §5.4）。試算してから立てる。
  const annualCloses = new AnnualCloseService(database, { schedules: conditionSchedules });
  const annualSchema = z.object({
    usageType: z.enum(["pub_digital", "pub_print"]).default("pub_digital"),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    count: z.coerce.number().int().min(1).max(5).default(1),
    // 期間を指定した 1 回だけの回（移行時の一掃）。
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    onlyWithStrays: z.coerce.boolean().optional()
  });
  router.post("/royalty-ledger/closes/bulk/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await annualCloses.preview(annualSchema.parse(req.body ?? {})));
    }));
  router.post("/royalty-ledger/closes/bulk", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await annualCloses.run(annualSchema.parse(req.body ?? {}), actor(res)));
    }));
  // 個人への支払日を 20 日に揃える（すでに立っている回）。試算してから直す。conditions/individual-pay-day.ts
  const individualPayDay = new IndividualPayDayService(database);
  router.get("/schedules/individual-pay-day", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await individualPayDay.preview());
  }));
  router.post("/schedules/individual-pay-day", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ scheduleIds: z.array(z.coerce.number().int().positive()).min(1).max(2000) }).parse(req.body ?? {});
      res.status(201).json(await individualPayDay.run(input.scheduleIds, actor(res)));
    }));
  // 同じ人・同じ回の計算書が 2 枚（受取人としての分と本人の分）に分かれたものを 1 枚にまとめる。
  // 未払いの支払は取り消して 1 本に立て直す。royalty/statement-merge.ts
  const statementMerge = new StatementMergeService(database, statementIssuer, payments);
  router.get("/royalty-ledger/statements/merge", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await statementMerge.preview());
  }));
  router.post("/royalty-ledger/statements/merge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ keys: z.array(z.string().min(1).max(200)).min(1).max(500) }).parse(req.body ?? {});
      res.json(await statementMerge.run(input.keys, actor(res)));
    }));

  // ---- 整理する：取引先の木を 1 本ずつ直す（docs/v3-tidy.md）----
  const tidy = new TidyService(database, {
    map: agreementMap, merge: partyMerge, term: termDefault, notice: noticeFill, statements: statementMerge,
    related: documentParties, successions
  });
  router.get("/tidy/parties", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json({ parties: await tidy.parties({
      keyword: String(req.query.q ?? ""), issuesOnly: String(req.query.issues ?? "") === "1"
    }) });
  }));
  router.get("/tidy/parties/:id", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const tree = await tidy.forParty(Number(req.params.id));
    if (!tree) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(tree);
  }));
  // 出した計算書の対象期間を回の期間に揃えて、訂正版で一括で出し直す。試算してから出す。
  const periodReissue = new StatementPeriodReissueService(database, statementIssuer);
  const reissueUsage = z.enum(["pub_digital", "pub_print"]).default("pub_digital");
  router.post("/royalty-ledger/statements/period-reissue/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = z.object({
        usageType: reissueUsage,
        // 担当者を入れる（担当が違う・担当の行の無い古いひな形の計算書も出し直す）。
        ownerStaffId: z.coerce.number().int().positive().nullable().optional(),
        // 個人宛ての計算書の支払日を 20 日にする（回と未払いの支払の期日も直す）。
        individualPayDay: z.boolean().optional()
      }).parse(req.body ?? {});
      res.json(await periodReissue.preview(input));
    }));
  router.post("/royalty-ledger/statements/period-reissue", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        usageType: reissueUsage,
        documentIds: z.array(z.coerce.number().int().positive()).min(1).max(300),
        reason: z.string().trim().max(500).nullable().optional(),
        // 訂正版の担当者（計算書の「担当」）。省けば元の計算書の担当のまま。
        ownerStaffId: z.coerce.number().int().positive().nullable().optional(),
        individualPayDay: z.boolean().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await periodReissue.run(input, actor(res)));
    }));
  router.put("/royalty-ledger/timing", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionId: z.coerce.number().int().positive(),
        timing: z.enum(["periodic", "event"]).nullable()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.setTiming(input.conditionId, input.timing, actor(res)));
    }));
  // 報告をどの回（締め）に付けるかを変える（過去分の整理）。null で発生日による振り分けに戻す。
  router.put("/royalty-ledger/events/:id/round", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionId: z.coerce.number().int().positive(),
        scheduleId: z.coerce.number().int().positive().nullable()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.moveEvent(input.conditionId, Number(req.params.id), input.scheduleId, actor(res)));
    }));
  router.put("/royalty-ledger/bundle", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        partyId: z.coerce.number().int().positive(),
        bundle: z.enum(["per_work", "per_party"]).nullable()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.setBundle(input.partyId, input.bundle, actor(res)));
    }));
  /** 計算書に取引モデルを混ぜるか（既定は取引モデルごとに分ける）。 */
  router.put("/royalty-ledger/mix-models", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        partyId: z.coerce.number().int().positive(),
        mix: z.boolean()
      }).parse(req.body ?? {});
      res.json(await royaltyLedger.setMixModels(input.partyId, input.mix, actor(res)));
    }));

  router.get("/works/:id", asyncRoute(async (req, res) => {
    const work = await works.find(Number(req.params.id));
    if (!work) return res.status(404).json({ error: "作品が見つかりません" });
    res.json(work);
  }));

  const workPatchSchema = z.object({
    title: z.string().trim().min(1).max(300).optional(),
    titleKana: z.string().trim().max(300).nullable().optional(),
    kind: z.enum(["own", "source_ip", "derivative"]).optional(),
    businessLine: z.string().trim().max(120).nullable().optional(),
    status: z.enum(["planning", "in_production", "released", "archived"]).optional(),
    remarks: z.string().trim().max(2000).nullable().optional(),
    copyrightNotice: z.string().trim().max(300).nullable().optional(),
    thirdPartyRights: z.string().trim().max(600).nullable().optional(),
    // 原作名（196）。空は「作品名と同じ」に戻す。
    sourceTitle: z.string().trim().max(300).nullable().optional().transform((v) => (v === "" ? null : v))
  });
  router.patch("/works/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workWrites.update(
        Number(req.params.id), workPatchSchema.parse(req.body ?? {}), actor(res)));
    }));

  // クレジット表記の履歴（A-031）。重版で変わる著作権表示を、適用開始日つきで持つ。
  // 電子書籍の配信コード（CID）。売上の取込が作品を当てる鍵（A-069）。作品の画面で入れる。
  router.get("/works/:id/ebook-codes", asyncRoute(async (req, res) => {
    res.json({ codes: await ebookSales.codesOf(Number(req.params.id)) });
  }));
  router.put("/works/:id/ebook-codes", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        cid: z.string().trim().min(1).max(60), title: z.string().trim().max(400).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await ebookSales.mapCode(input.cid, Number(req.params.id), input.title ?? null, actor(res)));
    }));
  router.delete("/works/:id/ebook-codes/:cid", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await ebookSales.unmapCode(String(req.params.cid), actor(res)));
    }));

  // 作品の条件をまとめて直す（料率・取り分・共著者・クレジット・取引モデル名）。works/matrix.ts
  const workMatrix = new WorkMatrixService(database);
  router.get("/work-matrix/search", asyncRoute(async (req, res) => {
    res.json({ works: await workMatrix.search(String(req.query.q ?? "")) });
  }));
  router.get("/work-matrix/conditions", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 1000);
    res.json({ conditions: await workMatrix.conditions(ids) });
  }));
  router.get("/work-matrix", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
    res.json({ works: await workMatrix.load(ids) });
  }));
  const matrixSchema = z.object({
    conditions: z.array(z.object({
      id: z.coerce.number().int().positive(),
      name: z.string().trim().min(1).max(300).optional(),
      ratePpm: z.coerce.number().int().min(0).max(1_000_000).optional(),
      shares: z.array(z.object({
        partyId: z.coerce.number().int().positive(),
        sharePpm: z.coerce.number().int().min(1).max(1_000_000),
        note: z.string().trim().max(200).nullable().optional(),
        viaCounterparty: z.boolean().nullable().optional()
      })).max(20).optional(),
      distribution: z.enum(["direct", "representative"]).optional(),
      flatAmount: z.coerce.number().int().min(0).optional(),
      unitAmount: z.coerce.number().int().min(0).optional(),
      mgAmount: z.coerce.number().int().min(0).nullable().optional(),
      agAmount: z.coerce.number().int().min(0).nullable().optional(),
      termStart: z.string().date().nullable().optional(),
      termEnd: z.string().date().nullable().optional(),
      exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional(),
      // 版元・再許諾先（対象の許諾先。null は一律に戻す）と、自動更新・更新の単位（月）。その場で直す。
      targetPartyId: z.coerce.number().int().positive().nullable().optional(),
      autoRenew: z.boolean().optional(),
      renewMonths: z.coerce.number().int().min(1).max(120).nullable().optional(),
      // 版元からさらに再許諾している（241）と再許諾先（手入力）。出版（紙・電子）の作者の条件だけ。
      publisherSublicense: z.boolean().optional(),
      publisherSublicensee: z.string().trim().max(200).nullable().optional(),
      // 支払条件（文）。電子書籍は集計のしかた（年 1 回・年 2 回・年 4 回）として読める文だけ（works/matrix.ts が確かめる）。
      paymentTerms: z.string().trim().max(500).nullable().optional()
    })).max(500),
    works: z.array(z.object({
      id: z.coerce.number().int().positive(),
      copyrightNotice: z.string().trim().min(1).max(300).optional(),
      thirdPartyRights: z.string().trim().max(600).nullable().optional()
    })).max(100),
    // 足す条件（作品ごと）。料率・定額・卸単価のどれか。名前は空なら規則で付ける。
    adds: z.array(z.object({
      key: z.string().trim().min(1).max(40),
      workId: z.coerce.number().int().positive(),
      direction: z.enum(["in", "out"]),
      usageType: z.enum(["in_house", "sublicense", "oem", "pub_print", "pub_digital", "pub_sub_print", "pub_sub_digital"]),
      media: z.enum(["print", "digital"]).nullable().optional(),
      counterpartyId: z.coerce.number().int().positive(),
      targetPartyId: z.coerce.number().int().positive().nullable().optional(),
      name: z.string().trim().max(300).nullable().optional(),
      ratePpm: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
      flatAmount: z.coerce.number().int().min(0).nullable().optional(),
      unitAmount: z.coerce.number().int().min(0).nullable().optional(),
      priceBasis: z.enum(["list", "supply", "receipts"]).nullable().optional(),
      termStart: z.string().date().nullable().optional(),
      termEnd: z.string().date().nullable().optional(),
      autoRenew: z.boolean().nullable().optional(),
      exclusivity: z.enum(["exclusive", "non_exclusive"]).nullable().optional()
    })).max(100).default([]),
    // 消す条件（無効化。条件明細の画面から戻せる）。
    removes: z.array(z.object({ id: z.coerce.number().int().positive() })).max(200).default([]),
    mode: z.enum(["revise", "correct"]),
    effectiveFrom: z.string().date().nullable().optional(),
    creditFrom: z.string().date().nullable().optional(),
    reason: z.string().trim().max(500)
  });
  // 試算（何も変えない）と確定。確定は 1 本のトランザクションで、1 つでも断られたら何も変えない。
  // 重複の候補（置いた作品と題名が同じ作品）。統合は作品の統合（/works/:id/merge）で行う。
  router.get("/work-matrix/duplicates", asyncRoute(async (req, res) => {
    const ids = String(req.query.ids ?? "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    res.json({ groups: await workMatrix.duplicates(ids) });
  }));
  /** 取り分・分配方法を直す条件があれば、古くなる決定済みの条件書・計算書を添える（確かめる・当てるの結果に出す）。 */
  const matrixShareImpact = (b: z.infer<typeof matrixSchema>) => {
    const ids = b.conditions.filter((c) => c.shares !== undefined || c.distribution !== undefined).map((c) => c.id);
    return ids.length ? shareImpact(database, ids) : Promise.resolve(EMPTY_SHARE_IMPACT);
  };
  router.post("/work-matrix/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const b = matrixSchema.parse(req.body ?? {});
    const result = await workMatrix.apply({ ...b, effectiveFrom: b.effectiveFrom ?? null, creditFrom: b.creditFrom ?? null }, actor(res), { dryRun: true });
    res.json({ ...result, shareImpact: await matrixShareImpact(b) });
  }));
  router.post("/work-matrix/apply", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const b = matrixSchema.parse(req.body ?? {});
    const result = await workMatrix.apply({ ...b, effectiveFrom: b.effectiveFrom ?? null, creditFrom: b.creditFrom ?? null }, actor(res));
    res.json({ ...result, shareImpact: await matrixShareImpact(b) });
  }));

  router.get("/works/:id/credits", asyncRoute(async (req, res) => {
    res.json(await workCredits.list(Number(req.params.id)));
  }));
  const creditSchema = z.object({
    effectiveFrom: z.string().date(),
    edition: z.string().trim().max(60).nullable().optional(),
    copyrightNotice: z.string().trim().min(1).max(300),
    thirdPartyRights: z.string().trim().max(600).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional()
  });
  router.post("/works/:id/credits", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await workCredits.add(Number(req.params.id), creditSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.delete("/works/:id/credits/:creditId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workCredits.remove(Number(req.params.id), Number(req.params.creditId), actor(res)));
    }));

  // 原作（Core Logic）の付け替え。原作 N に対して作品 N。
  router.put("/works/:id/sources", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ parentIds: z.array(z.coerce.number().int().positive()).max(50) })
        .parse(req.body ?? {});
      res.json(await workWrites.setSources(Number(req.params.id), input.parentIds, actor(res)));
    }));

  const partPatchSchema = z.object({
    name: z.string().trim().min(1).max(300).optional(),
    partType: z.string().trim().max(60).optional(),
    partRole: z.enum(["core", "sub"]).nullable().optional(),
    royaltyBearing: z.boolean().optional(),
    remarks: z.string().trim().max(2000).nullable().optional(),
    partNo: z.coerce.number().int().positive().optional()
  });
  router.patch("/works/:id/parts/:partId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workWrites.updatePart(Number(req.params.id), Number(req.params.partId),
        partPatchSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.delete("/works/:id/parts/:partId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workWrites.removePart(Number(req.params.id), Number(req.params.partId), actor(res)));
    }));

  // 作品の統合。条件・パート・系譜を先へ付け替え、こちらは終了にして統合先を記録する。
  // 監査 › 条件の点検 › 作品の重複・原作の整理（docs/work-editions.md §8）。
  router.get("/works-check", asyncRoute(async (_req, res) => {
    res.json(await new WorkStructureCheckService(database).run());
  }));
  // 原作を作品に畳む（子の作品が 1 つの原作）・原作名を作品に写す（docs/work-editions.md §8）。
  router.post("/works/:id/fold-source", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await workWrites.foldSource(Number(req.params.id), actor(res)));
  }));
  router.post("/works/:id/copy-source-title", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await workWrites.copySourceTitle(Number(req.params.id), actor(res)));
  }));
  router.post("/works/:id/merge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { intoId } = z.object({ intoId: z.coerce.number().int().positive() }).parse(req.body ?? {});
      res.json(await workWrites.merge(Number(req.params.id), intoId, actor(res)));
    }));
  router.post("/works/:id/unmerge", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workWrites.unmerge(Number(req.params.id), actor(res)));
    }));

  // 終了 → 削除の2段階。条件と同じ作り。
  router.post("/works/:id/archive", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason } = reasonSchema.parse(req.body ?? {});
      res.json(await workWrites.archive(Number(req.params.id), reason, actor(res)));
    }));
  router.delete("/works/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await workWrites.remove(Number(req.params.id), actor(res)));
    }));

  router.get("/works/:id/envelope", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const envelope = await works.envelope(id);
    if (!envelope) return res.status(404).json({ error: "作品が見つかりません" });
    res.json({ envelope, parts: await works.parts(id) });
  }));

  /**
   * 作品にぶら下がっている動き。
   *
   * 作品の画面は取得条件と展開条件までしか見せていなかった。ライセンスは
   * 作品が軸で、実績も計算書も支払も作品にぶら下がる。条件の画面へ1本ずつ
   * 入って数え直さないと「この作品はいくら生んだのか」が読めなかった。
   */
  router.get("/works/:id/activity", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const [events, statements, payments, documents] = await Promise.all([
      database.query(
        `SELECT e.id, e.event_type, e.occurred_on, e.period, e.quantity, e.amount,
                c.id AS condition_id, c.condition_no, c.name AS condition_name, c.currency,
                d.id AS document_id, d.document_no
           FROM condition_events e
           JOIN conditions c ON c.id = e.condition_id
           LEFT JOIN documents d ON d.id = e.document_id
          WHERE c.work_id = $1 AND e.status = 'active'
          ORDER BY e.occurred_on DESC NULLS LAST, e.id DESC
          LIMIT 100`, [id]),
      database.query(
        `SELECT s.id, s.period, s.currency, s.net_amount, s.tax_amount,
                c.condition_no, c.name AS condition_name,
                d.id AS document_id, d.document_no, d.status AS document_status
           FROM statements s
           JOIN conditions c ON c.id = s.condition_id
           JOIN documents d ON d.id = s.document_id
          WHERE c.work_id = $1
          ORDER BY s.id DESC
          LIMIT 100`, [id]),
      database.query(
        `SELECT DISTINCT p.id, p.payment_no, p.direction, p.currency, p.amount,
                p.tax_amount, p.withholding_amount, p.due_on, p.paid_on, p.status,
                pt.name AS party_name
           FROM payments p
           JOIN payment_allocations a ON a.payment_id = p.id
           JOIN conditions c ON c.id = a.condition_id
           LEFT JOIN parties pt ON pt.id = p.party_id
          WHERE c.work_id = $1
          ORDER BY p.id DESC
          LIMIT 100`, [id]),
      database.query(
        `SELECT DISTINCT d.id, d.document_no, d.status, d.issued_at,
                COALESCE(t.label, t.template_key) AS template_label
           FROM documents d
           JOIN document_conditions dc ON dc.document_id = d.id
           JOIN conditions c ON c.id = dc.condition_id
           LEFT JOIN document_template_versions tv ON tv.id = d.template_version_id
           LEFT JOIN document_templates t ON t.id = tv.template_id
          WHERE c.work_id = $1
          ORDER BY d.id DESC
          LIMIT 100`, [id])
    ]);
    res.json({
      events: (events.rows as Array<Record<string, any>>).map((e) => ({
        id: Number(e.id), eventType: String(e.event_type),
        occurredOn: dateStr(e.occurred_on),
        period: e.period ? String(e.period) : null,
        quantity: e.quantity === null ? null : Number(e.quantity),
        amount: Number(e.amount ?? 0), currency: String(e.currency ?? "JPY"),
        conditionId: Number(e.condition_id),
        conditionNo: e.condition_no ? String(e.condition_no) : null,
        conditionName: String(e.condition_name),
        documentId: e.document_id === null ? null : Number(e.document_id),
        documentNo: e.document_no ? String(e.document_no) : null
      })),
      statements: (statements.rows as Array<Record<string, any>>).map((s) => ({
        id: Number(s.id), period: String(s.period), currency: String(s.currency),
        netAmount: Number(s.net_amount ?? 0), taxAmount: Number(s.tax_amount ?? 0),
        conditionNo: s.condition_no ? String(s.condition_no) : null,
        conditionName: String(s.condition_name),
        documentId: Number(s.document_id),
        documentNo: s.document_no ? String(s.document_no) : null,
        documentStatus: String(s.document_status)
      })),
      payments: (payments.rows as Array<Record<string, any>>).map((p) => ({
        id: Number(p.id), paymentNo: p.payment_no ? String(p.payment_no) : null,
        direction: String(p.direction), currency: String(p.currency),
        amount: Number(p.amount ?? 0), taxAmount: Number(p.tax_amount ?? 0),
        withholdingAmount: Number(p.withholding_amount ?? 0),
        dueOn: dateStr(p.due_on),
        paidOn: dateStr(p.paid_on),
        status: String(p.status),
        partyName: p.party_name ? String(p.party_name) : null
      })),
      documents: (documents.rows as Array<Record<string, any>>).map((d) => ({
        id: Number(d.id), documentNo: d.document_no ? String(d.document_no) : null,
        status: String(d.status),
        issuedAt: d.issued_at ? new Date(String(d.issued_at)).toISOString() : null,
        templateLabel: d.template_label ? String(d.template_label) : null
      }))
    });
  }));

  router.get("/integrations", asyncRoute(async (_req, res) => {
    const allow = await currentAllowlist(database);
    res.json({
      drive: { documents: storage.configured, matterFolders: matterFolders.configured },
      channels: (["slack", "gmail", "cloudsign", "backlog"] as IntegrationChannel[]).map((channel) => ({
        channel,
        mode: config.integrationModes[channel],
        configured: Boolean(adapters[channel]?.configured)
      })),
      allowlist: allow.allowlist, allowlistSource: allow.source, envAllowlist: config.dispatchAllowlist,
      // 受信の設定。ラベルが空なら取り込みは動かない。
      inbound: { mail: Boolean(mailSource?.configured) },
      // 予備系の人のログイン（画面の「Google にログイン」）。本番では configured=false。
      googleLogin: await googleLogin.status()
    });
  }));

  // ---- Google のログイン（予備系。google-login.ts）----
  // 始める・戻ってくるは /auth/google（app.ts）。ここは状態と確認・ログアウト。
  router.get("/integrations/google", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await googleLogin.status({ check: String(req.query.check ?? "") === "1" }));
  }));
  router.post("/integrations/google/logout", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    googleLogin.logout();
    res.json(await googleLogin.status());
  }));

  // ---- 文書 ----
  /**
   * システムの外で作られた文書の登録（取込文書）。
   *
   * 本文はファイルそのものなので JSON に載せず、生のまま受ける。base64 に
   * すると 25MB のPDFが 34MB になり、上限に当たる。付随する情報はクエリで渡す。
   * 全体の JSON パーサは application/json しか読まないので、ここは素通りしてくる。
   */
  const importQuerySchema = z.object({
    title: z.string().trim().min(1).max(300),
    documentKind: z.string().trim().max(120).optional(),
    conditionIds: z.string().trim().optional(),
    matterId: z.coerce.number().int().positive().optional(),
    agreementId: z.coerce.number().int().positive().optional(),
    receivedOn: z.string().date().optional(),
    note: z.string().trim().max(2000).optional(),
    filename: z.string().trim().max(300).optional(),
    requestId: z.coerce.number().int().positive().optional(),
    counterpartyDocNo: z.string().trim().max(120).optional(),
    inbound: z.enum(["0", "1"]).optional(),
    /** 1 なら契約（agreementId）の番号をそのまま文書番号にする。 */
    sameNoAsAgreement: z.enum(["0", "1"]).optional(),
    /** 文書の役割（JSON の配列。documents/roles.ts）。 */
    roles: z.string().max(20000).optional()
  });
  router.post("/documents/import",
    requireRole("admin", "legal"), requireWritable,
    express.raw({ type: () => true, limit: "26mb" }),
    asyncRoute(async (req, res) => {
      const q = importQuerySchema.parse(req.query);
      const ids = (q.conditionIds ?? "").split(",").map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      res.status(201).json(await documentImports.import({
        title: q.title, documentKind: q.documentKind ?? null,
        conditionIds: ids, matterId: q.matterId ?? null, agreementId: q.agreementId ?? null,
        receivedOn: q.receivedOn ?? null, note: q.note ?? null, requestId: q.requestId ?? null,
        counterpartyDocNo: q.counterpartyDocNo ?? null,
        inbound: q.inbound === undefined ? null : q.inbound === "1",
        useAgreementNo: q.sameNoAsAgreement === "1",
        roles: normalizeRoles(q.roles),
        file: {
          filename: q.filename ?? q.title,
          mimeType: String(req.headers["content-type"] ?? "").split(";")[0].trim(),
          data: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        }
      }, actor(res)));
    }));

  /**
   * 番号を先に取る（ワンオフの文書）。番号だけの下書き（ファイル待ち）ができ、
   * 本文に番号を書き込んでから /documents/:id/import-file でファイルを付ける。
   */
  const reserveSchema = z.object({
    title: z.string().trim().min(1).max(300),
    // 取り込みの種別か、ひな形（発番のみ。全ジャンル）のどちらか。
    documentKind: z.string().trim().max(120).optional(),
    templateKey: z.string().trim().max(80).nullable().optional(),
    conditionIds: z.array(z.coerce.number().int().positive()).max(50).optional(),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    requestId: z.coerce.number().int().positive().nullable().optional(),
    counterpartyDocNo: z.string().trim().max(120).nullable().optional(),
    roles: z.array(z.unknown()).max(20).optional()
  });
  router.post("/documents/reserve", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = reserveSchema.parse(req.body ?? {});
      res.status(201).json(await documentImports.reserve({
        title: b.title, documentKind: b.documentKind ?? "", templateKey: b.templateKey ?? null, conditionIds: b.conditionIds ?? [],
        matterId: b.matterId ?? null, agreementId: b.agreementId ?? null, requestId: b.requestId ?? null,
        counterpartyDocNo: b.counterpartyDocNo ?? null,
        roles: normalizeRoles(b.roles ?? [])
      }, actor(res)));
    }));
  /**
   * 文書の役割（終了・不更新・期間変更・清算…。docs/document-roles.md）。
   * 取込文書もひな形の文書も付けられる。反映済みの役割は直せない。
   */
  router.get("/documents/:id/roles", asyncRoute(async (req, res) => {
    res.json({ ready: await hasRoleTable(database), roles: await rolesOf(database, Number(req.params.id)) });
  }));
  router.put("/documents/:id/roles", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({ roles: z.array(z.unknown()).max(20) }).parse(req.body ?? {});
      const roles = normalizeRoles(b.roles);
      res.json({ roles: await inTransaction(database, (client) =>
        replaceRoles(client, Number(req.params.id), roles, actor(res))) });
    }));
  /**
   * 役割を台帳に反映する（第2段階：終了・不更新・期間変更）。preview は同じ処理を走らせて戻す。
   * agreementId は当てる契約の選び直し（文書と条件から 1 本に決まらないとき）。
   */
  const roleApplies = new DocumentRoleApplyService(database);
  const roleApplyBody = z.object({
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    settlement: z.unknown().optional()
  }).transform((b) => ({
    agreementId: b.agreementId,
    // 未払金の清算：画面で選んだ扱い（形は役割の清算と同じ口で確かめる）
    settlement: b.settlement === undefined || b.settlement === null ? undefined : normalizeArrearsOptions(b.settlement)
  }));
  // 役割の「対象の条件」で選べる条件（文書の画面は documentId、登録の前は agreementId・conditionIds で聞く）。
  router.get("/document-roles/conditions", asyncRoute(async (req, res) => {
    const q = z.object({
      documentId: z.coerce.number().int().positive().optional(),
      agreementId: z.coerce.number().int().positive().optional(),
      conditionIds: z.string().optional()
    }).parse(req.query ?? {});
    const conditionIds = (q.conditionIds ?? "").split(",").map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    res.json(await roleApplies.conditionChoices({ documentId: q.documentId, agreementId: q.agreementId, conditionIds }));
  }));
  // 中間清算・最終清算の取り消し（下見と確定）。役割は未反映に戻る。
  router.post("/documents/:id/roles/settlement/cancel-preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await roleApplies.cancelPreview(Number(req.params.id), actor(res)));
    }));
  router.post("/documents/:id/roles/settlement/cancel", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({ reason: z.string().trim().min(1, "取り消しの理由は必須です").max(500) }).parse(req.body ?? {});
      res.json(await roleApplies.cancel(Number(req.params.id), b.reason, actor(res)));
    }));
  router.post("/documents/:id/roles/:role/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const b = roleApplyBody.parse(req.body ?? {});
      res.json(await roleApplies.preview(Number(req.params.id), String(req.params.role), b, actor(res)));
    }));
  router.post("/documents/:id/roles/:role/apply", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = roleApplyBody.parse(req.body ?? {});
      res.json(await roleApplies.apply(Number(req.params.id), String(req.params.role), b, actor(res)));
    }));
  // 取り込んだ文書の名前・種別を直す（番号・ファイルはそのまま）。
  router.put("/documents/:id/imported-meta", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const b = z.object({
        title: z.string().trim().min(1).max(300).optional(),
        documentKind: z.string().trim().max(120).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await documentImports.rename(Number(req.params.id), b, actor(res)));
    }));
  const attachQuerySchema = z.object({
    receivedOn: z.string().date().optional(),
    note: z.string().trim().max(2000).optional(),
    filename: z.string().trim().max(300).optional()
  });
  router.post("/documents/:id/import-file",
    requireRole("admin", "legal"), requireWritable,
    express.raw({ type: () => true, limit: "26mb" }),
    asyncRoute(async (req, res) => {
      const q = attachQuerySchema.parse(req.query);
      res.json(await documentImports.attachFile(Number(req.params.id), {
        receivedOn: q.receivedOn ?? null, note: q.note ?? null,
        file: {
          filename: q.filename ?? "document",
          mimeType: String(req.headers["content-type"] ?? "").split(";")[0].trim(),
          data: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        }
      }, actor(res)));
    }));

  // 番号だけ取るときに選べる種類（全ジャンル）：取り込みの種別と、使っているひな形。
  router.get("/documents/reserve-kinds", asyncRoute(async (_req, res) => {
    const t = await database.query(
      `SELECT template_key, label, number_prefix FROM document_templates
        WHERE is_active AND current_version_id IS NOT NULL ORDER BY label, template_key`);
    res.json({
      kinds: IMPORT_KINDS,
      templates: (t.rows as Array<Record<string, any>>).map((x) => ({
        key: String(x.template_key), label: String(x.label ?? x.template_key), prefix: x.number_prefix ?? null }))
    });
  }));
  // 取り込みが使える状態か。設定されていないボタンを画面に出さないため。
  // 種別と接頭辞もここで返す（画面と採番で同じ表を使う）。
  router.get("/documents/import-status", (_req, res) => {
    res.json({ configured: documentImports.configured, kinds: IMPORT_KINDS,
                roles: ROLE_DEFS, settlementModes: SETTLEMENT_MODE_DEFS });
  });

  router.get("/document-templates", asyncRoute(async (_req, res) => {
    res.json({ templates: await documents.listTemplates() });
  }));

  // ひな形の一覧（監査・設定 › ひな形）とサンプル PDF（documents/template-catalog.ts）。
  router.get("/template-catalog", asyncRoute(async (_req, res) => {
    res.json({ templates: await listTemplateCatalog(database) });
  }));
  const sampleFor = (key: string) => sampleHtml({
    preview: (x) => issues.preview(x as any) as any,
    source: (k) => documents.templateSource(database, { templateKey: k }),
    partials: () => documents.partials()
  }, key);
  router.get("/template-catalog/:key/sample", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.type("html").send((await sampleFor(String(req.params.key))).html);
  }));
  router.get("/template-catalog/:key/sample.pdf", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const key = String(req.params.key);
    const { html, label } = await sampleFor(key);
    const buffer = await pdf.render(html);
    const name = `見本_${label}.pdf`;
    res.type("application/pdf")
       .setHeader("content-disposition",
         `inline; filename="sample-${key}.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(buffer);
  }));

  router.get("/documents", asyncRoute(async (req, res) => {
    res.json({ documents: await documents.list({
      keyword: String(req.query.q ?? ""),
      status: req.query.status ? String(req.query.status) : undefined,
      matterId: req.query.matterId ? Number(req.query.matterId) : undefined,
      // 条件明細が繋がっていないものだけ。移行文書の繋ぎ直しの入口。
      unlinked: String(req.query.unlinked ?? "") === "1",
      phase: (["draft", "decided", "sent", "superseded", "void"] as const)
        .find((p) => p === String(req.query.phase ?? "")),
      batchId: req.query.batchId ? Number(req.query.batchId) : undefined,
      partyId: req.query.partyId ? Number(req.query.partyId) : undefined,
      relatedTo: Number(req.query.relatedTo) > 0 ? Number(req.query.relatedTo) : undefined,
      workId: Number(req.query.workId) > 0 ? Number(req.query.workId) : undefined,
      // 役割で絞る（role=termination など。pending=1 で未反映だけ）。
      role: req.query.role ? String(req.query.role) : undefined,
      rolePending: String(req.query.rolePending ?? "") === "1",
      limit: Number(req.query.limit) > 0 ? Number(req.query.limit) : undefined
    }) });
  }));

  // ---- 決済済みの一括取込（遡及）。条件・発注書・実績・検収書・支払を一度に ----
  // /documents/batches/:id より前に置く（:id に "settled" が当たる）。
  router.get("/documents/batches/settled/template.csv", (_req, res) => {
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", 'attachment; filename="settled_import.csv"');
    res.send(settledTemplateCsv());
  });
  /**
   * 案件の現物を、遡及一括の CSV で書き出す。
   *
   * 「紙は出してあるが金額が一部違う。作り直したい」ときの入口。手で打ち直すと
   * そこで転記を間違えるので、いま台帳にあるものをそのまま吐く。表計算で金額
   * だけ直して、同じ画面から入れ直せる。読むだけで、何も作らない。
   */
  router.get("/matters/:id/settled-export",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      // mode=first_edition … 検収まで終わっている取引を「いま文書化する」。
      // 当初からの変更ではないので、数量は実際に検収した数にして、
      // 検収数量と変更理由は空にする（起きていない減額を紙に刷らない）。
      const mode = String(req.query.mode ?? "") === "first_edition"
        ? "first_edition" as const : "as_is" as const;
      res.json(await new SettledExportService(database)
        .forMatter(Number(req.params.id), mode));
    }));

  /**
   * 上げ直す CSV と、いまの現物の差。
   *
   * 試算（preview）は「何ができるか」を出すが、「もとと何が違うか」は出さない。
   * 金額を直すために上げ直しているのに、どこを直したのかが画面に出ないまま
   * 押すことになる。直した覚えのない列が動いていても気づけない。読むだけ。
   */
  router.post("/documents/batches/settled/diff",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = z.object({
        matterId: z.coerce.number().int().positive(),
        csv: z.string().min(1).max(2_000_000),
        // 何と比べるか。初版で書き出した CSV を現物どおりと比べると、
        // 直していない行まで「数量が変わった」と出る。書き出した形と同じ形で比べる。
        mode: z.enum(["as_is", "first_edition"]).default("as_is")
      }).parse(req.body ?? {});
      const current = await new SettledExportService(database).forMatter(input.matterId, input.mode);
      res.json(diffSettled(
        current.rows as Array<Record<string, unknown>>,
        rawRows(input.csv)));
    }));

  /**
   * 案件の決済済みの取引を、作り直しのために畳む。
   *
   * 消すのではなく無効にする。発行した文書は番号を振って相手に出した記録なので、
   * 無効として残るだけで番号も戻らない。押す前に全部出す（preview）。
   */
  const teardownInput = z.object({
    conditionIds: z.array(z.coerce.number().int().positive()).max(500).optional(),
    // 書き出した CSV の「旧分」の列で、どの条件をどこまで畳むかを言える。
    // 渡されたら conditionIds と voidConditions より優先する。
    csv: z.string().max(2_000_000).nullable().optional(),
    // 既定は false。条件まで無効にすると、入れ直しが新しい条件番号で作られる。
    voidConditions: z.boolean().optional(),
    // 既定 true。支払が立っている条件は触らない。
    keepPaid: z.boolean().optional(),
    reason: z.string().trim().max(500).default("")
  });
  router.post("/matters/:id/teardown/preview",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = teardownInput.parse(req.body ?? {});
      res.json(await new MatterTeardownService(database)
        .preview(Number(req.params.id), input));
    }));
  router.post("/matters/:id/teardown",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = teardownInput.extend({ reason: z.string().trim().min(1).max(500) })
        .parse(req.body ?? {});
      res.json(await new MatterTeardownService(database)
        .run(Number(req.params.id), input, actor(res)));
    }));

  /**
   * 同じ内容で重複している条件明細。
   *
   * 見つけるだけで、何を残すかは決めない（2本以上が中身を持っていたら
   * 機械では決めない）。畳むときも、実績・文書・支払を抱えた条件には
   * 手を出さない。抱えたまま無効にすると、発行済みの紙が無効な条件を
   * 指したまま残る。
   */
  router.get("/matters/:id/duplicate-conditions",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await new ConditionDuplicateService(database).forMatter(Number(req.params.id)));
    }));
  router.post("/matters/:id/duplicate-conditions/void",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
        reason: z.string().trim().min(1).max(500)
      }).parse(req.body ?? {});
      res.json(await new ConditionDuplicateService(database)
        .voidAll(Number(req.params.id), input.conditionIds, input.reason, actor(res)));
    }));

  const settledInput = z.object({
    matterId: z.coerce.number().int().positive(),
    csv: z.string().min(1).max(2_000_000),
    choices: z.record(z.string(), z.coerce.number().int().positive()).default({}),
    workChoices: z.record(z.string(), z.coerce.number().int().positive()).default({})
  });
  // 試算。何も作らない。使う番号の見込みまで返す。
  router.post("/documents/batches/settled/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await settledBatches.preview(settledInput.parse(req.body ?? {})));
    }));
  // 取り込み。ここで番号が振られる。押す前に試算を見せるのは画面の責任。
  router.post("/documents/batches/settled", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = settledInput.extend({ filename: z.string().trim().max(200).nullable().optional() })
        .parse(req.body ?? {});
      res.status(201).json(await settledBatches.create(input, actor(res)));
    }));
  router.get("/documents/batches/settled", asyncRoute(async (req, res) => {
    const matterId = req.query.matterId ? Number(req.query.matterId) : null;
    res.json({ batches: await settledBatches.list(matterId) });
  }));
  router.get("/documents/batches/settled/:id", asyncRoute(async (req, res) => {
    const batch = await settledBatches.find(Number(req.params.id));
    if (!batch) return res.status(404).json({ error: "取り込みの束が見つかりません" });
    res.json(batch);
  }));

  // ---- 店舗イベント審判業務：店舗マスタ（店舗 × 担当取引先）と発注書の下書き ----
  const storeEvents = new StoreEventService(database, { conditions: conditionWrites, matters: matterWrites, issues });
  router.get("/store-events/stores", asyncRoute(async (_req, res) => {
    res.json({ stores: await storeEvents.listStores() });
  }));
  const storeInput = z.object({
    name: z.string().trim().min(1).max(120), shortName: z.string().trim().min(1).max(40),
    active: z.boolean().optional(), sortOrder: z.coerce.number().int().min(0).max(9999).nullable().optional()
  });
  router.post("/store-events/stores", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await storeEvents.saveStore(storeInput.parse(req.body ?? {}), actor(res)));
    }));
  router.put("/store-events/stores/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await storeEvents.saveStore({ ...storeInput.parse(req.body ?? {}), id: Number(req.params.id) }, actor(res)));
    }));
  router.delete("/store-events/stores/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      await storeEvents.deleteStore(Number(req.params.id), actor(res));
      res.status(204).end();
    }));
  router.put("/store-events/stores/:id/judges/:partyId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        defaultFeeIncTax: z.coerce.number().int().min(0).max(10_000_000).nullable().optional(),
        defaultTravelIncTax: z.coerce.number().int().min(0).max(1_000_000).nullable().optional()
      }).parse(req.body ?? {});
      await storeEvents.setJudge(Number(req.params.id), { ...input, partyId: Number(req.params.partyId) }, actor(res));
      res.status(204).end();
    }));
  router.delete("/store-events/stores/:id/judges/:partyId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      await storeEvents.removeJudge(Number(req.params.id), Number(req.params.partyId), actor(res));
      res.status(204).end();
    }));
  // 人ごとの設定（基本契約の扱い）。店舗をまたいで同じ。
  router.get("/store-events/judges/:partyId/agreements", asyncRoute(async (req, res) => {
    res.json({ agreements: await storeEvents.agreementsOf(Number(req.params.partyId)) });
  }));
  router.put("/store-events/judges/:partyId/settings", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        agreementMode: z.enum(["auto", "fixed", "none"]),
        agreementId: z.coerce.number().int().positive().nullable().optional()
      }).parse(req.body ?? {});
      await storeEvents.setJudgeSettings(Number(req.params.partyId), input, actor(res));
      res.status(204).end();
    }));
  const judgeOrderInput = z.object({
    partyId: z.coerce.number().int().positive(),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    ownerStaffId: z.coerce.number().int().positive().nullable().optional(),
    agreement: z.object({
      mode: z.enum(["auto", "fixed", "none"]),
      agreementId: z.coerce.number().int().positive().nullable().optional()
    }).nullable().optional(),
    revise: z.object({
      documentId: z.coerce.number().int().positive(),
      reason: z.string().trim().max(500).default("")
    }).nullable().optional(),
    days: z.array(z.object({
      date: z.string().trim().max(10), startTime: z.string().trim().max(5).default(""),
      eventName: z.string().trim().max(120), storeId: z.coerce.number().int().min(0),
      feeIncTax: z.coerce.number().min(0).max(10_000_000),
      travelIncTax: z.coerce.number().min(0).max(1_000_000).nullable().optional().transform((v) => v ?? null)
    })).max(62)
  });
  // 訂正版の元（決定済みの発注書）。取引先と、この画面で作ったものなら開催日を返す。
  router.get("/store-events/orders/source/:documentId", asyncRoute(async (req, res) => {
    res.json(await storeEvents.reviseSource(Number(req.params.documentId)));
  }));
  // 突き合わせ。何も作らない。
  router.post("/store-events/orders/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await storeEvents.preview(judgeOrderInput.parse(req.body ?? {})));
    }));
  // 発注台帳に載せる：条件明細（と案件・予定明細）を作り、台帳の明細に足す。台帳が無ければ作る。発注書は台帳から出す。
  router.post("/store-events/orders/ledger", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { orderId: rawOrderId, ...rest } = (req.body ?? {}) as Record<string, unknown>;
      const input = judgeOrderInput.parse(rest);
      const orderId = rawOrderId === undefined || rawOrderId === null ? null : z.coerce.number().int().positive().parse(rawOrderId);
      if (orderId) {
        const o = await orders.get(orderId);
        if (o.state === "void" || o.state === "closed") return res.status(409).json({ error: "この台帳には足せません" });
        if (o.counterparty && o.counterparty.id !== input.partyId) {
          return res.status(400).json({ error: `この台帳の相手先（${o.counterparty.name}）と、選んだ担当取引先が違います。同じ相手先の開催日を入れるか、新しい台帳で作ってください` });
        }
      }
      const made = await storeEvents.createConditions(input, actor(res));
      let target = orderId;
      if (target) {
        await orders.addLines(target, made.serviceIds, actor(res));
        // 相手先・案件がまだ空の台帳なら、この条件のものを入れる。
        const o = await orders.get(target);
        if (!o.counterparty || !o.matter) {
          await orders.update(target, { ...(o.counterparty ? {} : { counterpartyId: made.partyId }),
                                        ...(o.matter ? {} : { matterId: made.matterId }) }, actor(res));
        }
      }
      else target = (await orders.createFromConditions(made.serviceIds, made.matterId, actor(res), { title: made.subject }))[0].id;
      // 交通費は台帳の備考に書く（台帳の紙には経費の表が無い。実費の条件明細は別に作ってある）。
      if (made.travelNote) {
        const now = await orders.get(target);
        const f = now.fields.find((x) => x.conditionId === null && x.key === "REMARKS" && x.state === "set");
        const before = typeof f?.value === "string" ? f.value.trim() : "";
        await orders.setField(target, { conditionId: null, key: "REMARKS", state: "set",
          value: before ? `${before}\n${made.travelNote}` : made.travelNote }, actor(res));
      }
      res.status(201).json({ orderId: target, ...made });
    }));
  router.post("/store-events/orders", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await storeEvents.createOrder(judgeOrderInput.parse(req.body ?? {}), actor(res)));
    }));

  // ---- 発注書の一括作成（束）。/documents/:id より前に置く（:id に "batches" が当たる）----
  router.get("/documents/batches", asyncRoute(async (_req, res) => {
    res.json({ batches: await batches.list() });
  }));
  router.get("/documents/batches/template.csv", (_req, res) => {
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", 'attachment; filename="purchase_orders.csv"');
    res.send(templateCsv());
  });
  const batchInput = z.object({
    templateKey: z.string().trim().min(1).max(60),
    matterId: z.coerce.number().int().positive(),
    csv: z.string().min(1).max(2_000_000),
    choices: z.record(z.string(), z.coerce.number().int().positive()).default({}),
    workChoices: z.record(z.string(), z.coerce.number().int().positive()).default({})
  });
  // 突き合わせ。何も作らない。
  router.post("/documents/batches/preview", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      res.json(await batches.preview(batchInput.parse(req.body ?? {})));
    }));
  router.post("/documents/batches", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = batchInput.extend({ filename: z.string().trim().max(200).nullable().optional() })
        .parse(req.body ?? {});
      res.status(201).json(await batches.create(input, actor(res)));
    }));
  /**
   * 決定済みの発注書を、一括修正にそのまま上げられる CSV にして出す。
   * 案件まるごとか、文書を名指しか。出せるのは発注書だけ。
   */
  router.post("/documents/batches/export", requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = z.object({
        matterId: z.coerce.number().int().positive().nullable().optional(),
        documentIds: z.array(z.coerce.number().int().positive()).max(500).default([])
      }).parse(req.body ?? {});
      res.json(await batches.exportCsv(input));
    }));
  router.get("/documents/batches/:id", asyncRoute(async (req, res) => {
    const batch = await batches.find(Number(req.params.id));
    if (!batch) return res.status(404).json({ error: "一括作成の束が見つかりません" });
    res.json(batch);
  }));
  router.post("/documents/batches/:id/issue", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await batches.issueAll(Number(req.params.id), actor(res)));
    }));
  router.post("/documents/batches/:id/send", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        subject: z.string().trim().max(300).nullable().optional(),
        body: z.string().trim().max(20000).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await batches.sendAll(Number(req.params.id), input, actor(res)));
    }));

  // 相手先ごとの未送付の文書（基本契約書・条件書・計算書）。1 通・1 封筒で送る一覧（docs/royalty-shares.md §5.6）。
  // /documents/:id より先に登録する。後ろに置いていたので :id に取られ、送付の画面が
  // 「id は番号で指定してください（受け取った値：unsent-bundles）」で開けなかった。
  const unsentBundles = new UnsentBundlesService(database);
  router.get("/documents/unsent-bundles", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await unsentBundles.list());
  }));

  // 選んだ相手先へ、相手先ごとに 1 通でまとめて送る（取引先へ。documents/unsent-send.ts）。
  // 下書き（宛先・件名・本文）を先に見せ、画面が相手先ごとに 1 件ずつ send を呼ぶ（途中で切れない・
  // 相手先ごとに結果を出す）。/documents/:id/send より先に登録する（unsent-bundles を :id に取られる）。
  const unsentSend = new UnsentSendPlanner(database);
  const unsentKinds = z.array(z.enum(["master", "terms", "statement", "other"])).min(1);
  // 文面。contract_unify（契約書の統一のご案内）は内容確認なので、送っても「送付済み」にしない。
  const unsentPurpose = z.string().regex(/^(delivery|contract_unify|custom:[a-z0-9_-]{1,40})$/).default("delivery")
    .transform((v) => v as UnsentMailPurpose);
  router.post("/documents/unsent-bundles/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const input = z.object({
      partyIds: z.array(z.coerce.number().int().positive()).min(1).max(500), kinds: unsentKinds, purpose: unsentPurpose,
      staffName: z.string().trim().max(100).nullable().optional()
    }).parse(req.body ?? {});
    res.json({ mails: await unsentSend.plan(input.partyIds, input.kinds, input.purpose, input.staffName ?? null) });
  }));
  router.post("/documents/unsent-bundles/send", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        partyId: z.coerce.number().int().positive(), kinds: unsentKinds, purpose: unsentPurpose
      }).parse(req.body ?? {});
      // 送る直前に組み直す（見せたあとに別の画面で送っていれば、その文書は入らない）。
      const [mail] = await unsentSend.plan([input.partyId], input.kinds, input.purpose);
      if (!mail) throw new DomainError("NOT_FOUND", "この相手先に未送付の文書がありません（もう送ったか、種類が違います）");
      if (!mail.to.length) throw new DomainError("VALIDATION", `${mail.partyName}：メールアドレスの登録がありません`);
      const who = actor(res);
      const to = mail.to.map((p) => p.email);
      const cc = mail.cc.map((p) => p.email);
      const parts: Array<{ documentIds: number[]; documentNos: string[]; outcome: Awaited<ReturnType<typeof dispatch.dispatch>> }> = [];
      for (let start = 0; start < mail.docs.length; start += UNSENT_PER_MAIL) {
        const docs = mail.docs.slice(start, start + UNSENT_PER_MAIL);
        const loaded = [];
        for (const d of docs) loaded.push(await pdfOf(d.id));
        const ids = loaded.map((x) => x.document.id);
        const subject = mail.mails > 1 ? `${mail.subject}（${start / UNSENT_PER_MAIL + 1}/${mail.mails}）` : mail.subject;
        const outcome = await dispatch.dispatch({
          channel: "gmail", targetType: "documents", targetId: ids[0]!, actor: who,
          request: { recipient: to.join(", "), cc, bcc: [], subject, body: mail.body,
                     attachments: loaded.map((x) => x.attachment) }
        });
        if (outcome.sent && input.purpose === "contract_unify") {
          await markPartyChecked(ids, outcome.externalId ?? null, { subject, to, cc, bulk: true, purpose: input.purpose }, who);
        } else if (outcome.sent) {
          await markSent(ids, "gmail", outcome.externalId ?? null, { subject, to, cc, bcc: [], bulk: true }, who);
        }
        parts.push({ documentIds: ids, documentNos: docs.map((d) => d.documentNo ?? `#${d.id}`), outcome });
        // 止められた（検証モード・読み取り専用・許可リストなど）なら、残りも同じなので打ち切る。
        if (!outcome.sent && !outcome.duplicated) break;
      }
      res.json({ partyId: mail.partyId, partyName: mail.partyName, parts });
    }));

  // 過去文書との紐づけ（引き継いでいる過去の発注書／この文書を引き継いだ台帳と文書）。
  router.get("/documents/:id/legacy-links", asyncRoute(async (req, res) => {
    res.json(await orders.legacyLinks(z.coerce.number().int().positive().parse(req.params.id)));
  }));
  router.get("/documents/:id", asyncRoute(async (req, res) => {
    const detail = await documents.find(Number(req.params.id));
    if (!detail) return res.status(404).json({ error: "文書が見つかりません" });
    res.json(detail);
  }));

  const reportedSchema = z.object({
    salesInput: z.coerce.number().int().nullable().optional(),
    intakeCurrency: z.string().trim().length(3).nullable().optional(),
    fxRate: z.coerce.number().positive().nullable().optional(),
    quantity: z.coerce.number().nonnegative().nullable().optional(),
    sampleQuantity: z.coerce.number().nonnegative().nullable().optional(),
    acceptanceRatio: z.coerce.number().min(0).max(1).nullable().optional(),
    periodCount: z.coerce.number().int().positive().nullable().optional(),
    initialFee: z.coerce.number().int().nullable().optional()
  }).default({});

  const calculationSchema = z.object({
    // 実績の束から出すときは省ける（実績の期間から導く）。
    period: z.string().trim().max(60).nullable().optional(),
    occurredOn: z.string().date().nullable().optional(),
    eventType: z.enum(["manufacturing", "sales", "sublicense_receipt", "service_period", "adjustment"]).optional(),
    reported: reportedSchema,
    /** 実績の束。選んだ実績の根拠を合算して1回計算し、実績は新しく作らない。 */
    eventIds: z.array(z.coerce.number().int().positive()).max(MAX_DOC_EVENTS).optional(),
    /** 共著の取り分（A-068）。条件に取り分があるとき、この計算書の受取人。 */
    payeePartyId: z.coerce.number().int().positive().nullable().optional()
  });

  const draftSchema = z.object({
    templateKey: z.string().trim().min(1).max(60),
    conditionIds: z.array(z.coerce.number().int().positive()).max(500).default([]),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    // デイリータスクから作るとき、その元の依頼（文書を依頼に繋ぐ。A-064）。
    requestId: z.coerce.number().int().positive().nullable().optional(),
    // 下書きを開き直したプレビュー。案件が無ければ繋がっている依頼を文書から引く。
    documentId: z.coerce.number().int().positive().nullable().optional(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    manualInputs: z.record(z.string(), z.unknown()).default({}),
    // 候補に出すための文脈。プレビューでは値を見せるだけで、保存はしない。
    eventIds: z.array(z.coerce.number().int().positive()).max(MAX_DOC_EVENTS).default([]),
    royalty: z.record(z.string(), z.unknown()).nullable().optional()
  });

  // 発行せずに中身と未入力を確認する。
  /**
   * ひな形ごとの「前回入れた値」。
   *
   * 検収者部署・検収者氏名のように、毎回同じで、条件からも実績からも
   * 出てこない項目がある。覚えておかないと毎回打つことになる。
   *
   * 日付と金額は覚えない。毎回変わるものを既定に入れると、前回の日付が
   * 入ったまま気づかず発行してしまう。
   */
  router.get("/document-defaults/:templateKey", asyncRoute(async (req, res) => {
    const r = await database.query(
      "SELECT value FROM settings WHERE key = $1",
      [`document_defaults:${req.params.templateKey}`]);
    res.json({ defaults: (r.rows[0] as { value?: Record<string, unknown> })?.value ?? {} });
  }));

  const defaultsSchema = z.object({
    values: z.record(z.string(), z.string().max(300))
  });
  router.put("/document-defaults/:templateKey",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { values } = defaultsSchema.parse(req.body ?? {});
      const key = `document_defaults:${req.params.templateKey}`;
      await database.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [key, JSON.stringify(values), actor(res)]);
      res.json({ saved: Object.keys(values).length });
    }));

  /**
   * 引用元の検索。
   *
   * 条件や案件から辿れない人（別の部署の検収者、相手先の別の担当者）は
   * 候補に出てこない。名前で探して引けるようにする。最小入力で書類を
   * 作るという建て付けは、探して引けることまで含めて成り立つ。
   */
  /**
   * 入力欄の「探して入れる」で引ける値。
   *
   * 人（スタッフ・取引先・先方担当）は名前で横断して引く。相手先の別の担当者や
   * 別部署の検収者を入れたいことがあるので、ここは絞らない。
   * 契約と文書は partyId を渡したときだけ、その取引先のぶんを返す。基本契約名の
   * ような欄は「この相手との契約」から選ぶもので、他社の契約が並ぶと選び間違える。
   */
  router.get("/quote-sources", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    const partyId = Number(req.query.partyId) > 0 ? Number(req.query.partyId) : null;
    // どの欄から引いているか。決まっていれば、その取引先に前回出した書類で
    // この欄に入っていた文言を並べる。
    const field = String(req.query.field ?? "").trim();
    // 取引先が決まっていれば、打つ前でもその取引先の契約と文書を並べる。
    if (q.length < 1 && !partyId) return res.json({ candidates: [] });
    const like = `%${q}%`;
    // 人は名前を打ってから引く。空で引くと、関係の無い8人が並ぶ。
    const none = { rows: [] as Array<Record<string, any>> };
    const staff = q.length < 1 ? none : await database.query(
      `SELECT name, email, department, phone, staff_code FROM staff
        WHERE status = 'active'
          AND (name ILIKE $1 OR department ILIKE $1 OR email ILIKE $1 OR staff_code ILIKE $1)
        ORDER BY department NULLS LAST, name LIMIT 8`, [like]);
    const partyRows = q.length < 1 ? none : await database.query(
      // 住所・電話・メールは取引先そのものが持つ列。書類の頭書きと宛先に出る
      // のに、ここで拾っていなかったので「探して入れる」に出てこなかった。
      `SELECT p.id, p.name, p.name_kana, p.invoice_no, p.corporate_no, p.kind,
              p.address, p.phone, p.email
         FROM parties p
        WHERE p.status = 'active'
          AND (p.name ILIKE $1 OR p.name_kana ILIKE $1 OR p.email ILIKE $1)
        ORDER BY p.name LIMIT 8`, [like]);
    const contacts = q.length < 1 ? none : await database.query(
      `SELECT array_to_string(c.roles, ',') AS role, c.name, c.email, c.phone, c.department, p.name AS party_name
         FROM party_contacts c JOIN parties p ON p.id = c.party_id
        WHERE c.name ILIKE $1 OR c.department ILIKE $1 OR c.email ILIKE $1
        ORDER BY p.name LIMIT 8`, [like]);

    // 契約と文書は取引先のぶんだけ。基本契約名はここから選ぶ。
    const agreements = partyId ? await database.query(
      `SELECT agreement_no, title, status, executed_on
         FROM agreements
        WHERE counterparty_id = $1
          AND ($2 = '' OR title ILIKE $3 OR COALESCE(agreement_no, '') ILIKE $3)
        ORDER BY executed_on DESC NULLS LAST, id DESC LIMIT 10`,
      [partyId, q, like]) : { rows: [] as Array<Record<string, any>> };
    // 欄が番号の欄（発注番号・契約番号）なら、件名ではなく番号を並べる。
    // 発注番号の欄に「◯◯ の件名」が並んでも入れるものが無い。
    const wantsNumber = /番号|number|_no$|No$|po_no|parent_po/i.test(field);
    // 発注番号の欄なら発注書を先に。検収書の親 PO はいつも発注書。
    const wantsOrder = /発注|po_|_po|purchase|order/i.test(field);
    const docs = partyId ? await database.query(
      `SELECT document_no, title, template_label
         FROM v_document_display
        WHERE counterparty_id = $1 AND status NOT IN ('void', 'superseded')
          AND ($2 = '' OR title ILIKE $3 OR COALESCE(document_no, '') ILIKE $3)
        ORDER BY ($4 AND COALESCE(template_label, '') LIKE '%発注%') DESC,
                 issued_at DESC NULLS LAST, document_id DESC LIMIT 10`,
      [partyId, q, like, wantsOrder]) : { rows: [] as Array<Record<string, any>> };

    /**
     * 前回この欄に入れた文言。
     *
     * 許諾範囲・特約のような長文は、同じ相手なら前と同じ言い回しを使うことが
     * 多い。定型文に登録するほどでもない相手ごとの言い回しが、毎回打ち直しに
     * なっていた。決定済みの書類に焼き付いた値（rendered_values）を見る。
     * 下書きの値は「書きかけ」なので、焼き付いていなければ手入力を見る。
     */
    const past = partyId && field ? await database.query(
      `SELECT COALESCE(NULLIF(d.rendered_values ->> $2, ''), d.manual_inputs ->> $2) AS value,
              v.document_no, v.template_label, v.issued_at
         FROM documents d
         JOIN v_document_display v ON v.document_id = d.id
        WHERE v.counterparty_id = $1 AND d.status <> 'void'
          AND COALESCE(NULLIF(d.rendered_values ->> $2, ''), d.manual_inputs ->> $2) IS NOT NULL
        ORDER BY d.issued_at DESC NULLS LAST, d.id DESC LIMIT 5`,
      [partyId, field]) : { rows: [] as Array<Record<string, any>> };

    const out: Array<{ label: string; value: string; source: string; kind: string }> = [];
    const push = (source: string, label: string, value: unknown) => {
      const text = String(value ?? "").trim();
      if (!text || out.some((o) => o.label === label && o.value === text)) return;
      out.push({ label, value: text, source, kind: "text" });
    };
    // 同じ件名の文書は何枚もある（計算書は毎期出る）。入る値が同じなら、
    // 並べても選び分けられないので1つにする。
    const once = (source: string, label: string, value: unknown) => {
      const text = String(value ?? "").trim();
      if (!text || out.some((o) => o.source === source && o.value === text)) return;
      out.push({ label, value: text, source, kind: "text" });
    };
    // 前回の文言が一番手に取りやすい。先頭に置く。
    for (const r of past.rows as Array<Record<string, any>>) {
      // issued_at は Date で返る。String() すると "Thu Sep 10 2026 ..." になる。
      const when = dateStr(r.issued_at) ?? "下書き";
      const no = r.document_no ? String(r.document_no) : String(r.template_label ?? "文書");
      once("前回の文言", `${no}（${when}）`, r.value);
    }
    // 探しているのはたいてい契約名なので、人より先に並べる。
    // 番号は打って絞ったときだけ出す。空で開いたときは「何があるか」を
    // 見せる場面で、番号まで並べると件名が埋もれる（計算書は毎期出るので
    // 同じ件名の番号が10個並ぶ）。
    const withNumbers = q.length > 0 || wantsNumber;
    for (const r of agreements.rows as Array<Record<string, any>>) {
      const no = r.agreement_no ? String(r.agreement_no) : "番号なし";
      if (!wantsNumber) once("契約", `${no} の件名`, r.title);
      if (withNumbers) once("契約", `${r.title ?? no} の番号`, r.agreement_no);
    }
    for (const r of docs.rows as Array<Record<string, any>>) {
      const no = r.document_no ? String(r.document_no) : "（下書き）";
      const kind = r.template_label ? String(r.template_label) : "文書";
      if (!wantsNumber) once("文書", `${no}（${kind}）の件名`, r.title);
      // 番号の札は「発注書 ARC-PO-…」のように種類と番号で。件名を頭に置くと
      // 同じ件名の発注書が何枚もあるとき見分けられない。
      if (withNumbers) once("文書", `${kind}（${String(r.title ?? "").slice(0, 24)}）の文書番号`, r.document_no);
    }
    for (const r of staff.rows as Array<Record<string, any>>) {
      push("スタッフ", `${r.name} の氏名`, r.name);
      push("スタッフ", `${r.name} の部署`, r.department);
      push("スタッフ", `${r.name} のメール`, r.email);
      push("スタッフ", `${r.name} の電話`, r.phone);
    }
    for (const r of partyRows.rows as Array<Record<string, any>>) {
      push("取引先", `${r.name} の名称`, r.name);
      push("取引先", `${r.name} の宛名`,
           `${r.name} ${r.kind === "individual" ? "様" : "御中"}`);
      push("取引先", `${r.name} のカナ`, r.name_kana);
      push("取引先", `${r.name} のメール`, r.email);
      push("取引先", `${r.name} の電話`, r.phone);
      push("取引先", `${r.name} の住所`, r.address);
      push("取引先", `${r.name} のインボイス番号`, r.invoice_no);
      push("取引先", `${r.name} の法人番号`, r.corporate_no);
    }
    for (const r of contacts.rows as Array<Record<string, any>>) {
      push("先方担当", `${r.party_name} ${r.name ?? ""} の氏名`, r.name);
      push("先方担当", `${r.party_name} ${r.name ?? ""} の部署`, r.department);
      push("先方担当", `${r.party_name} ${r.name ?? ""} のメール`, r.email);
      push("先方担当", `${r.party_name} ${r.name ?? ""} の電話`, r.phone);
    }
    // 1件の名前で引いても、取引先と先方担当で 10 件を超える。24 で切ると
    // あとに並ぶ先方担当がまるごと落ちていた。
    res.json({ candidates: out.slice(0, 60) });
  }));

  /**
   * 発行せずに中身を見る。
   *
   * 計算書は試算が無いと金額欄が空になる。押してから「金額が入っていない」と
   * 気づくのでは遅いので、プレビューでも同じ試算を通す。
   */
  const previewSchema = draftSchema.extend({
    royaltyInput: calculationSchema.nullable().optional(),
    // 訂正版の下書き・作成中のプレビュー。紙に出る番号（本体＋改訂の印）を先に見せるために受ける。
    supersedesId: z.coerce.number().int().positive().nullable().optional()
  });
  // 選んだ条件を、決済文書 1 通ずつのまとまり（相手先 × ひな形＝契約の種類）に分ける。
  // 請負と準委任を一緒に選んだら、検収書と役務提供完了通知書の 2 通になる（documents/settlement-docs.ts）。
  router.post("/documents/settlement-groups", asyncRoute(async (req, res) => {
    const b = z.object({ conditionIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
                         eventIds: z.array(z.coerce.number().int().positive()).max(2000).optional() }).parse(req.body ?? {});
    const r = await database.query(
      `SELECT c.id, c.name, c.kind, c.contract_form, c.counterparty_id, p.name AS party_name
         FROM conditions c LEFT JOIN parties p ON p.id = c.counterparty_id
        WHERE c.id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], c.id)`, [b.conditionIds]);
    const rows = (r.rows as Array<Record<string, any>>).map((x) => ({
      id: Number(x.id), name: x.name ?? null, kind: x.kind ?? null, contractForm: x.contract_form ?? null,
      counterpartyId: x.counterparty_id === null || x.counterparty_id === undefined ? null : Number(x.counterparty_id),
      counterpartyName: x.party_name ?? null }));
    // 実績を渡されたら、まとまりごとに振り分ける（その条件の実績）。
    const ev = b.eventIds?.length
      ? ((await database.query("SELECT id, condition_id FROM condition_events WHERE id = ANY($1::bigint[])", [b.eventIds])).rows as Array<Record<string, any>>)
      : [];
    const groups = settlementGroups(rows).map((g) => ({ ...g,
      eventIds: ev.filter((e) => g.conditionIds.includes(Number(e.condition_id))).map((e) => Number(e.id)) }));
    res.json({ groups, templateOf: Object.fromEntries(groups.flatMap((g) => g.conditionIds.map((id) => [id, g.templateKey]))) });
  }));
  router.post("/documents/preview",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const parsed = previewSchema.parse(req.body ?? {});
      const { royaltyInput, ...rest } = parsed;
      const input = { ...rest };
      if (royaltyInput && rest.conditionIds.length === 1) {
        const preview = await royalty.preview({
          conditionId: rest.conditionIds[0], period: royaltyInput.period,
          occurredOn: royaltyInput.occurredOn, eventType: royaltyInput.eventType,
          reported: royaltyInput.reported
        });
        input.royalty = royaltyForDocument(preview, royaltyInput.reported);
      }
      const result = await issues.preview(input);
      // 発注書（r7）は 1 ページ目に収まるかを測る（署名欄が押し出されると CloudSign の入力枠の位置がずれる）。
      // 発注台帳と同じ測り方。r7 でない本文・測れない環境では null。
      const pageFit = parsed.templateKey === "purchase_order"
        ? await pageFitChecker.firstPage(result.html).catch(() => null) : null;
      res.json({
        html: result.html,
        templateLabel: result.templateLabel,
        pageFit: pageFit ? { ...pageFit, message: pageFitMessage(pageFit) } : null,
        // 本文に差す当社担当者（人が選んだ／案件の担当／作業の担当）。
        owner: result.owner,
        missing: result.binding.missing,
        derived: result.binding.derived,
        values: result.binding.values,
        // 画面に出す項目の一覧。区分と出どころ（計算／自動／手入力）付き。
        fields: result.binding.fields,
        // 入力欄の横に出す候補。ひな形が供給元を宣言していなくても人が選べる。
        candidates: result.candidates,
        // 本文が差しているのに空で出る項目（振込先の欠けなど）。
        warnings: result.warnings,
        // 明細の欄と、その種になる行。
        lines: result.lines,
        // 出版の条件書：一覧の番号（訂正版は訂正元の番号を引き継ぐ）と欠番。
        pubTitles: result.pubTitles ?? null,
        // 計算書か。画面は金額の枠（対象期間・実績・試算）をこれで出し分ける。
        statement: isStatementTemplate(parsed.templateKey)
      });
    }));

  router.post("/documents",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = draftSchema.parse(req.body ?? {});
      res.status(201).json(await issues.createDraft(input, actor(res)));
    }));

  /**
   * 下書きの中身を直す。
   *
   * 作り直した下書きは元の手入力をそのまま引き継ぐ。直せないと、間違いを
   * 含んだまま発行するか捨てるかの二択になる。
   */
  const draftPatchSchema = z.object({
    manualInputs: z.record(z.string(), z.unknown()).optional(),
    conditionIds: z.array(z.coerce.number().int().positive()).max(500).optional(),
    // 基本契約。null で「条件の契約に従う」に戻す。
    agreementId: z.coerce.number().int().positive().nullable().optional()
  });
  router.patch("/documents/:id/draft",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = draftPatchSchema.parse(req.body ?? {});
      res.json(await issues.updateDraft(Number(req.params.id), input, actor(res)));
    }));

  /**
   * 実績を条件ごとに分け、どの条件も文書に繋がっていることを確かめる。
   * 検収書は委託料と実費のように条件をまたいで1枚にできるので、
   * 「最初の条件」だけを見てはいけない。
   */
  const eventGroupsFor = async (conditionIds: number[], eventIds: number[], noConditionHint: string) => {
    const groups = await conditionEvents.groupByCondition(eventIds);
    if (groups.size && !conditionIds.length) {
      throw new DomainError("VALIDATION", `実績を結ぶには、${noConditionHint}`);
    }
    // id ではなく系列（改訂の全版）で突き合わせる。改訂すると文書には今の版が
    // 繋がり、実績は旧版に付いたまま残るので、id で比べると弾いてしまう。
    const series = await conditionEvents.seriesOf([...conditionIds.map(Number), ...groups.keys()]);
    const allowed = new Set(conditionIds.map((id) => series.get(Number(id)) ?? Number(id)));
    for (const conditionId of groups.keys()) {
      if (!allowed.has(series.get(conditionId) ?? conditionId)) {
        throw new DomainError("VALIDATION",
          `条件 #${conditionId} の実績が選ばれていますが、その条件はこの文書に繋がっていません。` +
          "条件明細も一緒に選んでください");
      }
    }
    return groups;
  };

  // 実績は下書きに保存していないので、発行のときに渡せるようにする。
  const issueSchema = z.object({
    eventIds: z.array(z.coerce.number().int().positive()).max(MAX_DOC_EVENTS).default([]),
    /**
     * 決定日。遡って出す紙のためにある。
     *
     * 過ぎた月の検収書を今日の日付で出すと、紙の日付と検収日が食い違う。
     * 一括取り込み（settled_import）は前から遡って出していたのに、
     * 1枚ずつ出す口には無かった。中身の検めは issue-service が持っている
     * （YYYY-MM-DD だけ・実在する日・東京で未来でない・2000年以降）。
     */
    issuedOn: z.string().trim().min(1).nullable().optional()
  });
  /**
   * 1枚を発行する。まとめて決定するときもここを通す。
   *
   * 先に確かめる。発行してから弾かれると、番号だけ振られた文書が残る。
   * 実績は条件をまたいでよい（委託料と実費を1枚の検収書に）。条件ごとに分けて、
   * その条件が文書に繋がっているかと、結べるかを見る。
   * 訂正版なら、前の版が持っている実績は空いているものとして扱う
   * （発行の瞬間にこちらへ移る）。
   */
  const issueOne = async (id: number, eventIds: number[], who: string,
                         issuedOn?: string | null) => {
    const draft = await documents.find(id);
    if (!draft) throw new DomainError("NOT_FOUND", `文書 ${id} が見つかりません`);
    const groups = await eventGroupsFor(draft.conditions.map((c) => c.id), eventIds,
                                        "先に条件明細を繋いでください");
    // 実績を結ぶ（占有する）のは検収書・納品書・計算書だけ。発注書は実績の
    // 出どころであって、決済する文書ではない。発注書が結ぶと、本来の検収書が
    // 「別の文書に結びついている」と弾かれて作れなくなっていた。
    const settles = settlesEvents(draft.templateKey);
    if (settles) {
      for (const [conditionId, ids] of groups) {
        const extraHeld = Array.isArray(draft.manualInputs?._supersedesExtra)
          ? (draft.manualInputs!._supersedesExtra as unknown[]).map(Number).filter(Number.isFinite) : [];
        await conditionEvents.assertLinkable(conditionId, ids, [draft.supersedesId, ...extraHeld]);
      }
      // 実績を 1 件も選ばずに決済文書を決定すると、実績が文書に繋がらず、板では「作れる」のまま、
      // 支払も立てられない（役務提供完了通知書で実際に起きた）。選べる実績が残っているなら止める。
      if (!eventIds.length && !draft.supersedesId) {
        const loose: string[] = [];
        for (const c of draft.conditions) {
          const n = (await conditionEvents.list(c.id)).filter((e) => e.status === "active" && !e.documentId).length;
          if (n) loose.push(`${c.conditionNo ?? `#${c.id}`}（${n} 件）`);
        }
        if (loose.length) {
          throw new DomainError("VALIDATION",
            `実績を選ばずに決定しようとしています。条件に結び付けていない実績があります：${loose.join("・")}。`
            + "実績の一覧でチェックを入れてから決定してください（この実績を載せないなら、条件の画面で実績を取り消してから）");
        }
      }
    }
    // 変更合意書：決定の前に、条件が下書きのあとに動いていないかを確かめる（決定のあとの反映で落ちないように）。
    const isAmendment = draft.templateKey === FEE_AMENDMENT_KEY;
    if (isAmendment) await assertFeeAmendmentApplicable(database, draft.manualInputs as Record<string, unknown> | null);
    const issued = await issues.issue(id, who, {
      ...(eventIds.length ? { eventIds } : {}),
      ...(issuedOn === undefined ? {} : { issuedOn })
    });
    // 変更合意書：条件の金額を変更後に（新しい版）、差額の調整を実績に立てて結び、増額は支払・減額は返還の入金待ちを起こす。
    if (isAmendment) {
      await applyFeeAmendment(database, {
        updateEconomics: (cid, patch, by) => conditionWrites.updateEconomics(cid, patch, by),
        addEvent: (cid, ev, by) => conditionEvents.add(cid, ev, by),
        linkDocument: (cid, ids, doc, by) => conditionEvents.linkDocument(cid, ids, doc, by),
        paymentFromEvents: (ids, by, options) => payments.createFromEvents(ids, by, options),
        refund: (r, by) => payments.create(r, by)
      }, id, who);
    }
    // 前の版から移らなかったぶんを結ぶ。すでにこの文書を指している実績は
    // linkDocument 側で素通りする。
    if (settles) {
      for (const [conditionId, ids] of groups) {
        await conditionEvents.linkDocument(conditionId, ids, id, who);
      }
      await settleExtraRows(id, draft.templateKey, issuedOn ?? null, who);
    }
    return issued;
  };

  /**
   * 検収書の経費・その他手数料の行に、実績を立てて文書に結ぶ。
   *
   * 行は決定のときに条件になる（settlement-conditions）が、実績が無いと支払
   * （検収書に結び付いた実績から立つ）に入らず、紙に載った交通費が払われない。
   * この文書に結び付いた実績がまだ無い条件だけに立てる（選んだ実績・訂正版で
   * 移ってきた実績があれば立てない）。金額は行の額（経費は税込）。
   */
  const settleExtraRows = async (id: number, templateKey: string | null, issuedOn: string | null, who: string) => {
    const doc = await database.query("SELECT rendered_values, manual_inputs, issued_at FROM documents WHERE id = $1", [id]);
    const head = doc.rows[0] as { rendered_values?: Record<string, unknown>; manual_inputs?: Record<string, unknown>;
                                  issued_at?: unknown } | undefined;
    const rows = settlementEventRows(templateKey ?? "", head?.rendered_values ?? {});
    const day = issuedOn ?? tokyoToday();
    for (const r of rows) {
      const has = await database.query(
        `SELECT 1 FROM condition_events
          WHERE condition_id = $1 AND document_id = $2 AND status = 'active' LIMIT 1`, [r.conditionId, id]);
      if (has.rows.length) continue;
      // 先に記録してあった実績（「実費・手数料を後から足す」で立てたもの）が同じ額で残っていれば、それを結ぶ。
      // 立て直すと、同じ交通費の実績が 2 件になり、片方が未決済のまま残る。
      const loose = (await database.query(
        `SELECT id FROM condition_events
          WHERE condition_id = $1 AND document_id IS NULL AND status = 'active' AND amount = $2
          ORDER BY id LIMIT 1`, [r.conditionId, r.amount])).rows[0] as { id: unknown } | undefined;
      if (loose) {
        await conditionEvents.linkDocument(r.conditionId, [Number(loose.id)], id, who);
        continue;
      }
      const made = await conditionEvents.add(r.conditionId, {
        eventType: "inspection", occurredOn: r.occurredOn ?? day, amount: r.amount,
        note: [r.name, r.remarks].filter(Boolean).join("／") || null
      }, who);
      await conditionEvents.linkDocument(r.conditionId, [made.id], id, who);
    }
    // 発注書から作るとき「かからなかった（以後も発生しない）」とした実費・手数料は完了扱いにする（板に残らない）。
    const closeIds = Array.isArray(head?.manual_inputs?._closeExtrasOnIssue)
      ? (head!.manual_inputs!._closeExtrasOnIssue as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
    const docNo = str(((await database.query("SELECT document_no FROM documents WHERE id = $1", [id])).rows[0] as any)?.document_no);
    for (const cid of closeIds) {
      await conditionWrites.close(cid, `実費・手数料なし（${docNo ?? `文書 ${id}`} の検収で確認）`, who)
        .catch(() => undefined); // すでに完了扱い・無効なら何もしない
    }
  };

  /**
   * 文書をまとめて作る（基本契約書＋条件書・追加／基本契約書＋発注書・追加）。
   * 1 つのフォームで入れたものを、基本契約の記録 → 条件の載せ替え → 事前の確かめ →
   * 基本契約書 → 条件書・発注書の順に決定する（documents/document-set.ts）。
   */
  const setDocSchema = z.object({
    templateKey: z.string().trim().min(1).max(60),
    conditionIds: z.array(z.coerce.number().int().positive()).max(200).default([]),
    manualInputs: z.record(z.string(), z.unknown()).default({}),
    role: z.enum(["main", "extra"]).default("main")
  });
  router.post("/document-sets",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        domain: z.enum(["license", "service"]),
        counterpartyId: z.coerce.number().int().positive(),
        matterId: z.coerce.number().int().positive().nullable().optional(),
        master: z.object({
          existingAgreementId: z.coerce.number().int().positive().nullable().optional(),
          templateKey: z.string().trim().max(60).nullable().optional(),
          title: z.string().trim().max(200).nullable().optional(),
          manualInputs: z.record(z.string(), z.unknown()).default({})
        }).nullable().optional(),
        docs: z.array(setDocSchema).max(10).default([]),
        /** 共著の受取人宛て。落とすと条件書が代表宛てになり、受取人の基本契約の下に置かれない。 */
        payeePartyId: z.coerce.number().int().positive().nullable().optional()
      }).parse(req.body ?? {});
      const who = actor(res);
      res.json(await issueDocumentSet({
        db: database,
        preview: async (x) => {
          const r = await issues.preview({ ...x, eventIds: [] });
          return { missing: r.binding.missing as Array<{ name: string; label?: string | null }>, templateLabel: r.templateLabel };
        },
        createDraft: (x) => issues.createDraft(x, who),
        issue: (id) => issueOne(id, [], who) as unknown as Promise<{ documentNo?: string | null }>,
        createAgreement: (x) => agreements.create(x, who),
        // 発注書（国内）は台帳を作って第 1 版を発行する（2026-12-01 の決定）。
        issueOrder: (x) => orders.issueForSet(x, who)
      }, { domain: input.domain, counterpartyId: input.counterpartyId, matterId: input.matterId ?? null,
           master: input.master ?? null, docs: input.docs, payeePartyId: input.payeePartyId ?? null }, who));
    }));

  // 契約書の無い相手先（出版）を一覧し、基本契約＋出版条件書をまとめて起こす（docs/royalty-shares.md §5.5）。
  const missingContractsFor = (who: string) => new MissingContractsService(database, {
    db: database,
    preview: async (x) => {
      const r = await issues.preview({ ...x, eventIds: [] });
      return { missing: r.binding.missing as Array<{ name: string; label?: string | null }>, templateLabel: r.templateLabel };
    },
    createDraft: (x) => issues.createDraft(x, who),
    issue: (id) => issueOne(id, [], who) as unknown as Promise<{ documentNo?: string | null }>,
    createAgreement: (x) => agreements.create(x, who)
  });
  const missingRunSchema = z.object({
    // 行の鍵：相手先 party:<id>／共著の受取人 payee:<id>。partyIds は相手先の行の旧い指定。
    keys: z.array(z.string().regex(/^(party|payee):\d+$/)).max(400).optional(),
    partyIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
    signedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    masterTemplateKey: z.string().trim().max(60).nullable().optional(),
    termsTemplateKey: z.string().trim().max(60).nullable().optional()
  }).refine((x) => (x.keys?.length ?? 0) + (x.partyIds?.length ?? 0) > 0, { message: "相手先を 1 件以上選んでください" });
  router.get("/document-sets/missing", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    res.json(await missingContractsFor(actor(res)).list());
  }));
  router.post("/document-sets/missing/preview", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await missingContractsFor(actor(res)).preview(missingRunSchema.parse(req.body ?? {})));
  }));
  router.post("/document-sets/missing/run", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const who = actor(res);
    res.status(201).json(await missingContractsFor(who).run(missingRunSchema.parse(req.body ?? {}), who));
  }));

  // ホームの「5 駅で待っているもの」。各画面と同じ道具で数える。ops/home-stations.ts
  const homeStations = new HomeStationsService(database, {
    intake: intakeRepo, tasks: dailyTasks, unsent: unsentBundles, missing: { list: () => missingContractsFor("system").list() },
    paydocs, term: termDefault, notice: noticeFill, statements: statementMerge, tidy
  });
  router.get("/home/stations", asyncRoute(async (_req, res) => {
    res.json(await homeStations.stations());
  }));

  // ---- ホームの「今日やること」と作業台（docs/desk-home.md）----
  // 旧ホームの盤面（/home/stations・/summary）は呼ばない。開いたときに読むのはここだけ。
  const desk = new DeskService(database, { intake: intakeRepo, tasks: dailyTasks, deadlines: ops });
  router.get("/desk/today", asyncRoute(async (req, res) => {
    res.json(await desk.today(assigneeOf(req.query.assignee)));
  }));
  router.get("/desk/tree", asyncRoute(async (req, res) => {
    const root = String(req.query.root ?? "party");
    if (!["party", "matter", "work"].includes(root)) {
      throw new DomainError("VALIDATION", "root は party / matter / work のいずれかです");
    }
    const category = req.query.category ? String(req.query.category) : null;
    if (category && !(WORK_CATEGORIES as readonly string[]).includes(category)) {
      throw new DomainError("VALIDATION", "category は publishing / game / other のいずれかです");
    }
    res.json({ nodes: await desk.roots(root as DeskRoot, req.query.q ? String(req.query.q) : null, category as WorkCategory | null) });
  }));
  router.get("/desk/tree/party/:id", asyncRoute(async (req, res) => {
    res.json({ nodes: await desk.partyChildren(Number(req.params.id)) });
  }));

  router.post("/documents/:id/issue",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { eventIds, issuedOn } = issueSchema.parse(req.body ?? {});
      res.json(await issueOne(Number(req.params.id), eventIds, actor(res), issuedOn));
    }));

  /**
   * 選んだ下書きをまとめて決定する。
   *
   * 束（一括作成のかたまり）の中だけは前からまとめて決定できたが、束をまたぐと、
   * また画面で1枚ずつ作った下書きは、1枚ずつ押すしかなかった。
   *
   * 1枚で失敗しても止めない。決まったものは決まり、落ちたものは理由を返す。
   * 途中で止めると、どこまで決まったのかが画面から読めなくなる。
   *
   * 実績は下書きの手入力に控えてある（_eventIds）。読まずに発行すると、
   * 検収書が実績に繋がらないまま出て、そこから支払を立てられなくなる。
   */
  router.post("/documents/issue-many",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { documentIds } = z.object({
        documentIds: z.array(z.coerce.number().int().positive()).min(1).max(200)
      }).parse(req.body ?? {});
      const who = actor(res);
      const results: Array<{ documentId: number; documentNo: string | null;
                             ok: boolean; reason?: string }> = [];
      for (const id of [...new Set(documentIds)]) {
        try {
          const draft = await documents.find(id);
          const saved = Array.isArray(draft?.manualInputs?._eventIds)
            ? (draft!.manualInputs!._eventIds as unknown[])
                .map(Number).filter((n) => Number.isFinite(n))
            : [];
          const issued = await issueOne(id, saved, who);
          results.push({ documentId: id, documentNo: issued.documentNo ?? null, ok: true });
        } catch (error) {
          results.push({ documentId: id, documentNo: null, ok: false,
                         reason: (error as Error)?.message ?? String(error) });
        }
      }
      res.json({ results });
    }));

  router.get("/documents/:id/html", asyncRoute(async (req, res) => {
    const rendered = await issues.renderIssued(Number(req.params.id));
    res.type("html").send(rendered.html);
  }));

  // Drive への保存。発行済みの文書だけ。既存ファイルがあれば中身を差し替えてリンクを保つ。
  router.post("/documents/:id/store",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const force = String(req.query.force ?? "") === "1";
      res.json(await storage.store(Number(req.params.id), actor(res), { force }));
    }));

  // ローカル保存（DRIVE_STORAGE=local）のファイルを返す。Drive の閲覧リンクの代わり。
  // 認証の内側（/api/v3）に置くので、予備系でも誰でも開けるファイルにはならない。
  // :id ではなく :fileId。Drive のファイル id は数ではないので、上の
  // 「番号でなければ 400」に引っかからない名前にしてある。
  router.get("/local-files/:fileId", asyncRoute(async (req, res) => {
    if (!(drive instanceof LocalFileStorage)) throw new DomainError("NOT_FOUND", "ローカル保存は使っていません");
    const file = await drive.downloadFile(String(req.params.fileId));
    res.type(file.mimeType)
       .setHeader("content-disposition",
         `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.send(file.data);
  }));

  // ---- 収録作品リスト（画集・収録作品リスト方式の別紙の版。documents/pub-collected-store.ts） ----
  const collectedLists = new PubCollectedLists(database, documents, pdf);
  router.get("/documents/:id/collected-list", asyncRoute(async (req, res) => {
    res.json(await collectedLists.state(Number(req.params.id)));
  }));
  const collectedWorkSchema = z.object({
    book_no: z.string().max(20).optional().default(""), title: z.string().max(500).optional().default(""),
    first_pub: z.string().max(500).optional().default(""), holder: z.string().max(500).optional().default(""),
    form: z.string().max(100).optional().default(""), note: z.string().max(1000).optional().default("")
  });
  router.post("/documents/:id/collected-list", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ rev: z.coerce.number().int().min(1).nullable().optional(),
                               works: z.array(collectedWorkSchema).max(5000), note: z.string().max(2000) }).parse(req.body ?? {});
      res.json(await collectedLists.saveRevision(Number(req.params.id), input, actor(res)));
    }));
  router.put("/documents/:id/collected-list/:rev/exchange", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ sentBy: z.enum(["licensor", "licensee"]), method: z.string().max(200).default(""),
                               receivedAt: z.string().trim().max(10).nullable().transform((v) => v || null) }).parse(req.body ?? {});
      res.json(await collectedLists.recordExchange(Number(req.params.id), Number(req.params.rev), input, actor(res)));
    }));
  router.delete("/documents/:id/collected-list/:rev", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await collectedLists.deleteRevision(Number(req.params.id), Number(req.params.rev), actor(res)));
    }));
  router.get("/documents/:id/collected-list/:rev/html", asyncRoute(async (req, res) => {
    res.type("html").send((await collectedLists.listHtml(Number(req.params.id), Number(req.params.rev))).html);
  }));
  router.get("/documents/:id/collected-list/:rev/pdf", asyncRoute(async (req, res) => {
    const out = await collectedLists.listPdf(Number(req.params.id), Number(req.params.rev));
    res.type("application/pdf")
       .setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${out.fileName}.pdf`)}`);
    res.send(Buffer.from(out.pdf));
  }));

  router.get("/documents/:id/pdf", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const document = await documents.find(id);
    if (!document) throw new DomainError("NOT_FOUND", `文書 ${id} が見つかりません`);
    // 決定済みは作り置きから。下書きは本文が変わるので、置かずにその場で描く。
    const buffer = document.status === "draft"
      ? await pdf.render((await issues.renderIssued(id)).html)
      : await pdfs.ensure(id);
    res.type("application/pdf")
       .setHeader("content-disposition",
         `attachment; filename="${document.documentNo ?? `document-${id}`}.pdf"`);
    res.send(buffer);
  }));

  // ---- ロイヤリティ ----
  // 試算。保存しない。
  router.post("/conditions/:id/royalty-preview",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = calculationSchema.parse(req.body ?? {});
      res.json({ ...(await royalty.preview({ conditionId: Number(req.params.id), ...input })),
                 settledWarnings: await settledEventWarnings(database, input.eventIds) });
    }));

  // 確定。発行済みの計算書（文書）に結び付ける。金額は必ず計算し直す。
  router.post("/conditions/:id/statements",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = calculationSchema.extend({
        documentId: z.coerce.number().int().positive()
      }).parse(req.body ?? {});
      res.status(201).json(await royalty.finalize({ conditionId: Number(req.params.id), ...input }, actor(res)));
    }));

  // 条件から計算書を作る。文書を先に発行してから結び付ける手順は、
  // 実務の順番（条件があって、期の売上が出て、計算書を出す）と逆だった。
  // ここは 下書き → 発行 → 確定 を1操作にまとめる。金額は確定時に計算し直す。
  router.post("/conditions/:id/statement-documents",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = calculationSchema.extend({
        templateKey: z.string().trim().min(1).max(120),
        matterId: z.coerce.number().int().positive().nullable().optional(),
        manualInputs: z.record(z.string(), z.unknown()).optional()
      }).parse(req.body ?? {});
      // 条件 1 本の計算書も、束ね（/statement-documents）と同じ手順で出す
      // （royalty/statement-issue.ts）。以前はここに別の実装があり、受領情報の見出しや
      // 出版専用のひな形への切り替えがこの経路だけ抜けていた。
      const out = await statementIssuer.issue({
        templateKey: input.templateKey,
        entries: [{ conditionId: Number(req.params.id), period: input.period, occurredOn: input.occurredOn,
                    eventType: input.eventType, reported: input.reported, eventIds: input.eventIds,
                    payeePartyId: input.payeePartyId ?? null }],
        matterId: input.matterId ?? null, requestId: null, agreementId: null,
        manualInputs: input.manualInputs ?? {}, supersedes: [], reason: null
      }, actor(res));
      res.status(201).json({ document: out.document, statements: out.statements, totals: out.totals, lines: out.lines });
    }));

  /**
   * 条件をまたいだ計算書（束ね）。
   *
   * 作品ひとつに取引モデルが何本もある（自社製造・自社販売、再許諾…）とき、
   * 相手先に出す計算書は1枚で、中は取引モデルごとの内訳になる。V1・V2 では
   * これを手入力の表（rs_bundle）で作っていて、金額はテンプレート側で
   * 計算し直していた。ここは条件ごとに試算し、その結果を印字し、条件ごとに
   * 計算書を1本ずつ結ぶ。書類とデータベースの金額は同じ計算から出す。
   */
  const bundleSchema = z.object({
    templateKey: z.string().trim().min(1).max(120),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    // デイリータスクから作るとき、その元の依頼（文書を依頼に繋ぐ。A-064）。
    requestId: z.coerce.number().int().positive().nullable().optional(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    manualInputs: z.record(z.string(), z.unknown()).default({}),
    entries: z.array(calculationSchema.extend({
      conditionId: z.coerce.number().int().positive()
    })).min(1).max(50),
    // 訂正版。退かせる元の計算書と理由。元に結ばれた実績はそのまま載せ直せる。
    supersedesId: z.coerce.number().int().positive().nullable().optional(),
    // 2枚目以降の退かせる計算書（複数を 1 枚にまとめる）。
    supersedesExtraIds: z.array(z.coerce.number().int().positive()).max(20).optional(),
    reason: z.string().trim().max(500).nullable().optional()
  });
  const supersedesOf = (input: { supersedesId?: number | null; supersedesExtraIds?: number[] }) =>
    [...new Set([...(input.supersedesId ? [input.supersedesId] : []), ...(input.supersedesExtraIds ?? [])])];

  type BundleEntries = z.infer<typeof bundleSchema>["entries"];
  const previewBundle = async (entries: BundleEntries, freeDocumentIds: number[] = []) => {
    const ids = entries.map((e) => e.conditionId);
    if (new Set(ids).size !== ids.length) {
      throw new DomainError("VALIDATION", "同じ条件を2回は選べません");
    }
    // 直列に試算する。AG の消化累計は条件ごとに読むので順番に意味は無いが、
    // 弾かれた理由を条件ごとに返せるようにしておく。
    const previews = [];
    for (const entry of entries) {
      previews.push(await royalty.preview({
        conditionId: entry.conditionId, period: entry.period, occurredOn: entry.occurredOn,
        eventType: entry.eventType, reported: entry.reported, eventIds: entry.eventIds,
        payeePartyId: entry.payeePartyId ?? null,
        freeDocumentIds
      }));
    }
    return previews;
  };
  /**
   * 束ねた計算書の受取人（共著の取り分。A-068）。1 枚の紙は 1 人宛てなので、
   * 取り分のある条件が混ざるときは、全部の行が同じ受取人でなければならない。
   * 取り分の無い条件（相手先 1 者）は受取人を持たない。
   */
  const payeeOfBundle = (previews: Array<{ shares: unknown[] | null; payee: { partyId: number } | null }>): number | null => {
    const payees = new Set(previews.filter((p) => p.shares).map((p) => p.payee?.partyId ?? 0));
    if (payees.has(0)) {
      throw new DomainError("VALIDATION", "取り分のある条件が混ざっています。受取人を選んでください");
    }
    if (payees.size > 1) {
      throw new DomainError("VALIDATION", "受取人の違う計算書は 1 枚にまとめられません");
    }
    return payees.size ? [...payees][0] : null;
  };

  // 試算。保存しない。1枚にまとめたときの内訳と合計を返す。
  router.post("/statement-documents/preview",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const input = bundleSchema.omit({ templateKey: true }).extend({
        templateKey: z.string().trim().max(120).optional()
      }).parse(req.body ?? {});
      const previews = await previewBundle(input.entries, supersedesOf(input));
      res.json({
        lines: applyLineLabels(await statementLines(previews, input), input.manualInputs ?? {}),
        totals: bundleTotals(previews),
        // 清算済みの線（中間・最終清算）より前の実績を載せるなら二重請求の確認（止めない）。
        settledWarnings: await settledEventWarnings(database, input.entries.flatMap((e) => e.eventIds ?? [])),
        // 前金・後金の説明（報告の備考）。計算書の備考に出す。
        stageNotes: stageNotesOf(previews.flatMap((p) => p.events ?? [])),
        // 共著の取り分（A-068）。受取人を選ぶ前は全体の額で、取り分ごとの内訳を添える。
        shares: previews.filter((p) => p.shares).map((p) => ({
          conditionId: p.condition.id, conditionNo: p.condition.conditionNo,
          payee: p.payee, shares: p.shares
        })),
        previews
      });
    }));

  router.post("/statement-documents",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = bundleSchema.parse(req.body ?? {});
      // 試算 → 行を焼き付けた下書き → 決定 → 計算書を結ぶ。まとめて締めると同じ手順
      // （royalty/statement-issue.ts）。出版だけの束は出版専用のひな形になる。
      const out = await statementIssuer.issue({
        templateKey: input.templateKey, entries: input.entries,
        matterId: input.matterId ?? null, requestId: input.requestId ?? null,
        agreementId: input.agreementId ?? null, manualInputs: input.manualInputs,
        supersedes: supersedesOf(input), reason: input.reason ?? null
      }, actor(res));
      res.status(201).json({ document: out.document, statements: out.statements, totals: out.totals, lines: out.lines });
    }));

  // 出版の台帳（作品 › 出版の台帳。royalty/pub-ledger.ts・docs/royalty-ledger.md §12）。画面を移らずに 実績 → 計算書 → 支払。
  const pubLedger = new PubLedgerService(database, {
    events: conditionEvents, issuer: statementIssuer, payments, editions: new WorkEditionService(database)
  });
  router.get("/works/:id/pub-ledger", asyncRoute(async (req, res) => {
    res.json(await pubLedger.forWork(Number(req.params.id)));
  }));
  router.post("/pub-ledger/lump", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      conditionId: z.coerce.number().int().positive(), seq: z.coerce.number().int().positive(),
      occurredOn: z.string().date().nullable().optional()
    }).parse(req.body ?? {});
    res.status(201).json(await pubLedger.recordLump(input, actor(res)));
  }));
  router.post("/pub-ledger/release", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({ conditionId: z.coerce.number().int().positive(), on: z.string().date() }).parse(req.body ?? {});
    res.json(await pubLedger.setRelease(input, actor(res)));
  }));
  router.post("/pub-ledger/statements", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    const input = z.object({
      entries: z.array(z.object({
        conditionId: z.coerce.number().int().positive(),
        eventIds: z.array(z.coerce.number().int().positive()).min(1).max(MAX_DOC_EVENTS),
        // 共著の取り分のある条件の受取人（A-068）。受取人ごとに 1 枚。
        payeePartyId: z.coerce.number().int().positive().nullable().optional()
      })).min(1).max(50),
      payOn: z.string().date().nullable().optional()
    }).parse(req.body ?? {});
    res.status(201).json(await pubLedger.draftStatement({ entries: input.entries, payOn: input.payOn ?? null }, actor(res)));
  }));
  // 引き出しの紙。下書きは、決定のときと同じ値（焼き付けた行・支払期日）でその場で描く（renderIssued は決定後の値だけ描く）。
  router.get("/pub-ledger/statements/:id/html", asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const d = await documents.find(id);
    if (!d) throw new DomainError("NOT_FOUND", `文書 ${id} が見つかりません`);
    if (d.status !== "draft") { res.type("html").send((await issues.renderIssued(id)).html); return; }
    const manual = (d.manualInputs ?? {}) as Record<string, unknown>;
    const eventIds = Array.isArray(manual._eventIds) ? (manual._eventIds as unknown[]).map(Number).filter(Number.isFinite) : [];
    const r = await issues.preview({
      templateKey: d.templateKey ?? "royalty_statement", conditionIds: d.conditions.map((c) => c.id), manualInputs: manual,
      eventIds, documentId: id, agreementId: d.agreementId ?? null
    });
    res.type("html").send(r.html);
  }));
  router.post("/pub-ledger/statements/:id/decide", requireRole("admin", "legal"), requireWritable, asyncRoute(async (req, res) => {
    res.json(await pubLedger.decideStatement(Number(req.params.id), actor(res)));
  }));

  /**
   * 文書を作る（1本化した入口）。
   *
   * 計算書は「先に試算 → その値で発行 → 確定」の順にする。逆にすると、
   * 本文を固めたあとに金額を計算することになり、書類に金額が載らない。
   */
  const composeSchema = z.object({
    templateKey: z.string().trim().min(1).max(120),
    // 出版の条件書は作品 80 点・条件 170 本で1通になる。
    conditionIds: z.array(z.coerce.number().int().positive()).max(500).default([]),
    eventIds: z.array(z.coerce.number().int().positive()).max(MAX_DOC_EVENTS).default([]),
    matterId: z.coerce.number().int().positive().nullable().optional(),
    // デイリータスクから作るとき、その元の依頼（文書を依頼に繋ぐ。A-064）。
    requestId: z.coerce.number().int().positive().nullable().optional(),
    agreementId: z.coerce.number().int().positive().nullable().optional(),
    manualInputs: z.record(z.string(), z.unknown()).default({}),
    /** 入れると計算書として確定する。条件は1件だけ。 */
    royalty: z.object({
      period: z.string().trim().min(1).max(60),
      occurredOn: z.string().date().nullable().optional(),
      eventType: z.enum(["manufacturing", "sales", "sublicense_receipt",
                         "service_period", "adjustment"]).optional(),
      reported: reportedSchema
    }).nullable().optional()
  });
  router.post("/documents/compose",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = composeSchema.parse(req.body ?? {});
      const who = actor(res);

      // 1. 計算書なら先に試算する。書類に載せる金額はここで決まる。
      let computed: Record<string, unknown> | null = null;
      if (input.royalty) {
        if (input.conditionIds.length !== 1) {
          throw new DomainError("VALIDATION", "計算書は条件を1件だけ選んでください");
        }
        const preview = await royalty.preview({
          conditionId: input.conditionIds[0], period: input.royalty.period,
          occurredOn: input.royalty.occurredOn, eventType: input.royalty.eventType,
          reported: input.royalty.reported
        });
        computed = royaltyForDocument(preview, input.royalty.reported);
      }

      // 2. 実績に結びつけられるかを先に確かめる。発行してから弾かれると、
      //    番号の振られた文書だけが残る。実績は条件をまたいでよい。
      const groups = await eventGroupsFor(input.conditionIds, input.eventIds, "その条件も選んでください");
      // 発注書など決済しない文書は実績を占有しない（issueOne と同じ）。
      const settles = settlesEvents(input.templateKey);
      if (settles) {
        for (const [conditionId, ids] of groups) {
          await conditionEvents.assertLinkable(conditionId, ids, null);
        }
      }

      // 3. 下書き → 発行。失敗したら下書きは捨てる。
      const draft = await issues.createDraft({
        templateKey: input.templateKey, conditionIds: input.conditionIds,
        matterId: input.matterId ?? null, requestId: input.requestId ?? null,
        agreementId: input.agreementId ?? null, manualInputs: input.manualInputs
      }, who);
      let issued;
      try {
        issued = await issues.issue(draft.id, who,
          { eventIds: input.eventIds, royalty: computed });
      } catch (error) {
        await issues.void(draft.id, "発行できなかったため破棄", who).catch(() => undefined);
        throw error;
      }

      // 4. 実績に結びつける／計算書を確定する。金額は確定時に計算し直す。
      let linked: { linked: number; documentNo: string | null } | null = null;
      if (settles) {
        for (const [conditionId, ids] of groups) {
          const r = await conditionEvents.linkDocument(conditionId, ids, issued.id, who);
          const before: number = linked ? linked.linked : 0;
          linked = { linked: before + r.linked, documentNo: r.documentNo };
        }
      }
      const statement = input.royalty
        ? await royalty.finalize({
            conditionId: input.conditionIds[0], period: input.royalty.period,
            occurredOn: input.royalty.occurredOn, eventType: input.royalty.eventType,
            reported: input.royalty.reported, documentId: issued.id
          }, who)
        : null;

      res.status(201).json({ document: issued, linked, statement, royalty: computed });
    }));

  router.get("/statements", asyncRoute(async (req, res) => {
    res.json({ statements: await royalty.list({
      conditionId: req.query.conditionId ? Number(req.query.conditionId) : undefined
    }) });
  }));

  router.get("/balances", asyncRoute(async (_req, res) => {
    res.json({ balances: await conditions.balances() });
  }));

  // ---- 支払 ----
  router.get("/payments", asyncRoute(async (req, res) => {
    const direction = req.query.direction as "in" | "out" | undefined;
    res.json({ payments: await payments.list({
      status: req.query.status ? String(req.query.status) : undefined,
      direction: direction === "in" || direction === "out" ? direction : undefined
    }) });
  }));

  /**
   * 文書から支払を起こす。
   *
   * 当社の支払は検収書か利用許諾計算書のどちらかから起きる。文書の画面を
   * ひとつの入口にして、どちらの書類かで振り分ける。経理提出用の一覧は
   * 支払から作られるので、ここを通らないと経理に出ない。
   */
  router.post("/documents/:id/payment",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      const input = z.object({ dueOn: z.string().date().nullable().optional() }).parse(req.body ?? {});
      // 計算書は1枚に条件のぶんだけ行が並ぶ（束ね）。先頭の1本だけ見ると、
      // 残りの条件の金額が支払から落ちる。文書ごとにまとめて立てる。
      const found = await database.query(
        "SELECT count(*)::int AS n FROM statements WHERE document_id = $1", [id]);
      const hasStatement = Number((found.rows[0] as { n: number } | undefined)?.n ?? 0) > 0;
      res.status(201).json(hasStatement
        ? await payments.createFromStatementDocument(id, actor(res),
                                                     { dueOn: input.dueOn ?? undefined })
        : await payments.createFromInspection(id, actor(res),
                                              { dueOn: input.dueOn ?? undefined }));
    }));

  // 計算書から支払を起こす。割当なしでは作れない。
  // 支払は計算書ではなく「文書1枚」につき1件。束ねた計算書は1枚に条件のぶんだけ
  // 行が並ぶので、行ごとに支払を立てると相手先1社への支払が何件にも割れる。
  router.post("/statements/:id/payment",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ dueOn: z.string().date().nullable().optional() }).parse(req.body ?? {});
      const found = await database.query(
        "SELECT document_id FROM statements WHERE id = $1", [Number(req.params.id)]);
      const row = found.rows[0] as { document_id: number } | undefined;
      if (!row) throw new DomainError("NOT_FOUND", `計算書 ${req.params.id} が見つかりません`);
      res.status(201).json(await payments.createFromStatementDocument(
        Number(row.document_id), actor(res), { dueOn: input.dueOn ?? undefined }));
    }));

  // 支払の取り消し。行は消さず、理由を残して canceled にする。
  // 取り消せば、同じ実績で立て直せる（重複の検査は canceled を見ない）。
  /**
   * 管理者が支払を直す（A-041）。日付と備考だけ。金額は割当の合計なので、
   * 違っていれば実績を直して支払を立て直す。
   */
  router.patch("/payments/:id",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const { reason, ...patch } = z.object({
        reason: z.string().trim().min(1).max(500),
        dueOn: z.string().date().nullable().optional(),
        basisReceivedOn: z.string().date().nullable().optional(),
        paidOn: z.string().date().nullable().optional(),
        note: z.string().trim().max(2000).nullable().optional(),
        // 源泉税額（A-057）。租税条約の書類が後から届いた、などで自動の計算を直す。
        withholdingAmount: z.coerce.number().int().min(0).optional()
      }).parse(req.body ?? {});
      res.json(await payments.amend(Number(req.params.id), patch, reason, actor(res)));
    }));

  router.post("/payments/:id/cancel",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      res.json(await payments.cancel(Number(req.params.id), input.reason, actor(res)));
    }));

  router.post("/payments/:id/paid",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ paidOn: z.string().date() }).parse(req.body ?? {});
      res.json(await payments.markPaid(Number(req.params.id), input.paidOn, actor(res)));
    }));

  // ---- 取引先・担当者 ----
  /**
   * 版元の候補（出版の条件の「版元」を選ぶ欄。2026-12）。出版の作者の条件で版元に選ばれている取引先と、
   * 刊行物の版元（自社を除く）を、使われている数の多い順に。名寄せ済みは除く。
   */
  router.get("/publishers", asyncRoute(async (_req, res) => {
    const r = await database.query(
      `WITH used AS (
         SELECT c.target_party_id AS id FROM conditions c
          WHERE c.direction = 'in' AND c.kind = 'license' AND c.usage_type IN ('pub_print', 'pub_digital')
            AND c.target_party_id IS NOT NULL AND c.status IN ('active', 'scheduled', 'draft')
         UNION ALL
         SELECT e.publisher_party_id FROM work_editions e
          WHERE e.status = 'active' AND e.relation <> 'own' AND e.publisher_party_id IS NOT NULL)
       SELECT p.id, p.name, count(*)::int AS uses FROM used u JOIN parties p ON p.id = u.id
        WHERE p.merged_into_id IS NULL GROUP BY p.id, p.name ORDER BY uses DESC, p.name LIMIT 50`).catch(() => ({ rows: [] }));
    res.json({ publishers: (r.rows as Array<{ id: unknown; name: unknown; uses: unknown }>)
      .map((x) => ({ id: Number(x.id), name: String(x.name), uses: Number(x.uses) })) });
  }));
  router.get("/parties", asyncRoute(async (req, res) => {
    res.json({ parties: await parties.list(String(req.query.q ?? "")) });
  }));

  router.get("/parties/:id", asyncRoute(async (req, res) => {
    const detail = await parties.find(Number(req.params.id));
    if (!detail) return res.status(404).json({ error: "取引先が見つかりません" });
    res.json(detail);
  }));

  /**
   * 自社の担当者を直す。検収書の【ご連絡先】はここから来る。
   * 移行で入れたきり直す経路が無く、メールが空のまま書類に出ていた。
   */
  const staffPatchSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().max(200).nullable().optional(),
    department: z.string().trim().max(120).nullable().optional(),
    phone: z.string().trim().max(60).nullable().optional(),
    status: z.enum(["active", "retired"]).optional(),
    // 英語表記（A-049）。海外版の書類だけが使う。
    nameEn: z.string().trim().max(120).nullable().optional(),
    departmentEn: z.string().trim().max(120).nullable().optional(),
    slackUserId: z.string().trim().max(30).nullable().optional()
  });
  router.patch("/staff/:id",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = staffPatchSchema.parse(req.body ?? {});
      res.json(await partyWrites.updateStaff(Number(req.params.id), input, actor(res)));
    }));

  // 自社の担当者を足す（入社・異動）。氏名は必須。
  router.post("/staff",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = staffPatchSchema.omit({ status: true }).extend({ name: z.string().trim().max(120) }).parse(req.body ?? {});
      res.status(201).json(await partyWrites.createStaff(input, actor(res)));
    }));

  router.get("/staff", asyncRoute(async (_req, res) => {
    res.json({ staff: await parties.staff() });
  }));

  // ---- フロー監視（案件をまたぐ集計）----
  router.get("/monitoring/works", asyncRoute(async (_req, res) => {
    res.json({ works: await monitoring.workMonitor() });
  }));

  router.get("/monitoring/outsourcing", asyncRoute(async (_req, res) => {
    res.json({ pipeline: await monitoring.outsourcingPipeline() });
  }));

  // 監査レポート。期間を区切った遵守状況と使われ方。支払の相手先が並ぶので法務と管理者だけ。
  router.get("/monitoring/audit-report", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json(await auditReport.report(parsePeriod(req.query, tokyoToday())));
  }));

  router.get("/monitoring/audit-report/:section.csv", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const section = String(req.params.section);
    if (!isAuditCsvSection(section)) {
      throw new DomainError("NOT_FOUND", `出力できない表です: ${section}`);
    }
    const period = parsePeriod(req.query, tokyoToday());
    const spec = AUDIT_CSV[section];
    const csv = toCsv(spec.columns, spec.rows(await auditReport.report(period)) as unknown[]);
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(filename(`監査_${spec.label}_${period.since}_${period.until}`))}`);
    res.send(withBom(csv));
  }));

  // ---- 運用 ----
  router.get("/summary", asyncRoute(async (_req, res) => {
    res.json(await ops.summary());
  }));

  router.get("/deadlines", asyncRoute(async (req, res) => {
    res.json({ deadlines: await ops.deadlines(req.query.days ? Number(req.query.days) : 30) });
  }));

  router.get("/quality-issues", asyncRoute(async (req, res) => {
    res.json({ issues: await ops.issues(String(req.query.status ?? "open")) });
  }));

  router.post("/quality-issues/:id/resolve",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ mode: z.enum(["resolved", "ignored"]).default("resolved") }).parse(req.body ?? {});
      res.json(await ops.resolveIssue(Number(req.params.id), actor(res), input.mode));
    }));

  router.get("/audit-events", asyncRoute(async (req, res) => {
    res.json({ events: await ops.auditEvents({
      action: req.query.action ? String(req.query.action) : undefined,
      targetType: req.query.targetType ? String(req.query.targetType) : undefined,
      targetId: req.query.targetId ? Number(req.query.targetId) : undefined
    }) });
  }));

  router.get("/settings", requireRole("admin"), asyncRoute(async (_req, res) => {
    res.json({ settings: await ops.settings() });
  }));

  router.put("/settings/:key",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ value: z.unknown() }).parse(req.body ?? {});
      const key = String(req.params.key);
      // 自社情報だけは形を確かめる。書類に差し込む先が決まっているので、
      // 打ち間違えたキーが黙って入ると、どこにも出ないまま「入れたつもり」になる。
      let value = key === "company_profile"
        ? parseCompanyProfile(input.value) : input.value;
      // 納期アラートも形を確かめる。チャンネル名を ID の欄に入れたまま保存すると、
      // 毎朝どこにも届かないまま「設定したつもり」になる。
      if (key === DELIVERY_ALERT_KEY) {
        const parsed = parseDeliveryAlertSettings(input.value);
        if (parsed.errors.length) throw new DomainError("VALIDATION", parsed.errors.join(" ／ "));
        value = parsed.value;
      }
      // 売買基本契約の台帳（GAS のスプレッドシート）。URL を貼られても ID に直す。
      if (key === SALE_LEDGER_KEY) {
        const parsed = parseSaleLedgerSettings(input.value);
        if (parsed.errors.length) throw new DomainError("VALIDATION", parsed.errors.join(" ／ "));
        value = parsed.value;
      }
      // 発注台帳のアラートも形を確かめる（宛先のメール・Slack のチャンネル ID）。
      if (key === ORDER_ALERT_KEY) {
        const parsed = parseOrderAlertSettings(input.value);
        if (parsed.errors.length) throw new DomainError("VALIDATION", parsed.errors.join(" ／ "));
        value = parsed.value;
      }
      // メールの文面も形を確かめる。知らない {差込} はそのまま相手に届いてしまう。
      if (key === MAIL_TEMPLATES_KEY) {
        const parsed = parseMailTemplates(input.value);
        if (parsed.errors.length) throw new DomainError("VALIDATION", parsed.errors.join(" ／ "));
        value = parsed.value;
      }
      // 宛先の許可リストも形を確かめる（メールでない文字列が入ると、全部弾いて誰にも送れなくなる）。
      if (key === DISPATCH_ALLOWLIST_KEY) {
        const parsed = parseDispatchAllowlist(input.value);
        if (parsed.errors.length) throw new DomainError("VALIDATION", parsed.errors.join(" ／ "));
        value = parsed.value;
      }
      res.json(await ops.saveSetting(key, value, actor(res)));
    }));

  // ---- 稟議（R-）・取締役会決議（B-）（A-053）----
  // 読みは全員。登録・直す・繋ぐは admin/legal。消さない（取り下げは cancelled）。
  const ringiSchema = z.object({
    ringiNo: z.string().trim().max(20).optional(),
    title: z.string().trim().max(300).optional(),
    category: z.string().trim().max(50).nullable().optional(),
    ownerName: z.string().trim().max(100).nullable().optional(),
    ownerDepartment: z.string().trim().max(100).nullable().optional(),
    approvedOn: z.string().trim().max(10).nullable().optional(),
    backlogIssueKey: z.string().trim().max(40).nullable().optional(),
    status: z.string().trim().max(20).optional(),
    totalBudget: z.number().nullable().optional(),
    remarks: z.string().max(2000).nullable().optional()
  });
  const ringiTarget = z.enum(["document", "agreement", "condition", "matter", "work"]);
  router.get("/ringi", asyncRoute(async (req, res) => {
    res.json({ ringi: await ringi.list({
      q: req.query.q ? String(req.query.q) : undefined,
      status: req.query.status ? String(req.query.status) : undefined
    }) });
  }));
  router.get("/ringi/for/:type/:id", asyncRoute(async (req, res) => {
    const type = ringiTarget.parse(req.params.type) as RingiTarget;
    res.json({ ringi: await ringi.forTarget(type, Number(req.params.id)) });
  }));
  router.get("/ringi/:id", asyncRoute(async (req, res) => {
    res.json(await ringi.get(Number(req.params.id)));
  }));
  router.post("/ringi", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.status(201).json(await ringi.create(ringiSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.patch("/ringi/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await ringi.update(Number(req.params.id), ringiSchema.parse(req.body ?? {}), actor(res)));
    }));
  router.post("/ringi/:id/links", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        ref: z.string().trim().max(60).optional(),
        targetType: ringiTarget.optional(),
        targetId: z.number().int().positive().optional()
      }).parse(req.body ?? {});
      res.json(await ringi.link(Number(req.params.id), input, actor(res)));
    }));
  router.post("/ringi/:id/links/remove", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ targetType: ringiTarget, targetId: z.number().int().positive() }).parse(req.body ?? {});
      res.json(await ringi.unlink(Number(req.params.id), input.targetType, input.targetId, actor(res)));
    }));

  // ---- 関連当事者（A-054）----
  // 判定と台帳の読みは全員（V1 もガイドに埋め込んで誰でも判定できた）。
  // 台帳を直す・議案を起票する・議案一覧は admin/legal。
  const judgeSchema = z.object({
    a: z.string().max(40), b: z.string().max(40), txn: z.string().max(20),
    amount: z.number().nullable().optional(), competing: z.boolean().optional(),
    thresholds: z.object({ company: z.number().nullable().optional(), person: z.number().nullable().optional() }).optional()
  });
  router.get("/rpt/masters", asyncRoute(async (_req, res) => { res.json(await rpt.masters()); }));
  router.post("/rpt/judge", asyncRoute(async (req, res) => {
    res.json(await rpt.judge(judgeSchema.parse(req.body ?? {})));
  }));
  router.put("/rpt/entities/:partyId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ hasBoard: z.boolean() }).parse(req.body ?? {});
      res.json(await rpt.saveEntity(Number(req.params.partyId), input, actor(res)));
    }));
  router.post("/rpt/entities/:partyId/void", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => { res.json(await rpt.voidEntity(Number(req.params.partyId), actor(res))); }));
  router.put("/rpt/entities/:partyId/shareholdings", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ shareholders: z.array(z.object({
        holderKind: z.enum(["party", "officer"]), holderId: z.number().int().positive(), pct: z.number()
      })).max(50) }).parse(req.body ?? {});
      res.json(await rpt.setShareholdings(Number(req.params.partyId), input.shareholders, actor(res)));
    }));
  router.post("/rpt/officers", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        id: z.number().int().positive().optional(), name: z.string().trim().max(100),
        staffId: z.number().int().positive().nullable().optional(),
        roles: z.array(z.object({ partyId: z.number().int().positive(), title: z.string().max(20) })).max(50)
      }).parse(req.body ?? {});
      res.json(await rpt.saveOfficer(input, actor(res)));
    }));
  router.post("/rpt/officers/:id/void", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => { res.json(await rpt.voidOfficer(Number(req.params.id), actor(res))); }));
  router.put("/rpt/thresholds", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ company: z.number().nullable(), person: z.number().nullable() }).parse(req.body ?? {});
      res.json(await rpt.saveThresholds(input, actor(res)));
    }));
  router.get("/rpt/agenda", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json({ agenda: await rpt.agenda({
      from: req.query.from ? String(req.query.from) : undefined, to: req.query.to ? String(req.query.to) : undefined
    }) });
  }));
  router.get("/rpt/agenda/:ringiId/judgement", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    res.json({ judgement: await rpt.agendaJudgement(Number(req.params.ringiId)) });
  }));
  router.post("/rpt/agenda", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = judgeSchema.extend({
        meetingOn: z.string().max(10).nullable().optional(), note: z.string().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await rpt.fileAgenda(input, actor(res)));
    }));
  router.patch("/rpt/agenda/:ringiId", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        status: z.string().max(20), meetingOn: z.string().max(10).nullable().optional(),
        note: z.string().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await rpt.setAgendaStatus(Number(req.params.ringiId), input, actor(res)));
    }));

  // ---- 定型文 ----
  // 許諾範囲・特約・仕様の文面を全社で1つ持つ。読みは全員（requester も文書を
  // 起こすので要る）。足す・直す・外すは admin/legal。消す操作は無い（論理削除）。
  router.get("/snippets", asyncRoute(async (_req, res) => {
    res.json({ snippets: await snippets.list() });
  }));

  router.post("/snippets", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        category: z.string().optional(),
        title: z.string(),
        body: z.string().optional(),
        sortOrder: z.number().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await snippets.create(input, actor(res)));
    }));

  router.patch("/snippets/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        category: z.string().optional(),
        title: z.string(),
        body: z.string().optional(),
        sortOrder: z.number().optional()
      }).parse(req.body ?? {});
      res.json(await snippets.update(Number(req.params.id), input, actor(res)));
    }));

  router.post("/snippets/:id/deactivate", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      res.json(await snippets.deactivate(Number(req.params.id), actor(res)));
    }));

  // ---- 外部送信 ----
  // ---- 送る：内容確認のメール → 相手の確認 → CloudSign → 締結 ----
  /**
   * 送るメールの下書き（宛先・件名・本文）。文面は設定（mail_templates）から取る。
   * purpose = owner_check（担当者への確認）／party_check（取引先への内容確認）／
   *           contract_unify（契約書の統一のご案内）／delivery（取引先への送付。検収書・利用許諾計算書は専用の文面）
   */
  const mailPurposeSchema = z.string().regex(/^(owner_check|party_check|contract_unify|delivery|custom:[a-z0-9_-]{1,40})$/, "文面の指定が違います")
    .transform((v) => v as MailPurpose);
  // 送る画面の「文面」の選択肢（決まったもの＋設定で足したもの）。
  router.get("/mail-purposes", requireRole("admin", "legal"), asyncRoute(async (_req, res) => {
    const r = await database.query("SELECT value FROM settings WHERE key = $1", [MAIL_TEMPLATES_KEY]);
    res.json({ purposes: mailPurposeOptions(readMailTemplates((r.rows[0] as any)?.value)) });
  }));
  router.get("/documents/:id/mail-draft", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const purpose = mailPurposeSchema.parse(String(req.query.purpose ?? ""));
    const staffName = String(req.query.staffName ?? "").trim().slice(0, 100) || null;
    res.json(await new MailDraftService(database).draft(Number(req.params.id), purpose, [], { staffName }));
  }));
  // 何枚かの文書を 1 通で送る下書き（文面は設定の「メールの文面」から選ぶ）。相手先は揃っていること。
  router.post("/documents/mail-draft-many", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const input = z.object({
      documentIds: z.array(z.coerce.number().int().positive()).min(1).max(20),
      purpose: mailPurposeSchema,
      staffName: z.string().trim().max(100).nullable().optional()
    }).parse(req.body ?? {});
    res.json(await new MailDraftService(database).draftMany(input.documentIds, input.purpose, { staffName: input.staffName ?? null }));
  }));
  // 送り先の候補（CloudSign の署名者・確認者）。取引先の署名者と事業部の担当者を、
  // 案件の無い文書（デイリータスク）でも出す。連絡先は個人の情報なので admin・legal だけ。
  router.get("/documents/:id/recipients", requireRole("admin", "legal"), asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const r = await new MailDraftService(database).recipients(id);
    // 連名の文書（関係当事者）の署名者・主担当も署名者の候補に足す（宛名の取引先の次に）。
    const related = await documentParties.signerCandidates(id);
    const have = new Set(r.signers.map((x) => x.email.toLowerCase()));
    const extra = related.filter((x) => !have.has(x.email.toLowerCase()))
      .map((x) => ({ name: x.name ? `${x.name}（${x.partyName}）` : x.partyName, email: x.email, roles: x.roles, department: x.department }));
    res.json({ ...r, signers: [...r.signers, ...extra], relatedSigners: extra.length });
  }));

  // ---- 文書の関係当事者（型 3：1 文書・N の関係）----
  router.get("/documents/:id/parties", asyncRoute(async (req, res) => {
    res.json({ parties: await documentParties.list(Number(req.params.id)), roles: DOCUMENT_PARTY_ROLES });
  }));
  router.put("/documents/:id/parties", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ parties: z.array(z.object({
        partyId: z.coerce.number().int().positive(),
        role: z.enum(DOCUMENT_PARTY_ROLES as [string, ...string[]]),
        note: z.string().max(200).nullable().optional()
      })).max(50) }).parse(req.body ?? {});
      res.json({ parties: await documentParties.replace(Number(req.params.id),
        input.parties.map((p) => ({ partyId: p.partyId, role: p.role as (typeof DOCUMENT_PARTY_ROLES)[number], note: p.note ?? null })),
        actor(res)) });
    }));

  // ---- 契約の地位承継（3 社契約）----
  router.get("/agreements/:id/successions", asyncRoute(async (req, res) => {
    res.json({ successions: await successions.forAgreement(Number(req.params.id)) });
  }));
  router.post("/agreements/:id/successions", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        toPartyId: z.coerce.number().int().positive(),
        effectiveOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        documentId: z.coerce.number().int().positive().nullable().optional(),
        note: z.string().max(500).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await successions.create(Number(req.params.id), input, actor(res)));
    }));
  router.post("/successions/:id/apply", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => { res.json(await successions.apply(Number(req.params.id), actor(res))); }));
  router.post("/successions/:id/revert", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => { res.json(await successions.revert(Number(req.params.id), actor(res))); }));
  router.delete("/successions/:id", requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => { await successions.remove(Number(req.params.id), actor(res)); res.status(204).end(); }));

  router.get("/documents/:id/sends", asyncRoute(async (req, res) => {
    res.json(await sends.timeline(Number(req.params.id)));
  }));

  /** 決定済みの文書の PDF。送付と署名依頼で使う。 */
  const pdfOf = async (id: number) => {
    const document = await documents.find(id);
    if (!document) throw new DomainError("NOT_FOUND", `文書 ${id} が見つかりません`);
    if (document.status !== "issued") {
      throw new DomainError("CONFLICT", "決定済みの文書だけ送れます（下書きは先に決定してください）");
    }
    // 取り込んだ文書（外で作って登録したもの）はひな形が無いので描けない。
    // 登録のときに Drive へ置いたファイルをそのまま添える。
    if (document.imported) {
      const fileId = driveIdFromUrl(document.storageUrl ?? "");
      if (!fileId || !drive || typeof drive.downloadFile !== "function") {
        throw new DomainError("VALIDATION",
          "取り込んだ文書のファイルを Drive から読めません（Drive 保存が未設定か、保存先が無い）");
      }
      const file = await drive.downloadFile(fileId);
      const ext = file.mimeType === "application/pdf" ? "pdf"
        : String(document.manualInputs?.filename ?? "").split(".").pop() || "bin";
      return {
        document,
        attachment: { filename: `${document.documentNo ?? `document-${id}`}.${ext}`,
                      mimeType: file.mimeType, data: file.data }
      };
    }
    return {
      document,
      attachment: {
        filename: `${document.documentNo ?? `document-${id}`}.pdf`,
        mimeType: "application/pdf", data: await pdfs.ensure(id)
      }
    };
  };

  /**
   * 法務の CC（2026-12-01 の決定）。文書を相手先へ送るときは、設定の「法務のメールの宛先」（発注台帳のアラートの設定の
   * legalEmails）を CC に足す。宛先・CC に既にあれば足さない。社内確認として送るときは足さない。
   */
  const withLegalCc = async (to: string[], cc: string[]): Promise<string[]> => {
    const stored = await database.query("SELECT value FROM settings WHERE key = $1", [ORDER_ALERT_KEY]);
    return withLegalCcList(to, cc, parseOrderAlertSettings((stored.rows[0] as { value?: unknown } | undefined)?.value ?? {}).value.legalEmails);
  };

  /**
   * 内容確認のメール。任意（飛ばして CloudSign へ行ける）。
   * 宛先は「担当者だけ」か「取引先へ、担当者を cc に」。案件があれば
   * 案件のやり取りにも残り、スレッドに続く。
   */
  const sendSchema = z.object({
    to: z.array(z.string().trim().email()).min(1).max(20),
    cc: z.array(z.string().trim().email()).max(20).default([]),
    subject: z.string().trim().max(300).optional(),
    body: z.string().trim().min(1).max(20000),
    attachPdf: z.boolean().default(true),
    // 社内確認として送る（担当者に送って中身を見てもらう）。相手先へは送っていない扱いで、
    // 未送付の一覧・支払文書処理の「送る」は進めない。記録は文書ごとの gmail.review。
    internal: z.boolean().default(false)
  });
  router.post("/documents/:id/send",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      const input = sendSchema.parse(req.body ?? {});
      const { document, attachment } = await pdfOf(id);
      const subject = input.subject
        ?? `${document.documentNo ?? ""} ${document.templateLabel ?? "文書"} のご確認`.trim();
      if (input.internal) {
        const who = actor(res);
        const outcome = await sendForReview([id], {
          recipient: input.to.join(", "), cc: input.cc, subject, body: input.body,
          attachment: input.attachPdf ? attachment : null
        }, who);
        return res.json({ outcome, communication: null });
      }
      const cc = await withLegalCc(input.to, input.cc);
      if (document.matterId) {
        return res.json(await communications.sendEmail(document.matterId, {
          to: input.to, cc, subject, body: input.body,
          documentId: id, attachment: input.attachPdf ? attachment : null
        }, actor(res)));
      }
      // 案件の無い文書（移行文書など）。やり取りの記録先が無いので送るだけ。
      const outcome = await dispatch.dispatch({
        channel: "gmail", targetType: "document", targetId: id, actor: actor(res),
        request: { recipient: input.to.join(", "), cc, subject, body: input.body,
                   attachment: input.attachPdf ? attachment : null }
      });
      res.json({ outcome, communication: null });
    }));

  /**
   * 何枚かの文書を1通・1封筒で送る。
   *
   * 同じ取引先へ発注書を数枚、あるいは発注書と検収書を1式で、という送り方をする。
   * 1枚ずつ送ると相手の受信箱が同じ件名で埋まり、どれが何の組か読めなくなる。
   *
   * **相手先が違う文書を混ぜない。** 1通に混ざると、A社への便りに B社の
   * 発注書が付く。取り返しがつかないので、混ざっていたら送らずに弾く。
   */
  const manyDocuments = async (documentIds: number[], options: { allowMixed?: boolean } = {}) => {
    const ids = [...new Set(documentIds.map(Number))];
    const loaded = [];
    for (const id of ids) loaded.push(await pdfOf(id));
    const parties = [...new Set(loaded.map((x) => x.document.counterparty ?? "（相手先なし）"))];
    // 社内確認（担当者に送る）は相手先に届かないので、相手先が混ざっていてよい
    // （受取人宛ての条件書と代表宛ての文書を同じ担当者が見る、など）。
    if (parties.length > 1 && !options.allowMixed) {
      throw new DomainError("VALIDATION",
        `相手先の違う文書は1通にまとめられません（${parties.join("・")}）。` +
        "相手先ごとに分けて送ってください");
    }
    return loaded;
  };

  /**
   * 何枚かの文書を送ったことを、文書ごとに記録する。
   *
   * 送信そのものの記録（宛先・本文・外部ID）は dispatch 側に1本ある。ただし
   * それは束に対する1本なので、文書の「送信済み」はそこからは読めない。
   * 画面が読むのは文書ごとのこの記録のほう。束の全員に同じ内容で残す。
   */
  const markSent = async (
    ids: number[], channel: "gmail" | "cloudsign", externalId: string | null,
    detail: Record<string, unknown>, who: string, draft = false
  ) => {
    // CloudSign に下書きを作っただけなら .draft。相手に届いたときの .send とは別。
    const action = draft ? `${channel}.draft` : `${channel}.send`;
    await inTransaction(database, async (client) => {
      for (const id of ids) {
        await recordAudit(client, {
          actor: who, action, targetType: "document", targetId: id,
          idempotencyKey: `${action}:multi:${externalId ?? "none"}:${id}`,
          detail: { ...detail, externalId, documentIds: ids, partOfBundle: ids.length > 1,
                    ...(draft ? { draft: true } : {}) }
        });
      }
    });
  };

  /**
   * 取引先へ内容確認として送ったことを、文書ごとに記録する（gmail.party_check）。
   *
   * 契約書の統一のご案内のように、契約書案を送って返信をもらってから CloudSign で締結する
   * もの。相手先には届いているが「送付」ではないので gmail.send にはしない（未送付の一覧に残り、
   * 返信をもらったらそこから CloudSign で送る）。送る画面の「内容確認のメール」の段は済になる。
   */
  const markPartyChecked = async (
    ids: number[], externalId: string | null, detail: Record<string, unknown>, who: string
  ) => {
    await inTransaction(database, async (client) => {
      for (const id of ids) {
        await recordAudit(client, {
          actor: who, action: "gmail.party_check", targetType: "document", targetId: id,
          idempotencyKey: `gmail.party_check:${externalId ?? "none"}:${id}`,
          detail: { ...detail, recipient: (detail.to as string[] | undefined)?.join(", ") ?? null,
                    externalId, documentIds: ids }
        });
      }
    });
  };

  /**
   * 社内確認として送る（担当者に送って中身を見てもらう）。
   *
   * 送信そのものは別の対象（document_review）で記録する。文書の「送信済み」は
   * target_type = 'document' の gmail.send / cloudsign.send から読むので、これでは進まない
   * （未送付の一覧に残り、支払文書処理の「送る」も済にならない）。文書ごとには gmail.review を
   * 残し、送る画面に「社内確認で送付済み」と出す。相手先へ送るのはあとで普通に送る。
   */
  const sendForReview = async (
    ids: number[],
    request: { recipient: string; cc: string[]; bcc?: string[]; subject: string; body: string;
               attachment?: { filename: string; mimeType: string; data: Buffer } | null;
               attachments?: Array<{ filename: string; mimeType: string; data: Buffer }> },
    who: string
  ) => {
    const outcome = await dispatch.dispatch({
      channel: "gmail", targetType: "document_review", targetId: ids[0], actor: who, request
    });
    if (outcome.sent) {
      await inTransaction(database, async (client) => {
        for (const id of ids) {
          await recordAudit(client, {
            actor: who, action: "gmail.review", targetType: "document", targetId: id,
            idempotencyKey: `gmail.review:${outcome.externalId ?? "none"}:${id}`,
            detail: { recipient: request.recipient, cc: request.cc, bcc: request.bcc ?? [], subject: request.subject,
                      externalId: outcome.externalId ?? null, documentIds: ids, internal: true }
          });
        }
      });
    }
    return outcome;
  };

  const sendManySchema = z.object({
    documentIds: z.array(z.coerce.number().int().positive()).min(1).max(20),
    to: z.array(z.string().trim().email()).min(1).max(20),
    cc: z.array(z.string().trim().email()).max(20).default([]),
    bcc: z.array(z.string().trim().email()).max(20).default([]),
    subject: z.string().trim().max(300).optional(),
    body: z.string().trim().min(1).max(20000),
    attachPdf: z.boolean().default(true),
    // 社内確認として送る（相手先へは送っていない扱い）。sendForReview を見よ。
    internal: z.boolean().default(false),
    // 契約書の統一のご案内など、相手先へ内容確認として送るもの。送付済み（gmail.send）にせず
    // gmail.party_check を残す（未送付の一覧に「内容確認中」で残り、返信をもらったら CloudSign へ）。
    recordAs: z.enum(["sent", "party_check"]).default("sent")
  });
  router.post("/documents/send-many",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = sendManySchema.parse(req.body ?? {});
      const who = actor(res);
      const loaded = await manyDocuments(input.documentIds, { allowMixed: input.internal });
      const ids = loaded.map((x) => x.document.id);
      const numbers = loaded.map((x) => x.document.documentNo ?? `#${x.document.id}`);
      const subject = input.subject ?? `${numbers.join("・")} のご確認`;
      const attachments = input.attachPdf ? loaded.map((x) => x.attachment) : [];
      const matterId = loaded.find((x) => x.document.matterId)?.document.matterId ?? null;
      if (input.internal) {
        const outcome = await sendForReview(ids, {
          recipient: input.to.join(", "), cc: input.cc, bcc: input.bcc, subject, body: input.body, attachments
        }, who);
        return res.json({ outcome, documentIds: ids, documentNos: numbers, internal: true });
      }

      // 法務を CC に（社内確認のときは上で返している）。
      input.cc = await withLegalCc(input.to, input.cc);
      const outcome = await dispatch.dispatch({
        // 束そのものへの記録。文書ごとの「送信済み」は markSent が残す。
        // ここを "document" にすると先頭の1枚だけ記録が二重になる。
        channel: "gmail", targetType: "documents", targetId: ids[0], actor: who,
        request: { recipient: input.to.join(", "), cc: input.cc, bcc: input.bcc,
                   subject, body: input.body, attachments,
                   threadRef: matterId ? await communications.emailThreadOf(matterId) : null }
      });
      if (outcome.sent && input.recordAs === "party_check") {
        await markPartyChecked(ids, outcome.externalId ?? null,
                               { subject, to: input.to, cc: input.cc, bcc: input.bcc, purpose: "party_check" }, who);
      } else if (outcome.sent) {
        await markSent(ids, "gmail", outcome.externalId ?? null,
                       { subject, to: input.to, cc: input.cc, bcc: input.bcc }, who);
      }
      if (outcome.sent) {
        if (matterId) {
          await inTransaction(database, async (client) => {
            await recordCommunication(client, {
              matterId, channel: "email", direction: "out", actor: who,
              counterpart: [...input.to, ...input.cc.map((c) => `cc:${c}`),
                            ...input.bcc.map((b) => `bcc:${b}`)].join(", "),
              subject, body: input.body,
              externalRef: outcome.externalId ?? null, documentId: ids[0],
              evidence: { to: input.to, cc: input.cc, bcc: input.bcc, documentIds: ids,
                          documentNos: numbers, attachments: attachments.map((a) => a.filename) }
            });
          });
        }
      }
      res.json({ outcome, documentIds: ids, documentNos: numbers });
    }));

  /**
   * CloudSign に出す前に、メールが届くドメインかを見る。届かない宛先は CloudSign が
   * 「invalid value for email」で断り、宛先の無い下書きが残る。作る前に止めて、どれかを言う。
   */
  const assertDeliverable = async (emails: string[]) => {
    const bad = await undeliverableEmails(emails);
    if (bad.length) {
      throw new DomainError("VALIDATION",
        `${bad.join("、")} はメールが届かないドメインです（メールの受け口が登録されていません）。` +
        "アドレスの綴り（.co.jp と .jp など）を確かめ、取引先の連絡先を直してから作り直してください");
    }
  };

  /**
   * 何枚かの文書を1つの CloudSign の封筒で署名依頼する。
   *
   * 署名者は順番に署名を求める（order）。確認者・CC は署名しないが書類を見られる
   * （CloudSign の reportees）。
   */
  const signManySchema = z.object({
    documentIds: z.array(z.coerce.number().int().positive()).min(1).max(20),
    signers: z.array(z.object({
      email: z.string().trim().email(),
      name: z.string().trim().max(120).optional(),
      organization: z.string().trim().max(200).optional()
    })).min(1).max(10),
    reportees: z.array(z.object({
      email: z.string().trim().email(),
      name: z.string().trim().max(120).optional()
    })).max(10).default([]),
    subject: z.string().trim().max(300).optional(),
    body: z.string().trim().max(2000).optional()
  });
  router.post("/documents/sign-many",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = signManySchema.parse(req.body ?? {});
      await assertDeliverable([...input.signers, ...input.reportees].map((x) => x.email));
      const who = actor(res);
      const loaded = await manyDocuments(input.documentIds);
      const ids = loaded.map((x) => x.document.id);
      const numbers = loaded.map((x) => x.document.documentNo ?? `#${x.document.id}`);
      const subject = input.subject ?? `${numbers.join("・")} 署名のお願い`;
      const matterId = loaded.find((x) => x.document.matterId)?.document.matterId ?? null;

      const outcome = await dispatch.dispatch({
        // 束そのものへの記録。文書ごとの「送信済み」は markSent が残す。
        channel: "cloudsign", targetType: "documents", targetId: ids[0], actor: who,
        request: {
          // 許可リストと記録のための代表。実際の宛先は participants と reportees。
          recipient: input.signers.map((x) => x.email).join(", "),
          subject, body: input.body ?? "署名をお願いします。",
          attachments: loaded.map((x) => x.attachment),
          participants: input.signers.map((x, i) => ({ ...x, order: i + 1 })),
          reportees: input.reportees
        }
      });
      if (outcome.sent) {
        const draft = Boolean(outcome.draft);
        await markSent(ids, "cloudsign", outcome.externalId ?? null,
                       { subject, signers: input.signers.map((x) => x.email),
                         reportees: input.reportees.map((x) => x.email) }, who, draft);
        if (matterId) {
          await inTransaction(database, async (client) => {
            await recordCommunication(client, {
              matterId, channel: "cloudsign", direction: "out", actor: who,
              counterpart: input.signers.map((x) => x.email).join(", "),
              subject, body: draft
                ? `${numbers.join("・")} の署名依頼を CloudSign に下書きとして作った（送信は CloudSign の画面から）`
                : `${numbers.join("・")} の署名依頼を CloudSign で送った`,
              externalRef: outcome.externalId ?? null, documentId: ids[0],
              evidence: { cloudSignDocumentId: outcome.externalId ?? null,
                          signers: input.signers, reportees: input.reportees,
                          documentIds: ids, documentNos: numbers }
            });
          });
        }
      }
      res.json({ outcome, documentIds: ids, documentNos: numbers });
    }));

  // 相手の確認をもらった。返信・Slack・電話のどれでも、人が記録する。
  router.post("/documents/:id/confirm",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        via: z.string().trim().min(1).max(40),
        note: z.string().trim().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await sends.confirm(Number(req.params.id), input, actor(res)));
    }));

  // 工程を飛ばす（担当者確認・相手方確認・締結）。理由は任意。
  router.post("/documents/:id/skip",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        step: z.enum(["owner_check", "party_check", "executed"]),
        reason: z.string().trim().max(500).nullable().optional()
      }).parse(req.body ?? {});
      res.json(await sends.skip(Number(req.params.id), input, actor(res)));
    }));

  /**
   * システム外で扱った CloudSign の状態を手で記録する（予備系で連携が無いとき）。
   * sent＝署名依頼を送った、executed＝締結した、terminated＝辞退・取下げ、
   * unsent＝未送信に戻す（CloudSign の記録が古い・間違っているとき）。
   */
  const cloudSignManualSchema = z.object({
    status: z.enum(["sent", "executed", "terminated", "unsent", "drafted"]),
    at: z.string().date().nullable().optional(),
    externalId: z.string().trim().max(120).nullable().optional(),
    signer: z.string().trim().max(200).nullable().optional(),
    note: z.string().trim().max(2000).nullable().optional()
  });
  router.post("/documents/:id/cloudsign-status",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = cloudSignManualSchema.parse(req.body ?? {});
      res.json(await sends.recordCloudSign(Number(req.params.id), input, actor(res)));
    }));

  /**
   * 取引先を選んで、決定済みの文書の最新版を落とす。
   *
   * 束の画面から使う。訂正版に退いた旧版（superseded）と無効（void）と下書きは
   * 入れない。取引先ごとにフォルダを分け、中は文書番号.pdf。
   *
   *   GET …/export-documents?parties=  … 何を落とすかの一覧（画面はこれを見て
   *                                       1 枚ずつ PDF を取り、手元で ZIP に組む。
   *                                       「何枚目を作っているか」を出せる）
   *   GET …/documents.zip?parties=      … サーバで ZIP まで作って返す（一度に）
   */
  const exportList = async (matterId: number, rawParties: unknown) => {
    const parties = String(rawParties ?? "").split(",")
      .map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (!parties.length) throw new DomainError("VALIDATION", "取引先を選んでください");
    const head = await database.query("SELECT matter_no FROM matters WHERE id = $1", [matterId]);
    if (!head.rows[0]) throw new DomainError("NOT_FOUND", `案件 ${matterId} が見つかりません`);
    const matterNo = str((head.rows[0] as { matter_no: string | null }).matter_no) ?? `matter-${matterId}`;
    const rows = await database.query(
      `SELECT d.id, d.document_no, v.counterparty, v.counterparty_id
         FROM documents d
         JOIN v_document_display v ON v.document_id = d.id
        WHERE d.matter_id = $1 AND d.status = 'issued' AND v.counterparty_id = ANY($2::bigint[])
        ORDER BY v.counterparty, d.issued_at, d.id`, [matterId, parties]);
    if (!rows.rows.length) {
      throw new DomainError("NOT_FOUND", "選んだ取引先に決定済みの文書がありません");
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return {
      parties, matterNo,
      zipName: `${matterNo}_文書_${stamp}.zip`,
      documents: (rows.rows as Array<Record<string, unknown>>).map((r) => ({
        id: Number(r.id),
        documentNo: str(r.document_no) ?? `document-${Number(r.id)}`,
        folder: safeFileName(str(r.counterparty) ?? "相手先なし")
      }))
    };
  };

  router.get("/matters/:id/export-documents", asyncRoute(async (req, res) => {
    const matterId = Number(req.params.id);
    const list = await exportList(matterId, req.query.parties);
    await inTransaction(database, async (client) => {
      await recordAudit(client, {
        actor: actor(res), action: "document.export_zip", targetType: "matter", targetId: matterId,
        detail: { parties: list.parties, documents: list.documents.length, via: "client" }
      });
    });
    res.json(list);
  }));

  router.get("/matters/:id/documents.zip", asyncRoute(async (req, res) => {
    const matterId = Number(req.params.id);
    const list = await exportList(matterId, req.query.parties);
    const entries: ZipEntry[] = [];
    const failed: string[] = [];
    for (const doc of list.documents) {
      try {
        const { attachment } = await pdfOf(doc.id);
        entries.push({ name: `${doc.folder}/${safeFileName(attachment.filename, `${doc.documentNo}.pdf`)}`,
                       data: attachment.data });
      } catch (error) {
        failed.push(`${doc.documentNo}（${doc.folder}）：${(error as Error).message}`);
      }
    }
    if (failed.length) {
      entries.push({ name: "読めなかった文書.txt", data: Buffer.from(`${failed.join("\n")}\n`, "utf8") });
    }
    await inTransaction(database, async (client) => {
      await recordAudit(client, {
        actor: actor(res), action: "document.export_zip", targetType: "matter", targetId: matterId,
        detail: { parties: list.parties, documents: entries.length - (failed.length ? 1 : 0), failed: failed.length }
      });
    });
    res.type("application/zip")
       .setHeader("content-disposition",
         `attachment; filename="${list.matterNo}_documents.zip"; filename*=UTF-8''${encodeURIComponent(list.zipName)}`);
    res.send(Buffer.from(buildZip(entries)));
  }));

  /**
   * 署名依頼。書類の実体が要るので PDF は必ず付ける。
   * 署名者は複数（並べた順に署名を求める）。確認者・CC は署名しないが書類を見られる
   * （CloudSign の reportees）。recipient だけの古い呼び方も受ける。
   */
  const signPerson = z.object({
    email: z.string().trim().email(),
    name: z.string().trim().max(120).nullable().optional(),
    organization: z.string().trim().max(200).nullable().optional()
  });
  router.post("/documents/:id/sign",
    requireRole("admin"), requireWritable,
    asyncRoute(async (req, res) => {
      const id = Number(req.params.id);
      const input = z.object({
        recipient: z.string().trim().email().optional(),
        signers: z.array(signPerson).max(10).optional(),
        reportees: z.array(signPerson).max(10).optional(),
        subject: z.string().trim().max(300).optional()
      }).parse(req.body ?? {});
      const signers = (input.signers?.length ? input.signers
        : input.recipient ? [{ email: input.recipient, name: null, organization: null }] : []);
      if (!signers.length) throw new DomainError("VALIDATION", "署名者を 1 人以上入れてください");
      const reportees = (input.reportees ?? [])
        .filter((r) => !signers.some((x) => x.email.toLowerCase() === r.email.toLowerCase()));
      await assertDeliverable([...signers, ...reportees].map((x) => x.email));
      const { document, attachment } = await pdfOf(id);
      const subject = input.subject ?? document.title ?? document.documentNo ?? "署名のお願い";
      const who = actor(res);
      const outcome = await dispatch.dispatch({
        channel: "cloudsign", targetType: "document", targetId: id, actor: who,
        request: {
          recipient: signers[0].email, subject, body: "署名をお願いします。", attachment,
          participants: signers.map((x, i) => ({ email: x.email, name: x.name ?? null,
                                                 organization: x.organization ?? null, order: i + 1 })),
          reportees: reportees.map((x) => ({ email: x.email, name: x.name ?? null }))
        }
      });
      const counterpart = [...signers.map((x) => x.email), ...reportees.map((x) => `cc:${x.email}`)].join(", ");
      if (outcome.sent && document.matterId) {
        await inTransaction(database, async (client) => {
          await recordCommunication(client, {
            matterId: document.matterId!, channel: "cloudsign", direction: "out", actor: who,
            counterpart, subject,
            body: outcome.draft
              ? `${document.documentNo ?? ""} の署名依頼を CloudSign に下書きとして作った（送信は CloudSign の画面から）`
              : `${document.documentNo ?? ""} の署名依頼を CloudSign で送った`,
            externalRef: outcome.externalId ?? null, documentId: id,
            evidence: { cloudSignDocumentId: outcome.externalId ?? null,
                        signers: signers.map((x) => x.email), reportees: reportees.map((x) => x.email) }
          });
        });
      }
      res.json({ outcome });
    }));

  // ---- 案件のやり取り（Slack・メール・Drive・メモ）----
  // 送信は dispatch（ゲート・冪等・監査）を通し、送れたものだけを時系列に残す。
  router.get("/matters/:id/communications", asyncRoute(async (req, res) => {
    res.json({ communications: await communications.list(Number(req.params.id)) });
  }));

  /**
   * 送り先をすべてから探す。
   *
   * 案件の候補（担当者と相手先の連絡先）だけでは、経理や他部署の人を
   * 写しに入れられない。名前・メール・取引先名で引いて、選んで足せるようにする。
   *
   * 連絡先は個人の情報なので、文書を送れる人（admin・legal）だけに出す。
   */
  router.get("/recipients/search",
    requireRole("admin", "legal"),
    asyncRoute(async (req, res) => {
      const q = String(req.query.q ?? "").trim();
      // 名前の空白（半角・全角）は見ない。「河上　拓」で「河上 拓」に当たらなかった。
      const like = `%${q.replace(/[\s\u3000]+/g, "")}%`;
      const bare = (col: string) => `regexp_replace(COALESCE(${col}, ''), '[[:space:]　]+', '', 'g')`;
      const rows = await database.query(
        `SELECT * FROM (
           SELECT 'contact' AS kind, c.name, c.email,
                  p.name AS belongs_to, array_to_string(c.roles, ',') AS role, c.department
             FROM party_contacts c JOIN parties p ON p.id = c.party_id
            WHERE COALESCE(btrim(c.email), '') <> ''
              AND ($1 = '' OR ${bare("c.name")} ILIKE $2 OR c.email ILIKE $2 OR ${bare("p.name")} ILIKE $2)
           UNION ALL
           -- 取引先そのもののメール（連絡先を登録していない取引先。個人に多い）。
           -- 同じアドレスが連絡先にあれば連絡先のほうを出す。
           SELECT 'contact', p.name, btrim(p.email), p.name, 'party', NULL
             FROM parties p
            WHERE COALESCE(btrim(p.email), '') <> '' AND p.status <> 'merged'
              AND NOT EXISTS (SELECT 1 FROM party_contacts c2
                               WHERE c2.party_id = p.id AND lower(btrim(c2.email)) = lower(btrim(p.email)))
              AND ($1 = '' OR ${bare("p.name")} ILIKE $2 OR p.email ILIKE $2)
           UNION ALL
           SELECT 'staff', s.name, s.email, '自社', NULL, s.department
             FROM staff s
            WHERE COALESCE(btrim(s.email), '') <> '' AND s.status = 'active'
              AND ($1 = '' OR ${bare("s.name")} ILIKE $2 OR s.email ILIKE $2)
         ) x
         ORDER BY (x.kind = 'staff') DESC, x.belongs_to, x.name
         LIMIT 50`, [q, like]);
      res.json({
        recipients: (rows.rows as any[]).map((r) => ({
          kind: String(r.kind), name: str(r.name), email: String(r.email).trim(),
          belongsTo: str(r.belongs_to), role: str(r.role), department: str(r.department)
        }))
      });
    }));

  // 送る相手の候補。担当者（自社）と取引先の連絡先、Slack の宛先。
  router.get("/matters/:id/recipients", asyncRoute(async (req, res) => {
    res.json(await communications.recipients(Number(req.params.id)));
  }));

  router.post("/matters/:id/communications/note",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({ body: z.string().trim().min(1).max(8000) }).parse(req.body ?? {});
      res.status(201).json(await communications.note(Number(req.params.id), input, actor(res)));
    }));

  // 案件の Slack の宛先（人の U… かチャンネルの C…）。空で外す。
  router.put("/matters/:id/slack-recipient",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const { slackId } = z.object({ slackId: z.string().trim().max(30).nullable() }).parse(req.body ?? {});
      res.json(await communications.setSlackRecipient(Number(req.params.id), slackId || null, actor(res)));
    }));

  router.post("/matters/:id/communications/slack",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        channelId: z.string().trim().max(60).nullable().optional(),
        threadRef: z.string().trim().max(60).nullable().optional(),
        body: z.string().trim().min(1).max(4000)
      }).parse(req.body ?? {});
      res.json(await communications.sendSlack(Number(req.params.id), input, actor(res)));
    }));

  // メール。to 担当者だけ／to 取引先 cc 担当者 のどちらかは宛先で決める。
  // 文書を添えるときは決定済みの PDF を付ける。
  router.post("/matters/:id/communications/email",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        to: z.array(z.string().trim().email()).min(1).max(20),
        cc: z.array(z.string().trim().email()).max(20).default([]),
        subject: z.string().trim().min(1).max(300),
        body: z.string().trim().min(1).max(20000),
        documentId: z.coerce.number().int().positive().nullable().optional(),
        attachPdf: z.boolean().default(false)
      }).parse(req.body ?? {});
      let attachment: { filename: string; mimeType: string; data: Buffer } | null = null;
      if (input.documentId && input.attachPdf) {
        const document = await documents.find(input.documentId);
        if (!document) throw new DomainError("NOT_FOUND", `文書 ${input.documentId} が見つかりません`);
        if (document.status !== "issued") {
          throw new DomainError("CONFLICT", "決定済みの文書だけを添えられます（下書きは送れません）");
        }
        attachment = {
          filename: `${document.documentNo ?? `document-${input.documentId}`}.pdf`,
          mimeType: "application/pdf", data: await pdfs.ensure(input.documentId)
        };
      }
      res.json(await communications.sendEmail(Number(req.params.id), {
        // 文書を添えて送るときは法務を CC に（文書の送付と同じ）。
        to: input.to, cc: input.documentId ? await withLegalCc(input.to, input.cc) : input.cc,
        subject: input.subject, body: input.body,
        documentId: input.documentId ?? null, attachment
      }, actor(res)));
    }));

  router.post("/matters/:id/communications/drive",
    requireRole("admin", "legal"), requireWritable,
    asyncRoute(async (req, res) => {
      const input = z.object({
        url: z.string().trim().url().max(500),
        title: z.string().trim().max(200).nullable().optional(),
        direction: z.enum(["in", "out"]),
        note: z.string().trim().max(2000).nullable().optional()
      }).parse(req.body ?? {});
      res.status(201).json(await communications.linkDrive(Number(req.params.id), input, actor(res)));
    }));

  return router;
}

/**
 * Slack のスラッシュコマンドと対話。
 *
 * Slack は JSON ではなくフォーム形式で送ってくる（interactions は
 * payload= に JSON が入る）。署名検証には生の本文が要るので、
 * webhook と同じく express.raw の下に置く。
 *
 * Slack は3秒以内の応答を求める。モーダルを開くのは trigger_id を使った
 * views.open で、Slack の Web API を叩く必要がある。ここでは応答本文だけを
 * 組み立て、送信はアダプタに任せる。
 */
function parseForm(raw: Buffer): Record<string, string> {
  const params = new URLSearchParams(raw.toString("utf8"));
  const out: Record<string, string> = {};
  for (const [k, v] of params) out[k] = v;
  return out;
}

/** Drive は未設定でも起動する。保存を呼んだときだけ 503 で理由を返す。 */
export function buildDrive(): DriveStorage | null {
  return process.env.DRIVE_STORAGE === "memory" ? new MemoryDriveStorage()
    : process.env.DRIVE_STORAGE === "local" ? new LocalFileStorage(process.env.LOCAL_FILES_DIR || "./data/files")
    : config.driveFolderId
      ? new GoogleDriveStorage(config.driveFolderId, {
          keyFilePath: config.driveKeyFilePath || undefined,
          environmentTag: config.driveEnvironmentTag,
          // 予備系の PC は、人のログインで本番の SA になりすまして同じフォルダへ保存する。
          impersonate: (process.env.DRIVE_IMPERSONATE_SA ?? "").trim() || undefined,
          ...impersonateSourceOption()
        })
      : null;
}

/** 依頼者の資料アップロード（署名付きリンク）。画面の経路・Slack・アップロードのページで同じものを使う。 */
export function buildUploads(database: Transactable, drive: DriveStorage | null = buildDrive()) {
  return new RequesterUploadService(database, drive, {
    secret: config.uploadSigningSecret, publicBaseUrl: config.publicBaseUrl
  });
}

/**
 * 発注台帳のアラートを組む。画面の経路と /internal で同じものを使う。
 * アプリの通知で知らせる。メールは下書きを通知に付けるだけで、送るのは法務（通知の「送信」）。
 * Slack は入り口だけ（設定の slack.enabled を true にするまで送らない）。
 */
function orderAlerts(database: Transactable, dispatch: ReturnType<typeof buildDispatch>) {
  const orders = new OrdersService(database, pdfServicesFor(database).issues);
  const notifications = new NotificationService(database);
  return new OrderAlertJob({
    database,
    baseUrl: config.publicBaseUrl,
    // 担当者宛てのメールには、事業部の入力ページのリンクを毎回新しく付ける（期限切れの前に届き直す）。
    contactLink: (orderId) => bizLink({ secret: config.uploadSigningSecret, publicBaseUrl: config.publicBaseUrl }, orderId).url,
    deem: (today) => orders.deemReceipts(null, "system:order-alert", today),
    delivery: {
      // メールは送らない。法務宛ての通知に下書きを付け、法務が通知から送る（/notifications/:id/send-mail）。
      app: ({ audience, email, kind, title, body, orderId, key, mail }) => notifications.create({
        audience, recipientEmail: email, kind, title, body, link: { view: "orders", id: orderId }, idempotencyKey: key, mail
      }),
      slack: async ({ orderId, recipient, body }) => (await dispatch.dispatch({
        channel: "slack", targetType: "order", targetId: orderId, actor: "system:order-alert",
        request: { recipient, body }
      })).sent
    }
  });
}

/** 売買基本契約の台帳の取り込みを組む。認証は Drive と同じ（鍵ファイル → 実行用のサービスアカウント）。 */
function saleLedger(database: Transactable) {
  return new SaleLedgerSync(database, new GoogleSheetsReader(config.driveKeyFilePath, {
    impersonate: (process.env.DRIVE_IMPERSONATE_SA ?? "").trim() || undefined, ...impersonateSourceOption()
  }));
}

/** 納期アラートを組む。画面の経路と /internal で同じものを使う。 */
function deliveryAlerts(database: Transactable, dispatch: ReturnType<typeof buildDispatch>) {
  return new DeliveryAlertJob({
    database,
    send: async (conditionId, recipient, body) => (await dispatch.dispatch({
      channel: "slack", targetType: "condition", targetId: conditionId, actor: "system:delivery-alert",
      request: { recipient, body }
    })).sent
  });
}

/** 工程の通知ジョブを組む。画面の経路と /internal で同じものを使う。 */
function flowNoticeJob(
  database: Transactable, dispatch: ReturnType<typeof buildDispatch>,
  communications: MatterCommunicationService, links: MatterLinkService,
  intakeRequests: IntakeRequestService
) {
  // 案件の工程と、案件にせず処理している依頼（A-058）の工程を同じ定期実行で知らせる。
  const requests = new RequestProgressNoticeJob({
    database, send: (requestId, slackId, body) => intakeRequests.notifyProgress(requestId, slackId, body)
  });
  const matters = new FlowNoticeJob({
    database,
    flowOf: (matterId) => links.flow(matterId),
    sendToMatter: async (matterId, body) =>
      (await communications.sendSlack(matterId, { body }, "system:flow-notice")).outcome.sent,
    sendDm: async (matterId, slackId, body) => (await dispatch.dispatch({
      channel: "slack", targetType: "matter", targetId: matterId, actor: "system:flow-notice",
      request: { recipient: slackId, body }
    })).sent
  });
  return {
    run: async () => {
      const report = await matters.run();
      return { ...report, requests: await requests.run() };
    }
  };
}

/** Webhook 受信。ユーザー認証は通さず、共有シークレットと署名で守る。 */
/**
 * 社内の担当者（経理提出用。紙には出さない）を書類に付ける・外す。
 * V3 の経理提出の画面と、searchAPI の「支払Excel発行」の両方から呼ぶ。
 */
async function assignAccountOwner(database: Transactable, documentId: number, staffId: number | null, by: string) {
  const updated = await database.query(
    `UPDATE documents
        SET manual_inputs = CASE WHEN $2::bigint IS NULL THEN manual_inputs - '_accountOwnerStaffId'
                                 ELSE jsonb_set(manual_inputs, '{_accountOwnerStaffId}', to_jsonb($2::bigint)) END
      WHERE id = $1 RETURNING id`, [documentId, staffId]);
  if (!updated.rows.length) throw new DomainError("NOT_FOUND", `文書 ${documentId} が見つかりません`);
  await recordAudit(database, {
    action: "document.account_owner", targetType: "document", targetId: documentId,
    actor: by, detail: { staffId }
  });
}

/**
 * 文書の決定と PDF の作り置き。画面の経路と内部の経路（searchAPI の経理提出）で
 * 同じものを使う（PDF を描くブラウザを2つ立てない）。
 */
const pdfServices = new WeakMap<object, { issues: DocumentIssueService; pdf: PdfRenderer; pdfs: PdfStore }>();
function pdfServicesFor(database: Transactable) {
  let found = pdfServices.get(database);
  if (!found) {
    const issues = new DocumentIssueService(database);
    const pdf: PdfRenderer = process.env.PDF_RENDERER === "memory"
      ? new MemoryPdfRenderer() : new ChromiumPdfRenderer();
    // 決定した文書の PDF の作り置き。決定の直後に描いて置き、送る・開くときはそれを返す。
    const pdfs = new PdfStore(database, pdf, (id) => issues.renderIssued(id),
      process.env.PDF_RENDERER === "memory" ? "memory" : "chromium");
    issues.afterIssue = async (id) => { await pdfs.warm(id); };
    found = { issues, pdf, pdfs };
    pdfServices.set(database, found);
  }
  return found;
}

export function createWebhookRouter(database: Transactable) {
  const router = Router();
  // 受信の記録と送信は同じ設定で動かす（画面側と食い違わせない）。
  const dispatch = buildDispatch(database);
  // Slack の依頼は受付箱に入れ、Backlog に起案する（docs/v3-request-inbox.md）。
  // 依頼者への確認に、資料アップロードのリンクを添える（A-055）。
  const uploadsForSlack = buildUploads(database);
  const intakeRequests = new IntakeRequestService(database, dispatch, {
    backlogIssueTypeId: config.backlogIssueTypeId,
    uploadLink: (requestId) => uploadsForSlack.link("r", requestId).url
  });
  const jobs: Record<string, (body: any) => Promise<unknown>> = {
    "delivery-alert": () => deliveryAlerts(database, dispatch).run(),
    // 発注台帳のみなし受領（校了予定日に提出があり、校了の通知が無い品目を受領にして支払期日を立てる）。
    "order-deemed-receipt": () => new OrdersService(database, pdfServicesFor(database).issues).deemReceipts(null, "job:order-deemed-receipt"),
    // 発注台帳のアラート（みなし受領を確かめてから知らせる）。平日朝に流す。
    "order-alert": () => orderAlerts(database, dispatch).run(),
    // 売買基本契約の台帳（GAS のスプレッドシート）を契約の台帳に取り込む。毎朝。
    "sale-ledger-sync": () => saleLedger(database).run(),
    "flow-notice": () => flowNoticeJob(database, dispatch,
      new MatterCommunicationService(database, dispatch), new MatterLinkService(database), intakeRequests).run(),
    "backlog-pull": (body) => new BacklogPullJob(database, buildBacklogReader(), () => ({
      mode: config.integrationModes.backlog, readOnly: config.readOnly
    })).run({ since: typeof body?.since === "string" && body.since ? body.since : null }),
    daily: (body) => new DailyJob(database, dispatch).run({
      notifyChannel: body?.notifyChannel, notifyTo: body?.notifyTo
    }),
    "mail-intake": (body) => new MailIntakeJob(database, buildMailSource()).run({
      limit: Number(body?.limit) || undefined
    })
  };

  /** Slack の署名検証。未設定なら常に拒否（fail-closed）。 */
  const verifySlack = (req: any, raw: Buffer) => verifySlackSignature({
    signingSecret: config.slackSigningSecret,
    timestampHeader: req.header("x-slack-request-timestamp"),
    signatureHeader: req.header("x-slack-signature"),
    rawBody: raw
  });

  // /法務依頼 と /法務検索。V1（GAS・release/api）の Slack の受け口の置き換え。
  const legalSearch = new LegalSearchService(database);
  const slackCommands = new SlackCommandHandler({
    search: (keyword) => legalSearch.search(keyword),
    views: buildSlackViews(),
    searchChannels: config.slackSearchChannels,
    backlogHost: config.backlogHost || undefined,
    backlogProjectKey: config.backlogProjectKey || undefined,
    audit: (entry) => inTransaction(database, (client) => recordAudit(client, {
      actor: `slack:${entry.userId || "unknown"}`, action: "slack.search", targetType: "search",
      detail: { keyword: entry.keyword, hits: entry.hits }
    }))
  });

  // スラッシュコマンド。モーダルは views.open で開く（応答本文では開けない）。
  router.post("/slack/commands", asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifySlack(req, raw)) return res.status(401).json({ error: "signature verification failed" });
    res.json(await slackCommands.command(parseForm(raw)));
  }));

  // モーダルの送信。受付箱に入れて Backlog に起案する（案件は受付箱で受け付けたときに立つ）。
  router.post("/slack/interactions", asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifySlack(req, raw)) return res.status(401).json({ error: "signature verification failed" });

    const form = parseForm(raw);
    let payload: any = {};
    try { payload = JSON.parse(String(form.payload ?? "{}")); }
    catch { return res.status(400).json({ error: "payload を読み取れません" }); }

    if (payload.type !== "view_submission") return res.json({});   // 他の対話は無視
    if (slackCommands.isSearchSubmission(payload)) return res.json(await slackCommands.searchSubmission(payload));

    try {
      const submission = parseSubmission(payload);
      const result = await intakeRequests.registerFromSlack(submission);
      // Slack は 3 秒以内の 200 を求める。受付箱に入った時点で返し、
      // Backlog の起案と依頼者への確認は後で行う（失敗しても受付箱には入っている）。
      // モーダルは閉じずに完了画面へ差し替え、依頼番号と資料アップロードのボタンを見せる。
      res.json({
        response_action: "update",
        view: buildCompletionView({
          requestNo: result.requestNo, submission, uploadUrl: intakeRequests.uploadUrlFor(result.requestId)
        })
      });
      console.info("slack intake submitted", { requestId: result.requestId, requestNo: result.requestNo });
      void intakeRequests.followUpSlack(result, submission).catch((error) =>
        console.error("intake follow-up failed", { requestId: result.requestId, message: (error as Error)?.message }));
      return;
    } catch (error) {
      const e = error as DomainError;
      // 入力の誤りはモーダルに出す。閉じさせない。
      return res.json({
        response_action: "errors",
        errors: { [e instanceof IntakeFieldError ? e.block : "title"]: e?.message ?? "受け付けられませんでした" }
      });
    }
  }));

  /**
   * 定期実行の入口。Cloud Scheduler から叩く。
   *
   * 画面側の /api/v3/jobs/* は IAP のヘッダを見るので、Scheduler の OIDC
   * では通らない（毎朝401で落ちる）。ジョブは /internal に置き、
   * Cloud Run の呼び出し権限＋共有シークレットの2つで守る。
   */
  router.post("/jobs/:name", asyncRoute(async (req, res) => {
    if (!config.webhookToken || req.header("x-lb-webhook-token") !== config.webhookToken) {
      return res.status(config.webhookToken ? 401 : 404).json({ error: "unauthorized" });
    }
    const job = jobs[String(req.params.name)];
    if (!job) return res.status(404).json({ error: "unknown job", known: Object.keys(jobs) });

    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    let body: any = {};
    try { body = raw.length ? JSON.parse(raw.toString("utf8")) : {}; }
    catch { return res.status(400).json({ error: "本文を読み取れません" }); }

    res.json(await job(body));
  }));

  // ---------------------------------------------------------------------
  // searchAPI の「支払Excel発行」（legalbridge.arclight.co.jp/payments/excel-export）
  // から読む口。V3 の経理提出と同じ行・同じ Excel・同じ PDF を返す（二重に組まない）。
  // 共有シークレット（WEBHOOK_TOKEN、定期実行と同じもの）で守る。誰の分を返すかは
  // searchAPI がログイン者で決めて ownerEmail で渡す。
  // ---------------------------------------------------------------------
  const internalAccounting = new AccountingExportRepository(database);
  const { pdfs: internalPdfs } = pdfServicesFor(database);
  const tokenOk = (req: { header: (n: string) => string | undefined }) =>
    Boolean(config.webhookToken) && req.header("x-lb-webhook-token") === config.webhookToken;
  const internalQuery = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    basis: z.enum(["due", "paid"]).optional(),
    // 既定は出力済みも含める（searchAPI は参照用に何度でも出し直せる画面）。
    includeExported: z.enum(["0", "1"]).optional(),
    // 指定があれば、その人が担当の支払だけ（searchAPI の一般担当者）。
    ownerEmail: z.string().trim().toLowerCase().max(200).optional(),
    // "1" なら担当者が決まっていない支払だけ（searchAPI の管理者の「担当者未設定」）。
    unset: z.enum(["0", "1"]).optional()
  });
  const internalRows = async (query: z.infer<typeof internalQuery>) => {
    const result = await internalAccounting.build({
      from: query.from, to: query.to, basis: query.basis ?? "due",
      includeExported: query.includeExported !== "0"
    });
    return result.groups.flatMap((g) => g.rows.map((row) => ({ row, group: g })))
      .filter(({ row }) => !query.ownerEmail || (row.ownerEmail ?? "").toLowerCase() === query.ownerEmail)
      .filter(({ row }) => query.unset !== "1" || !row.ownerName);
  };

  router.get("/exports/accounting", asyncRoute(async (req, res) => {
    if (!tokenOk(req)) return res.status(config.webhookToken ? 401 : 404).json({ error: "unauthorized" });
    const query = internalQuery.parse(req.query);
    const rows = await internalRows(query);
    res.json({
      rows: rows.map(({ row, group }) => ({
        paymentId: row.paymentId, paymentNo: row.paymentNo,
        documentId: row.documentId, documentNo: row.documentNo,
        category: row.category, entity: row.entity,
        title: row.title, vendorName: row.vendorName, paymentDate: row.paymentDate,
        currency: row.currency, subtotal: row.subtotal, consumptionTax: row.consumptionTax,
        withholdingTax: row.withholdingTax, netTransfer: row.netTransfer,
        owner: row.ownerName ?? null, ownerEmail: row.ownerEmail ?? null,
        contents: [...row.slots, ...(row.moreSlots ?? []).flat()].map((x) => x.content).filter(Boolean),
        flags: row.flags, groupKey: group.key
      }))
    });
  }));

  router.get("/exports/accounting/bundle", asyncRoute(async (req, res) => {
    if (!tokenOk(req)) return res.status(config.webhookToken ? 401 : 404).json({ error: "unauthorized" });
    const query = internalQuery.extend({
      paymentIds: z.string().regex(/^\d+(,\d+)*$/),
      withPdf: z.enum(["0", "1"]).optional()
    }).parse(req.query);
    const wanted = new Set(query.paymentIds.split(",").map(Number));
    if (wanted.size > 200) throw new DomainError("VALIDATION", "一度に出せるのは 200 件までです");
    // 期間と担当の絞り込みは一覧と同じ。見えない支払の id を混ぜても入らない。
    const rows = (await internalRows(query)).map(({ row }) => row).filter((r) => wanted.has(r.paymentId));
    if (!rows.length) return res.status(404).json({ error: "対象の支払がありません（読み込み直してください）" });
    const bundle = await buildAccountingBundle(rows,
      { pdf: async (id) => await internalPdfs.ensure(id) }, { withPdf: query.withPdf !== "0" });
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-disposition",
      `attachment; filename="payment_export.zip"; filename*=UTF-8''${encodeURIComponent(bundle.name)}`);
    res.setHeader("x-pdf-failures", String(bundle.missing.length));
    res.setHeader("x-payment-count", String(rows.length));
    res.send(Buffer.from(bundle.data));
  }));

  // 社内の担当者を付ける（searchAPI の管理者の「担当者を設定」）。担当者はメールで指す。
  router.post("/documents/:id/account-owner", asyncRoute(async (req, res) => {
    if (!tokenOk(req)) return res.status(config.webhookToken ? 401 : 404).json({ error: "unauthorized" });
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    let body: any = {};
    try { body = raw.length ? JSON.parse(raw.toString("utf8")) : {}; }
    catch { return res.status(400).json({ error: "本文を読み取れません" }); }
    const { staffEmail, by } = z.object({
      staffEmail: z.string().trim().toLowerCase().email().nullable(),
      by: z.string().trim().max(200).optional()
    }).parse(body);
    let staffId: number | null = null;
    if (staffEmail) {
      const found = await database.query("SELECT id FROM staff WHERE lower(email) = $1 ORDER BY id LIMIT 1", [staffEmail]);
      if (!found.rows.length) throw new DomainError("NOT_FOUND", `担当者 ${staffEmail} が V3 の担当者に見つかりません`);
      staffId = Number((found.rows[0] as { id: number }).id);
    }
    await assignAccountOwner(database, id, staffId, by ? `searchapi:${by}` : "searchapi");
    res.json({ ok: true, staffId });
  }));

  router.post("/webhooks/:source", asyncRoute(async (req, res) => {
    const source = String(req.params.source);
    if (!["cloudsign", "backlog", "slack"].includes(source)) {
      return res.status(404).json({ error: "unknown source" });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));

    if (source === "slack") {
      // Slack だけは署名で検証する。未設定は常に拒否（fail-closed）。
      const ok = verifySlackSignature({
        signingSecret: config.slackSigningSecret,
        timestampHeader: req.header("x-slack-request-timestamp"),
        signatureHeader: req.header("x-slack-signature"),
        rawBody: raw
      });
      if (!ok) return res.status(401).json({ error: "signature verification failed" });
      // Events API の登録時だけ、challenge をそのまま返す（署名は上で確かめた）。
      try {
        const probe = JSON.parse(raw.toString("utf8")) as { type?: string; challenge?: string };
        if (probe?.type === "url_verification" && probe.challenge) {
          return res.json({ challenge: probe.challenge });
        }
      } catch { /* JSON でなければ普通の受信として続ける */ }
    } else {
      // 他は共有シークレット。未設定なら受け口ごと閉じる。
      // CloudSign の webhook は見出しを足せないので、URL の ?key= でも受ける（口を通して届く）。
      const given = req.header("x-lb-webhook-token")
        ?? (source === "cloudsign" && typeof req.query.key === "string" ? req.query.key : undefined);
      if (!config.webhookToken || given !== config.webhookToken) {
        return res.status(config.webhookToken ? 401 : 404).json({ error: "unauthorized" });
      }
    }

    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>; }
    catch { payload = { raw: raw.toString("utf8").slice(0, 2000) }; }

    // CloudSign は同じ書類について「送信 → 締結」と何度か届く。書類IDだけで重複を
    // 判定すると 2 通目（締結）が捨てられるので、状態まで含めて 1 つの出来事とする。
    const csDoc = source === "cloudsign" ? String(payload.documentID ?? payload.documentId ?? "") : "";
    const externalId = csDoc
      ? `${csDoc}:${String(payload.status ?? "")}`
      : String(
          payload.event_id ?? payload.id ?? payload.documentID ?? payload.documentId ??
          req.header("x-lb-event-id") ?? ""
        );
    if (!externalId) return res.status(400).json({ error: "external id is required" });

    res.json(await dispatch.receiveWebhook({ source, externalId, payload }));
  }));

  return router;
}

/**
 * zod の指摘を1行にする。欄の名前は画面の見出しに合わせて日本語にする。
 * 出せない欄は英語の項目名のまま出す（何も出さないよりは辿れる）。
 */
const FIELD_LABELS: Record<string, string> = {
  name: "条件名", direction: "向き", kind: "種類", counterpartyId: "相手先",
  workId: "作品", agreementId: "載っている契約", currency: "通貨",
  pricingModel: "計算方式", ratePpm: "料率", unitAmount: "単価",
  quantity: "個数", flatAmount: "定額", mgAmount: "MG 最低保証", agAmount: "AG 前払保証",
  termStart: "開始", termEnd: "終了", taxCategory: "税区分",
  paymentTerms: "支払条件", contractForm: "契約形式", notes: "備考",
  spec: "仕様・成果物", orderNo: "発注番号（外部）", deliverableOwnership: "成果物の帰属先",
  occurredOn: "発生日", period: "対象期間", amount: "実額", grossAmount: "受領価格",
  sampleQuantity: "見本", usageType: "利用形態", outConditionId: "アウト条件",
  paymentStage: "入金区分", eventType: "種類", scheduleId: "予定の回",
  plannedAmount: "予定額", dueOn: "発生予定日", payOn: "支払期日",
  serviceFrom: "役務提供期間（開始）", serviceTo: "役務提供期間（終了）"
};

export function zodSummary(error: z.ZodError): string {
  return error.issues.slice(0, 3).map((issue) => {
    const path = issue.path.filter((p) => typeof p === "string" || typeof p === "number");
    const key = String(path[path.length - 1] ?? "");
    const label = FIELD_LABELS[key] ?? (key || "どこか");
    // 整数を求める欄に小数が来たときは、いちばん多い間違いなので言い切る。
    if (issue.code === "invalid_type" && "expected" in issue && issue.expected === "int") {
      return `${label}：小数は入れられません。最小通貨単位の整数で入れてください`;
    }
    return `${label}：${issue.message}`;
  }).join(" / ");
}

export function errorHandler(error: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(error);
  if (error instanceof DomainError) {
    return res.status(statusFor(error.code)).json({ error: error.message, code: error.code, detail: error.detail });
  }
  if (error instanceof z.ZodError) {
    // どの欄が悪いのかを本文に入れる。画面は error しか出さないので、
    // 「入力が正しくありません」だけだと、どこを直せばいいのか分からない
    // （小数の単価が弾かれたとき、実際に手が止まった）。
    return res.status(400).json({
      error: `入力が正しくありません（${zodSummary(error)}）`,
      issues: error.issues
    });
  }
  if (isPoolTimeout(error)) {
    // 台帳（Cloud SQL）につながらない。プールの状態を残す：total = max で waiting が多ければ使い切り
    // （同時の問い合わせが多い・長い処理が握っている）、total が少ないのに落ちるならつながらない（起動直後・
    // Cloud SQL 側の上限や再起動）。画面には何が起きたかと、どうすればよいかを出す。
    console.error("db pool timeout", JSON.stringify({ path: req.originalUrl, pool: poolState() }));
    return res.status(503).json({
      error: "データベースに接続できませんでした（混み合っているか、サーバの起動直後です）。少し待ってからやり直してください",
      code: "UNAVAILABLE"
    });
  }
  const dbTimeout = isDbTimeout(error);
  if (dbTimeout) {
    console.error("db timeout", JSON.stringify({ kind: dbTimeout, path: req.originalUrl,
      message: (error as { message?: string })?.message ?? "" }));
    return res.status(503).json({
      error: dbTimeout === "lock"
        ? "ほかの処理がデータを使っているため、待ちきれずに止めました。少し待ってからやり直してください"
        : "データベースの処理が時間内に終わらなかったため、止めました。少し待ってからやり直してください",
      code: "UNAVAILABLE"
    });
  }
  console.error("unhandled error", error);
  return res.status(500).json({ error: "サーバ内部でエラーが発生しました" });
}

/**
 * 試算の結果を、書類に載せる形にする。
 * 主単位（円）の数値で渡す。テンプレートは表示用の値を使うため。
 */
/** 契約（合意）の一覧・詳細で共通の形。 */
function mapAgreement(row: Record<string, any>) {
  return {
    id: Number(row.id),
    agreementNo: row.agreement_no ?? null,
    title: String(row.title),
    direction: String(row.direction) as "in" | "out",
    status: String(row.status),
    // date 列は Date で返る。String() で切ると "Tue Apr 01" になる。
    executedOn: dateStr(row.executed_on),
    effectiveOn: dateStr(row.effective_on),
    expiresOn: dateStr(row.expires_on),
    counterparty: { id: Number(row.party_id), name: String(row.party_name) },
    conditionCount: Number(row.condition_count ?? 0),
    documentCount: Number(row.document_count ?? 0),
    totalFlat: Number(row.total_flat ?? 0)
  };
}

function royaltyForDocument(
  preview: { fee: Record<string, any>; payment: Record<string, any>; agConsumedBefore: number },
  reported: Record<string, any>
): Record<string, unknown> {
  return {
    salesInput: reported.salesInput ?? null,
    quantity: reported.quantity ?? null,
    grossExTax: preview.fee.gross_ex_tax,
    mgTopup: preview.fee.mg_topup_this_time,
    agOffset: preview.fee.ag_offset_this_time,
    agRemaining: preview.fee.ag_remaining_after,
    agConsumedBefore: preview.agConsumedBefore,
    netExTax: preview.fee.actual_ex_tax,
    taxAmount: preview.fee.tax_amount,
    totalIncTax: preview.fee.total_inc_tax,
    withholdingTax: preview.payment.withholdingTax,
    netTransfer: preview.payment.netTransfer,
    formula: preview.fee.formula_breakdown
  };
}
