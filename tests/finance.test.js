/**
 * @fileoverview Automated Unit & Integration Test Suite for Pisto Open-Finance.
 *
 * Tests:
 * 1. Exact integer-cents arithmetic (Money Value Object) & multi-currency conversion.
 * 2. Account balance computation (income, expense, transfers, includeInTotal).
 * 3. Pisto Category Donut & Budget threshold analytics.
 * 4. 0-Token Local Heuristic NLP Parser & Micro-Payload Token Compressor.
 * 5. Pisto Calculator Keypad arithmetic evaluator.
 * 6. Genkit AI Flows deterministic fallback & SHA-256 cache hits.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  Money,
  CURRENCIES,
  HONDURAS_FINANCIAL_ENTITIES,
  createTransaction,
  createAccount,
  createCategory,
  extractLast4Digits,
  TRANSACTION_TYPES,
  ACCOUNT_TYPES,
} from '../public/js/domain/models.js';
import {
  createSeedState,
  createCleanWorkspaceState,
} from '../public/js/repositories/storageRepository.js';
import {
  isDateInPeriod,
  computeAccountsSummary,
  computeAccountDetailSummary,
  computePeriodAnalytics,
  groupTransactionsByDay,
} from '../public/js/services/financeService.js';
import {
  parseNaturalLanguageLocal,
  buildMicroPayload,
} from '../public/js/services/tokenOptimizerService.js';
import {
  parseVoucherText,
  parseBankStatementText,
  findDuplicateTransaction,
} from '../public/js/services/voucherOcrService.js';
import { evaluateKeypadExpression } from '../public/js/ui/keypadModal.js';
import {
  executeSmartParse,
  executeFinancialInsights,
} from '../server/ai/genkitFlows.js';
import {
  FirebaseAuthProfileService,
  GeminiKeyLocalStore,
  createUserProfile,
  buildWorkspaceTransactionIndex,
  filterTransactionsForUserView,
  prepareTransactionForWorkspace,
  buildWorkspaceTransactionsQuery,
  fetchWorkspaceTransactions,
  subscribeWorkspaceTransactions,
  saveTransactionToWorkspace,
  getTransactionsByAccountId,
  deleteAccountAndTransactionsWriteBatch,
  filterActiveAccounts,
  filterArchivedAccounts,
  filterAccountsForView,
  archiveAccount,
  unarchiveAccount,
  deleteAccountWithCascade,
  FIRESTORE_COLLECTIONS,
  DUPLICATE_TRANSACTION_ACTIONS,
  DUPLICATE_TRANSACTION_OPTION_LABELS,
  normalizeFirestoreDocument,
  queryCollectionWithCursor,
  normalizeTransactionConcept,
  isSimilarTransactionConcept,
  formatDateDdMmYyyy,
  formatDuplicateTransactionWarning,
  findAccountDuplicateTransactions,
  checkAccountTransactionDuplicate,
  resolveDuplicateTransactionAction,
} from '../src/js/services/firestore.js';
import { DeleteAccountModal } from '../public/js/ui/deleteAccountModal.js';
import {
  AccountsView,
  createAccountsView,
  ImportAccountModal,
  IMPORT_ACCOUNT_BUTTON_ID,
  IMPORT_ACCOUNT_BUTTON_LABEL,
  getIsImportAccountModalOpen,
  setIsImportAccountModalOpen,
  sanitizeClickableAncestors,
  renderAccountsViewTemplate,
  openImportModal,
  bindImportAccountTriggerButtons,
  persistImportedAccountAndTransactions,
} from '../public/js/ui/accountsTab.js';
import {
  OnboardingWizard,
  createOnboardingWizard,
  shouldTriggerOnboarding,
  ensureCleanWorkspaceForFirstTimeUser,
  completeUserOnboarding,
  renderOnboardingStepMarkup,
  renderDashboardEmptyStateMarkup,
  ONBOARDING_STEPS,
  ONBOARDING_WIZARD_DIALOG_ID,
  ONBOARDING_FINISH_BUTTON_ID,
  ONBOARDING_FINISH_BUTTON_LABEL,
  EMPTY_STATE_CTA_LABELS,
} from '../src/js/components/OnboardingWizard.js';
import { handleRequest } from '../server/index.js';
import http from 'node:http';
import fs from 'node:fs/promises';

describe('Domain Models & Money Integer-Cents Math', () => {
  it('avoids IEEE-754 floating point drift on addition and subtraction', () => {
    assert.equal(Money.add(0.1, 0.2), 0.3);
    assert.equal(Money.subtract(10.0, 3.35), 6.65);
    assert.equal(Money.toCents('19,99'), 1999);
  });

  it('converts currencies accurately through USD base rate including HNL (Lempiras)', () => {
    assert.equal(CURRENCIES.HNL.symbol, 'L');
    const hnlToUsd = Money.convert(1000, 'HNL', 'USD');
    assert.equal(hnlToUsd, 40.3);
    const eurToUsd = Money.convert(100, 'EUR', 'USD');
    assert.equal(eurToUsd, 108);
    const sameCur = Money.convert(42.5, 'HNL', 'HNL');
    assert.equal(sameCur, 42.5);
  });

  it('validates transaction, account (with Honduran financial institutions & accountNumber) and category creation invariants', () => {
    assert.throws(() => createTransaction({ amount: 0, type: 'expense' }), /mayor que cero/);
    assert.throws(
      () => createTransaction({ amount: 50, type: 'transfer', accountId: 'acc_1', toAccountId: 'acc_1' }),
      /cuenta de destino distinta/
    );
    assert.throws(() => createCategory({ name: '' }), /obligatorio/);

    assert.ok(HONDURAS_FINANCIAL_ENTITIES.bancos.includes('Banco Atlántida'));
    assert.ok(HONDURAS_FINANCIAL_ENTITIES.bancos.includes('BAC Credomatic Honduras'));
    assert.ok(HONDURAS_FINANCIAL_ENTITIES.cooperativas.includes('Cooperativa Sagrada Familia'));
    assert.ok(HONDURAS_FINANCIAL_ENTITIES.cooperativas.includes('Cooperativa ELGA'));

    const hnAcc = createAccount({
      name: 'Ahorro Lempiras',
      type: ACCOUNT_TYPES.BANK,
      institution: 'Cooperativa Sagrada Familia',
      accountNumber: '200-010-0618',
      currency: 'HNL',
      initialBalance: 15000,
    });
    assert.equal(hnAcc.institution, 'Cooperativa Sagrada Familia');
    assert.equal(hnAcc.accountNumber, '200-010-0618');
    assert.equal(extractLast4Digits(hnAcc.accountNumber), '0618');
    assert.equal(hnAcc.currency, 'HNL');

    const customCat = createCategory({
      id: 'cat_remesas',
      name: 'Remesas Honduras',
      type: 'income',
      color: '#06b6d4',
      icon: 'gift',
      defaultBudget: 500,
    });
    assert.equal(customCat.id, 'cat_remesas');
    assert.equal(customCat.defaultBudget, 0); // Income category resets budget to 0
  });
});

describe('Open-Source ML Voucher & PDF Invoice Decoder (BAC Credomatic POS)', () => {
  it('decodes BAC Credomatic Honduras voucher (PRICE SMART TEG, *0618, OCT 15 26, L252.29) and associates category & account', () => {
    const state = createSeedState();
    const bacVoucherText = `
      BAC CREDOMATIC
      SW: CCREKPS020405 REV. 120226
      VENTAS
      PRICE SMART TEG
      GRACIAS POR PREFERIRNOS
      BAC
      CAJERO: 3316 / 3316
      COMPRA
      CREDOMATIC ************0618-L
      AUTO: 620880 FACT: 034074
      REF.: 69721072 FECHA: OCT 15, 26 - 11:55
      MONTO: L221.70
      ISV: L33.25
      DEVOL.ISV: -L2.66
      TOTAL L252.29
      ** VALIDO SIN FIRMA **
      MASTERCARD
    `;

    const decoded = parseVoucherText(bacVoucherText, state);
    assert.equal(decoded.merchant, 'PRICE SMART TEG');
    assert.equal(decoded.categoryId, 'groceries'); // Supermercado
    assert.equal(decoded.date, '2026-10-15');
    assert.equal(decoded.amount, 252.29);
    assert.equal(decoded.currency, 'HNL');
    assert.equal(decoded.cardLast4, '0618');
    assert.equal(decoded.accountId, 'acc_card'); // Matched via accountNumber '0618'
    assert.equal(decoded.accountMatchType, 'account_number');
    assert.equal(decoded.breakdown.subtotal, 221.7);
    assert.equal(decoded.breakdown.isv, 33.25);
    assert.equal(decoded.breakdown.devolIsv, 2.66);
  });

  it('reconciles noisy OCR where L is misread as 1 (1252.29 -> 252.29) and O6I8 -> 0618', () => {
    const state = createSeedState();
    const noisyOcrText = `
      VENTAS
      PRICE SHART TE6
      COMPRA
      CREDOMATIC ****O6I8-L
      FECHA: 0CT 15, 26 - 11:55
      MONTO: 1221.70
      ISV: L33.25
      DEVOL.ISV: -L2.66
      TOTAL 1252.29
    `;
    const decoded = parseVoucherText(noisyOcrText, state);
    assert.equal(decoded.merchant, 'PRICE SMART TEG');
    assert.equal(decoded.categoryId, 'groceries');
    assert.equal(decoded.cardLast4, '0618');
    assert.equal(decoded.accountId, 'acc_card');
    assert.equal(decoded.date, '2026-10-15');
    assert.equal(decoded.amount, 252.29);
    assert.equal(decoded.currency, 'HNL');
  });

  it('parses BAC Credomatic PDF Bank Statement rows (HNL & USD) and flags previously uploaded vouchers as duplicates', () => {
    const state = createSeedState();
    // Simulate a voucher already uploaded by the user on SEP/06 for RESTAURANTE PALACIO REAL (L 569.00) on acc_card
    const existingVoucherTx = createTransaction({
      type: TRANSACTION_TYPES.EXPENSE,
      amount: 569.0,
      currency: 'HNL',
      categoryId: 'food',
      accountId: 'acc_card',
      date: '2026-09-06',
      note: 'RESTAURANTE PALACIO REAL · Tarjeta *0618',
    });
    state.transactions.unshift(existingVoucherTx);

    const bacStatementPdfText = `
      BAC Credomatic jamás te solicitará contraseñas por redes sociales
      Tarjeta de crédito ****0618
      No. de referencia Fecha Concepto Lempiras Dólares
      11 0901101124149005 SEP/01 TUTIS MALL MULTIPLAZA 325.98
      11 0902101380549003 SEP/02 CLARO PI 88051487 18:11 969.00
      11 0903991008019056 SEP/03 TAQUERIA HIDALGO TEGUCIGALPA HND 343.38
      11 0903991008010077 SEP/03 DISNEYPLUS.COM BURBANK 02:13 $11.49
      11 0904991008019096 SEP/04 PLATINUM GYM AND FITNETEGUCIGA 23:23 592.75
      11 0906101989759001 SEP/06 RESTAURANTE PALACIO REAL 569.00
      11 0907101182529000 SEP/07 FARMACIA SIMAN TEG 21 23:09 376.90
      11 0908991008019078 SEP/08 Puma Energy HN PUMA SAHonduras 14:49 1,064.40
      11 0909101415279006 SEP/09 SUPERMERCADO DELIKATESSEN 805.68
      11 0910101653639026 SEP/10 UNAH MATRICULAS 23:58 270.00
      11 0913991008010087 SEP/13 TEMU.COM DUBLIN 2 IRL 365.72
      11 0914991008010054 SEP/14 SUPERMERCADOS LA COLONTegucigalpa HND 116.10
      Producto Monto Otorgado Cuota Aplicada No.Cuota Tasa % Plazo Saldo al Corte
      SEGUROS CREFISA EXT1 14,990.00 1,249.10 9 12 3,748.10
      DIUNSA METROMALL EXT 8,500.37 708.30 1 12 7,792.07
    `;

    const parsedStmt = parseBankStatementText(bacStatementPdfText, state, {
      targetAccountId: 'acc_card',
      fallbackYear: 2026,
    });

    assert.equal(parsedStmt.detectedBank, 'BAC Credomatic Honduras');
    assert.equal(parsedStmt.cardLast4, '0618');
    assert.equal(parsedStmt.targetAccountId, 'acc_card');
    assert.equal(parsedStmt.items.length, 12); // Excludes bottom installment summary rows

    const disneyRow = parsedStmt.items.find((it) => it.concept.includes('DISNEYPLUS.COM'));
    assert.ok(disneyRow);
    assert.equal(disneyRow.currency, 'USD');
    assert.equal(disneyRow.amount, 11.49);
    assert.equal(disneyRow.categoryId, 'entertainment');
    assert.equal(disneyRow.isDuplicate, false);
    assert.equal(disneyRow.selected, true);

    const pumaRow = parsedStmt.items.find((it) => it.concept.includes('Puma Energy'));
    assert.ok(pumaRow);
    assert.equal(pumaRow.currency, 'HNL');
    assert.equal(pumaRow.amount, 1064.4);
    assert.equal(pumaRow.categoryId, 'transport');

    const palacioRow = parsedStmt.items.find((it) => it.concept.includes('RESTAURANTE PALACIO REAL'));
    assert.ok(palacioRow);
    assert.equal(palacioRow.date, '2026-09-06');
    assert.equal(palacioRow.amount, 569.0);
    assert.equal(palacioRow.currency, 'HNL');
    assert.equal(palacioRow.isDuplicate, true);
    assert.equal(palacioRow.duplicateType, 'exact');
    assert.equal(palacioRow.selected, false); // Pre-unchecked to avoid duplicate!

    const directDupCheck = findDuplicateTransaction(palacioRow, state.transactions, 'acc_card');
    assert.equal(directDupCheck.isDuplicate, true);
    assert.equal(directDupCheck.duplicateTx.id, existingVoucherTx.id);
  });
});

describe('Finance Service: Balances, Transfers & Budgets', () => {
  it('computes multi-account balances and transfers accurately', () => {
    const customState = {
      settings: { baseCurrency: 'USD', periodFilter: 'all' },
      accounts: [
        createAccount({ id: 'a1', name: 'Banco', type: ACCOUNT_TYPES.BANK, initialBalance: 1000, includeInTotal: true }),
        createAccount({ id: 'a2', name: 'Ahorro', type: ACCOUNT_TYPES.SAVINGS, initialBalance: 500, targetAmount: 1000, includeInTotal: true }),
      ],
      categories: createSeedState().categories,
      budgets: { groceries: 300 },
      transactions: [
        createTransaction({ type: TRANSACTION_TYPES.EXPENSE, amount: 120.5, accountId: 'a1', categoryId: 'groceries' }),
        createTransaction({ type: TRANSACTION_TYPES.TRANSFER, amount: 200, accountId: 'a1', toAccountId: 'a2' }),
      ],
    };

    const summary = computeAccountsSummary(customState);
    const bank = summary.accountsWithBalance.find((a) => a.id === 'a1');
    const savings = summary.accountsWithBalance.find((a) => a.id === 'a2');

    assert.equal(bank.currentBalance, 679.5);
    assert.equal(savings.currentBalance, 700);
    assert.equal(savings.goalProgressPct, 70);
    assert.equal(summary.totalIncludedBalance, 1379.5);
  });

  it('computes Pisto category analytics and budget status', () => {
    const seed = createSeedState();
    const analytics = computePeriodAnalytics(seed, { period: 'all' });

    assert.ok(analytics.totalIncome > 0);
    assert.ok(analytics.totalExpense > 0);
    assert.equal(analytics.netCashflow, Money.subtract(analytics.totalIncome, analytics.totalExpense));

    const housing = analytics.expenseCategories.find((c) => c.id === 'housing');
    assert.equal(housing.amount, 850);
    assert.equal(housing.budgetStatus, 'warning'); // 850 / 950 = 89%

    const groups = groupTransactionsByDay(seed, { period: 'all' });
    assert.ok(groups.length >= 4);
  });
});

describe('Token Optimizer Service & Pisto Keypad Evaluator', () => {
  it('parses natural language transactions locally using 0 AI tokens', () => {
    const state = createSeedState();
    const parsed = parseNaturalLanguageLocal('24.50 almuerzo restaurante con tarjeta', state);

    assert.equal(parsed.parsed, true);
    assert.equal(parsed.confidence, 'high');
    assert.equal(parsed.transaction.amount, 24.5);
    assert.equal(parsed.transaction.categoryId, 'food');
    assert.equal(parsed.transaction.accountId, 'acc_card');
    assert.ok(parsed.tokensSaved > 40);
  });

  it('compresses ledger into a <75-token micro-payload for Genkit', () => {
    const state = createSeedState();
    const accountsSummary = computeAccountsSummary(state);
    const analytics = computePeriodAnalytics(state, { period: 'all' });
    const micro = buildMicroPayload(state, analytics, accountsSummary);

    assert.ok(micro.compactTokensEstimate < 75);
    assert.ok(micro.savingsPct > 70);
    assert.equal(micro.compactPayload.c, 'USD');
  });

  it('evaluates Pisto keypad arithmetic expressions safely', () => {
    assert.equal(evaluateKeypadExpression('12.50+7.50'), 20);
    assert.equal(evaluateKeypadExpression('10+5×4'), 30);
    assert.equal(evaluateKeypadExpression('100÷4-5'), 20);
  });
});

describe('Genkit Flows & SHA-256 Deduplication Cache', () => {
  it('parses multi-clause inputs and caches identical calls with 0 extra tokens', async () => {
    const res1 = await executeSmartParse({
      text: 'Gasté 45 en supermercado y 15 en uber',
    });
    assert.equal(res1.items.length, 2);
    assert.equal(res1.items[0].categoryId, 'groceries');
    assert.equal(res1.items[1].categoryId, 'transport');

    const res2 = await executeSmartParse({
      text: 'Gasté 45 en supermercado y 15 en uber',
    });
    assert.equal(res2.cached, true);
    assert.equal(res2.tokensUsed, 0);
  });

  it('generates financial insights from compressed micro-payload', async () => {
    const insights = await executeFinancialInsights({
      compactPayload: {
        c: 'USD',
        i: 3250,
        e: 1270,
        s: 61,
        cats: [['Vivienda', 850, 950], ['Supermercado', 165, 450]],
        d: 350,
        g: 3200,
      },
    });

    assert.ok(insights.score >= 70);
    assert.ok(Array.isArray(insights.tips));
    assert.ok(insights.tips.length > 0);
    assert.ok(insights.savingOpportunity.length > 10);
  });
});

describe('Cloud Run HTTP Server Endpoints', () => {
  it('serves /healthz, /api/ai/status and static index.html with security headers', async () => {
    const server = http.createServer(handleRequest);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      const healthJson = await healthRes.json();
      assert.equal(healthJson.status, 'ok');

      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(typeof statusJson.model, 'string');

      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('Pisto'));
      assert.ok(htmlText.includes('tab-btn-profile'));

      // Verify that Vanilla ESNext modules and CSS3 from /src/ are served with proper MIME types
      const jsRes = await fetch(`${baseUrl}/src/js/services/firestore.js`);
      assert.equal(jsRes.status, 200);
      assert.ok((jsRes.headers.get('content-type') || '').includes('javascript'));
      const jsBody = await jsRes.text();
      assert.ok(jsBody.includes('checkAccountTransactionDuplicate'));

      const cssRes = await fetch(`${baseUrl}/src/css/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.ok((cssRes.headers.get('content-type') || '').includes('css'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Account Detail View & Custom Date Range Filtering', () => {
  it('computes detailed account transactions and segments by custom date range', () => {
    const state = createSeedState();
    const bacCard = createAccount({
      id: 'acc_bac_plat',
      name: 'Economia- Platinum',
      type: ACCOUNT_TYPES.CARD,
      institution: 'BAC Credomatic Honduras',
      accountNumber: '0618',
      currency: 'HNL',
      initialBalance: 0,
    });
    state.accounts.push(bacCard);

    state.transactions.push(
      createTransaction({
        id: 'tx_sep_01',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 325.98,
        currency: 'HNL',
        categoryId: 'food',
        accountId: 'acc_bac_plat',
        date: '2026-09-01',
        note: '2953 RESTAURANTE EL MORITO',
      }),
      createTransaction({
        id: 'tx_sep_05',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 2149.1,
        currency: 'HNL',
        categoryId: 'groceries',
        accountId: 'acc_bac_plat',
        date: '2026-09-05',
        note: 'LA COLONIA NO 1 TGU',
      }),
      createTransaction({
        id: 'tx_sep_14',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 2443.4,
        currency: 'HNL',
        categoryId: 'groceries',
        accountId: 'acc_bac_plat',
        date: '2026-09-14',
        note: 'PAIZ MULTIPLAZA TGU',
      })
    );

    // 1. All transactions for the account
    const fullDetail = computeAccountDetailSummary(state, 'acc_bac_plat', { period: 'all' });
    assert.ok(fullDetail);
    assert.equal(fullDetail.totalTxCount, 3);
    assert.equal(fullDetail.filteredCount, 3);
    assert.equal(fullDetail.currentBalance, -4918.48);
    assert.equal(fullDetail.periodExpense, 4918.48);

    // 2. Filtered by custom date range (2026-09-01 to 2026-09-06)
    const rangeDetail = computeAccountDetailSummary(state, 'acc_bac_plat', {
      startDate: '2026-09-01',
      endDate: '2026-09-06',
    });
    assert.equal(rangeDetail.totalTxCount, 3);
    assert.equal(rangeDetail.filteredCount, 2);
    assert.equal(rangeDetail.periodExpense, 2475.08);
    // Overall card balance remains accurate while period KPIs reflect the range
    assert.equal(rangeDetail.currentBalance, -4918.48);

    // 3. Dashboard ledger segmentation with custom date range and accountFilter
    const ledgerGroups = groupTransactionsByDay(state, {
      accountFilter: 'acc_bac_plat',
      startDate: '2026-09-04',
      endDate: '2026-09-15',
    });
    const totalFilteredLedgerItems = ledgerGroups.reduce((sum, g) => sum + g.items.length, 0);
    assert.equal(totalFilteredLedgerItems, 2);
  });

  it('parses split-token PDF statement rows accurately', () => {
    const state = createSeedState();
    const rawSplitPdfText = `
      BAC Credomatic Honduras
      5491-33XX-XXXX-0618
      SEP / 01 112649809 2953 RESTAURANTE EL MORITO 325.98 0.00
      SEP / 02 25277867 9999 GOOGLE YouTubePremium 0.00 $ 11.49
      10 / SEP / 2026 26630429 9999 DLOCAL*DISNEY PLUS 420.99 0.00
    `;
    const parsed = parseBankStatementText(rawSplitPdfText, state, { fallbackYear: 2026 });
    assert.equal(parsed.items.length, 3);
    assert.equal(parsed.items[0].date, '2026-09-01');
    assert.equal(parsed.items[0].amount, 325.98);
    assert.equal(parsed.items[0].currency, 'HNL');
    assert.equal(parsed.items[1].date, '2026-09-02');
    assert.equal(parsed.items[1].amount, 11.49);
    assert.equal(parsed.items[1].currency, 'USD');
    assert.equal(parsed.items[2].date, '2026-09-10');
    assert.equal(parsed.items[2].amount, 420.99);
    assert.equal(parsed.items[2].currency, 'HNL');
  });

  it('updates existing transaction attributes in-place and resolves unmapped expense categories safely', () => {
    const state = createSeedState();
    const originalTx = createTransaction({
      id: 'tx_edit_target',
      type: TRANSACTION_TYPES.EXPENSE,
      amount: 252.29,
      currency: 'HNL',
      categoryId: 'groceries',
      accountId: 'acc_card',
      date: '2026-10-16',
      note: 'PRICE SMART TEG J',
      createdAt: '2026-10-16T10:00:00.000Z',
    });
    state.transactions.unshift(originalTx);

    // Modify attributes (amount, categoryId, date, note, accountId) preserving id and createdAt
    const updatedTx = createTransaction({
      ...originalTx,
      amount: 310.5,
      currency: 'HNL',
      categoryId: 'health',
      accountId: 'acc_bank',
      date: '2026-10-15',
      note: 'FARMACITY VILLAS DEL SOL',
      id: originalTx.id,
      createdAt: originalTx.createdAt,
    });
    state.transactions[0] = updatedTx;

    assert.equal(state.transactions[0].id, 'tx_edit_target');
    assert.equal(state.transactions[0].createdAt, '2026-10-16T10:00:00.000Z');
    assert.equal(state.transactions[0].amount, 310.5);
    assert.equal(state.transactions[0].categoryId, 'health');
    assert.equal(state.transactions[0].accountId, 'acc_bank');
    assert.equal(state.transactions[0].date, '2026-10-15');
    assert.equal(state.transactions[0].note, 'FARMACITY VILLAS DEL SOL');

    const groups = groupTransactionsByDay(state, { period: 'all' });
    const editedItem = groups.flatMap((g) => g.items).find((it) => it.id === 'tx_edit_target');
    assert.ok(editedItem);
    assert.equal(editedItem.category.name, 'Salud y Gym');
    assert.equal(editedItem.account.id, 'acc_bank');
  });
});

describe('Firebase Auth, Firestore Profile (users/{uid}) & Dashboard Currency/Personal View Filtering', () => {
  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, val) => map.set(key, String(val)),
      removeItem: (key) => map.delete(key),
    };
  }

  it('stores and retrieves Gemini API Key in localStorage without persisting it to Firestore profile', () => {
    const storage = createMemoryStorage();
    const keyStore = new GeminiKeyLocalStore(storage);

    assert.equal(keyStore.hasApiKey(), false);
    keyStore.setApiKey('  AIzaSyDemoBrowserKey123456789  ');
    assert.equal(keyStore.hasApiKey(), true);
    assert.equal(keyStore.getApiKey(), 'AIzaSyDemoBrowserKey123456789');

    keyStore.setApiKey('');
    assert.equal(keyStore.hasApiKey(), false);
  });

  it('supports Email/Password registration, Google Sign-In, and persists profile in users/{uid}', async () => {
    const storage = createMemoryStorage();
    const authService = new FirebaseAuthProfileService(storage);
    await authService.init();

    // 1. Register with Email & Password
    const registered = await authService.signInOrRegisterWithEmail({
      email: 'maureen@pisto.hn',
      password: 'segura123',
      name: 'Maureen Barahona',
      country: 'HN',
      defaultCurrency: 'HNL',
      isRegister: true,
    });
    assert.equal(registered.user.email, 'maureen@pisto.hn');
    assert.equal(registered.user.provider, 'password');
    assert.equal(registered.profile.name, 'Maureen Barahona');
    assert.equal(registered.profile.defaultCurrency, 'HNL');
    assert.equal(authService.getFirestoreUserPath(registered.user.uid), `users/${registered.user.uid}`);

    // 2. Edit profile fields (Name, Country, Default Currency, Personal View Mode) + Gemini API key in localStorage
    authService.geminiKeyStore.setApiKey('AIzaSyLocalGeminiKeyOnly');
    const updatedProfile = await authService.saveUserProfile(registered.user.uid, {
      name: 'Maureen B.',
      country: 'HN',
      defaultCurrency: 'USD',
      personalViewMode: true,
    });

    assert.equal(updatedProfile.uid, registered.user.uid);
    assert.equal(updatedProfile.name, 'Maureen B.');
    assert.equal(updatedProfile.country, 'HN');
    assert.equal(updatedProfile.defaultCurrency, 'USD');
    assert.equal(updatedProfile.personalViewMode, true);
    // Ensure Gemini key is ONLY in localStorage and NOT in users/{uid} document
    assert.equal('geminiApiKey' in updatedProfile, false);
    assert.equal(authService.geminiKeyStore.getApiKey(), 'AIzaSyLocalGeminiKeyOnly');

    // 3. Sign out and sign back in with Email/Password -> restores users/{uid} profile
    await authService.signOut();
    assert.equal(authService.getCurrentUser(), null);

    const signedIn = await authService.signInOrRegisterWithEmail({
      email: 'maureen@pisto.hn',
      password: 'segura123',
      isRegister: false,
    });
    assert.equal(signedIn.user.uid, registered.user.uid);
    assert.equal(signedIn.profile.name, 'Maureen B.');
    assert.equal(signedIn.profile.defaultCurrency, 'USD');
    assert.equal(signedIn.profile.personalViewMode, true);

    // 4. Sign in with Google (via Firebase Auth GoogleAuthProvider + signInWithPopup)
    authService.firebaseAuth = { name: 'mock_auth' };
    authService.firebaseAuthModule = {
      GoogleAuthProvider: class MockGoogleAuthProvider {
        setCustomParameters(params) {
          this.customParams = params;
        }
      },
      signInWithPopup: async () => ({
        user: {
          uid: 'uid_carlos_google',
          email: 'carlos.familia@gmail.com',
          displayName: 'Carlos Familia',
          photoURL: 'https://lh3.googleusercontent.com/a/carlos',
        },
      }),
    };
    const googleSession = await authService.signInWithGoogle();
    assert.equal(googleSession.user.provider, 'google');
    assert.equal(googleSession.profile.name, 'Carlos Familia');
  });

  it('filters Dashboard analytics and Ledger transactions by defaultCurrency and personalViewMode', () => {
    const state = createSeedState();
    state.settings.baseCurrency = 'HNL';
    state.transactions = [
      createTransaction({
        id: 'tx_hnl_mau',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 500,
        currency: 'HNL',
        categoryId: 'food',
        accountId: 'acc_cash',
        date: '2026-10-15',
        note: 'Baleadas Kennedy',
        ownerUid: 'uid_maureen',
        ownerName: 'Maureen',
      }),
      createTransaction({
        id: 'tx_usd_mau',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 40,
        currency: 'USD',
        categoryId: 'services',
        accountId: 'acc_card',
        date: '2026-10-15',
        note: 'Cloud Hosting',
        ownerUid: 'uid_maureen',
        ownerName: 'Maureen',
      }),
      createTransaction({
        id: 'tx_hnl_family',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 1200,
        currency: 'HNL',
        categoryId: 'groceries',
        accountId: 'acc_bank',
        date: '2026-10-15',
        note: 'Supermercado Familiar',
        ownerUid: 'uid_carlos',
        ownerName: 'Carlos',
      }),
    ];

    // 1. Filter by user's defaultCurrency (HNL) in family mode (personalViewMode = false)
    const hnlFamilyAnalytics = computePeriodAnalytics(state, {
      period: 'all',
      currencyFilter: 'HNL',
      personalViewMode: false,
      currentUid: 'uid_maureen',
    });
    assert.equal(hnlFamilyAnalytics.currencyFilter, 'HNL');
    assert.equal(hnlFamilyAnalytics.totalExpense, 1700); // 500 + 1200 HNL

    // 2. Enable "Modo Vista Personal" (personalViewMode = true) -> only Maureen's HNL transactions
    const hnlPersonalAnalytics = computePeriodAnalytics(state, {
      period: 'all',
      currencyFilter: 'HNL',
      personalViewMode: true,
      currentUid: 'uid_maureen',
    });
    assert.equal(hnlPersonalAnalytics.totalExpense, 500);

    // 3. Ledger day groups also honor currencyFilter and personalViewMode
    const ledgerPersonalGroups = groupTransactionsByDay(state, {
      period: 'all',
      currencyFilter: 'HNL',
      personalViewMode: true,
      currentUid: 'uid_maureen',
    });
    assert.equal(ledgerPersonalGroups.length, 1);
    assert.equal(ledgerPersonalGroups[0].items.length, 1);
    assert.equal(ledgerPersonalGroups[0].items[0].id, 'tx_hnl_mau');

    // 4. Direct helper verification
    const helperFiltered = filterTransactionsForUserView(state.transactions, {
      currencyFilter: 'USD',
      personalViewMode: true,
      currentUid: 'uid_maureen',
    });
    assert.equal(helperFiltered.length, 1);
    assert.equal(helperFiltered[0].id, 'tx_usd_mau');
  });
});

describe('Shared Family Finances (Finanzas Familiares Compartidas)', () => {
  it('stores createdByUid, createdByEmail, and workspaceId on Transaction domain model', () => {
    const tx = createTransaction({
      type: TRANSACTION_TYPES.EXPENSE,
      amount: 850,
      currency: 'HNL',
      categoryId: 'groceries',
      accountId: 'acc_bank',
      date: '2026-10-16',
      note: 'Compra familiar supermercado',
      createdByUid: 'uid_maureen_01',
      createdByEmail: 'maureen@familia.hn',
      workspaceId: 'ws_familia_barahona',
    });

    assert.equal(tx.createdByUid, 'uid_maureen_01');
    assert.equal(tx.createdByEmail, 'maureen@familia.hn');
    assert.equal(tx.workspaceId, 'ws_familia_barahona');
    assert.equal(`Por: ${tx.createdByEmail.split('@')[0]}`, 'Por: maureen');
  });

  it('links two registered family users to the same workspaceId via shareWorkspaceWithEmail', async () => {
    const mockStorage = {
      map: new Map(),
      getItem(k) {
        return this.map.has(k) ? this.map.get(k) : null;
      },
      setItem(k, v) {
        this.map.set(k, String(v));
      },
      removeItem(k) {
        this.map.delete(k);
      },
    };

    const authService = new FirebaseAuthProfileService(mockStorage);

    // 1. Register Family Member B (Carlos)
    const carlosReg = await authService.signInOrRegisterWithEmail({
      email: 'carlos@familia.hn',
      password: 'password123',
      name: 'Carlos',
      isRegister: true,
    });
    assert.ok(carlosReg.profile.workspaceId.startsWith('ws_'));

    // 2. Register Family Member A (Maureen)
    await authService.signOut();
    const maureenReg = await authService.signInOrRegisterWithEmail({
      email: 'maureen@familia.hn',
      password: 'password123',
      name: 'Maureen',
      isRegister: true,
    });

    // 3. Maureen shares her financial workspace with Carlos by email
    const shareRes = await authService.shareWorkspaceWithEmail('carlos@familia.hn');
    assert.equal(shareRes.linkedEmail, 'carlos@familia.hn');
    assert.ok(shareRes.profile.sharedWithEmails.includes('carlos@familia.hn'));
    assert.equal(shareRes.profile.workspaceId, shareRes.workspaceId);

    // 4. Verify Carlos now shares the exact same workspaceId when he signs in
    await authService.signOut();
    const carlosLogin = await authService.signInOrRegisterWithEmail({
      email: 'carlos@familia.hn',
      password: 'password123',
      isRegister: false,
    });
    assert.equal(carlosLogin.profile.workspaceId, shareRes.workspaceId);
    assert.ok(carlosLogin.profile.sharedWithEmails.includes('maureen@familia.hn'));
  });

  it('filters Dashboard and Ledger by workspaceId when personalViewMode is INACTIVE and by createdByUid when ACTIVE', () => {
    const state = createSeedState();
    state.settings.baseCurrency = 'HNL';
    state.transactions = [
      createTransaction({
        id: 'tx_fam_maureen',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 600,
        currency: 'HNL',
        categoryId: 'food',
        accountId: 'acc_cash',
        date: '2026-10-16',
        note: 'Almuerzo familiar',
        createdByUid: 'uid_maureen',
        createdByEmail: 'maureen@familia.hn',
        workspaceId: 'ws_shared_home',
      }),
      createTransaction({
        id: 'tx_fam_carlos',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 1400,
        currency: 'HNL',
        categoryId: 'groceries',
        accountId: 'acc_bank',
        date: '2026-10-16',
        note: 'Despensa mensual',
        createdByUid: 'uid_carlos',
        createdByEmail: 'carlos@familia.hn',
        workspaceId: 'ws_shared_home',
      }),
      createTransaction({
        id: 'tx_other_workspace',
        type: TRANSACTION_TYPES.EXPENSE,
        amount: 5000,
        currency: 'HNL',
        categoryId: 'housing',
        accountId: 'acc_bank',
        date: '2026-10-16',
        note: 'Otro grupo familiar ajeno',
        createdByUid: 'uid_externo',
        createdByEmail: 'externo@otro.hn',
        workspaceId: 'ws_other_family',
      }),
    ];

    // 1. Lightweight O(1) index check
    const idx = buildWorkspaceTransactionIndex(state.transactions);
    assert.equal(idx.byWorkspace.get('ws_shared_home')?.length, 2);
    assert.equal(idx.byCreator.get('uid_maureen')?.length, 1);

    // 2. personalViewMode INACTIVE (false): shows ALL transactions in `ws_shared_home` (600 + 1400 = 2000), excluding `ws_other_family`
    const sharedAnalytics = computePeriodAnalytics(state, {
      period: 'all',
      personalViewMode: false,
      currentUid: 'uid_maureen',
      workspaceId: 'ws_shared_home',
    });
    assert.equal(sharedAnalytics.totalExpense, 2000);

    const sharedGroups = groupTransactionsByDay(state, {
      period: 'all',
      personalViewMode: false,
      currentUid: 'uid_maureen',
      workspaceId: 'ws_shared_home',
    });
    assert.equal(sharedGroups[0].items.length, 2);

    // 3. personalViewMode ACTIVE (true): shows ONLY transactions where `createdByUid === 'uid_maureen'` (600)
    const personalAnalytics = computePeriodAnalytics(state, {
      period: 'all',
      personalViewMode: true,
      currentUid: 'uid_maureen',
      workspaceId: 'ws_shared_home',
    });
    assert.equal(personalAnalytics.totalExpense, 600);

    const personalGroups = groupTransactionsByDay(state, {
      period: 'all',
      personalViewMode: true,
      currentUid: 'uid_maureen',
      workspaceId: 'ws_shared_home',
    });
    assert.equal(personalGroups[0].items.length, 1);
    assert.equal(personalGroups[0].items[0].createdByUid, 'uid_maureen');
    assert.equal(personalGroups[0].items[0].createdByEmail.split('@')[0], 'maureen');
  });

  it('queries Firestore transactions by workspaceId (all members when personalViewMode is false) and attaches workspaceId/createdByUid/createdByEmail on creation', async () => {
    const capturedWhereConstraints = [];
    const mockFirestoreDocs = [];

    const mockFirestoreModule = {
      collection: (_db, name) => ({ type: 'collection', name }),
      where: (field, op, value) => {
        const constraint = { field, op, value };
        capturedWhereConstraints.push(constraint);
        return constraint;
      },
      query: (col, ...constraints) => ({ col, constraints }),
      getDocs: async (q) => {
        const matched = mockFirestoreDocs.filter((docData) =>
          q.constraints.every((c) => docData[c.field] === c.value)
        );
        return {
          empty: matched.length === 0,
          docs: matched.map((d) => ({ id: d.id, data: () => d })),
        };
      },
      onSnapshot: (q, onNext) => {
        const matched = mockFirestoreDocs.filter((docData) =>
          q.constraints.every((c) => docData[c.field] === c.value)
        );
        onNext({
          empty: matched.length === 0,
          docs: matched.map((d) => ({ id: d.id, data: () => d })),
        });
        return () => {};
      },
      doc: (_db, col, id) => ({ col, id }),
      setDoc: async (ref, data) => {
        const idx = mockFirestoreDocs.findIndex((d) => d.id === ref.id);
        if (idx >= 0) {
          mockFirestoreDocs[idx] = { ...mockFirestoreDocs[idx], ...data };
        } else {
          mockFirestoreDocs.push({ ...data, id: ref.id });
        }
      },
      deleteDoc: async () => {},
    };

    const mockDb = { name: 'mock_firestore_db' };

    // 1. User A creates a transaction in shared workspace `ws_fam_hogar123`
    const userA = { uid: 'uid_ana', email: 'ana@familia.hn', displayName: 'Ana' };
    const profileA = createUserProfile({
      uid: 'uid_ana',
      email: 'ana@familia.hn',
      workspaceId: 'ws_fam_hogar123',
      personalViewMode: false,
    });

    const txA = await saveTransactionToWorkspace(
      {
        id: 'tx_shared_ana',
        type: 'expense',
        amount: 850,
        currency: 'HNL',
        categoryId: 'groceries',
        accountId: 'acc_bank',
        date: '2026-10-16',
        note: 'Supermercado La Colonia',
      },
      userA,
      profileA,
      { firestoreDb: mockDb, firestoreModule: mockFirestoreModule, storage: null }
    );

    assert.equal(txA.workspaceId, 'ws_fam_hogar123');
    assert.equal(txA.createdByUid, 'uid_ana');
    assert.equal(txA.createdByEmail, 'ana@familia.hn');

    // 2. User B creates a transaction in the same shared workspace `ws_fam_hogar123`
    const userB = { uid: 'uid_luis', email: 'luis@familia.hn', displayName: 'Luis' };
    const profileB = createUserProfile({
      uid: 'uid_luis',
      email: 'luis@familia.hn',
      workspaceId: 'ws_fam_hogar123',
      personalViewMode: false,
    });

    const txB = await saveTransactionToWorkspace(
      {
        id: 'tx_shared_luis',
        type: 'expense',
        amount: 420,
        currency: 'HNL',
        categoryId: 'utilities',
        accountId: 'acc_bank',
        date: '2026-10-16',
        note: 'Recibo de internet',
      },
      userB,
      profileB,
      { firestoreDb: mockDb, firestoreModule: mockFirestoreModule, storage: null }
    );

    assert.equal(txB.workspaceId, 'ws_fam_hogar123');
    assert.equal(txB.createdByUid, 'uid_luis');
    assert.equal(txB.createdByEmail, 'luis@familia.hn');

    // 3. Verify `buildWorkspaceTransactionsQuery` when personalViewMode is FALSE:
    // Must ONLY filter by `where("workspaceId", "==", currentUserProfile.workspaceId)` (no createdByUid constraint!)
    capturedWhereConstraints.length = 0;
    const sharedQuery = buildWorkspaceTransactionsQuery(mockDb, mockFirestoreModule, {
      workspaceId: profileB.workspaceId,
      personalViewMode: false,
      currentUid: userB.uid,
    });
    assert.equal(sharedQuery.constraints.length, 1);
    assert.deepEqual(sharedQuery.constraints[0], {
      field: 'workspaceId',
      op: '==',
      value: 'ws_fam_hogar123',
    });

    // 4. Verify `fetchWorkspaceTransactions` (`getDocs`) and `subscribeWorkspaceTransactions` (`onSnapshot`) for User B
    // when personalViewMode is FALSE -> returns BOTH Ana's and Luis's transactions!
    const fetchedShared = await fetchWorkspaceTransactions({
      workspaceId: profileB.workspaceId,
      personalViewMode: false,
      currentUid: userB.uid,
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage: null,
    });
    assert.equal(fetchedShared.length, 2);

    let snapshotShared = [];
    const unsubscribe = subscribeWorkspaceTransactions(
      {
        workspaceId: profileB.workspaceId,
        personalViewMode: false,
        currentUid: userB.uid,
        firestoreDb: mockDb,
        firestoreModule: mockFirestoreModule,
        storage: null,
      },
      (txs) => {
        snapshotShared = txs;
      }
    );
    assert.equal(snapshotShared.length, 2);
    unsubscribe();

    // 5. Verify when personalViewMode is TRUE -> queries by workspaceId AND createdByUid === currentUser.uid
    const fetchedPersonalB = await fetchWorkspaceTransactions({
      workspaceId: profileB.workspaceId,
      personalViewMode: true,
      currentUid: userB.uid,
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage: null,
    });
    assert.equal(fetchedPersonalB.length, 1);
    assert.equal(fetchedPersonalB[0].id, 'tx_shared_luis');
    assert.equal(fetchedPersonalB[0].createdByUid, 'uid_luis');
  });

  it('persists Local-First privacy consent and cleans up sensitive API keys & custom Firebase configs on signOut', async () => {
    const map = new Map();
    const storage = {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, val) => map.set(key, String(val)),
      removeItem: (key) => map.delete(key),
    };
    const authService = new FirebaseAuthProfileService(storage);
    await authService.init();

    // 1. Default privacy consent state is unaccepted until confirmed
    assert.equal(authService.getPrivacyConsent().accepted, false);
    const savedConsent = authService.savePrivacyConsent(true);
    assert.equal(savedConsent.accepted, true);
    assert.equal(authService.getPrivacyConsent().accepted, true);

    // 2. Sign in and store sensitive Gemini API Key + custom Firebase config in localStorage
    await authService.signInWithDemoMode();
    authService.geminiKeyStore.setApiKey('AIzaSySensitiveGeminiKey_999');
    await authService.updateFirebaseConfig({
      apiKey: 'AIzaSyCustomFirebaseKey_123',
      authDomain: 'custom-pisto.firebaseapp.com',
      projectId: 'custom-pisto',
    });
    storage.setItem('Pisto_open_finance_v1', JSON.stringify({ nonSensitiveLedger: true }));

    assert.equal(authService.geminiKeyStore.hasApiKey(), true);
    assert.equal(Boolean(storage.getItem('pisto_custom_firebase_config')), true);

    // 3. Signing out automatically wipes sensitive API keys and custom Firebase credentials while keeping Local-First ledger data intact
    await authService.signOut();
    assert.equal(authService.getCurrentUser(), null);
    assert.equal(authService.geminiKeyStore.hasApiKey(), false);
    assert.equal(authService.geminiKeyStore.getApiKey(), '');
    assert.equal(storage.getItem('pisto_custom_firebase_config'), null);
    assert.equal(storage.getItem('pisto_firebase_web_config_v1'), null);
    assert.equal(Boolean(storage.getItem('Pisto_open_finance_v1')), true);
  });

  it('configures GoogleAuthProvider with prompt=select_account, surfaces error.code & error.message on signInWithPopup failures, and syncs users/{uid} in Firestore', async () => {
    const map = new Map();
    const storage = {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, val) => map.set(key, String(val)),
      removeItem: (key) => map.delete(key),
    };
    const authService = new FirebaseAuthProfileService(storage);
    await authService.init();

    // 1. Verify `auth/configuration-not-found` error when Firebase Auth is not configured
    await assert.rejects(
      async () => authService.signInWithGoogle(),
      (err) => {
        assert.equal(err.code, 'auth/configuration-not-found');
        assert.ok(err.message.includes('auth/configuration-not-found'));
        return true;
      }
    );

    // 2. Verify `signInWithPopup` error diagnostics (`auth/unauthorized-domain`, `auth/popup-blocked`)
    let capturedCustomParams = null;
    let simulatedPopupError = null;
    const firestoreDocs = new Map();

    authService.firebaseAuth = { name: 'mock_firebase_auth' };
    authService.firestoreDb = { name: 'mock_firestore_db' };
    authService.firestoreModule = {
      doc: (_db, col, id) => ({ col, id, path: `${col}/${id}` }),
      getDoc: async (ref) => ({
        exists: () => firestoreDocs.has(ref.path),
        data: () => firestoreDocs.get(ref.path),
      }),
      setDoc: async (ref, data, options) => {
        const prev = firestoreDocs.get(ref.path) || {};
        firestoreDocs.set(ref.path, options?.merge ? { ...prev, ...data } : { ...data });
      },
    };
    authService.firebaseAuthModule = {
      GoogleAuthProvider: class MockGoogleAuthProvider {
        setCustomParameters(params) {
          capturedCustomParams = params;
        }
      },
      signInWithPopup: async () => {
        if (simulatedPopupError) {
          throw simulatedPopupError;
        }
        return {
          user: {
            uid: 'uid_google_101',
            displayName: 'Maureen Google',
            email: 'maureen.google@gmail.com',
            photoURL: 'https://lh3.googleusercontent.com/a/maureen',
          },
        };
      },
    };

    simulatedPopupError = Object.assign(new Error('This domain is not authorized for OAuth operations.'), {
      code: 'auth/unauthorized-domain',
    });
    await assert.rejects(
      async () => authService.signInWithGoogle(),
      (err) => {
        assert.equal(err.code, 'auth/unauthorized-domain');
        assert.ok(err.message.includes('[auth/unauthorized-domain]'));
        assert.ok(err.message.includes('This domain is not authorized for OAuth operations.'));
        return true;
      }
    );
    assert.deepEqual(capturedCustomParams, { prompt: 'select_account' });

    simulatedPopupError = Object.assign(new Error('Unable to establish a connection with the popup.'), {
      code: 'auth/popup-blocked',
    });
    await assert.rejects(
      async () => authService.signInWithGoogle(),
      (err) => {
        assert.equal(err.code, 'auth/popup-blocked');
        assert.ok(err.message.includes('[auth/popup-blocked]'));
        return true;
      }
    );

    // 3. Successful Google login creates `users/{user.uid}` in Firestore when missing
    simulatedPopupError = null;
    capturedCustomParams = null;
    const loginResult = await authService.signInWithGoogle();

    assert.deepEqual(capturedCustomParams, { prompt: 'select_account' });
    assert.equal(loginResult.user.uid, 'uid_google_101');
    assert.equal(loginResult.user.displayName, 'Maureen Google');
    assert.equal(loginResult.user.email, 'maureen.google@gmail.com');
    assert.equal(loginResult.user.photoURL, 'https://lh3.googleusercontent.com/a/maureen');

    const savedDoc = firestoreDocs.get('users/uid_google_101');
    assert.ok(savedDoc);
    assert.equal(savedDoc.uid, 'uid_google_101');
    assert.equal(savedDoc.displayName, 'Maureen Google');
    assert.equal(savedDoc.email, 'maureen.google@gmail.com');
    assert.equal(savedDoc.photoURL, 'https://lh3.googleusercontent.com/a/maureen');
    assert.ok(savedDoc.createdAt);
    assert.equal(savedDoc.workspaceId, 'uid_google_101');

    // 4. If `users/{user.uid}` exists in Firestore but is missing fields (e.g. photoURL or workspaceId), it updates them while preserving existing shared workspaceId
    firestoreDocs.set('users/uid_google_101', {
      uid: 'uid_google_101',
      email: 'maureen.google@gmail.com',
      workspaceId: 'ws_shared_family_99',
    });
    const reloginResult = await authService.signInWithGoogle();
    const updatedDoc = firestoreDocs.get('users/uid_google_101');
    assert.equal(updatedDoc.displayName, 'Maureen Google');
    assert.equal(updatedDoc.photoURL, 'https://lh3.googleusercontent.com/a/maureen');
    assert.ok(updatedDoc.createdAt);
    assert.equal(updatedDoc.workspaceId, 'ws_shared_family_99');
    assert.equal(reloginResult.profile.workspaceId, 'ws_shared_family_99');
  });

  it('supports Family Workspace Invite Code / Token system: Host token generation/regeneration, Guest joining by inviteCode, and leaving shared workspace', async () => {
    const map = new Map();
    const storage = {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, val) => map.set(key, String(val)),
      removeItem: (key) => map.delete(key),
    };

    const firestoreWorkspaces = new Map();
    const firestoreUsers = new Map();
    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ col, id, path: `${col}/${id}` }),
      getDoc: async (ref) => {
        const store = ref.col === 'workspaces' ? firestoreWorkspaces : firestoreUsers;
        return {
          exists: () => store.has(ref.id),
          data: () => store.get(ref.id),
        };
      },
      setDoc: async (ref, data, options) => {
        const store = ref.col === 'workspaces' ? firestoreWorkspaces : firestoreUsers;
        const prev = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...prev, ...data } : { ...data });
      },
      collection: (_db, name) => ({ name }),
      where: (field, op, value) => ({ field, op, value }),
      query: (colRef, ...constraints) => ({ colRef, constraints }),
      getDocs: async (q) => {
        const matched = [];
        for (const [id, docData] of firestoreWorkspaces.entries()) {
          if (q.constraints.every((c) => docData[c.field] === c.value)) {
            matched.push({ id, data: () => docData });
          }
        }
        return {
          empty: matched.length === 0,
          docs: matched,
        };
      },
    };
    const mockDb = { name: 'mock_firestore_db' };

    // 1. Host user signs in and generates a Family Workspace Invite Code (6-8 alphanumeric chars)
    const hostAuth = new FirebaseAuthProfileService(storage);
    await hostAuth.init();
    hostAuth.setFirebaseRuntimeForTesting({
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
    });
    const { user: hostUser } = await hostAuth.signInWithGoogle({
      email: 'host@familia.hn',
      name: 'Host Familiar',
    });

    const hostWs = await hostAuth.ensureOrGenerateWorkspaceToken({ regenerate: false });
    assert.equal(hostWs.workspaceId, hostUser.uid);
    assert.equal(hostWs.ownerUid, hostUser.uid);
    assert.match(hostWs.inviteCode, /^[A-Z0-9]{6,8}$/);
    assert.ok(hostWs.members.includes(hostUser.uid));
    assert.ok(hostWs.members.includes('host@familia.hn'));
    assert.ok(firestoreWorkspaces.has(hostUser.uid));

    // Regenerating the token produces a new valid 6-8 char alphanumeric inviteCode
    const regeneratedWs = await hostAuth.ensureOrGenerateWorkspaceToken({ regenerate: true });
    assert.match(regeneratedWs.inviteCode, /^[A-Z0-9]{6,8}$/);
    assert.equal(firestoreWorkspaces.get(hostUser.uid).inviteCode, regeneratedWs.inviteCode);

    // 2. Guest user signs in and attempts to join with an invalid token -> throws error
    const guestAuth = new FirebaseAuthProfileService(storage);
    await guestAuth.init();
    guestAuth.setFirebaseRuntimeForTesting({
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
    });
    const { user: guestUser } = await guestAuth.signInWithGoogle({
      email: 'invitado@familia.hn',
      name: 'Invitado Familiar',
    });

    await assert.rejects(
      async () => guestAuth.joinWorkspaceByInviteCode('INVALID99'),
      (err) => {
        assert.equal(err.message, 'Código de invitación no válido o expirado');
        return true;
      }
    );

    // 3. Guest joins using the Host's valid inviteCode
    const joinResult = await guestAuth.joinWorkspaceByInviteCode(regeneratedWs.inviteCode);
    assert.equal(joinResult.message, '¡Te has unido exitosamente al Espacio Familiar!');
    assert.equal(joinResult.profile.workspaceId, hostUser.uid);
    assert.ok(joinResult.workspace.members.includes(guestUser.uid));
    assert.ok(joinResult.workspace.members.includes('invitado@familia.hn'));
    assert.equal(firestoreUsers.get(guestUser.uid).workspaceId, hostUser.uid);

    // 4. Guest leaves the shared workspace -> resets workspaceId to guestUser.uid
    const leaveResult = await guestAuth.leaveSharedWorkspace();
    assert.equal(leaveResult.workspaceId, guestUser.uid);
    assert.equal(leaveResult.profile.workspaceId, guestUser.uid);
    assert.equal(firestoreUsers.get(guestUser.uid).workspaceId, guestUser.uid);
    assert.equal(firestoreWorkspaces.get(hostUser.uid).members.includes(guestUser.uid), false);
  });
});

describe('Account Archiving, Cascade Deletion (writeBatch) & Relational Integrity', () => {
  it('Option A (Archive Account): sets isArchived=true / status="archived", hides from active selectors, preserves historical transactions/reports, and supports unarchiving', async () => {
    const state = createSeedState();
    const initialAnalytics = computePeriodAnalytics(state, { period: 'all' });
    const cardTxBefore = getTransactionsByAccountId(state.transactions, 'acc_card');
    assert.ok(cardTxBefore.length > 0);

    const firestoreAccounts = new Map();
    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ col, id, path: `${col}/${id}` }),
      setDoc: async (ref, data, options) => {
        const prev = firestoreAccounts.get(ref.id) || {};
        firestoreAccounts.set(ref.id, options?.merge ? { ...prev, ...data } : { ...data });
      },
    };
    const mockDb = { name: 'mock_firestore_db' };

    // 1. Archive 'acc_card'
    const archiveRes = await archiveAccount('acc_card', state, {
      workspaceId: 'ws_default',
      currentUid: 'local_default_user',
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage: null,
    });

    assert.ok(archiveRes.account);
    assert.equal(archiveRes.account.isArchived, true);
    assert.equal(archiveRes.account.status, 'archived');
    assert.equal(archiveRes.preservedTxCount, cardTxBefore.length);
    assert.equal(firestoreAccounts.get('acc_card')?.isArchived, true);
    assert.equal(firestoreAccounts.get('acc_card')?.status, 'archived');

    // 2. Active account selectors exclude the archived account
    const activeAccounts = filterActiveAccounts(state.accounts);
    const archivedAccounts = filterArchivedAccounts(state.accounts);
    assert.equal(activeAccounts.some((a) => a.id === 'acc_card'), false);
    assert.equal(archivedAccounts.some((a) => a.id === 'acc_card'), true);

    // 3. View filter hides archived accounts by default and shows them when showArchived=true
    assert.equal(
      filterAccountsForView(state.accounts, false).some((a) => a.id === 'acc_card'),
      false
    );
    assert.equal(
      filterAccountsForView(state.accounts, true).some((a) => a.id === 'acc_card'),
      true
    );

    // 4. All historical transactions, budgets, and Dashboard analytics remain 100% intact
    const cardTxAfter = getTransactionsByAccountId(state.transactions, 'acc_card');
    assert.equal(cardTxAfter.length, cardTxBefore.length);
    const postArchiveAnalytics = computePeriodAnalytics(state, { period: 'all' });
    assert.equal(postArchiveAnalytics.totalIncome, initialAnalytics.totalIncome);
    assert.equal(postArchiveAnalytics.totalExpense, initialAnalytics.totalExpense);

    // 5. Unarchive / reactivate 'acc_card'
    const reactivatedRes = await unarchiveAccount('acc_card', state, {
      workspaceId: 'ws_default',
      currentUid: 'local_default_user',
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage: null,
    });
    assert.ok(reactivatedRes.account);
    assert.equal(reactivatedRes.account.isArchived, false);
    assert.equal(reactivatedRes.account.status, 'active');
    assert.equal(filterActiveAccounts(state.accounts).some((a) => a.id === 'acc_card'), true);
  });

  it('Option B (Cascade Delete with Firestore writeBatch): deletes account from accounts collection and all transactions where accountId === idDeLaCuenta', async () => {
    const state = createSeedState();
    const targetAccountId = 'acc_card';
    const associatedTxs = state.transactions.filter((tx) => tx.accountId === targetAccountId);
    assert.ok(associatedTxs.length > 0);

    const firestoreAccounts = new Map([
      ['acc_card', { id: 'acc_card', name: 'Tarjeta de Crédito', workspaceId: 'ws_default' }],
      ['acc_bank', { id: 'acc_bank', name: 'Cuenta Principal', workspaceId: 'ws_default' }],
    ]);
    const firestoreTransactions = new Map(
      state.transactions.map((tx) => [tx.id, { ...tx, workspaceId: 'ws_default' }])
    );

    const batchDeletedRefs = [];
    let batchCommitted = false;

    const mockFirestoreModule = {
      collection: (_db, name) => ({ name }),
      doc: (_db, col, id) => ({ col, id, path: `${col}/${id}` }),
      where: (field, op, value) => ({ field, op, value }),
      query: (colRef, ...constraints) => ({ colRef, constraints }),
      getDocs: async (q) => {
        const docs = [];
        for (const [id, data] of firestoreTransactions.entries()) {
          if (q.constraints.every((c) => data[c.field] === c.value)) {
            docs.push({
              id,
              ref: { col: 'transactions', id, path: `transactions/${id}` },
              data: () => data,
            });
          }
        }
        return {
          empty: docs.length === 0,
          docs,
        };
      },
      writeBatch: () => ({
        delete: (ref) => {
          batchDeletedRefs.push(ref);
          if (ref.col === 'accounts') {
            firestoreAccounts.delete(ref.id);
          } else if (ref.col === 'transactions') {
            firestoreTransactions.delete(ref.id);
          }
        },
        commit: async () => {
          batchCommitted = true;
        },
      }),
    };
    const mockDb = { name: 'mock_firestore_db' };

    const result = await deleteAccountWithCascade(targetAccountId, state, {
      workspaceId: 'ws_default',
      currentUid: 'local_default_user',
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage: null,
    });

    assert.equal(batchCommitted, true);
    assert.equal(result.deletedAccount?.id, 'acc_card');
    assert.equal(result.deletedTransactionsCount, associatedTxs.length);

    // Verify Firestore writeBatch deleted `accounts/acc_card` AND all `transactions` where `accountId === 'acc_card'`
    assert.equal(firestoreAccounts.has('acc_card'), false);
    assert.equal(firestoreAccounts.has('acc_bank'), true);
    assert.ok(batchDeletedRefs.some((r) => r.path === 'accounts/acc_card'));
    for (const tx of associatedTxs) {
      assert.equal(firestoreTransactions.has(tx.id), false);
      assert.ok(batchDeletedRefs.some((r) => r.path === `transactions/${tx.id}`));
    }

    // Verify local state also removed the account and its transactions
    assert.equal(state.accounts.some((a) => a.id === 'acc_card'), false);
    assert.equal(state.accounts.some((a) => a.id === 'acc_bank'), true);
    assert.equal(state.transactions.some((tx) => tx.accountId === 'acc_card'), false);
    assert.equal(typeof DeleteAccountModal, 'function');
  });
});

describe('AccountsView & ImportAccountModal Button Handler, Conditional Render & Multi-Env Fallback', () => {
  it('binds onClick to setIsImportAccountModalOpen(true), strips pointer-events-none/select-none on ancestors, and opens in local fallback mode without console.log', async () => {
    let closedCalled = 0;
    const toasts = [];
    const view = createAccountsView({
      showToast: (msg) => toasts.push(msg),
      onClose: () => {
        closedCalled += 1;
      },
    });

    assert.equal(IMPORT_ACCOUNT_BUTTON_ID, 'btn-import-account');
    assert.equal(IMPORT_ACCOUNT_BUTTON_LABEL, '➕ Importar Cuenta desde Imagen/PDF');
    assert.equal(view.isImportAccountModalOpen, false);

    // 1. Verify parent container class sanitization removes pointer-events-none and select-none
    const removedClasses = [];
    const mockParent = {
      classList: {
        remove: (...cls) => removedClasses.push(...cls),
      },
      style: { pointerEvents: 'none', userSelect: 'none' },
      parentElement: null,
    };
    const mockBtn = {
      classList: {
        remove: (...cls) => removedClasses.push(...cls),
      },
      style: { pointerEvents: 'none', userSelect: 'none' },
      parentElement: mockParent,
    };
    sanitizeClickableAncestors(mockBtn);
    assert.ok(removedClasses.includes('pointer-events-none'));
    assert.ok(removedClasses.includes('select-none'));
    assert.equal(mockBtn.style.pointerEvents, 'auto');
    assert.equal(mockParent.style.pointerEvents, 'auto');

    // 2. Verify opening modal synchronously without production env vars works and triggers local fallback
    view.setIsImportAccountModalOpen(true);
    assert.equal(view.isImportAccountModalOpen, true);
    assert.equal(getIsImportAccountModalOpen(), true);
    assert.equal(globalThis.__PISTO_IMPORT_ACCOUNT_MODAL_OPEN__, true);
    assert.ok(toasts.some((t) => t.includes('Agente ADK')));

    const demoData = view.modal.handleLoadDemoADK();
    assert.equal(demoData.bankName, 'Banco Atlántida');
    assert.equal(demoData.accountNumber, '213130058771');
    assert.equal(demoData.currentBalance, 3901.33);

    // 3. Verify conditional rendering markup and closing modal calls onClose
    assert.ok(renderAccountsViewTemplate(true).includes('data-rendered-component="ImportAccountModal"'));
    view.setIsImportAccountModalOpen(false);
    assert.equal(view.isImportAccountModalOpen, false);
    assert.equal(getIsImportAccountModalOpen(), false);
    assert.equal(closedCalled, 1);

    // 4. Verify anti-tree-shaking global registrations and zero console.log in Vanilla Stack files
    assert.equal(globalThis.__PISTO_ACCOUNTS_VIEW__, AccountsView);
    assert.equal(globalThis.__PISTO_IMPORT_ACCOUNT_MODAL__, ImportAccountModal);
    assert.equal(typeof openImportModal, 'function');
    assert.equal(typeof bindImportAccountTriggerButtons, 'function');

    const filesToCheck = [
      'index.html',
      'src/css/styles.css',
      'src/js/app.js',
      'src/js/services/firestore.js',
      'src/js/components/ImportAccountModal.js',
      'public/js/ui/accountsTab.js',
      'public/js/ui/importAccountModal.js',
    ];
    for (const relPath of filesToCheck) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      assert.ok(content.trim().length > 0, `Expected non-empty file: ${relPath}`);
      const codeWithoutComments = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        codeWithoutComments.includes('console.log('),
        false,
        `Expected no console.log in ${relPath}`
      );
    }
  });
});

describe('Smart Transaction Deduplication & Lightweight Firestore Cursor Pagination', () => {
  it('detects duplicate transactions (same accountId + same date + same amount + similar concept) and formats warning banner', async () => {
    const existingTransactions = [
      {
        id: 'tx_existing_colonia',
        accountId: 'acc_atlantida_1',
        date: '2026-10-21',
        amount: 1250.5,
        currency: 'HNL',
        type: 'expense',
        categoryId: 'cat_food',
        note: 'POS SUPERMERCADO LA COLONIA #12 TEGUCIGALPA',
      },
    ];

    assert.equal(
      normalizeTransactionConcept('Compra POS en Supermercado La Colonia #12'),
      'supermercado colonia 12'
    );
    assert.equal(
      isSimilarTransactionConcept('SUPERMERCADO LA COLONIA', 'POS SUPERMERCADO LA COLONIA #12'),
      true
    );
    assert.equal(formatDateDdMmYyyy('2026-10-21'), '21/10/2026');

    const checkResult = await checkAccountTransactionDuplicate(
      {
        accountId: 'acc_atlantida_1',
        date: '2026-10-21',
        amount: 1250.5,
        currency: 'HNL',
        concept: 'Supermercado La Colonia',
      },
      {
        accountId: 'acc_atlantida_1',
        transactions: existingTransactions,
      }
    );

    assert.equal(checkResult.isDuplicate, true);
    assert.equal(checkResult.duplicateTransaction.id, 'tx_existing_colonia');
    assert.equal(
      checkResult.warningMessage,
      '⚠️ Posible transacción duplicada detectada (Monto: L 1250.50, Fecha: 21/10/2026, Comercio: Supermercado La Colonia)'
    );
    assert.equal(
      DUPLICATE_TRANSACTION_OPTION_LABELS.OVERWRITE,
      '✏️ Sobreescribir / Actualizar Transacción Existente'
    );
    assert.equal(
      DUPLICATE_TRANSACTION_OPTION_LABELS.CREATE_NEW,
      '➕ Crear como Nueva Transacción'
    );
    assert.equal(DUPLICATE_TRANSACTION_OPTION_LABELS.SKIP, '🚫 Omitir');
  });

  it('executes all 3 user deduplication decisions (overwrite, create_new, skip) accurately in Firestore and local state', async () => {
    const state = createSeedState();
    const bankAcc = createAccount({
      id: 'acc_bac_hnl',
      name: 'BAC Credomatic — Ahorro',
      institution: 'BAC Credomatic',
      accountNumber: '99887766',
      type: 'bank',
      currency: 'HNL',
      initialBalance: 5000,
    });
    state.accounts.push(bankAcc);

    const existingTx = createTransaction({
      id: 'tx_dup_target',
      type: 'expense',
      amount: 450.0,
      currency: 'HNL',
      accountId: 'acc_bac_hnl',
      categoryId: 'cat_food',
      date: '2026-10-15',
      note: 'Espresso Americano',
    });
    state.transactions.push(existingTx);

    // 1. Test "skip" ("🚫 Omitir")
    const skipRes = await resolveDuplicateTransactionAction({
      action: DUPLICATE_TRANSACTION_ACTIONS.SKIP,
      candidateTx: {
        type: 'expense',
        amount: 450.0,
        currency: 'HNL',
        accountId: 'acc_bac_hnl',
        categoryId: 'cat_food',
        date: '2026-10-15',
        note: 'Espresso Americano Mall',
      },
      existingTx,
      state,
    });
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.savedTransaction, null);
    assert.equal(state.transactions.filter((t) => t.accountId === 'acc_bac_hnl').length, 1);

    // 2. Test "overwrite" ("✏️ Sobreescribir / Actualizar Transacción Existente")
    const overwriteRes = await resolveDuplicateTransactionAction({
      action: DUPLICATE_TRANSACTION_ACTIONS.OVERWRITE,
      candidateTx: {
        type: 'expense',
        amount: 450.0,
        currency: 'HNL',
        accountId: 'acc_bac_hnl',
        categoryId: 'cat_food',
        date: '2026-10-15',
        note: 'Espresso Americano Actualizado',
      },
      existingTx,
      state,
    });
    assert.equal(overwriteRes.overwritten, true);
    assert.equal(overwriteRes.savedTransaction.id, 'tx_dup_target');
    assert.equal(
      state.transactions.find((t) => t.id === 'tx_dup_target').note,
      'Espresso Americano Actualizado'
    );
    assert.equal(state.transactions.filter((t) => t.accountId === 'acc_bac_hnl').length, 1);

    // 3. Test "create_new" ("➕ Crear como Nueva Transacción")
    const createNewRes = await resolveDuplicateTransactionAction({
      action: DUPLICATE_TRANSACTION_ACTIONS.CREATE_NEW,
      candidateTx: {
        type: 'expense',
        amount: 450.0,
        currency: 'HNL',
        accountId: 'acc_bac_hnl',
        categoryId: 'cat_food',
        date: '2026-10-15',
        note: 'Espresso Americano Segunda Compra',
      },
      existingTx,
      state,
    });
    assert.equal(createNewRes.action, DUPLICATE_TRANSACTION_ACTIONS.CREATE_NEW);
    assert.equal(createNewRes.skipped, false);
    assert.equal(createNewRes.overwritten, false);
    assert.notEqual(createNewRes.savedTransaction.id, 'tx_dup_target');
    assert.equal(state.transactions.filter((t) => t.accountId === 'acc_bac_hnl').length, 2);

    // 4. Test batch import deduplication in persistImportedAccountAndTransactions
    const importRes = await persistImportedAccountAndTransactions(
      {
        bankName: 'BAC Credomatic',
        accountType: 'Ahorro',
        accountNumber: '99887766',
        currency: 'HNL',
        currentBalance: 5000,
        detectedTransactions: [
          {
            date: '2026-10-15',
            concept: 'Espresso Americano Actualizado',
            amount: 450.0,
            type: 'expense',
            duplicateId: 'tx_dup_target',
            duplicateAction: DUPLICATE_TRANSACTION_ACTIONS.OVERWRITE,
          },
          {
            date: '2026-10-15',
            concept: 'Espresso Americano Segunda Compra',
            amount: 450.0,
            type: 'expense',
            duplicateId: createNewRes.savedTransaction.id,
            duplicateAction: DUPLICATE_TRANSACTION_ACTIONS.SKIP,
          },
        ],
      },
      {
        appState: state,
        workspaceId: 'ws_default',
      }
    );
    assert.equal(importRes.accountUpdated, true);
    assert.equal(importRes.overwrittenTransactions.length, 1);
    assert.equal(importRes.skippedTransactions.length, 1);
    assert.equal(importRes.createdTransactions.length, 0);
  });

  it('supports lightweight Firestore cursor pagination (limit + startAfter) and normalized document schema', async () => {
    assert.deepEqual(FIRESTORE_COLLECTIONS, {
      ACCOUNTS: 'accounts',
      TRANSACTIONS: 'transactions',
      WORKSPACES: 'workspaces',
      USERS: 'users',
    });

    const normalized = normalizeFirestoreDocument(FIRESTORE_COLLECTIONS.TRANSACTIONS, {
      id: 'tx_100',
      accountId: 'acc_1',
      categoryId: 'cat_food',
      type: 'expense',
      amount: 250.75,
      currency: 'HNL',
      date: '2026-10-21',
      note: 'Supermercado',
    });
    assert.equal(normalized.id, 'tx_100');
    assert.equal(normalized.amount, 250.75);
    assert.equal(normalized.date, '2026-10-21');

    const appliedConstraints = [];
    const mockDocs = [
      {
        id: 'doc_1',
        data: () => ({
          accountId: 'acc_1',
          categoryId: 'cat_food',
          type: 'expense',
          amount: 100,
          currency: 'HNL',
          date: '2026-10-21',
        }),
      },
      {
        id: 'doc_2',
        data: () => ({
          accountId: 'acc_1',
          categoryId: 'cat_food',
          type: 'expense',
          amount: 200,
          currency: 'HNL',
          date: '2026-10-20',
        }),
      },
    ];
    const page = await queryCollectionWithCursor({
      firestoreDb: { name: 'mock-db' },
      firestoreModule: {
        collection: (_db, col) => ({ col }),
        where: (f, op, v) => ({ type: 'where', f, op, v }),
        orderBy: (f, d) => ({ type: 'orderBy', f, d }),
        startAfter: (cursor) => ({ type: 'startAfter', cursor }),
        limit: (n) => ({ type: 'limit', n }),
        query: (_ref, ...constraints) => {
          appliedConstraints.push(...constraints);
          return { constraints };
        },
        getDocs: async () => ({ docs: mockDocs }),
      },
      collectionName: FIRESTORE_COLLECTIONS.TRANSACTIONS,
      workspaceId: 'ws_default',
      accountId: 'acc_1',
      pageSize: 2,
      cursor: { id: 'doc_0' },
    });

    assert.equal(page.items.length, 2);
    assert.equal(page.hasMore, true);
    assert.equal(page.nextCursor, mockDocs[1]);
    assert.ok(appliedConstraints.some((c) => c.type === 'startAfter'));
    assert.ok(appliedConstraints.some((c) => c.type === 'limit' && c.n === 2));
  });
});

describe('Primer Inicio / Onboarding Wizard & Clean Database Initialization (Vanilla JS)', () => {
  it('detects first-time users (hasCompletedOnboarding false/missing), cleans workspace (0 accounts, 0 transactions, 0 budgets), and launches the 4-step OnboardingWizard', async () => {
    const map = new Map();
    const storage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };

    const firestoreStores = {
      users: new Map(),
      accounts: new Map([
        ['acc_seed_1', { id: 'acc_seed_1', workspaceId: 'ws_uid_new_user_1' }],
      ]),
      transactions: new Map([
        ['tx_seed_1', { id: 'tx_seed_1', workspaceId: 'ws_uid_new_user_1' }],
      ]),
      budgets: new Map([
        ['bud_seed_1', { id: 'bud_seed_1', workspaceId: 'ws_uid_new_user_1' }],
      ]),
    };

    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ col, id, path: `${col}/${id}` }),
      getDoc: async (ref) => {
        const store = firestoreStores[ref.col] || new Map();
        return {
          exists: () => store.has(ref.id),
          data: () => store.get(ref.id),
        };
      },
      setDoc: async (ref, data, options) => {
        const store = firestoreStores[ref.col] || new Map();
        const prev = store.get(ref.id) || {};
        store.set(ref.id, options?.merge ? { ...prev, ...data } : { ...data });
      },
      collection: (_db, name) => ({ name }),
      where: (field, op, value) => ({ field, op, value }),
      query: (colRef, ...constraints) => ({ colRef, constraints }),
      getDocs: async (q) => {
        const store = firestoreStores[q.colRef.name] || new Map();
        const docs = [];
        for (const [id, data] of store.entries()) {
          if (q.constraints.every((c) => data[c.field] === c.value)) {
            docs.push({
              id,
              ref: { col: q.colRef.name, id, path: `${q.colRef.name}/${id}` },
              data: () => data,
            });
          }
        }
        return { empty: docs.length === 0, docs };
      },
      writeBatch: () => ({
        delete: (ref) => {
          firestoreStores[ref.col]?.delete(ref.id);
        },
        commit: async () => {},
      }),
    };
    const mockDb = { name: 'mock_firestore_db' };

    const authService = new FirebaseAuthProfileService(storage);
    await authService.init();
    authService.setFirebaseRuntimeForTesting({
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
    });

    // 1. Register a brand-new user -> users/{uid} has hasCompletedOnboarding: false
    const { user, profile } = await authService.signInOrRegisterWithEmail({
      isRegister: true,
      name: 'Nuevo Usuario Honduras',
      email: 'nuevo@pisto.hn',
      password: 'Password123!',
    });

    assert.equal(profile.hasCompletedOnboarding, false);
    assert.equal(shouldTriggerOnboarding(profile), true);
    assert.equal(shouldTriggerOnboarding({ uid: 'u1' }), true);
    assert.equal(shouldTriggerOnboarding({ uid: 'u1', hasCompletedOnboarding: true }), false);

    // 2. Start with a state that has demo accounts, transactions, and budgets
    const state = createSeedState();
    assert.ok(state.accounts.length > 0);
    assert.ok(state.transactions.length > 0);
    assert.ok(Object.keys(state.budgets).length > 0);

    let completedPayload = null;
    const wizard = createOnboardingWizard({
      authService,
      getState: () => state,
      onComplete: (payload) => {
        completedPayload = payload;
      },
    });

    // Force workspaceId to match the seeded mock Firestore docs to verify Firestore cleanup as well
    profile.workspaceId = 'ws_uid_new_user_1';
    const checkRes = await wizard.checkAndStartForUser(user, profile, {
      state,
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage,
    });

    assert.equal(checkRes.triggered, true);
    assert.equal(checkRes.cleaned, true);
    assert.equal(wizard.isOpen, true);
    assert.equal(wizard.currentStepIndex, 0);

    // Verify 0 accounts, 0 transactions, 0 budgets in both local state and Firestore
    assert.equal(state.accounts.length, 0);
    assert.equal(state.transactions.length, 0);
    assert.deepEqual(state.budgets, {});
    assert.equal(firestoreStores.accounts.size, 0);
    assert.equal(firestoreStores.transactions.size, 0);
    assert.equal(firestoreStores.budgets.size, 0);

    // Verify createCleanWorkspaceState helper also produces 0 accounts, 0 transactions, 0 budgets
    const cleanHelperState = createCleanWorkspaceState({
      baseCurrency: 'HNL',
      workspaceId: profile.workspaceId,
      currentUid: user.uid,
    });
    assert.equal(cleanHelperState.accounts.length, 0);
    assert.equal(cleanHelperState.transactions.length, 0);
    assert.deepEqual(cleanHelperState.budgets, {});

    // 3. Verify all 4 Wizard Steps content & navigation
    assert.equal(ONBOARDING_STEPS.length, 4);
    assert.equal(ONBOARDING_STEPS[0].title, '👋 ¡Bienvenido a Pisto!');
    assert.equal(
      ONBOARDING_STEPS[0].description,
      'Tu plataforma de control financiero personal y familiar, privada y 100% adaptada a Honduras.'
    );
    const step1Html = renderOnboardingStepMarkup(0, {
      selectedCurrency: wizard.selectedCurrency,
      selectedCountry: wizard.selectedCountry,
    });
    assert.ok(step1Html.includes('👋 ¡Bienvenido a Pisto!'));
    assert.ok(step1Html.includes('onboarding-country-select'));
    assert.ok(step1Html.includes('onboarding-currency-select'));
    assert.equal(wizard.selectedCurrency, 'HNL');
    assert.equal(wizard.selectedCountry, 'HN');

    // Step 2: "💳 Cuentas y Metas"
    wizard.nextStep();
    assert.equal(wizard.currentStepIndex, 1);
    assert.equal(ONBOARDING_STEPS[1].title, '💳 Cuentas y Metas');
    assert.ok(ONBOARDING_STEPS[1].description.includes('Banco Atlántida, BAC, Ficohsa'));
    const step2Html = wizard.render();
    assert.ok(step2Html.includes('💳 Cuentas y Metas'));

    // Step 3: "📊 Transacciones y Espacio Familiar"
    wizard.nextStep();
    assert.equal(wizard.currentStepIndex, 2);
    assert.equal(ONBOARDING_STEPS[2].title, '📊 Transacciones y Espacio Familiar');
    assert.ok(ONBOARDING_STEPS[2].description.includes('Token Único de Invitación'));
    const step3Html = wizard.render();
    assert.ok(step3Html.includes('📊 Transacciones y Espacio Familiar'));

    // Step 4: "🔒 Tus datos son tuyos" + primary button "🚀 Comenzar a usar Pisto"
    wizard.nextStep();
    assert.equal(wizard.currentStepIndex, 3);
    assert.equal(ONBOARDING_STEPS[3].title, '🔒 Tus datos son tuyos');
    assert.ok(ONBOARDING_STEPS[3].description.includes('Local-First'));
    assert.ok(ONBOARDING_STEPS[3].description.includes('Gemini API Key'));
    const step4Html = wizard.render();
    assert.ok(step4Html.includes('🔒 Tus datos son tuyos'));
    assert.ok(step4Html.includes(ONBOARDING_FINISH_BUTTON_ID));
    assert.ok(step4Html.includes(ONBOARDING_FINISH_BUTTON_LABEL));

    // 4. Finish Wizard -> closes modal, updates Firestore users/{uid} hasCompletedOnboarding: true
    const finishedProfile = await wizard.finish({
      firestoreDb: mockDb,
      firestoreModule: mockFirestoreModule,
      storage,
    });

    assert.equal(wizard.isOpen, false);
    assert.equal(finishedProfile.hasCompletedOnboarding, true);
    assert.equal(finishedProfile.defaultCurrency, 'HNL');
    assert.equal(finishedProfile.country, 'HN');
    assert.equal(firestoreStores.users.get(user.uid)?.hasCompletedOnboarding, true);
    assert.equal(shouldTriggerOnboarding(finishedProfile), false);
    assert.ok(completedPayload);
    assert.equal(completedPayload.hasCompletedOnboarding, true);

    // 5. Verify Empty State markup contains highlighted primary action buttons
    const emptyStateHtml = renderDashboardEmptyStateMarkup({
      archivedCount: 0,
      baseCurrency: 'HNL',
    });
    assert.ok(emptyStateHtml.includes(EMPTY_STATE_CTA_LABELS.CREATE_FIRST_ACCOUNT));
    assert.ok(emptyStateHtml.includes(EMPTY_STATE_CTA_LABELS.IMPORT_WITH_IMAGE_PDF));
    assert.ok(emptyStateHtml.includes('➕ Crear Primera Cuenta'));
    assert.ok(emptyStateHtml.includes('📷 Importar con Imagen/PDF'));
    assert.ok(emptyStateHtml.includes('onboarding-cta-highlight'));

    // 6. Verify zero console.log in OnboardingWizard and refactored CSS/JS files
    const onboardingFiles = [
      'src/js/components/OnboardingWizard.js',
      'public/js/ui/onboardingWizard.js',
      'public/js/services/authProfileService.js',
      'public/js/repositories/storageRepository.js',
      'src/css/styles.css',
      'public/css/index.css',
    ];
    for (const relPath of onboardingFiles) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

describe('Dashboard Global Metrics Zero Reset, Residual Cleanup & Safe Savings Rate (src/js/services/dashboard.js)', () => {
  it('initializes Dashboard KPIs in strict zero (L 0.00, + L 0.00, - L 0.00, 0%) in Firestore and UI, purges residual transactions, and prevents division-by-zero (-4397%)', async () => {
    const fs = await import('node:fs/promises');
    const {
      ZERO_DASHBOARD_METRICS,
      calculateSafeSavingsRate,
      recalculateDashboardMetrics,
      resetGlobalDashboardMetricsToZero,
      initializeDashboardStateForNewUser,
      purgeResidualTransactionsFromWorkspace,
    } = await import('../src/js/services/dashboard.js');

    // 1. Safe Savings Rate guard: totalIncome === 0 must strictly return 0 (never -4397% or -Infinity)
    assert.equal(calculateSafeSavingsRate(0, 0, false), 0);
    assert.equal(calculateSafeSavingsRate(0, 4397, true), 0);
    assert.equal(calculateSafeSavingsRate(0, 1250.5, true), 0);
    assert.equal(calculateSafeSavingsRate(-100, 500, true), 0);
    assert.equal(calculateSafeSavingsRate(10000, 2500, true), 75);

    // 2. Recalculate metrics when state still holds demo seed records for an authenticated workspace
    const dirtyState = createSeedState();
    dirtyState.settings.workspaceId = 'ws_uid_nuevo_usuario';
    dirtyState.settings.currentUid = 'uid_nuevo_usuario';
    dirtyState.settings.baseCurrency = 'HNL';

    const recalcBeforeCleanup = recalculateDashboardMetrics(dirtyState, {
      workspaceId: 'ws_uid_nuevo_usuario',
      currentUid: 'uid_nuevo_usuario',
      baseCurrency: 'HNL',
    });
    assert.equal(recalcBeforeCleanup.totalIncludedBalance, 0);
    assert.equal(recalcBeforeCleanup.totalIncome, 0);
    assert.equal(recalcBeforeCleanup.totalExpenses, 0);
    assert.equal(recalcBeforeCleanup.savingsRate, 0);
    assert.equal(recalcBeforeCleanup.savingsRatePct, 0);
    assert.equal(recalcBeforeCleanup.patrimonioLabel, 'L 0.00');
    assert.equal(recalcBeforeCleanup.ingresosLabel, '+ L 0.00');
    assert.equal(recalcBeforeCleanup.gastosLabel, '- L 0.00');
    assert.equal(recalcBeforeCleanup.tasaAhorroLabel, '0%');

    // Also verify computeAccountsSummary & computePeriodAnalytics in financeService.js
    const summaryFromFinance = computeAccountsSummary(dirtyState);
    const analyticsFromFinance = computePeriodAnalytics(dirtyState);
    assert.equal(summaryFromFinance.totalIncludedBalance, 0);
    assert.equal(analyticsFromFinance.totalIncome, 0);
    assert.equal(analyticsFromFinance.totalExpense, 0);
    assert.equal(analyticsFromFinance.savingsRatePct, 0);

    // Verify computePeriodAnalytics when user has an expense but 0 income (e.g. L 43.97 expense, L 0.00 income)
    const expenseOnlyState = {
      settings: {
        baseCurrency: 'HNL',
        periodFilter: 'all',
        workspaceId: 'ws_uid_nuevo_usuario',
        currentUid: 'uid_nuevo_usuario',
      },
      accounts: [
        createAccount({
          id: 'acc_user_real_1',
          name: 'Cuenta BAC',
          type: 'bank',
          currency: 'HNL',
          initialBalance: 0,
          workspaceId: 'ws_uid_nuevo_usuario',
          createdByUid: 'uid_nuevo_usuario',
        }),
      ],
      categories: dirtyState.categories,
      budgets: {},
      transactions: [
        createTransaction({
          id: 'tx_user_real_1',
          type: 'expense',
          amount: 4397,
          currency: 'HNL',
          categoryId: 'cat_food',
          accountId: 'acc_user_real_1',
          date: '2026-10-21',
          note: 'Supermercado',
          workspaceId: 'ws_uid_nuevo_usuario',
          createdByUid: 'uid_nuevo_usuario',
        }),
      ],
    };
    const expenseOnlyAnalytics = computePeriodAnalytics(expenseOnlyState);
    const expenseOnlyRecalc = recalculateDashboardMetrics(expenseOnlyState);
    assert.equal(expenseOnlyAnalytics.totalIncome, 0);
    assert.equal(expenseOnlyAnalytics.totalExpense, 4397);
    assert.equal(expenseOnlyAnalytics.savingsRatePct, 0);
    assert.equal(expenseOnlyRecalc.savingsRate, 0);
    assert.equal(expenseOnlyRecalc.tasaAhorroLabel, '0%');

    // 3. Verify resetGlobalDashboardMetricsToZero / initializeDashboardStateForNewUser in Firestore & DOM
    const domElements = {
      'kpi-total-balance': { textContent: '$999.99' },
      'kpi-period-income': { textContent: '+$500.00' },
      'kpi-period-expense': { textContent: '-$250.00' },
      'kpi-savings-rate': { textContent: '-4397%' },
    };
    const mockDoc = {
      getElementById(id) {
        return domElements[id] || null;
      },
    };

    const firestoreStores = {
      users: new Map(),
      workspaces: new Map(),
      accounts: new Map([
        ['acc_seed_residual', { id: 'acc_seed_residual', workspaceId: 'ws_uid_nuevo_usuario' }],
      ]),
      transactions: new Map([
        ['tx_seed_1', { id: 'tx_seed_1', workspaceId: 'ws_uid_nuevo_usuario', amount: 1850 }],
      ]),
      budgets: new Map(),
    };

    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ col, id }),
      getDoc: async (ref) => ({
        exists: () => firestoreStores[ref.col]?.has(ref.id) || false,
        data: () => firestoreStores[ref.col]?.get(ref.id) || null,
      }),
      setDoc: async (ref, data, opts) => {
        const prev = opts?.merge ? firestoreStores[ref.col]?.get(ref.id) || {} : {};
        firestoreStores[ref.col]?.set(ref.id, { ...prev, ...data });
      },
      collection: (_db, col) => ({ col }),
      where: (field, op, val) => ({ field, op, val }),
      query: (colRef, ...conds) => ({ col: colRef.col, conds }),
      getDocs: async (q) => {
        const store = firestoreStores[q.col] || new Map();
        const docs = [];
        for (const [id, data] of store.entries()) {
          const matches = (q.conds || []).every((c) => data[c.field] === c.val);
          if (matches) {
            docs.push({
              id,
              ref: { col: q.col, id },
              data: () => data,
            });
          }
        }
        return { empty: docs.length === 0, docs };
      },
      writeBatch: () => {
        const ops = [];
        return {
          delete: (ref) => ops.push(ref),
          commit: async () => {
            for (const r of ops) {
              firestoreStores[r.col]?.delete(r.id);
            }
          },
        };
      },
    };

    const resetMetrics = await initializeDashboardStateForNewUser({
      workspaceId: 'ws_uid_nuevo_usuario',
      uid: 'uid_nuevo_usuario',
      baseCurrency: 'HNL',
      state: dirtyState,
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      docRef: mockDoc,
    });

    assert.equal(resetMetrics.patrimonioLabel, ZERO_DASHBOARD_METRICS.patrimonioLabel);
    assert.equal(resetMetrics.ingresosLabel, ZERO_DASHBOARD_METRICS.ingresosLabel);
    assert.equal(resetMetrics.gastosLabel, ZERO_DASHBOARD_METRICS.gastosLabel);
    assert.equal(resetMetrics.tasaAhorroLabel, ZERO_DASHBOARD_METRICS.tasaAhorroLabel);

    // Check strict UI strings:
    assert.equal(domElements['kpi-total-balance'].textContent, 'L 0.00');
    assert.equal(domElements['kpi-period-income'].textContent, '+ L 0.00');
    assert.equal(domElements['kpi-period-expense'].textContent, '- L 0.00');
    assert.equal(domElements['kpi-savings-rate'].textContent, '0%');

    // Check Firestore persistence of zero metrics and residual transaction cleanup:
    assert.equal(firestoreStores.transactions.size, 0);
    assert.equal(firestoreStores.accounts.size, 0);
    const wsDoc = firestoreStores.workspaces.get('ws_uid_nuevo_usuario');
    assert.ok(wsDoc?.dashboardMetrics);
    assert.equal(wsDoc.dashboardMetrics.patrimonioEnCuentas, 'L 0.00');
    assert.equal(wsDoc.dashboardMetrics.ingresosDelPeriodo, '+ L 0.00');
    assert.equal(wsDoc.dashboardMetrics.gastosDelPeriodo, '- L 0.00');
    assert.equal(wsDoc.dashboardMetrics.tasaDeAhorro, '0%');

    // Check zero console.log in dashboard service files
    for (const relPath of [
      'src/js/services/dashboard.js',
      'public/js/services/dashboard.js',
      'public/js/services/financeService.js',
      'public/js/app.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

describe('22. Extracción e Importación Masiva en Lote (Array/Batch) de Cuentas y Tarjetas', () => {
  it('valida el esquema Genkit/Gemini Vision (accountsArray), sanitiza comas y normaliza LPS -> HNL / USD', async () => {
    const {
      ACCOUNT_EXTRACTOR_SYSTEM_PROMPT,
      EXTRACTED_ACCOUNT_JSON_SCHEMA,
      BATCH_DEMO_PRODUCTS_SUMMARY,
      validateExtractedAccount,
      parseBatchAccountsFromTextFallback,
      ExtractedBatchAccountsSchema,
    } = await import('../src/js/services/accountExtractor.js');

    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('accountsArray'));
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.properties.accountsArray);
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.required.includes('accountsArray'));

    const parsed = ExtractedBatchAccountsSchema.parse({
      bankName: 'BAC Credomatic',
      accountsArray: [
        {
          accountType: 'HN - CUENTA BANCARIA',
          accountNumber: '726935871',
          currency: 'LPS',
          currentBalance: '401.28',
          isCreditCard: false,
        },
        {
          accountType: 'HN - CUENTA BANCARIA',
          accountNumber: '751666931',
          currency: '$',
          currentBalance: '3,705.95',
          isCreditCard: false,
        },
        {
          accountType: 'HN - Negocio Lempiras',
          accountNumber: '758886371',
          currency: 'LPS',
          currentBalance: '5,963.18',
          isCreditCard: false,
        },
        {
          accountType: 'AMERICAN EXPRESS',
          accountNumber: '3244',
          currency: 'LPS',
          currentBalance: '8,154.03',
          isCreditCard: true,
        },
      ],
    });

    assert.equal(parsed.bankName, 'BAC Credomatic');
    assert.equal(parsed.accountsArray.length, 4);
    assert.equal(parsed.accountsArray[0].currency, 'HNL');
    assert.equal(parsed.accountsArray[0].currentBalance, 401.28);
    assert.equal(parsed.accountsArray[1].currency, 'USD');
    assert.equal(parsed.accountsArray[1].currentBalance, 3705.95);
    assert.equal(parsed.accountsArray[2].currentBalance, 5963.18);
    assert.equal(parsed.accountsArray[3].isCreditCard, true);
    assert.equal(parsed.accountsArray[3].accountNumber, '3244');
    assert.equal(parsed.accountsArray[3].currentBalance, 8154.03);

    assert.equal(BATCH_DEMO_PRODUCTS_SUMMARY.accountsArray.length, 4);

    const ocrBatch = parseBatchAccountsFromTextFallback(`
      BAC Credomatic - Resumen de Productos
      Cuentas Bancarias
      HN - CUENTA BANCARIA 726935871 LPS 401.28
      HN - CUENTA BANCARIA 751666931 USD 3,705.95
      HN - Negocio Lempiras 758886371 LPS 5,963.18
      Tarjetas de crédito
      AMERICAN EXPRESS *3244 LPS 8,154.03
    `);
    const validatedOcr = validateExtractedAccount(ocrBatch);
    assert.equal(validatedOcr.bankName, 'BAC Credomatic');
    assert.equal(validatedOcr.accountsArray.length, 4);
    assert.equal(validatedOcr.accountsArray[1].currency, 'USD');
    assert.equal(validatedOcr.accountsArray[1].currentBalance, 3705.95);
    assert.equal(validatedOcr.accountsArray[3].isCreditCard, true);
  });

  it('renderiza filas editables con checkboxes y Seleccionar / Deseleccionar todas en BatchAccountsModal', async () => {
    const {
      BatchAccountsModal,
      formatBatchAccountRowSummary,
      renderBatchAccountsRowsMarkup,
    } = await import('../src/js/components/BatchAccountsModal.js');
    const { BATCH_DEMO_PRODUCTS_SUMMARY } = await import('../src/js/services/accountExtractor.js');

    const summaries = BATCH_DEMO_PRODUCTS_SUMMARY.accountsArray.map((item) =>
      formatBatchAccountRowSummary(item)
    );
    assert.deepEqual(summaries, [
      '[x] HN - CUENTA BANCARIA | N.° 726935871 | 401.28 HNL',
      '[x] HN - CUENTA BANCARIA | N.° 751666931 | 3,705.95 USD',
      '[x] HN - Negocio Lempiras | N.° 758886371 | 5,963.18 HNL',
      '[x] AMERICAN EXPRESS | N.° 3244 | 8,154.03 HNL',
    ]);

    const modal = new BatchAccountsModal({
      getState: () => ({
        accounts: [{ id: 'acc_existing', accountNumber: '726935871' }],
      }),
    });

    modal.loadBatchPayload(BATCH_DEMO_PRODUCTS_SUMMARY);
    assert.equal(modal.rows.length, 4);
    assert.equal(modal.rows[0].alreadyExists, true);
    assert.equal(modal.rows[1].alreadyExists, false);

    // Edit row 1 fields before confirming
    modal.updateRowField(1, 'accountType', 'HN - Cuenta Dólares');
    modal.updateRowField(1, 'currentBalance', '4,250.50');
    assert.equal(modal.rows[1].accountType, 'HN - Cuenta Dólares');
    assert.equal(modal.rows[1].currentBalance, 4250.5);

    // Toggle Select / Deselect All
    modal.toggleSelectAll(false);
    assert.equal(modal.rows.every((r) => r.selected === false), true);
    modal.toggleSelectAll(true);
    assert.equal(modal.rows.every((r) => r.selected === true), true);

    const htmlMarkup = renderBatchAccountsRowsMarkup(modal.rows);
    assert.ok(htmlMarkup.includes('data-batch-row-type="0"'));
    assert.ok(htmlMarkup.includes('data-batch-row-number="1"'));
    assert.ok(htmlMarkup.includes('data-batch-row-currency="2"'));
    assert.ok(htmlMarkup.includes('data-batch-row-balance="3"'));
  });

  it('ejecuta writeBatch atómico en Firestore, omite números de cuenta duplicados y muestra el toast exacto', async () => {
    const fs = await import('node:fs/promises');
    const {
      saveBatchAccountsToFirestore,
      formatBatchAccountsToastMessage,
      BATCH_DEMO_PRODUCTS_SUMMARY,
    } = await import('../src/js/services/accountExtractor.js');

    const firestoreAccountsStore = new Map([
      [
        'acc_dup_726935871',
        {
          id: 'acc_dup_726935871',
          workspaceId: 'ws_batch_test',
          accountNumber: '726935871',
          name: 'BAC Credomatic - HN - CUENTA BANCARIA',
          currency: 'HNL',
        },
      ],
    ]);

    let writeBatchCommitCalls = 0;
    const mockFirestoreModule = {
      collection: (_db, col) => ({ col }),
      where: (field, op, val) => ({ field, op, val }),
      query: (colRef, ...conds) => ({ col: colRef.col, conds }),
      getDocs: async (q) => {
        const docs = [];
        for (const [id, data] of firestoreAccountsStore.entries()) {
          const matches = (q.conds || []).every((c) => data[c.field] === c.val);
          if (matches) {
            docs.push({ id, data: () => data });
          }
        }
        return { empty: docs.length === 0, docs };
      },
      doc: (_db, col, id) => ({ col, id }),
      writeBatch: () => {
        const stagedWrites = [];
        return {
          set: (ref, payload) => {
            stagedWrites.push({ ref, payload });
          },
          commit: async () => {
            writeBatchCommitCalls += 1;
            for (const op of stagedWrites) {
              firestoreAccountsStore.set(op.ref.id, op.payload);
            }
          },
        };
      },
    };

    const localState = {
      userProfile: { uid: 'uid_batch_user', workspaceId: 'ws_batch_test' },
      accounts: [
        {
          id: 'acc_dup_726935871',
          workspaceId: 'ws_batch_test',
          accountNumber: '726935871',
          name: 'BAC Credomatic - HN - CUENTA BANCARIA',
          currency: 'HNL',
          initialBalanceCents: 40128,
        },
      ],
    };

    const batchResult = await saveBatchAccountsToFirestore(
      {
        bankName: 'BAC Credomatic',
        accountsArray: BATCH_DEMO_PRODUCTS_SUMMARY.accountsArray,
      },
      {
        state: localState,
        workspaceId: 'ws_batch_test',
        uid: 'uid_batch_user',
        firestoreDb: {},
        firestoreModule: mockFirestoreModule,
      }
    );

    assert.equal(writeBatchCommitCalls, 1);
    assert.equal(batchResult.savedCount, 3);
    assert.equal(batchResult.skippedDuplicatesCount, 1);
    assert.equal(
      batchResult.toastMessage,
      '🎉 Se registraron 3 cuentas exitosamente (y se omitieron 1 duplicadas).'
    );
    assert.equal(
      formatBatchAccountsToastMessage(3, 1),
      '🎉 Se registraron 3 cuentas exitosamente (y se omitieron 1 duplicadas).'
    );
    assert.equal(firestoreAccountsStore.size, 4);
    assert.equal(localState.accounts.length, 4);

    // Verify credit card classification & balance on AMERICAN EXPRESS 3244
    const amexAccount = batchResult.createdAccounts.find((a) => a.accountNumber === '3244');
    assert.ok(amexAccount);
    assert.equal(amexAccount.type, 'card');
    assert.equal(amexAccount.isCreditCard, true);
    assert.equal(amexAccount.currentBalance, 8154.03);

    // Verify zero console.log in new/updated batch modules
    for (const relPath of [
      'src/js/services/accountExtractor.js',
      'public/js/services/accountExtractor.js',
      'src/js/components/BatchAccountsModal.js',
      'src/js/components/ImportAccountModal.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

describe('23. Persistencia del Onboarding Wizard en Firestore (users/{uid}), Verificación en Login y Limpieza en Logout', () => {
  it('deshabilita el botón final, ejecuta updateDoc(doc(db, "users", auth.currentUser.uid), { hasCompletedOnboarding: true }), remueve el modal del DOM y muestra el Dashboard', async () => {
    const fs = await import('node:fs/promises');
    const {
      OnboardingWizard,
      ONBOARDING_WIZARD_DIALOG_ID,
      ONBOARDING_FINISH_BUTTON_ID,
    } = await import('../src/js/components/OnboardingWizard.js');
    const {
      buildDefaultUserDocument,
      registerNewUserDocument,
      verifyUserOnboardingOnSignIn,
      cleanupOnboardingOnLogout,
    } = await import('../src/js/services/auth.js');

    // 1. Verificar que todo nuevo documento en `users` incluya `hasCompletedOnboarding: false` por defecto
    const defaultDoc = buildDefaultUserDocument({
      uid: 'uid_catracho_onboarding',
      email: 'nuevo@pisto.hn',
      displayName: 'Catracho Nuevo',
    });
    assert.equal(defaultDoc.hasCompletedOnboarding, false);

    const usersFirestoreMap = new Map();
    const updateDocCalls = [];

    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ col, id }),
      getDoc: async (ref) => ({
        exists: () => usersFirestoreMap.has(ref.id),
        data: () => usersFirestoreMap.get(ref.id) || null,
      }),
      setDoc: async (ref, data, opts) => {
        const prev = opts?.merge ? usersFirestoreMap.get(ref.id) || {} : {};
        usersFirestoreMap.set(ref.id, { ...prev, ...data });
      },
      updateDoc: async (ref, updates) => {
        updateDocCalls.push({ ref, updates });
        const prev = usersFirestoreMap.get(ref.id) || { uid: ref.id };
        usersFirestoreMap.set(ref.id, { ...prev, ...updates });
      },
    };

    const registeredDoc = await registerNewUserDocument(
      { uid: 'uid_catracho_onboarding', email: 'nuevo@pisto.hn', displayName: 'Catracho Nuevo' },
      { db: {}, firestoreModule: mockFirestoreModule }
    );
    assert.equal(registeredDoc.hasCompletedOnboarding, false);
    assert.equal(usersFirestoreMap.get('uid_catracho_onboarding').hasCompletedOnboarding, false);

    // 2. Al iniciar sesión con hasCompletedOnboarding: false, inicializa el Wizard
    let dialogRemoved = false;
    const mockDialogEl = {
      id: ONBOARDING_WIZARD_DIALOG_ID,
      open: true,
      innerHTML: '',
      dataset: {},
      close() {
        this.open = false;
      },
      removeAttribute() {},
      remove() {
        dialogRemoved = true;
      },
    };
    const mockDashboardPanel = {
      id: 'panel-categories',
      hidden: true,
      classList: {
        removedClasses: [],
        remove(cls) {
          this.removedClasses.push(cls);
        },
      },
      removeAttribute(attr) {
        if (attr === 'hidden') this.hidden = false;
      },
    };
    const mockDocRef = {
      getElementById(id) {
        if (id === ONBOARDING_WIZARD_DIALOG_ID) return dialogRemoved ? null : mockDialogEl;
        if (id === 'panel-categories') return mockDashboardPanel;
        return null;
      },
      querySelectorAll() {
        return dialogRemoved ? [] : [mockDialogEl];
      },
    };

    const wizard = new OnboardingWizard();
    wizard.dialogEl = mockDialogEl;
    wizard.isOpen = true;

    const signInCheckInitial = await verifyUserOnboardingOnSignIn('uid_catracho_onboarding', {
      db: {},
      firestoreModule: mockFirestoreModule,
      wizard,
      docRef: mockDocRef,
    });
    assert.equal(signInCheckInitial.hasCompletedOnboarding, false);
    assert.equal(signInCheckInitial.wizardInitialized, true);

    // 3. Al hacer clic en "🚀 Comenzar a usar Pisto":
    //    a) Deshabilita el botón temporalmente
    //    b) Obtiene auth.currentUser.uid
    //    c) Ejecuta await updateDoc(doc(db, "users", auth.currentUser.uid), { hasCompletedOnboarding: true })
    //    d) Remueve el modal del DOM y muestra el Dashboard
    const mockFinishBtn = {
      id: ONBOARDING_FINISH_BUTTON_ID,
      disabled: false,
      ariaBusy: null,
      setAttribute(name, val) {
        if (name === 'aria-busy') this.ariaBusy = val;
      },
    };

    const mockAuth = {
      currentUser: {
        uid: 'uid_catracho_onboarding',
        email: 'nuevo@pisto.hn',
      },
    };

    await wizard.finish({
      buttonEl: mockFinishBtn,
      auth: mockAuth,
      db: {},
      firestoreModule: mockFirestoreModule,
      docRef: mockDocRef,
    });

    assert.equal(mockFinishBtn.disabled, true);
    assert.ok(updateDocCalls.length >= 1);
    assert.equal(updateDocCalls[0].ref.col, 'users');
    assert.equal(updateDocCalls[0].ref.id, 'uid_catracho_onboarding');
    assert.equal(updateDocCalls[0].updates.hasCompletedOnboarding, true);
    assert.equal(usersFirestoreMap.get('uid_catracho_onboarding').hasCompletedOnboarding, true);
    assert.equal(dialogRemoved, true);
    assert.equal(wizard.isOpen, false);
    assert.equal(mockDashboardPanel.hidden, false);

    // 4. Al volver a iniciar sesión cuando hasCompletedOnboarding === true, NO invoca ni renderiza el Wizard
    let wizardOpenedAgain = false;
    const secondWizard = {
      open() {
        wizardOpenedAgain = true;
      },
      checkAndStartForUser() {
        wizardOpenedAgain = true;
      },
    };
    const signInCheckAfterComplete = await verifyUserOnboardingOnSignIn('uid_catracho_onboarding', {
      db: {},
      firestoreModule: mockFirestoreModule,
      wizard: secondWizard,
      docRef: mockDocRef,
    });
    assert.equal(signInCheckAfterComplete.hasCompletedOnboarding, true);
    assert.equal(signInCheckAfterComplete.wizardInitialized, false);
    assert.equal(wizardOpenedAgain, false);

    // 5. Al cerrar sesión (Logout), remueve cualquier modal residual del DOM y resetea estados locales
    dialogRemoved = false;
    wizard.dialogEl = mockDialogEl;
    wizard.isOpen = true;
    wizard.currentStepIndex = 3;
    const logoutResult = cleanupOnboardingOnLogout({
      wizard,
      docRef: mockDocRef,
    });
    assert.equal(logoutResult.modalRemoved, true);
    assert.equal(dialogRemoved, true);
    assert.equal(wizard.isOpen, false);
    assert.equal(wizard.currentStepIndex, 0);
    assert.equal(wizard.activeUser, null);
    assert.equal(wizard.activeProfile, null);

    // 6. Cero llamadas a console.log en auth.js, authProfileService.js y OnboardingWizard.js
    for (const relPath of [
      'src/js/services/auth.js',
      'public/js/services/auth.js',
      'public/js/services/authProfileService.js',
      'src/js/components/OnboardingWizard.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 24. Unificación en "Seleccionar Imagen o PDF", Eliminación de Filtro Superior
//     y Visibilidad Directa de "Cerrar Sesión" en Header
// ---------------------------------------------------------------------------
describe('ImportAccountModal Unification (accounts[]), Top Filter Removal & Header Logout UX', () => {
  it('elimina permanentemente Cargar Resumen de Productos (Lote), devuelve siempre accounts[], y permite editar/eliminar/seleccionar cada cuenta en ImportAccountModal', async () => {
    const fs = await import('node:fs/promises');
    const {
      ACCOUNT_EXTRACTOR_SYSTEM_PROMPT,
      EXTRACTED_ACCOUNT_JSON_SCHEMA,
      validateExtractedAccount,
    } = await import('../src/js/services/accountExtractor.js');

    // 1. Esquema y validador SIEMPRE devuelven el arreglo `accounts` (incluso para 1 sola cuenta)
    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('accounts'));
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.properties.accounts);
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.required.includes('accounts'));

    const singleExtracted = validateExtractedAccount({
      bankName: 'BAC Credomatic',
      accountType: 'HN - CUENTA BANCARIA',
      accountNumber: '726935871',
      currency: 'LPS',
      availableBalance: '401.28',
    });
    assert.ok(Array.isArray(singleExtracted.accounts));
    assert.equal(singleExtracted.accounts.length, 1);
    assert.equal(singleExtracted.accounts[0].bankName, 'BAC Credomatic');
    assert.equal(singleExtracted.accounts[0].accountNumber, '726935871');
    assert.equal(singleExtracted.accounts[0].currency, 'HNL');
    assert.equal(singleExtracted.accounts[0].currentBalance, 401.28);

    // 2. ImportAccountModal elimina #btn-import-batch-demo-summary y soporta edición/eliminación/checkboxes por registro
    const importModalSource = await fs.readFile(
      new URL('../src/js/components/ImportAccountModal.js', import.meta.url),
      'utf8'
    );
    assert.equal(
      importModalSource.includes('Cargar Resumen de Productos (Lote)'),
      false,
      'El botón Cargar Resumen de Productos (Lote) debe haber sido eliminado permanentemente'
    );
    assert.equal(
      importModalSource.includes('btn-import-batch-demo-summary'),
      false,
      'El id btn-import-batch-demo-summary no debe existir en ImportAccountModal.js'
    );
    assert.ok(importModalSource.includes('Seleccionar Imagen o PDF'));

    const state = {
      accounts: [],
      transactions: [],
      categories: [],
      settings: { workspaceId: 'ws_ux_refactor' },
    };
    const modal = new ImportAccountModal({
      getState: () => state,
      getContext: () => ({ workspaceId: 'ws_ux_refactor' }),
    });

    // Cargamos 3 cuentas en la vista previa del modal
    modal.populateForm({
      bankName: 'BAC Credomatic',
      accounts: [
        {
          bankName: 'BAC Credomatic',
          accountType: 'HN - CUENTA BANCARIA',
          accountNumber: '726935871',
          currency: 'HNL',
          currentBalance: 401.28,
          isCreditCard: false,
          selected: true,
        },
        {
          bankName: 'BAC Credomatic',
          accountType: 'HN - CUENTA BANCARIA',
          accountNumber: '751666931',
          currency: 'USD',
          currentBalance: 3705.95,
          isCreditCard: false,
          selected: true,
        },
        {
          bankName: 'BAC Credomatic',
          accountType: 'AMERICAN EXPRESS',
          accountNumber: '3244',
          currency: 'HNL',
          currentBalance: 8154.03,
          isCreditCard: true,
          selected: true,
        },
      ],
    });

    assert.equal(modal.extractedAccounts.length, 3);

    // ✏️ Editar cuenta individual (Banco, Tipo, Número, Moneda, Saldo)
    modal.editAccountRow(1, {
      bankName: 'Banco Atlántida',
      accountType: 'Cuenta Ahorro Dólares',
      accountNumber: '99887766',
      currency: 'USD',
      currentBalance: '4,250.50',
    });
    assert.equal(modal.extractedAccounts[1].bankName, 'Banco Atlántida');
    assert.equal(modal.extractedAccounts[1].accountType, 'Cuenta Ahorro Dólares');
    assert.equal(modal.extractedAccounts[1].accountNumber, '99887766');
    assert.equal(modal.extractedAccounts[1].currency, 'USD');
    assert.equal(modal.extractedAccounts[1].currentBalance, 4250.5);

    // 🗑️ Eliminar cuenta individual de la lista antes de guardar
    const afterRemove = modal.removeExtractedAccount(0);
    assert.equal(afterRemove.length, 2);
    assert.equal(modal.extractedAccounts[0].accountNumber, '99887766');

    // Checkboxes: seleccionar / deseleccionar en lote
    modal.toggleSelectAllAccounts(false);
    assert.equal(modal.getSelectedAccounts().length, 0);
    modal.updateAccountAtIndex(0, 'selected', true);
    assert.equal(modal.getSelectedAccounts().length, 1);
    assert.equal(modal.getSelectedAccounts()[0].accountNumber, '99887766');
  });

  it('elimina por completo el filtro superior inútil y coloca Cerrar Sesión con visibilidad directa en el Header', async () => {
    const fs = await import('node:fs/promises');

    for (const htmlFile of ['index.html', 'public/index.html']) {
      const html = await fs.readFile(new URL(`../${htmlFile}`, import.meta.url), 'utf8');
      // Filtro superior eliminado
      assert.equal(html.includes('btn-toggle-mobile-filters'), false);
      assert.equal(html.includes('header-filter-toggle-btn'), false);
      assert.equal(html.includes('active-profile-filter-bar'), false);
      assert.equal(html.includes('profile-filter-banner'), false);

      // Botón Cerrar Sesión extraído al Header con clase estilizada .header-logout-btn
      const headerMatch = html.match(/<header class="top-header"[\s\S]*?<\/header>/);
      assert.ok(headerMatch, `Debe existir <header class="top-header"> en ${htmlFile}`);
      assert.ok(
        headerMatch[0].includes('id="btn-profile-signout"'),
        `El botón #btn-profile-signout debe estar directamente en el Header en ${htmlFile}`
      );
      assert.ok(
        headerMatch[0].includes('header-logout-btn'),
        `El botón Cerrar Sesión debe usar .header-logout-btn en ${htmlFile}`
      );

      // No debe quedar duplicado dentro de #panel-profile
      const profileSectionMatch = html.match(/id="panel-profile"[\s\S]*?<\/section>/);
      assert.ok(profileSectionMatch);
      assert.equal(
        profileSectionMatch[0].includes('id="btn-profile-signout"'),
        false,
        `El botón Cerrar Sesión no debe estar oculto dentro de #panel-profile en ${htmlFile}`
      );
    }

    for (const cssFile of ['src/css/styles.css', 'public/css/index.css']) {
      const css = await fs.readFile(new URL(`../${cssFile}`, import.meta.url), 'utf8');
      assert.equal(css.includes('.header-filter-toggle-btn'), false);
      assert.equal(css.includes('.profile-filter-banner'), false);
      assert.ok(css.includes('.header-logout-btn'));
    }

    const appJs = await fs.readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
    assert.equal(appJs.includes('btn-toggle-mobile-filters'), false);
    assert.equal(appJs.includes('renderProfileFilterBanner'), false);

    // Verificación de 0 console.log en todos los archivos refactorizados
    for (const relPath of [
      'src/js/components/ImportAccountModal.js',
      'src/js/components/BatchAccountsModal.js',
      'src/js/services/accountExtractor.js',
      'public/js/ui/profileView.js',
      'public/js/app.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 25. Visibilidad Condicional de "Cerrar Sesión", Extractor Adaptativo (accountsList),
//     Bandera Onboarding en Firestore (users/{uid}) y Footer de la Aplicación
// ---------------------------------------------------------------------------
describe('Conditional Logout Visibility, Adaptive Account Extractor (accountsList), Onboarding Flag & Footer', () => {
  function makeMemStorage() {
    const store = new Map();
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  }

  it('1. muestra el botón "Cerrar Sesión" ÚNICAMENTE cuando auth.currentUser !== null y lo oculta (display: none) sin sesión activa', async () => {
    const fs = await import('node:fs/promises');
    const { syncLogoutButtonVisibility } = await import('../src/js/services/auth.js');

    for (const htmlFile of ['index.html', 'public/index.html']) {
      const html = await fs.readFile(new URL(`../${htmlFile}`, import.meta.url), 'utf8');
      const btnMatch = html.match(/<button[^>]*id="btn-profile-signout"[^>]*>/);
      assert.ok(btnMatch, `Debe existir #btn-profile-signout en ${htmlFile}`);
      assert.ok(
        btnMatch[0].includes('display: none') || btnMatch[0].includes('hidden'),
        `#btn-profile-signout debe estar oculto por defecto sin sesión en ${htmlFile}`
      );
    }

    // Simulamos el botón en el DOM
    const fakeSignoutBtn = {
      hidden: false,
      style: { display: '' },
      classes: new Set(),
      attributes: new Map(),
      classList: {
        add(cls) {
          fakeSignoutBtn.classes.add(cls);
        },
        remove(cls) {
          fakeSignoutBtn.classes.delete(cls);
        },
        contains(cls) {
          return fakeSignoutBtn.classes.has(cls);
        },
      },
      setAttribute(k, v) {
        fakeSignoutBtn.attributes.set(k, v);
      },
      removeAttribute(k) {
        fakeSignoutBtn.attributes.delete(k);
      },
    };
    const fakeDoc = {
      getElementById(id) {
        return id === 'btn-profile-signout' ? fakeSignoutBtn : null;
      },
    };

    // Caso A: Sin sesión iniciada (auth.currentUser === null) -> oculto por completo (display: none)
    const visibleWhenLoggedOut = syncLogoutButtonVisibility({ currentUser: null }, fakeDoc);
    assert.equal(visibleWhenLoggedOut, false);
    assert.equal(fakeSignoutBtn.style.display, 'none');
    assert.equal(fakeSignoutBtn.hidden, true);
    assert.equal(fakeSignoutBtn.classList.contains('is-hidden'), true);

    // Caso B: Sesión activa (auth.currentUser !== null) -> visible
    const visibleWhenLoggedIn = syncLogoutButtonVisibility(
      { currentUser: { uid: 'uid_active_123', email: 'mau@pisto.hn' } },
      fakeDoc
    );
    assert.equal(visibleWhenLoggedIn, true);
    assert.equal(fakeSignoutBtn.style.display, '');
    assert.equal(fakeSignoutBtn.hidden, false);
    assert.equal(fakeSignoutBtn.classList.contains('is-hidden'), false);
  });

  it('2. extrae siempre accountsList (agnóstico de banco/formato), infiere formatos nuevos por contexto y aprende patrones adaptativos', async () => {
    const {
      ACCOUNT_EXTRACTOR_SYSTEM_PROMPT,
      EXTRACTED_ACCOUNT_JSON_SCHEMA,
      buildAccountExtractorSystemPrompt,
      learnAdaptiveAccountPattern,
      getLearnedBankPatterns,
      inferAccountsFromUnstructuredText,
      validateExtractedAccount,
    } = await import('../src/js/services/accountExtractor.js');

    // Prompt y esquema exigen accountsList con los 5 campos obligatorios
    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('accountsList'));
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.properties.accountsList);
    assert.ok(EXTRACTED_ACCOUNT_JSON_SCHEMA.required.includes('accountsList'));

    // Inferencia por contexto de negocio en un formato nuevo / no reconocido previamente
    const unrecognizedBankOcr = [
      'Cooperativa Sagrada Familia - Portal Digital',
      'Ahorro Navideño Preferencial',
      'No. Producto: 880011223344',
      'Disponible a la fecha: L 14,890.75',
      'Tarjeta Visa Cooperativa **** 7788',
      'Saldo al corte: $ 420.50',
    ].join('\n');

    const inferredList = inferAccountsFromUnstructuredText(unrecognizedBankOcr);
    assert.ok(Array.isArray(inferredList));
    assert.ok(inferredList.length >= 2);
    assert.equal(inferredList[0].accountNumber, '880011223344');
    assert.equal(inferredList[0].currency, 'HNL');
    assert.equal(inferredList[0].currentBalance, 14890.75);
    assert.equal(inferredList[1].accountNumber, '7788');
    assert.equal(inferredList[1].currency, 'USD');
    assert.equal(inferredList[1].currentBalance, 420.5);

    const validated = validateExtractedAccount({
      bankName: 'Cooperativa Sagrada Familia',
      accountsList: inferredList,
    });
    assert.ok(Array.isArray(validated.accountsList));
    assert.equal(validated.accountsList.length, inferredList.length);
    assert.equal(validated.accountsList[0].currentBalance, 14890.75);

    // Aprendizaje adaptativo al confirmar/editar cuenta
    const memStorage = makeMemStorage();
    learnAdaptiveAccountPattern(
      {
        bankName: 'Cooperativa Sagrada Familia',
        accountType: 'Ahorro Navideño Preferencial',
        currency: 'HNL',
      },
      unrecognizedBankOcr,
      memStorage
    );
    const learned = getLearnedBankPatterns(memStorage);
    assert.equal(learned.length, 1);
    assert.equal(learned[0].bankName, 'Cooperativa Sagrada Familia');
    const adaptivePrompt = buildAccountExtractorSystemPrompt({ storage: memStorage });
    assert.ok(adaptivePrompt.includes('Cooperativa Sagrada Familia'));
    assert.ok(adaptivePrompt.includes('Ahorro Navideño Preferencial'));
  });

  it('3. persiste hasCompletedOnboarding: false al registrar usuario y actualiza hasCompletedOnboarding: true con updateDoc al finalizar el Wizard', async () => {
    const {
      OnboardingWizard,
      verifyUserOnboardingOnSignIn,
    } = await import('../src/js/components/OnboardingWizard.js');

    const memStorage = makeMemStorage();
    const authService = new FirebaseAuthProfileService(memStorage);

    // Al registrar un nuevo usuario en users/{uid}, escribe explícitamente hasCompletedOnboarding: false
    const regResult = await authService.signInOrRegisterWithEmail(
      'nuevo.usuario@pisto.hn',
      'Pass123!',
      'register',
      'Nuevo Usuario'
    );
    assert.equal(regResult.profile.hasCompletedOnboarding, false);

    // Simulamos llamadas reales al SDK modular de Firestore: doc(db, "users", auth.currentUser.uid) + updateDoc(...)
    const firestoreCalls = [];
    const fakeDb = { name: 'firestore-pisto' };
    const fakeAuth = {
      currentUser: {
        uid: regResult.user.uid,
        email: regResult.user.email,
      },
    };
    const fakeFirestoreModule = {
      doc(db, col, id) {
        firestoreCalls.push({ op: 'doc', col, id });
        return { db, path: `${col}/${id}` };
      },
      async updateDoc(ref, data) {
        firestoreCalls.push({ op: 'updateDoc', path: ref.path, data });
      },
      async getDoc(ref) {
        return {
          exists: () => true,
          data: () => ({
            uid: regResult.user.uid,
            email: regResult.user.email,
            hasCompletedOnboarding: true,
          }),
        };
      },
    };

    authService.firebaseAuth = fakeAuth;
    authService.firestoreDb = fakeDb;
    authService.firestoreModule = fakeFirestoreModule;

    const state = {
      accounts: [],
      transactions: [],
      categories: [],
      budgets: {},
      settings: { baseCurrency: 'HNL', workspaceId: regResult.profile.workspaceId },
    };

    const wizard = new OnboardingWizard({
      authService,
      getState: () => state,
    });
    const finishRes = await wizard.finish();
    assert.equal(finishRes.hasCompletedOnboarding, true);

    const updateCall = firestoreCalls.find((c) => c.op === 'updateDoc');
    assert.ok(updateCall, 'Debe invocarse updateDoc sobre users/{uid}');
    assert.equal(updateCall.path, `users/${regResult.user.uid}`);
    assert.deepEqual(updateCall.data, { hasCompletedOnboarding: true });

    // Al iniciar sesión nuevamente, lee users/{uid} y si hasCompletedOnboarding === true NO muestra el Wizard
    const signInCheck = await verifyUserOnboardingOnSignIn({
      auth: fakeAuth,
      db: fakeDb,
      firestoreModule: fakeFirestoreModule,
      storage: memStorage,
    });
    assert.equal(signInCheck.hasCompletedOnboarding, true);
    assert.equal(signInCheck.shouldShowWizard, false);

    wizard.open();
    assert.equal(wizard.isOpen, false, 'No debe abrir el Wizard si hasCompletedOnboarding === true');
  });

  it('4. actualiza el <footer> con el texto exacto y el enlace a https://maureenbarahona.foo con target="_blank" rel="noopener"', async () => {
    const fs = await import('node:fs/promises');

    for (const htmlFile of ['index.html', 'public/index.html']) {
      const html = await fs.readFile(new URL(`../${htmlFile}`, import.meta.url), 'utf8');
      const footerMatch = html.match(/<footer[\s\S]*?<\/footer>/);
      assert.ok(footerMatch, `Debe existir <footer> en ${htmlFile}`);
      const footerHtml = footerMatch[0];
      assert.ok(
        footerHtml.includes(
          'Hecho con Gemini 2.5 Flash / Agent Development Kit · Prompt por Maureen Barahona · Website:'
        ),
        `El footer en ${htmlFile} debe incluir el texto exacto de créditos`
      );
      assert.ok(
        footerHtml.includes(
          '<a href="https://maureenbarahona.foo" target="_blank" rel="noopener">https://maureenbarahona.foo</a>'
        ),
        `El footer en ${htmlFile} debe incluir el enlace con target="_blank" rel="noopener"`
      );
    }
  });

  it('5. cierra el modal al dar clic en "🚀 Comenzar a usar Pisto" y persiste hasCompletedOnboarding=true incluso si Firestore rechaza updateDoc y setDoc', async () => {
    const {
      OnboardingWizard,
      shouldTriggerOnboarding,
      verifyUserOnboardingOnSignIn,
    } = await import('../src/js/app.js');
    const { FirebaseAuthProfileService } = await import('../src/js/services/auth.js');

    const memStore = new Map();
    const memStorage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => memStore.set(k, String(v)),
      removeItem: (k) => memStore.delete(k),
    };

    const authService = new FirebaseAuthProfileService(memStorage);
    const uid = 'uid_resilient_wizard_user';
    const email = 'resilient@pisto.hn';

    // Simulamos un entorno donde Firestore rechaza tanto updateDoc como setDoc (ej. permisos de reglas en Cloud Firestore)
    const failingFirestoreModule = {
      doc: (db, col, id) => ({ db, path: `${col}/${id}` }),
      updateDoc: async () => {
        const err = new Error('Missing or insufficient permissions.');
        err.code = 'permission-denied';
        throw err;
      },
      setDoc: async () => {
        const err = new Error('Missing or insufficient permissions.');
        err.code = 'permission-denied';
        throw err;
      },
      getDoc: async () => {
        const err = new Error('Missing or insufficient permissions.');
        err.code = 'permission-denied';
        throw err;
      },
    };

    authService.firebaseAuth = { currentUser: { uid, email } };
    authService.firestoreDb = { name: 'firestore-restricted' };
    authService.firestoreModule = failingFirestoreModule;
    authService.currentUser = { uid, email, displayName: 'Usuario Resiliente' };
    authService.currentProfile = {
      uid,
      email,
      name: 'Usuario Resiliente',
      country: 'HN',
      defaultCurrency: 'HNL',
      workspaceId: `ws_${uid}`,
      hasCompletedOnboarding: false,
    };

    const state = {
      accounts: [],
      transactions: [],
      categories: [],
      budgets: {},
      settings: {
        baseCurrency: 'HNL',
        workspaceId: `ws_${uid}`,
        currentUid: uid,
      },
    };

    let completedCallbackFired = false;
    const wizard = new OnboardingWizard({
      authService,
      getState: () => state,
      onComplete: ({ hasCompletedOnboarding }) => {
        if (hasCompletedOnboarding === true) {
          completedCallbackFired = true;
        }
      },
    });

    // Simulamos elemento dialog y botón de Paso 4 ("🚀 Comenzar a usar Pisto")
    let finishBtnHandler = null;
    const fakeFinishBtn = {
      id: 'btn-onboarding-finish',
      disabled: false,
      setAttribute() {},
      set onclick(fn) {
        finishBtnHandler = fn;
      },
      get onclick() {
        return finishBtnHandler;
      },
    };

    let dialogRemoved = false;
    wizard.dialogEl = {
      open: true,
      innerHTML: '',
      close() {
        this.open = false;
      },
      remove() {
        dialogRemoved = true;
      },
      querySelector(sel) {
        if (sel.includes('btn-onboarding-finish') || sel.includes('finish')) {
          return fakeFinishBtn;
        }
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };

    wizard.isOpen = true;
    wizard.currentStepIndex = 3;
    wizard.render();

    assert.equal(typeof fakeFinishBtn.onclick, 'function', 'El botón final debe vincular onclick directo al renderizar Paso 4');

    // Ejecutamos finish() tal como lo invoca el clic en "🚀 Comenzar a usar Pisto"
    const updatedProfile = await wizard.finish({
      buttonEl: fakeFinishBtn,
      storage: memStorage,
    });

    assert.equal(updatedProfile.hasCompletedOnboarding, true);
    assert.equal(wizard.isOpen, false, 'El modal debe cerrarse inmediatamente');
    assert.equal(dialogRemoved, true, 'El modal debe removerse del DOM');
    assert.equal(completedCallbackFired, true, 'El callback onComplete debe ejecutarse');
    assert.equal(memStorage.getItem(`pisto_onboarding_completed_${uid}`), 'true');
    assert.equal(memStorage.getItem(`pisto_onboarding_completed_${email}`), 'true');

    // Simulamos recarga de página (F5) donde loadUserProfile vuelve a ejecutarse con Firestore fallando o devolviendo doc sin el flag
    const reloadedAuthService = new FirebaseAuthProfileService(memStorage);
    reloadedAuthService.firebaseAuth = { currentUser: { uid, email } };
    reloadedAuthService.firestoreDb = { name: 'firestore-restricted' };
    reloadedAuthService.firestoreModule = failingFirestoreModule;

    const reloadedProfile = await reloadedAuthService.loadUserProfile(uid, { email });
    assert.equal(
      reloadedProfile.hasCompletedOnboarding,
      true,
      'Tras recargar la página, loadUserProfile debe conservar hasCompletedOnboarding === true'
    );
    assert.equal(shouldTriggerOnboarding(reloadedProfile), false);

    const signInVerify = await verifyUserOnboardingOnSignIn({
      uid,
      user: { uid, email },
      db: { name: 'firestore-restricted' },
      firestoreModule: failingFirestoreModule,
      storage: memStorage,
    });
    assert.equal(signInVerify.hasCompletedOnboarding, true);
    assert.equal(signInVerify.shouldShowWizard, false);
  });
});

// ---------------------------------------------------------------------------
// 26. Extractor con Aprendizaje de Formatos (`templateLearner.js`),
//     Arquitectura Híbrida (Cloud Few-Shot + Local IndexedDB/OCR) y UI de Lote
// ---------------------------------------------------------------------------
describe('Adaptive Format-Learning Extractor (templateLearner.js, bank_templates & ImportAccountModal)', () => {
  function createMockStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  }

  function createMockIndexedDb() {
    const stores = new Map();
    return {
      stores,
      open(_name, _version) {
        const req = {
          result: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => {
          const db = {
            objectStoreNames: {
              contains: (storeName) => stores.has(storeName),
            },
            createObjectStore(storeName) {
              if (!stores.has(storeName)) {
                stores.set(storeName, new Map());
              }
              return stores.get(storeName);
            },
            transaction(storeName) {
              if (!stores.has(storeName)) {
                stores.set(storeName, new Map());
              }
              const storeMap = stores.get(storeName);
              const tx = {
                oncomplete: null,
                onerror: null,
                objectStore() {
                  return {
                    put(val) {
                      storeMap.set(val.bankId, val);
                      queueMicrotask(() => tx.oncomplete && tx.oncomplete());
                    },
                    getAll() {
                      const getReq = { result: Array.from(storeMap.values()), onsuccess: null };
                      queueMicrotask(() => getReq.onsuccess && getReq.onsuccess());
                      return getReq;
                    },
                  };
                },
              };
              return tx;
            },
          };
          req.result = db;
          if (typeof req.onupgradeneeded === 'function') req.onupgradeneeded();
          if (typeof req.onsuccess === 'function') req.onsuccess();
        });
        return req;
      },
    };
  }

  it('1. consulta bank_templates en Firestore antes de llamar a Gemini 1.5 Flash Vision e inyecta Few-Shot Prompting dinámico', async () => {
    const {
      BANK_TEMPLATES_COLLECTION,
      extractOfflineWithLearnedTemplates,
      normalizeBankTemplate,
    } = await import('../src/js/services/templateLearner.js');
    const { extractAccountFromFile: extractFromService } = await import(
      '../src/js/services/accountExtractor.js'
    );
    assert.equal(BANK_TEMPLATES_COLLECTION, 'bank_templates');
    assert.equal(typeof extractOfflineWithLearnedTemplates, 'function');
    assert.equal(typeof extractFromService, 'function');

    const firestoreQueriedCollections = [];
    const mockFirestoreModule = {
      collection(_db, colName) {
        firestoreQueriedCollections.push(colName);
        return { colName };
      },
      async getDocs(colRef) {
        if (colRef.colName === 'bank_templates') {
          return {
            docs: [
              {
                id: 'ficohsa_empresarial',
                data: () =>
                  normalizeBankTemplate({
                    bankId: 'ficohsa_empresarial',
                    bankName: 'Banco Ficohsa',
                    keywords: ['Interbanca Ficohsa', 'Cuenta Corporativa Pyme'],
                    extractionRules: {
                      accountNumber: '\\b(\\d{10,14})\\b',
                      accountType: '(Cuenta\\s+Corporativa\\s+Pyme)',
                      currency: '(LPS|HNL|USD|\\$)',
                      currentBalance: '(\\d{1,3}(?:,\\d{3})+\\.\\d{2})',
                    },
                  }),
              },
            ],
          };
        }
        return { docs: [] };
      },
    };

    let capturedPromptText = '';
    const mockFetch = async (_url, init) => {
      const bodyObj = JSON.parse(init.body);
      capturedPromptText = bodyObj.contents?.[0]?.parts?.[0]?.text || '';
      return {
        ok: true,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        bankName: 'Banco Ficohsa',
                        accountsList: [
                          {
                            bankName: 'Banco Ficohsa',
                            accountType: 'Cuenta Corporativa Pyme',
                            accountNumber: '0102998877',
                            currency: 'HNL',
                            currentBalance: 45200.75,
                            isCreditCard: false,
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          };
        },
      };
    };

    const cloudRes = await extractFromService('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', {
      apiKey: 'AIzaSyFakeTestGeminiKey',
      fetchImpl: mockFetch,
      firestoreDb: { name: 'mock-db' },
      firestoreModule: mockFirestoreModule,
      storage: createMockStorage(),
      indexedDb: createMockIndexedDb(),
    });

    assert.ok(
      firestoreQueriedCollections.includes('bank_templates'),
      'Debe consultar la colección bank_templates en Firestore antes de llamar a la IA'
    );
    assert.ok(
      capturedPromptText.includes('FEW-SHOT BANK TEMPLATES (bank_templates)'),
      'El prompt enviado a Gemini 1.5 Flash debe incluir la sección FEW-SHOT BANK TEMPLATES'
    );
    assert.ok(
      capturedPromptText.includes('ficohsa_empresarial') &&
        capturedPromptText.includes('Cuenta Corporativa Pyme'),
      'El prompt debe incluir las reglas aprendidas en bank_templates'
    );
    assert.equal(cloudRes.source, 'gemini-1.5-flash');
    assert.equal(cloudRes.accountsList.length, 1);
    assert.equal(cloudRes.accountsList[0].accountNumber, '0102998877');
  });

  it('2. extrae en Modo Local / Offline (Tesseract.js / IndexedDB bank_templates_local) los diseños reales de Banco Promerica App, BAC Web y BAC Móvil sin internet', async () => {
    const {
      BANK_TEMPLATES_LOCAL_STORE,
      extractOfflineWithLearnedTemplates,
    } = await import('../src/js/services/templateLearner.js');
    const { extractAccountFromFile } = await import('../src/js/services/accountExtractor.js');

    assert.equal(BANK_TEMPLATES_LOCAL_STORE, 'bank_templates_local');

    const mockIdb = createMockIndexedDb();
    const mockStorage = createMockStorage();

    // Captura 1: Banco Promerica App Móvil (número antes del tipo y saldo LPS 14,326.70)
    const promericaOcrText = [
      '3:46',
      'Banco Promerica',
      'Buenas tardes BARAHONA ALVARADO MAUREEN FLOR',
      'Último Ingreso: 15/10/2026 a las 11:13:45(181.115.63.192)',
      'Cuentas de cheques y ahorros',
      '10000000206587',
      'Ahorros',
      'Cuenta de Ahorros Personal (Lempiras)',
      'LPS 14,326.70',
      'Préstamos',
      'Tarjetas de crédito',
    ].join('\n');

    const promericaOffline = await extractAccountFromFile(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      {
        offline: true,
        ocrReader: async () => promericaOcrText,
        indexedDb: mockIdb,
        storage: mockStorage,
      }
    );

    assert.equal(promericaOffline.source, 'local-template-engine:promerica_app');
    assert.equal(promericaOffline.bankName, 'Banco Promerica');
    assert.equal(promericaOffline.accountsList.length, 1);
    assert.equal(promericaOffline.accountsList[0].bankName, 'Banco Promerica');
    assert.equal(
      promericaOffline.accountsList[0].accountType,
      'Cuenta de Ahorros Personal (Lempiras)'
    );
    assert.equal(promericaOffline.accountsList[0].accountNumber, '10000000206587');
    assert.equal(promericaOffline.accountsList[0].currency, 'HNL');
    assert.equal(promericaOffline.accountsList[0].currentBalance, 14326.7);

    // Captura 2: BAC Credomatic Banca en Línea Web ("Resumen de productos" con Cuentas bancarias + Tarjetas de crédito)
    const bacWebOcrText = [
      'Resumen de productos',
      'En esta sección se muestran los productos que puede consultar en Banca en Línea.',
      'Cuentas bancarias',
      'MAUREEN FLOR BARAHONA ALVARADO',
      'Descripción Producto Saldo Ver Transferir',
      'HN - CUENTA BANCARIA 726935871 401.28 LPS',
      'HN - CUENTA BANCARIA 751666931 3,705.95 USD',
      'HN - Negocio Lempiras 758886371 5,963.18 LPS',
      'Total cuentas bancarias 3,941.43 USD',
      'Tarjetas de crédito',
      'MAUREEN/BARAHONA ALVARADO',
      'HN - AMERICAN EXPRESS 3777-43**-****-3244 8,154.03 LPS 0.00 USD',
      'HN - MASTERCARD 5140-00**-****-2869 1,255.70 LPS 225.90 USD',
      'HN - MASTERCARD 5491-50**-****-0618 46,852.97 LPS 11.49 USD',
    ].join('\n');

    const bacWebOffline = await extractOfflineWithLearnedTemplates(bacWebOcrText, {
      indexedDb: mockIdb,
      storage: mockStorage,
    });
    assert.equal(bacWebOffline.matched, true);
    assert.equal(bacWebOffline.template.bankId, 'bac_web');
    assert.equal(bacWebOffline.accountsList.length, 6);
    assert.equal(bacWebOffline.accountsList[0].accountNumber, '726935871');
    assert.equal(bacWebOffline.accountsList[0].currency, 'HNL');
    assert.equal(bacWebOffline.accountsList[0].currentBalance, 401.28);
    assert.equal(bacWebOffline.accountsList[1].accountNumber, '751666931');
    assert.equal(bacWebOffline.accountsList[1].currency, 'USD');
    assert.equal(bacWebOffline.accountsList[1].currentBalance, 3705.95);
    assert.equal(bacWebOffline.accountsList[3].accountNumber, '3244');
    assert.equal(bacWebOffline.accountsList[3].isCreditCard, true);
    assert.equal(bacWebOffline.accountsList[5].accountNumber, '0618');
    assert.equal(bacWebOffline.accountsList[5].currentBalance, 46852.97);

    // Captura 3: BAC Credomatic App Móvil ("Cuentas personales" + "Tarjetas personales")
    const bacMobileOcrText = [
      'Buenas tardes, Maureen',
      'Cuentas personales',
      'Maureen Flor Barahona Alvarado',
      'HN - Cuenta bancaria',
      '726935871',
      'L401.28',
      'HN - Cuenta bancaria',
      '751666931',
      '$3,705.95',
      'HN - Negocio Lempiras',
      '758886371',
      'L5,963.18',
      'Tarjetas personales',
      'Maureen/Barahona Alvarado',
      'HN - Tarjeta L8,154.03',
      'AMEX ****-3244 $0.00',
      'HN - Tarjeta L46,852.97',
      'MCARD ****-0618 $11.49',
    ].join('\n');

    const bacMobileOffline = await extractOfflineWithLearnedTemplates(bacMobileOcrText, {
      indexedDb: mockIdb,
      storage: mockStorage,
    });
    assert.equal(bacMobileOffline.matched, true);
    assert.equal(bacMobileOffline.template.bankId, 'bac_mobile');
    assert.equal(bacMobileOffline.accountsList.length, 5);
    assert.equal(bacMobileOffline.accountsList[0].accountNumber, '726935871');
    assert.equal(bacMobileOffline.accountsList[1].currency, 'USD');
    assert.equal(bacMobileOffline.accountsList[1].currentBalance, 3705.95);
    assert.equal(bacMobileOffline.accountsList[3].accountNumber, '3244');
    assert.equal(bacMobileOffline.accountsList[3].isCreditCard, true);
    assert.equal(bacMobileOffline.accountsList[4].accountNumber, '0618');
    assert.equal(bacMobileOffline.accountsList[4].currentBalance, 46852.97);
  });

  it('3. Flujo "Aprender sobre este Formato": guarda correcciones del usuario en bank_templates (Firestore + IndexedDB) y reconoce futuras capturas con 100% de precisión, guardando cuentas en lote con writeBatch', async () => {
    const fs = await import('node:fs/promises');
    const { ImportAccountModal } = await import('../src/js/components/ImportAccountModal.js');
    const { extractOfflineWithLearnedTemplates } = await import(
      '../src/js/services/templateLearner.js'
    );

    const mockStorage = createMockStorage();
    const mockIdb = createMockIndexedDb();
    const savedFirestoreDocs = new Map();
    let writeBatchCommitCount = 0;

    const mockFirestoreModule = {
      collection(_db, name) {
        return { name };
      },
      query(col) {
        return col;
      },
      where() {
        return {};
      },
      async getDocs() {
        return { docs: [] };
      },
      doc(_db, col, id) {
        return { path: `${col}/${id}`, col, id };
      },
      async setDoc(ref, data) {
        savedFirestoreDocs.set(ref.path, data);
      },
      writeBatch() {
        const staged = [];
        return {
          set(ref, data) {
            staged.push({ ref, data });
          },
          async commit() {
            writeBatchCommitCount += 1;
            for (const item of staged) {
              savedFirestoreDocs.set(item.ref.path, item.data);
            }
          },
        };
      },
    };

    const state = {
      accounts: [],
      transactions: [],
      categories: [],
      settings: { workspaceId: 'ws_learning_test' },
    };

    const modal = new ImportAccountModal({
      getState: () => state,
      getImportContext: () => ({
        workspaceId: 'ws_learning_test',
        firestoreDb: { name: 'mock-firestore' },
        firestoreModule: mockFirestoreModule,
        indexedDb: mockIdb,
        storage: mockStorage,
      }),
    });

    // Simulamos una captura nueva cuyo OCR tenía datos parciales que el usuario corrige en el modal
    const customBankOcr = [
      'Banca Digital Banrural Honduras',
      'Mis Productos Activos',
      'Producto: Ahorro Amigo Preferencial',
      'Ref: 5049900112233',
      'Disponible: LPS 28,450.00',
    ].join('\n');

    modal.lastOcrTextFallback = customBankOcr;
    modal.populateForm({
      bankName: 'Banco Atlántida', // Dato inicial impreciso antes de la corrección del usuario
      accountsList: [
        {
          bankName: 'Banco Atlántida',
          accountType: 'Cuenta de Ahorro',
          accountNumber: '5049900112233',
          currency: 'HNL',
          currentBalance: 28450.0,
          isCreditCard: false,
          selected: true,
        },
      ],
    });

    // El usuario corrige el banco y el tipo de cuenta, y agrega una segunda cuenta en el modal
    modal.editAccountRow(0, {
      bankName: 'Banrural Honduras',
      accountType: 'Ahorro Amigo Preferencial',
      accountNumber: '5049900112233',
      currency: 'HNL',
      currentBalance: 28450.0,
    });
    modal.addAccountRow({
      bankName: 'Banrural Honduras',
      accountType: 'Cuenta Cheques Corporativa',
      accountNumber: '5049900112244',
      currency: 'USD',
      currentBalance: 1500.0,
    });

    assert.equal(modal.accountsList.length, 2);

    // El usuario presiona "Confirmar y Crear X Cuentas"
    const confirmResult = await modal.handleConfirmCreate();
    assert.ok(confirmResult);
    assert.equal(confirmResult.createdCount, 2);
    assert.equal(confirmResult.batchCommitted, true);
    assert.ok(writeBatchCommitCount >= 1, 'Debe guardar las cuentas en lote mediante writeBatch');

    // Verificar que el patrón ajustado se guardó en `bank_templates` (Firestore + IndexedDB `bank_templates_local`)
    assert.ok(confirmResult.learnedTemplate, 'Debe retornar la plantilla aprendida');
    assert.equal(confirmResult.learnedTemplate.bankName, 'Banrural Honduras');
    assert.ok(
      Array.isArray(confirmResult.learnedTemplate.keywords) &&
        confirmResult.learnedTemplate.keywords.includes('Banrural Honduras')
    );
    assert.ok(confirmResult.learnedTemplate.extractionRules.accountNumber);
    assert.ok(confirmResult.learnedTemplate.extractionRules.accountType);
    assert.ok(confirmResult.learnedTemplate.extractionRules.currency);
    assert.ok(confirmResult.learnedTemplate.extractionRules.currentBalance);
    assert.ok(
      savedFirestoreDocs.has(`bank_templates/${confirmResult.learnedTemplate.bankId}`),
      'Debe guardar el documento de formato aprendido en la colección bank_templates de Firestore'
    );
    assert.ok(
      mockIdb.stores.get('bank_templates_local')?.has(confirmResult.learnedTemplate.bankId),
      'Debe guardar el documento de formato aprendido en bank_templates_local de IndexedDB'
    );

    // La próxima vez que cualquier usuario suba una captura con esa misma estructura visual/texto,
    // el sistema reconoce el patrón instantáneamente con 100% de precisión
    const nextUploadRecognition = await extractOfflineWithLearnedTemplates(customBankOcr, {
      indexedDb: mockIdb,
      storage: mockStorage,
    });
    assert.equal(nextUploadRecognition.matched, true);
    assert.equal(nextUploadRecognition.bankName, 'Banrural Honduras');
    assert.equal(nextUploadRecognition.accountsList[0].bankName, 'Banrural Honduras');
    assert.equal(
      nextUploadRecognition.accountsList[0].accountType,
      'Ahorro Amigo Preferencial'
    );
    assert.equal(nextUploadRecognition.accountsList[0].accountNumber, '5049900112233');
    assert.equal(nextUploadRecognition.accountsList[0].currentBalance, 28450.0);

    // Verificar cero llamados a console.log en todos los módulos entregados
    for (const relPath of [
      'src/js/services/templateLearner.js',
      'public/js/services/templateLearner.js',
      'src/js/services/accountExtractor.js',
      'src/js/components/ImportAccountModal.js',
    ]) {
      const src = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const withoutComments = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        withoutComments.includes('console.log('),
        false,
        `El archivo ${relPath} no debe contener llamados a console.log`
      );
    }
  });
});

describe('27. Extractor Híbrido de Cuentas Bancarias (Tesseract.js Local + Gemini 2.5 Flash Vision Fallback)', () => {
  it('procesa en Etapa Primaria con Tesseract.js + bank_templates a costo 0 y cae en Etapa Secundaria con Gemini 2.5 Flash para formatos nuevos o baja confianza', async () => {
    const fs = await import('node:fs/promises');
    const {
      GEMINI_VISION_MODEL,
      BANK_PRODUCT_TYPES,
      sanitizeNumericAmount,
      sanitizeNumericAmountString,
      classifyBankProductType,
      parseMultiProductBankText,
      extractBankDataHybrid,
    } = await import('../src/js/services/ocrExtractor.js');
    const { ImportAccountModal } = await import('../src/js/components/ImportAccountModal.js');

    assert.equal(GEMINI_VISION_MODEL, 'gemini-2.5-flash');

    // 1. Sanitización estricta de montos numéricos (eliminando comas de miles para evitar recortar cifras)
    assert.equal(sanitizeNumericAmount('3,901.33'), 3901.33);
    assert.equal(sanitizeNumericAmountString('3,901.33'), '3901.33');
    assert.equal(sanitizeNumericAmount('L 14,326.70'), 14326.7);
    assert.equal(sanitizeNumericAmount('$ 3,705.95'), 3705.95);

    // 2. Clasificación de Tipos de Producto: Ahorro, Cheques, Tarjeta de Crédito, Préstamo
    assert.equal(
      classifyBankProductType('Cuenta de Ahorros Personal', '10000000206587').productType,
      BANK_PRODUCT_TYPES.SAVINGS
    );
    assert.equal(
      classifyBankProductType('HN - Negocio Lempiras (Cuenta Cheques)', '758886371').productType,
      BANK_PRODUCT_TYPES.CHECKING
    );
    assert.equal(
      classifyBankProductType('AMERICAN EXPRESS', '3244').productType,
      BANK_PRODUCT_TYPES.CREDIT_CARD
    );
    assert.equal(
      classifyBankProductType('Préstamo Personal Hipotecario', '900112233').productType,
      BANK_PRODUCT_TYPES.LOAN
    );

    // 3. Soporte Multiproducto y Multicuenta: Ahorro, Cheques, Tarjeta con DOBLE SALDO (HNL y USD) y Préstamo + Movimientos
    const multiProductBatchText = [
      'BAC Credomatic - Resumen de productos',
      'Cuentas bancarias',
      'HN - CUENTA BANCARIA 726935871 3,901.33 LPS',
      'HN - Negocio Lempiras 758886371 5,963.18 LPS',
      'Tarjetas de crédito',
      'HN - AMERICAN EXPRESS 3777-43**-****-3244 8,154.03 LPS 425.50 USD',
      'Préstamos',
      'HN - PRÉSTAMO PERSONAL 990011223 85,400.00 LPS',
      '15/10/2026 DEPOSITO DE AHORRO CON T/D Crédito L 200.00',
      '16/10/2026 SUPERMERCADOS LA COLONIA Débito L 1,250.40',
    ].join('\n');

    const multiParsed = parseMultiProductBankText(multiProductBatchText, {
      expandDualCurrencyCards: true,
    });

    // Debe extraer: 1 Ahorro + 1 Cheques + 2 registros de la Tarjeta AMEX (HNL y USD) + 1 Préstamo = 5 productos
    assert.equal(multiParsed.accountsList.length, 5);
    assert.equal(multiParsed.accountsList[0].currentBalance, 3901.33);
    assert.equal(multiParsed.accountsList[0].productType, 'Ahorro');
    assert.equal(multiParsed.accountsList[1].productType, 'Cheques');

    const amexHnl = multiParsed.accountsList.find(
      (a) => a.accountNumber === '3244' && a.currency === 'HNL'
    );
    const amexUsd = multiParsed.accountsList.find(
      (a) => a.accountNumber === '3244' && a.currency === 'USD'
    );
    assert.ok(amexHnl, 'Debe extraer el saldo en HNL de la tarjeta de doble saldo');
    assert.ok(amexUsd, 'Debe extraer el saldo en USD de la tarjeta de doble saldo');
    assert.equal(amexHnl.currentBalance, 8154.03);
    assert.equal(amexUsd.currentBalance, 425.5);
    assert.equal(amexHnl.productType, 'Tarjeta de Crédito');
    assert.equal(amexUsd.productType, 'Tarjeta de Crédito');

    const loanProduct = multiParsed.accountsList.find((a) => a.accountNumber === '990011223');
    assert.ok(loanProduct, 'Debe extraer el producto de Préstamo');
    assert.equal(loanProduct.productType, 'Préstamo');
    assert.equal(loanProduct.isLoan, true);
    assert.equal(loanProduct.currentBalance, 85400.0);

    assert.equal(multiParsed.transactionsList.length, 2);
    assert.equal(multiParsed.transactionsList[0].amount, 200.0);
    assert.equal(multiParsed.transactionsList[0].type, 'income');
    assert.equal(multiParsed.transactionsList[1].amount, 1250.4);
    assert.equal(multiParsed.transactionsList[1].type, 'expense');

    // 4. Etapa Primaria (Tesseract.js Local + bank_templates a costo 0 sin llamar a Gemini API)
    let geminiApiCalls = 0;
    const mockTesseractWorker = {
      async recognize() {
        return {
          data: {
            text: multiProductBatchText,
            confidence: 91,
          },
        };
      },
    };

    const stage1Result = await extractBankDataHybrid(
      { name: 'bac_multi.png', type: 'image/png' },
      {
        tesseractWorker: mockTesseractWorker,
        expandDualCurrencyCards: true,
        fetchImpl: async () => {
          geminiApiCalls += 1;
          throw new Error('No debe llamar a Gemini cuando Etapa Primaria tiene alta confianza y plantilla conocida');
        },
      }
    );

    assert.equal(stage1Result.stage, 'primary-local-ocr');
    assert.equal(stage1Result.usedGeminiFallback, false);
    assert.equal(stage1Result.apiCost, 0);
    assert.equal(geminiApiCalls, 0);
    assert.equal(stage1Result.bankName, 'BAC Credomatic');
    assert.equal(stage1Result.accountsList.length, 5);
    assert.equal(stage1Result.transactionsList.length, 2);

    // 5. Etapa Secundaria (Fallback con Gemini 2.5 Flash cuando la confianza del OCR local es baja o el formato es nuevo)
    let geminiEndpointCalled = '';
    let geminiSchemaChecked = false;
    const unknownFormatOcrText = 'Cooperativa Sagrada Familia\nCta Aportaciones #88004411\nDisp: L 3,901.33';

    const stage2Result = await extractBankDataHybrid(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      {
        apiKey: 'test-gemini-25-key',
        tesseractWorker: {
          async recognize() {
            return {
              data: {
                text: unknownFormatOcrText,
                confidence: 45, // Baja confianza -> dispara Fallback a Gemini 2.5 Flash
              },
            };
          },
        },
        fetchImpl: async (url, init) => {
          geminiEndpointCalled = String(url);
          const reqBody = JSON.parse(init.body);
          if (
            reqBody?.generationConfig?.responseMimeType === 'application/json' &&
            reqBody?.generationConfig?.responseSchema?.properties?.accountsList &&
            reqBody?.generationConfig?.responseSchema?.properties?.transactionsList
          ) {
            geminiSchemaChecked = true;
          }
          return {
            ok: true,
            async json() {
              return {
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            bankName: 'Cooperativa Sagrada Familia',
                            accountsList: [
                              {
                                bankName: 'Cooperativa Sagrada Familia',
                                accountNumber: '88004411',
                                accountType: 'Cuenta de Aportaciones',
                                productType: 'Ahorro',
                                currency: 'HNL',
                                currentBalance: '3,901.33',
                                isCreditCard: false,
                                isLoan: false,
                              },
                              {
                                bankName: 'Cooperativa Sagrada Familia',
                                accountNumber: '88009900',
                                accountType: 'Préstamo Fiduciario',
                                productType: 'Préstamo',
                                currency: 'HNL',
                                currentBalance: '25,000.00',
                                isCreditCard: false,
                                isLoan: true,
                              },
                            ],
                            transactionsList: [
                              {
                                date: '2026-10-20',
                                concept: 'ABONO A APORTACIONES',
                                type: 'income',
                                amount: '500.00',
                                currency: 'HNL',
                              },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                ],
              };
            },
          };
        },
      }
    );

    assert.equal(stage2Result.stage, 'secondary-gemini-vision');
    assert.equal(stage2Result.usedGeminiFallback, true);
    assert.ok(
      geminiEndpointCalled.includes('gemini-2.5-flash:generateContent'),
      'Debe invocar el modelo gemini-2.5-flash en la Etapa Secundaria'
    );
    assert.equal(
      geminiSchemaChecked,
      true,
      'Debe forzar respuesta estructurada en JSON con accountsList y transactionsList'
    );
    assert.equal(stage2Result.accountsList.length, 2);
    assert.equal(stage2Result.accountsList[0].currentBalance, 3901.33);
    assert.equal(stage2Result.accountsList[0].productType, 'Ahorro');
    assert.equal(stage2Result.accountsList[1].productType, 'Préstamo');
    assert.equal(stage2Result.accountsList[1].isLoan, true);
    assert.equal(stage2Result.transactionsList.length, 1);
    assert.equal(stage2Result.transactionsList[0].amount, 500.0);

    // 6. Vista Previa Editable en ImportAccountModal.js + Aprendizaje Automático en bank_templates + writeBatch atómico
    const savedFirestoreDocs = new Map();
    let batchCommits = 0;
    const mockFirestoreDb = { type: 'mock-hybrid-firestore' };
    const mockFirestoreModule = {
      collection: (_db, col) => ({ col }),
      query: (colRef) => colRef,
      where: () => ({}),
      getDocs: async () => ({ docs: [] }),
      doc: (_db, col, id) => ({ path: `${col}/${id}`, col, id }),
      setDoc: async (ref, data) => {
        savedFirestoreDocs.set(ref.path, data);
      },
      writeBatch: () => {
        const ops = [];
        return {
          set(ref, data) {
            ops.push({ ref, data });
          },
          async commit() {
            batchCommits += 1;
            for (const op of ops) {
              savedFirestoreDocs.set(op.ref.path, op.data);
            }
          },
        };
      },
    };

    const mockStorageMap = new Map();
    const mockStorage = {
      getItem: (k) => (mockStorageMap.has(k) ? mockStorageMap.get(k) : null),
      setItem: (k, v) => mockStorageMap.set(k, String(v)),
    };

    const appState = {
      accounts: [],
      transactions: [],
      settings: { workspaceId: 'ws_hybrid_test', currentUid: 'uid_hybrid_1' },
    };

    const modal = new ImportAccountModal({
      getState: () => appState,
      getImportContext: () => ({
        workspaceId: 'ws_hybrid_test',
        firestoreDb: mockFirestoreDb,
        firestoreModule: mockFirestoreModule,
        storage: mockStorage,
      }),
    });

    modal.lastOcrTextFallback = unknownFormatOcrText;
    modal.renderPreview(stage2Result, stage2Result.source);

    assert.equal(modal.accountsList.length, 2);
    assert.equal(modal.transactionsList.length, 1);

    // Editar valores en la vista previa editable, desmarcar o eliminar una fila y agregar otra
    modal.editAccountRow(0, {
      currentBalance: '4,150.75',
    });
    assert.equal(modal.accountsList[0].currentBalance, 4150.75);

    // Confirmar en el modal: guarda las cuentas con writeBatch y aprende el formato en bank_templates
    const confirmRes = await modal.handleConfirmCreate();
    assert.ok(confirmRes);
    assert.equal(confirmRes.createdCount, 2);
    assert.equal(confirmRes.batchCommitted, true);
    assert.ok(batchCommits >= 1, 'Debe usar writeBatch para guardado atómico en Firestore');
    assert.ok(confirmRes.learnedTemplate, 'Debe aprender y guardar la plantilla en bank_templates');
    assert.ok(
      savedFirestoreDocs.has(`bank_templates/${confirmRes.learnedTemplate.bankId}`),
      'El nuevo patrón debe quedar almacenado en la colección bank_templates'
    );

    // Verificar que una futura lectura de ese mismo banco ahora se ejecuta en Etapa Primaria (Local) a costo cero
    let subsequentGeminiCalls = 0;
    const subsequentRead = await extractBankDataHybrid(
      { name: 'cooperativa_2.png', type: 'image/png' },
      {
        storage: mockStorage,
        tesseractWorker: {
          async recognize() {
            return {
              data: {
                text: unknownFormatOcrText,
                confidence: 88,
              },
            };
          },
        },
        fetchImpl: async () => {
          subsequentGeminiCalls += 1;
          throw new Error('No debe llamar a Gemini API después de haber aprendido el formato');
        },
      }
    );

    assert.equal(subsequentRead.stage, 'primary-local-ocr');
    assert.equal(subsequentRead.usedGeminiFallback, false);
    assert.equal(subsequentRead.apiCost, 0);
    assert.equal(subsequentGeminiCalls, 0);
    assert.equal(subsequentRead.bankName, 'Cooperativa Sagrada Familia');
    assert.equal(subsequentRead.accountsList[0].accountNumber, '88004411');

    // 7. Verificar cero llamadas a console.log en ocrExtractor.js y módulos relacionados
    for (const relPath of [
      'src/js/services/ocrExtractor.js',
      'public/js/services/ocrExtractor.js',
      'src/js/services/templateLearner.js',
      'src/js/services/accountExtractor.js',
      'src/js/components/ImportAccountModal.js',
    ]) {
      const src = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const withoutComments = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        withoutComments.includes('console.log('),
        false,
        `El archivo ${relPath} no debe contener llamadas a console.log`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 28. Extracción Completa de N Productos sin Límite (5 Posiciones BAC Credomatic)
//     y Reparación del Catálogo del Selector de Bancos en ImportAccountModal
// ---------------------------------------------------------------------------
describe('28. Extracción Completa de N Productos sin Límite y Reparación del Selector de Bancos en ImportAccountModal', () => {
  it('extrae las 5 posiciones completas de BAC Credomatic (incluyendo después de Tarjetas personales) y renderiza el catálogo completo de bancos de Honduras en <select> permitiendo onChange', async () => {
    const fs = await import('node:fs/promises');
    const {
      HYBRID_EXTRACTOR_SYSTEM_PROMPT,
      parseMultiProductBankText,
      extractBankDataHybrid,
    } = await import('../src/js/services/ocrExtractor.js');
    const {
      ACCOUNT_EXTRACTOR_SYSTEM_PROMPT,
      parseBatchAccountsFromTextFallback,
    } = await import('../src/js/services/accountExtractor.js');
    const {
      extractBacAccounts,
      applyTemplateExtractionRules,
      DEFAULT_BANK_TEMPLATES,
    } = await import('../src/js/services/templateLearner.js');
    const {
      ImportAccountModal,
      HONDURAS_BANKS_LIST,
      HONDURAS_BANK_CATALOG_GROUPS,
      renderBankSelectOptionsMarkup,
    } = await import('../src/js/components/ImportAccountModal.js');
    const { HONDURAS_FINANCIAL_ENTITIES } = await import('../public/js/domain/models.js');

    // 1. Verificar prompts del sistema actualizados para continuar después de "Tarjetas personales" sin truncar en 2 elementos
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('Tarjetas personales'));
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('726935871'));
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('751666931'));
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('758886371'));
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('3244'));
    assert.ok(HYBRID_EXTRACTOR_SYSTEM_PROMPT.includes('0618'));

    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('Tarjetas personales'));
    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('726935871'));
    assert.ok(ACCOUNT_EXTRACTOR_SYSTEM_PROMPT.includes('0618'));

    // 2. Imagen de ejemplo BAC Credomatic (App móvil con "Cuentas personales" y "Tarjetas personales")
    const bacFivePositionsOcrText = [
      'BAC Credomatic',
      'Cuentas personales',
      'HN - Cuenta',
      'bancaria 726935871 L401.28',
      'HN - Cuenta',
      'bancaria 751666931 $3,705.95',
      'HN - Negocio',
      'Lempiras 758886371 L5,963.18',
      'Tarjetas personales',
      'HN - Tarjeta L8,154.03',
      'AMEX ****-3244 $0.00',
      'HN - Tarjeta L46,852.97',
      'MCARD ****-0618 $11.49',
    ].join('\n');

    // 2.a) Verificar parseMultiProductBankText en ocrExtractor.js
    const multiParsedObj = parseMultiProductBankText(bacFivePositionsOcrText, {
      defaultBankName: 'BAC Credomatic',
    });
    const multiParsed = multiParsedObj.accountsList;
    assert.ok(
      multiParsed.length >= 5,
      `Se esperaban las 5 posiciones de BAC Credomatic en parseMultiProductBankText, se obtuvieron ${multiParsed.length}`
    );

    const pos1 = multiParsed.find((a) => a.accountNumber === '726935871');
    const pos2 = multiParsed.find((a) => a.accountNumber === '751666931');
    const pos3 = multiParsed.find((a) => a.accountNumber === '758886371');
    const pos4 = multiParsed.find((a) => a.accountNumber === '3244');
    const pos5 = multiParsed.find((a) => a.accountNumber === '0618');

    assert.ok(pos1, 'Falta posición 1: Cuenta bancaria 726935871');
    assert.equal(pos1.currency, 'HNL');
    assert.equal(pos1.currentBalance, 401.28);
    assert.equal(pos1.isCreditCard, false);

    assert.ok(pos2, 'Falta posición 2: Cuenta bancaria 751666931');
    assert.equal(pos2.currency, 'USD');
    assert.equal(pos2.currentBalance, 3705.95);
    assert.equal(pos2.isCreditCard, false);

    assert.ok(pos3, 'Falta posición 3: Negocio Lempiras 758886371');
    assert.equal(pos3.currency, 'HNL');
    assert.equal(pos3.currentBalance, 5963.18);
    assert.equal(pos3.isCreditCard, false);

    assert.ok(pos4, 'Falta posición 4: Tarjeta AMEX 3244');
    assert.equal(pos4.currency, 'HNL');
    assert.equal(pos4.currentBalance, 8154.03);
    assert.equal(pos4.isCreditCard, true);
    assert.ok(pos4.dualBalances);
    assert.equal(pos4.dualBalances.HNL, 8154.03);
    assert.equal(pos4.dualBalances.USD, 0);

    assert.ok(pos5, 'Falta posición 5: Tarjeta MCARD 0618');
    assert.equal(pos5.currency, 'HNL');
    assert.equal(pos5.currentBalance, 46852.97);
    assert.equal(pos5.isCreditCard, true);
    assert.ok(pos5.dualBalances);
    assert.equal(pos5.dualBalances.HNL, 46852.97);
    assert.equal(pos5.dualBalances.USD, 11.49);

    // 2.b) Verificar extractBacAccounts y applyTemplateExtractionRules en templateLearner.js
    const bacTemplateAccounts = extractBacAccounts(bacFivePositionsOcrText);
    assert.equal(bacTemplateAccounts.length, 5);
    const bacMobileTemplate = DEFAULT_BANK_TEMPLATES.find((t) => t.bankId === 'bac_mobile');
    const ruleResult = applyTemplateExtractionRules(bacFivePositionsOcrText, bacMobileTemplate);
    assert.equal(ruleResult.accountsList.length, 5);

    // 2.c) Verificar parseBatchAccountsFromTextFallback en accountExtractor.js
    const batchFallback = parseBatchAccountsFromTextFallback(bacFivePositionsOcrText);
    assert.equal(batchFallback.bankName, 'BAC Credomatic');
    assert.equal(batchFallback.accountsList.length, 5);
    assert.deepEqual(
      batchFallback.accountsList.map((a) => a.accountNumber),
      ['726935871', '751666931', '758886371', '3244', '0618']
    );

    // 2.d) Verificar extractBankDataHybrid end-to-end
    const hybridRes = await extractBankDataHybrid(
      { name: 'bac_5_posiciones.png', type: 'image/png' },
      {
        tesseractWorker: {
          async recognize() {
            return {
              data: {
                text: bacFivePositionsOcrText,
                confidence: 92,
              },
            };
          },
        },
      }
    );
    assert.equal(hybridRes.bankName, 'BAC Credomatic');
    assert.equal(hybridRes.accountsList.length, 5);

    // 3. Reparación del Selector "Nombre de Banco" en la UI (ImportAccountModal.js)
    //    Verificar que contiene exactamente las mismas entidades que "Entidad Bancaria" en "Modificar Cuenta o Meta"
    const expectedAllEntities = [
      ...HONDURAS_FINANCIAL_ENTITIES.bancos,
      ...HONDURAS_FINANCIAL_ENTITIES.cooperativas,
      ...HONDURAS_FINANCIAL_ENTITIES.financierasYBilleteras,
    ];
    for (const entity of expectedAllEntities) {
      assert.ok(
        HONDURAS_BANKS_LIST.includes(entity),
        `El catálogo del selector de bancos debe incluir "${entity}"`
      );
    }
    assert.equal(HONDURAS_BANK_CATALOG_GROUPS.length, 3);

    // Verificar que renderBankSelectOptionsMarkup SIEMPRE renderiza el catálogo completo y marca como selected el banco detectado por la IA
    const selectMarkup = renderBankSelectOptionsMarkup('BAC Credomatic');
    for (const entity of expectedAllEntities) {
      assert.ok(
        selectMarkup.includes(`value="${entity}"`),
        `El <select> debe incluir <option value="${entity}"> incluso cuando la IA detectó BAC Credomatic`
      );
    }
    assert.ok(
      selectMarkup.includes('<option value="BAC Credomatic" selected>BAC Credomatic</option>'),
      'El banco detectado por la IA (BAC Credomatic) debe marcarse como selected'
    );

    // Verificar que en ImportAccountModal el evento onChange / cambio de banco permite elegir cualquier otro banco sin bloquear ni limpiar las opciones
    const modal = new ImportAccountModal({
      getState: () => ({ accounts: [], transactions: [] }),
    });
    modal.renderPreview(hybridRes, hybridRes.source);
    assert.equal(modal.accountsList.length, 5);
    assert.equal(modal.accountsList[0].bankName, 'BAC Credomatic');

    // Simular cambio de banco en la fila 0 y globalmente a "Banco Atlántida" y luego a "Cooperativa Sagrada Familia"
    modal.updateAccountAtIndex(0, 'bankName', 'Banco Atlántida');
    assert.equal(modal.accountsList[0].bankName, 'Banco Atlántida');

    const rowTableHtmlAfterChange = modal.renderAccountsListTable();
    for (const entity of expectedAllEntities) {
      assert.ok(
        rowTableHtmlAfterChange.includes(`value="${entity}"`),
        `Después de cambiar el banco, el <select> debe seguir conteniendo todas las opciones del catálogo (${entity})`
      );
    }
    assert.ok(
      rowTableHtmlAfterChange.includes('<option value="Banco Atlántida" selected>Banco Atlántida</option>'),
      'El nuevo banco seleccionado debe quedar marcado como selected'
    );

    modal.updateAccountAtIndex(0, 'bankName', 'Cooperativa Sagrada Familia');
    assert.equal(modal.accountsList[0].bankName, 'Cooperativa Sagrada Familia');

    // 4. Cero llamados a console.log
    for (const relPath of [
      'src/js/services/ocrExtractor.js',
      'src/js/services/accountExtractor.js',
      'src/js/services/templateLearner.js',
      'src/js/components/ImportAccountModal.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Cero llamados a console.log permitidos en ${relPath}`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 29. Limpieza Completa de Estado en Logout y Estado Inicial para Visitantes
//     No Autenticados (src/js/services/auth.js, dashboard.js, app.js)
// ---------------------------------------------------------------------------
describe('29. Limpieza Completa de Estado en Logout y Estado Inicial para Visitantes No Autenticados', () => {
  it('limpia variables en memoria, resetea contadores y contenedores DOM a cero/vacío, limpia localStorage/sessionStorage en signOut y redirige al modal de Login para usuarios no autenticados', async () => {
    const fs = await import('node:fs/promises');
    const {
      cleanupOnboardingOnLogout,
      performCompleteLogoutCleanup,
      handleUnauthenticatedVisitorState,
      signOutWithCompleteCleanup,
      clearUserAndWorkspaceStorageKeys,
      resetInMemoryStateOnLogout,
      redirectToLoginModal,
    } = await import('../src/js/services/auth.js');
    const {
      resetDashboardDomToZeroAndEmpty,
      clearDashboardDomContainers,
    } = await import('../src/js/services/dashboard.js');

    // 1. Crear almacenamiento simulado con datos residuales de una sesión previa
    const storageMap = new Map([
      ['Pisto_open_finance_state_v1', JSON.stringify({ accounts: [{ id: 'acc_1', balance: 57843.49 }] })],
      ['pisto_local_auth_session_v1', JSON.stringify({ uid: 'uid_prev', email: 'prev@pisto.hn' })],
      ['pisto_gemini_api_key_v1', 'AIzaSySecretKey'],
      ['pisto_custom_firebase_config', '{"apiKey":"abc"}'],
      ['pisto_firestore_accounts_ws_ws_uid_prev', '[{"id":"acc_1"}]'],
      ['pisto_firestore_transactions_ws_ws_uid_prev', '[{"id":"tx_1"}]'],
      ['pisto_firestore_budgets_ws_ws_uid_prev', '{"food":5000}'],
      ['pisto_dashboard_metrics_ws_ws_uid_prev', '{"totalIncludedBalance":57843.49}'],
    ]);
    const mockStorage = {
      map: storageMap,
      get length() {
        return storageMap.size;
      },
      key(idx) {
        return Array.from(storageMap.keys())[idx] ?? null;
      },
      getItem(k) {
        return storageMap.has(k) ? storageMap.get(k) : null;
      },
      setItem(k, v) {
        storageMap.set(k, String(v));
      },
      removeItem(k) {
        storageMap.delete(k);
      },
      clear() {
        storageMap.clear();
      },
    };

    let sessionCleared = false;
    const mockSessionStorage = {
      clear() {
        sessionCleared = true;
      },
    };

    // 2. Crear elementos DOM simulados con datos residuales (ej. L 57,843.49 y 6 tarjetas de cuentas)
    const domElements = {
      'kpi-total-balance': { textContent: 'L 57,843.49' },
      'kpi-period-income': { textContent: '+ L 18,500.00' },
      'kpi-period-expense': { textContent: '- L 6,200.00' },
      'kpi-savings-rate': { textContent: '66%' },
      'accounts-grid': {
        innerHTML: '<article class="account-card">Banco Promerica</article><article class="account-card">Banco Ficohsa</article>',
      },
      'ledger-groups-mount': {
        innerHTML: '<section class="ledger-day-group">Transacción residual</section>',
      },
      'account-detail-tx-tbody': { innerHTML: '<tr><td>Detalle residual</td></tr>' },
      'statement-items-tbody': { innerHTML: '<tr><td>Estado de cuenta residual</td></tr>' },
      'import-account-accounts-tbody': { innerHTML: '<tr><td>Cuenta importada residual</td></tr>' },
      'import-account-tx-tbody': { innerHTML: '<tr><td>Movimiento importado residual</td></tr>' },
      'dashboard-empty-state-banner': {
        innerHTML: '<div>Banner</div>',
        classList: { add() {}, remove() {} },
      },
      'archived-accounts-count-badge': {
        textContent: '(3)',
        classList: { add() {}, toggle() {} },
      },
      'btn-profile-signout': {
        hidden: false,
        style: { display: '' },
        classList: { add() {}, remove() {} },
        setAttribute() {},
      },
      'auth-dialog': {
        open: false,
        showModal() {
          this.open = true;
        },
        setAttribute(attr) {
          if (attr === 'open') this.open = true;
        },
      },
    };
    const mockDoc = {
      getElementById(id) {
        return domElements[id] || null;
      },
      querySelectorAll() {
        return [];
      },
    };

    // 3. Estado en memoria con cuentas y transacciones previas
    const state = {
      currentWorkspaceId: 'ws_uid_prev',
      settings: {
        workspaceId: 'ws_uid_prev',
        currentUid: 'uid_prev',
        personalViewMode: true,
        baseCurrency: 'USD',
        currencyFilter: 'USD',
      },
      accounts: [
        { id: 'acc_promerica', name: 'Banco Promerica', initialBalance: 0 },
        { id: 'acc_ficohsa', name: 'Banco Ficohsa', initialBalance: 57843.49 },
      ],
      transactions: [{ id: 'tx_prev_1', amount: 1500, currency: 'HNL' }],
      budgets: { food: 4000 },
    };

    let authModalOpened = false;
    const mockApp = {
      currentWorkspaceId: 'ws_uid_prev',
      accounts: [...state.accounts],
      transactions: [...state.transactions],
      activeDetailAccountId: 'acc_ficohsa',
      lastInsightsResult: { summary: 'old' },
      ledgerFilters: { currencyFilter: 'USD', accountFilter: 'acc_ficohsa', typeFilter: 'expense', searchQuery: 'cafe' },
      profileView: {
        openAuthModal(isRegister) {
          authModalOpened = true;
          assert.equal(isRegister, false);
          domElements['auth-dialog'].showModal();
        },
      },
    };

    let firebaseSignOutCalled = false;
    const mockAuthService = {
      currentUser: { uid: 'uid_prev', email: 'prev@pisto.hn' },
      currentProfile: { uid: 'uid_prev', workspaceId: 'ws_uid_prev' },
      currentWorkspaceId: 'ws_uid_prev',
      accounts: [...state.accounts],
      transactions: [...state.transactions],
      firebaseAuth: { currentUser: { uid: 'uid_prev' } },
      authModule: {
        async signOut() {
          firebaseSignOutCalled = true;
        },
      },
    };

    // 4. Ejecutar cierre de sesión con limpieza completa (`signOutWithCompleteCleanup`)
    const logoutRes = await signOutWithCompleteCleanup({
      auth: mockAuthService.firebaseAuth,
      signOut: mockAuthService.authModule.signOut,
      state,
      app: mockApp,
      authService: mockAuthService,
      profileView: mockApp.profileView,
      storage: mockStorage,
      sessionStorage: mockSessionStorage,
      workspaceId: 'ws_uid_prev',
      docRef: mockDoc,
    });

    assert.equal(firebaseSignOutCalled, true);

    // 4a. Verificar limpieza de todas las variables de estado en memoria
    assert.equal(logoutRes.currentWorkspaceId, null);
    assert.deepEqual(logoutRes.accounts, []);
    assert.deepEqual(logoutRes.transactions, []);
    assert.equal(state.currentWorkspaceId, null);
    assert.deepEqual(state.accounts, []);
    assert.deepEqual(state.transactions, []);
    assert.deepEqual(state.budgets, {});
    assert.equal(state.settings.workspaceId, null);
    assert.equal(state.settings.currentUid, null);
    assert.equal(mockApp.currentWorkspaceId, null);
    assert.deepEqual(mockApp.accounts, []);
    assert.deepEqual(mockApp.transactions, []);
    assert.equal(mockAuthService.currentUser, null);
    assert.equal(mockAuthService.currentProfile, null);
    assert.equal(mockAuthService.currentWorkspaceId, null);

    // 4b. Verificar reseteo explícito de los elementos del Dashboard en el DOM a cero/vacío
    assert.equal(domElements['kpi-total-balance'].textContent, 'L 0.00');
    assert.equal(domElements['kpi-period-income'].textContent, '+ L 0.00');
    assert.equal(domElements['kpi-period-expense'].textContent, '- L 0.00');
    assert.equal(domElements['kpi-savings-rate'].textContent, '0%');
    assert.equal(domElements['accounts-grid'].innerHTML, '');
    assert.equal(domElements['ledger-groups-mount'].innerHTML, '');
    assert.equal(domElements['account-detail-tx-tbody'].innerHTML, '');
    assert.equal(domElements['statement-items-tbody'].innerHTML, '');
    assert.equal(domElements['import-account-accounts-tbody'].innerHTML, '');
    assert.equal(domElements['import-account-tx-tbody'].innerHTML, '');

    // 4c. Verificar limpieza de claves residuales en localStorage y sessionStorage
    assert.equal(sessionCleared, true);
    assert.equal(mockStorage.getItem('Pisto_open_finance_state_v1'), null);
    assert.equal(mockStorage.getItem('pisto_local_auth_session_v1'), null);
    assert.equal(mockStorage.getItem('pisto_gemini_api_key_v1'), null);
    assert.equal(mockStorage.getItem('pisto_custom_firebase_config'), null);
    assert.equal(mockStorage.getItem('pisto_firestore_accounts_ws_ws_uid_prev'), null);
    assert.equal(mockStorage.getItem('pisto_firestore_transactions_ws_ws_uid_prev'), null);
    assert.equal(mockStorage.getItem('pisto_firestore_budgets_ws_ws_uid_prev'), null);
    assert.equal(mockStorage.getItem('pisto_dashboard_metrics_ws_ws_uid_prev'), null);

    // 4d. Verificar redirección inmediata al modal de Inicio de Sesión / Registro
    assert.equal(authModalOpened, true);
    assert.equal(domElements['auth-dialog'].open, true);

    // 5. Verificar Estado Inicial por Defecto para Visitantes / No Logueados (`onAuthStateChanged` con `user === null`)
    domElements['kpi-total-balance'].textContent = 'L 57,843.49';
    domElements['accounts-grid'].innerHTML = '<article>Residual</article>';
    domElements['ledger-groups-mount'].innerHTML = '<section>Residual</section>';
    domElements['auth-dialog'].open = false;
    authModalOpened = false;
    state.accounts = [{ id: 'acc_residual', initialBalance: 57843.49 }];
    state.transactions = [{ id: 'tx_residual', amount: 500 }];

    const visitorState = handleUnauthenticatedVisitorState({
      state,
      app: mockApp,
      authService: mockAuthService,
      profileView: mockApp.profileView,
      storage: mockStorage,
      docRef: mockDoc,
    });

    assert.equal(visitorState.currentWorkspaceId, null);
    assert.equal(state.accounts.length, 0);
    assert.equal(state.transactions.length, 0);
    assert.equal(domElements['kpi-total-balance'].textContent, 'L 0.00');
    assert.equal(domElements['kpi-period-income'].textContent, '+ L 0.00');
    assert.equal(domElements['kpi-period-expense'].textContent, '- L 0.00');
    assert.equal(domElements['kpi-savings-rate'].textContent, '0%');
    assert.equal(domElements['accounts-grid'].innerHTML, '');
    assert.equal(domElements['ledger-groups-mount'].innerHTML, '');
    assert.equal(authModalOpened, true);
    assert.equal(domElements['auth-dialog'].open, true);

    // 6. Cero llamados a console.log en todos los módulos modificados
    for (const relPath of [
      'src/js/services/auth.js',
      'public/js/services/authProfileService.js',
      'src/js/services/dashboard.js',
      'public/js/app.js',
      'src/js/app.js',
      'public/js/ui/profileView.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Cero llamados a console.log permitidos en ${relPath}`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 30. Botón Único "📷 Escanear Documento / PDF", Motor Unificado de Clasificación/OCR,
//     Asociación Automática a Cuentas en Firestore y SmartScanModal
// ---------------------------------------------------------------------------
describe('Unified Smart Scan Button, Classification & OCR Engine, Auto-Account Association & SmartScanModal', () => {
  it('1. unifica la UI en la pestaña Transacciones con el único botón #btn-smart-scan y el texto descriptivo requerido', async () => {
    const fs = await import('node:fs/promises');
    const {
      SMART_SCAN_BUTTON_ID,
      SMART_SCAN_BUTTON_LABEL,
      SMART_SCAN_BANNER_DESCRIPTION,
      renderSmartScanBannerMarkup,
      TransactionsView,
    } = await import('../src/js/components/TransactionsView.js');

    assert.equal(SMART_SCAN_BUTTON_ID, 'btn-smart-scan');
    assert.equal(SMART_SCAN_BUTTON_LABEL, '📷 Escanear Documento / PDF');
    assert.equal(
      SMART_SCAN_BANNER_DESCRIPTION,
      'Escanea facturas, recibos, vouchers POS, comprobantes de crédito/débito o estados de cuenta en PDF para registrar movimientos automáticamente.'
    );

    const bannerHtml = renderSmartScanBannerMarkup();
    assert.ok(bannerHtml.includes('id="btn-smart-scan"'));
    assert.ok(bannerHtml.includes('📷 Escanear Documento / PDF'));
    assert.ok(bannerHtml.includes(SMART_SCAN_BANNER_DESCRIPTION));
    assert.equal(bannerHtml.includes('btn-scan-voucher'), false);
    assert.equal(bannerHtml.includes('btn-upload-statement'), false);

    // Verificar en index.html y public/index.html
    for (const htmlPath of ['index.html', 'public/index.html']) {
      const html = await fs.readFile(new URL(`../${htmlPath}`, import.meta.url), 'utf8');
      assert.ok(
        html.includes('id="btn-smart-scan"'),
        `Debe existir #btn-smart-scan en ${htmlPath}`
      );
      assert.ok(
        html.includes('📷 Escanear Documento / PDF'),
        `Debe mostrar "📷 Escanear Documento / PDF" en ${htmlPath}`
      );
      assert.ok(
        html.includes(SMART_SCAN_BANNER_DESCRIPTION),
        `Debe incluir el texto descriptivo exacto en ${htmlPath}`
      );
      assert.equal(
        html.includes('id="btn-scan-voucher"'),
        false,
        `No debe existir el botón antiguo #btn-scan-voucher en ${htmlPath}`
      );
      assert.equal(
        html.includes('id="btn-upload-statement"'),
        false,
        `No debe existir el botón antiguo #btn-upload-statement en ${htmlPath}`
      );
    }

    // Verificar montaje de TransactionsView sobre un contenedor con botones legados
    const fakeBanner = {
      innerHTML: '<button id="btn-scan-voucher"></button><button id="btn-upload-statement"></button>',
      querySelector: (sel) => {
        if (sel === '#btn-scan-voucher' && fakeBanner.innerHTML.includes('btn-scan-voucher')) {
          return {};
        }
        return null;
      },
    };
    const view = new TransactionsView();
    view.mountSmartScanBanner(fakeBanner);
    assert.ok(fakeBanner.innerHTML.includes('id="btn-smart-scan"'));
    assert.ok(fakeBanner.innerHTML.includes(SMART_SCAN_BANNER_DESCRIPTION));
  });

  it('2. clasifica documentos (Voucher POS, Factura/Recibo, Comprobante de Crédito, Comprobante de Débito) y sanitiza comas de miles ("3,901.33" -> 3901.33)', async () => {
    const {
      SMART_SCAN_DOCUMENT_TYPES,
      sanitizeSmartScanAmount,
      classifySmartScanDocumentType,
      parseSmartScanText,
      extractSmartScanDocument,
    } = await import('../src/js/services/smartScanExtractor.js');

    assert.equal(sanitizeSmartScanAmount('3,901.33'), 3901.33);
    assert.equal(sanitizeSmartScanAmount('L. 14,250.75'), 14250.75);
    assert.equal(sanitizeSmartScanAmount('$ 1,050.00'), 1050.0);

    // a) Voucher POS
    const posSample = `
      BAC CREDOMATIC
      COMPRA POS
      SUPERMERCADOS LA COLONIA
      FECHA: 18/10/2026
      TARJETA VISA **** 4589
      AUTORIZACION: 991204
      LOTE: 044
      TOTAL: L. 3,901.33
    `;
    assert.equal(
      classifySmartScanDocumentType(posSample),
      SMART_SCAN_DOCUMENT_TYPES.VOUCHER_POS
    );
    const parsedPos = await parseSmartScanText(posSample, { accounts: [], transactions: [] });
    assert.equal(parsedPos.fecha, '2026-10-18');
    assert.equal(parsedPos.monto, 3901.33);
    assert.equal(parsedPos.moneda, 'HNL');
    assert.equal(parsedPos.tipoDocumento, 'Voucher POS');
    assert.equal(parsedPos.tipoTransaccion, 'expense');
    assert.equal(parsedPos.cuentaIdentificada, '4589');

    // b) Comprobante de Crédito (Ingreso)
    const creditSample = `
      BANPAIS
      COMPROBANTE DE CREDITO
      TRANSFERENCIA RECIBIDA ACH
      FECHA: 2026-10-20
      CUENTA DESTINO: 210045998821
      MONTO TOTAL: USD 1,250.50
    `;
    assert.equal(
      classifySmartScanDocumentType(creditSample),
      SMART_SCAN_DOCUMENT_TYPES.CREDIT_SLIP
    );
    const parsedCredit = await extractSmartScanDocument(creditSample, {
      accounts: [],
      transactions: [],
    });
    assert.equal(parsedCredit.fecha, '2026-10-20');
    assert.equal(parsedCredit.monto, 1250.5);
    assert.equal(parsedCredit.moneda, 'USD');
    assert.equal(parsedCredit.tipoDocumento, 'Comprobante de Crédito (Ingreso)');
    assert.equal(parsedCredit.tipoTransaccion, 'income');
    assert.equal(parsedCredit.cuentaIdentificada, '210045998821');

    // c) Comprobante de Débito (Gasto)
    const debitSample = `
      BANCO ATLANTIDA
      COMPROBANTE DE DEBITO
      TRANSFERENCIA ENVIADA A TERCEROS
      FECHA: 19/10/2026
      CUENTA ORIGEN: *7732
      TOTAL: L 2,400.00
    `;
    assert.equal(
      classifySmartScanDocumentType(debitSample),
      SMART_SCAN_DOCUMENT_TYPES.DEBIT_SLIP
    );
    const parsedDebit = await parseSmartScanText(debitSample, {
      accounts: [],
      transactions: [],
    });
    assert.equal(parsedDebit.fecha, '2026-10-19');
    assert.equal(parsedDebit.monto, 2400);
    assert.equal(parsedDebit.tipoDocumento, 'Comprobante de Débito (Gasto)');
    assert.equal(parsedDebit.tipoTransaccion, 'expense');
    assert.equal(parsedDebit.cuentaIdentificada, '7732');

    // d) Factura/Recibo
    const invoiceSample = `
      FARMACIA KIELSA
      RTN 08019002112233
      FACTURA SAR 000-001-01-00049120
      FECHA: 21/10/2026
      TOTAL A PAGAR: L 645.20
    `;
    assert.equal(
      classifySmartScanDocumentType(invoiceSample),
      SMART_SCAN_DOCUMENT_TYPES.INVOICE_RECEIPT
    );
  });

  it('3. consulta las cuentas en Firestore del workspace y asocia automáticamente si coincide accountNumber o últimos 4 dígitos, o habilita selección manual si no coincide', async () => {
    const { matchAccountFromWorkspace } = await import(
      '../src/js/services/smartScanExtractor.js'
    );

    const firestoreAccountsDocs = [
      {
        id: 'acc_bac_ahorro',
        data: () => ({
          id: 'acc_bac_ahorro',
          name: 'BAC Ahorro Lempiras',
          accountNumber: '200014589904',
          currency: 'HNL',
          archived: false,
        }),
      },
      {
        id: 'acc_ficohsa_tc',
        data: () => ({
          id: 'acc_ficohsa_tc',
          name: 'Ficohsa Infinite',
          accountNumber: '4589',
          currency: 'USD',
          archived: false,
        }),
      },
      {
        id: 'acc_archived_old',
        data: () => ({
          id: 'acc_archived_old',
          name: 'Cuenta Archivada',
          accountNumber: '1111',
          currency: 'HNL',
          archived: true,
        }),
      },
    ];

    let queriedPath = null;
    const mockFirestoreModule = {
      collection: (_db, ...segments) => {
        queriedPath = segments.join('/');
        return { path: queriedPath };
      },
      getDocs: async () => ({
        docs: firestoreAccountsDocs,
      }),
    };

    // Caso A: Coincidencia por últimos 4 dígitos ("9904" -> acc_bac_ahorro)
    const matchByLast4 = await matchAccountFromWorkspace('9904', [], {
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_demo_user',
    });
    assert.equal(queriedPath, 'workspaces/ws_demo_user/accounts');
    assert.equal(matchByLast4.matched, true);
    assert.equal(matchByLast4.accountId, 'acc_bac_ahorro');
    assert.equal(matchByLast4.matchedAccount.name, 'BAC Ahorro Lempiras');
    assert.equal(matchByLast4.activeAccounts.length, 2); // excluye archivada

    // Caso B: Coincidencia exacta por número completo ("200014589904" -> acc_bac_ahorro)
    const matchByFull = await matchAccountFromWorkspace('200014589904', [], {
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_demo_user',
    });
    assert.equal(matchByFull.matched, true);
    assert.equal(matchByFull.accountId, 'acc_bac_ahorro');

    // Caso C: Sin coincidencia ("8812") -> matched: false y devuelve lista completa de cuentas activas
    const noMatch = await matchAccountFromWorkspace('8812', [], {
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_demo_user',
    });
    assert.equal(noMatch.matched, false);
    assert.equal(noMatch.accountId, '');
    assert.equal(noMatch.activeAccounts.length, 2);
  });

  it('4. en SmartScanModal detecta duplicados ("Sobreescribir", "Crear Nueva", "Omitir"), guarda en Firestore y actualiza el saldo de la cuenta asociada', async () => {
    const fs = await import('node:fs/promises');
    const {
      DUPLICATE_RESOLUTION_ACTIONS,
      confirmAndPersistSmartScanTransaction,
      renderSmartScanModalMarkup,
    } = await import('../src/js/components/SmartScanModal.js');
    const { detectSmartScanDuplicate } = await import(
      '../src/js/services/smartScanExtractor.js'
    );

    const modalHtml = renderSmartScanModalMarkup();
    assert.ok(modalHtml.includes('value="overwrite"'));
    assert.ok(modalHtml.includes('Sobreescribir'));
    assert.ok(modalHtml.includes('value="create_new"'));
    assert.ok(modalHtml.includes('Crear Nueva'));
    assert.ok(modalHtml.includes('value="skip"'));
    assert.ok(modalHtml.includes('Omitir'));

    const state = {
      activeWorkspaceId: 'ws_test_scan',
      settings: { exchangeRateUSD: 24.85 },
      accounts: [
        {
          id: 'acc_main',
          name: 'BAC Ahorro',
          accountNumber: '4589',
          currency: 'HNL',
          initialBalance: 10000,
          currentBalance: 10000,
        },
      ],
      transactions: [
        {
          id: 'tx_existing_1',
          type: 'expense',
          amount: 3901.33,
          currency: 'HNL',
          categoryId: 'groceries',
          accountId: 'acc_main',
          date: '2026-10-18',
          note: 'LA COLONIA · Cuenta/Tarjeta *4589',
        },
      ],
    };

    // 4a. Detectar movimiento duplicado (misma fecha, monto y concepto)
    const dupCheck = detectSmartScanDuplicate(
      {
        fecha: '2026-10-18',
        comercio: 'LA COLONIA',
        monto: '3,901.33',
        moneda: 'HNL',
      },
      state.transactions,
      'acc_main'
    );
    assert.equal(dupCheck.isDuplicate, true);
    assert.equal(dupCheck.duplicateTx.id, 'tx_existing_1');

    // 4b. Opción "Omitir" (skip) -> no modifica ni crea transacciones
    const skipRes = await confirmAndPersistSmartScanTransaction({
      extractedData: {
        fecha: '2026-10-18',
        comercio: 'LA COLONIA',
        monto: '3,901.33',
        moneda: 'HNL',
        tipoDocumento: 'Voucher POS',
        cuentaIdentificada: '4589',
        accountId: 'acc_main',
      },
      state,
      duplicateResolution: DUPLICATE_RESOLUTION_ACTIONS.SKIP,
      duplicateTx: dupCheck.duplicateTx,
    });
    assert.equal(skipRes.saved, false);
    assert.equal(skipRes.action, 'skip');
    assert.equal(state.transactions.length, 1);

    // 4c. Opción "Sobreescribir" (overwrite) -> actualiza transacción existente y recalcula saldo en Firestore
    const firestoreWrites = [];
    const mockFirestoreModule = {
      doc: (_db, ...pathParts) => ({ path: pathParts.join('/') }),
      setDoc: async (ref, data) => {
        firestoreWrites.push({ op: 'setDoc', path: ref.path, data });
      },
      updateDoc: async (ref, data) => {
        firestoreWrites.push({ op: 'updateDoc', path: ref.path, data });
      },
    };

    const overwriteRes = await confirmAndPersistSmartScanTransaction({
      extractedData: {
        fecha: '2026-10-18',
        comercio: 'LA COLONIA ACTUALIZADO',
        monto: '4,000.00',
        moneda: 'HNL',
        tipoDocumento: 'Voucher POS',
        cuentaIdentificada: '4589',
        accountId: 'acc_main',
        categoryId: 'groceries',
      },
      state,
      duplicateResolution: DUPLICATE_RESOLUTION_ACTIONS.OVERWRITE,
      duplicateTx: dupCheck.duplicateTx,
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_test_scan',
    });

    assert.equal(overwriteRes.saved, true);
    assert.equal(overwriteRes.action, 'overwrite');
    assert.equal(state.transactions.length, 1);
    assert.equal(state.transactions[0].amount, 4000);
    assert.equal(overwriteRes.newAccountBalance, 6000); // 10,000 - 4,000
    assert.equal(state.accounts[0].currentBalance, 6000);
    assert.ok(
      firestoreWrites.some((w) => w.path === 'workspaces/ws_test_scan/transactions/tx_existing_1')
    );
    assert.ok(
      firestoreWrites.some(
        (w) => w.path === 'workspaces/ws_test_scan/accounts/acc_main' && w.data.balance === 6000
      )
    );

    // 4d. Confirmar un "Comprobante de Crédito (Ingreso)" ("Crear Nueva") -> incrementa el saldo de la cuenta
    const creditRes = await confirmAndPersistSmartScanTransaction({
      extractedData: {
        fecha: '2026-10-21',
        comercio: 'DEPOSITO DE PLANILLA',
        monto: '2,500.00',
        moneda: 'HNL',
        tipoDocumento: 'Comprobante de Crédito (Ingreso)',
        cuentaIdentificada: '4589',
        accountId: 'acc_main',
        categoryId: 'salary',
      },
      state,
      duplicateResolution: DUPLICATE_RESOLUTION_ACTIONS.CREATE_NEW,
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_test_scan',
    });

    assert.equal(creditRes.saved, true);
    assert.equal(creditRes.transaction.type, 'income');
    assert.equal(state.transactions.length, 2);
    assert.equal(creditRes.newAccountBalance, 8500); // 6,000 + 2,500
    assert.equal(state.accounts[0].currentBalance, 8500);

    // 5. Verificar cero console.log en todos los archivos entregados
    for (const relPath of [
      'src/js/services/smartScanExtractor.js',
      'src/js/components/TransactionsView.js',
      'src/js/components/SmartScanModal.js',
      'public/js/app.js',
      'src/js/app.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Cero llamados a console.log permitidos en ${relPath}`
      );
    }
  });
});

describe('31. Evolución de SmartScanModal.js para Estados de Cuenta Multi-Movimiento, Creación Dinámica de Cuenta con writeBatch y Aprendizaje Adaptativo (bank_templates)', () => {
  it('incluye la opción "Estado de Cuenta (Múltiples Movimientos)" en <select id="document-type">, oculta campos individuales y renderiza la tabla interactiva con edición, selección y eliminación', async () => {
    const {
      SMART_SCAN_DOCUMENT_TYPES,
      parseSmartScanText,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      DOCUMENT_TYPE_SELECT_ID,
      formatSmartScanSubmitButtonLabel,
      renderStatementTransactionsRowsMarkup,
      renderSmartScanModalMarkup,
    } = await import('../src/js/components/SmartScanModal.js');

    // 1. Verificar opción en SMART_SCAN_DOCUMENT_TYPES y en <select id="document-type">
    assert.equal(
      SMART_SCAN_DOCUMENT_TYPES.BANK_STATEMENT,
      'Estado de Cuenta (Múltiples Movimientos)'
    );
    assert.equal(DOCUMENT_TYPE_SELECT_ID, 'document-type');

    const modalHtml = renderSmartScanModalMarkup();
    assert.ok(modalHtml.includes('id="document-type"'));
    assert.ok(
      modalHtml.includes(
        '<option value="Estado de Cuenta (Múltiples Movimientos)">Estado de Cuenta (Múltiples Movimientos)</option>'
      )
    );
    assert.ok(modalHtml.includes('id="smart-scan-single-fields"'));
    assert.ok(modalHtml.includes('id="smart-scan-statement-section"'));
    assert.ok(modalHtml.includes('id="smart-scan-statement-tbody"'));
    assert.ok(modalHtml.includes('Concepto/Comercio'));
    assert.ok(modalHtml.includes('Tipo (Ingreso/Gasto)'));

    // 2. Detectar automáticamente un Estado de Cuenta con múltiples movimientos desde OCR
    const rawStatementText = `
      BAC CREDOMATIC HONDURAS
      ESTADO DE CUENTA DE AHORROS
      Cuenta No: 2000998877
      Moneda: HNL
      12/10/2026 SUPERMERCADOS LA COLONIA L. 1,450.00
      14/10/2026 DEPOSITO DE PLANILLA QUINCENAL L. 18,500.00
      16/10/2026 ESTACION UNO TEGUCIGALPA L. 980.50
    `;
    const parsedStatement = parseSmartScanText(rawStatementText, {});
    assert.equal(
      parsedStatement.tipoDocumento,
      'Estado de Cuenta (Múltiples Movimientos)'
    );
    assert.equal(parsedStatement.isMultiRowStatement, true);
    assert.equal(parsedStatement.cuentaIdentificada, '2000998877');
    assert.equal(parsedStatement.bancoDetectado, 'BAC Credomatic Honduras');
    assert.equal(parsedStatement.statementTransactions.length, 3);
    assert.equal(parsedStatement.statementTransactions[0].tipo, 'expense');
    assert.equal(parsedStatement.statementTransactions[0].monto, 1450);
    assert.equal(parsedStatement.statementTransactions[1].tipo, 'income');
    assert.equal(parsedStatement.statementTransactions[1].monto, 18500);

    // 3. Renderizar filas interactivas con columnas: Checkbox [x] | Fecha | Concepto/Comercio | Monto | Tipo (Ingreso/Gasto) | Acción (🗑️ Eliminar)
    const rowsHtml = renderStatementTransactionsRowsMarkup(
      parsedStatement.statementTransactions
    );
    assert.ok(rowsHtml.includes('data-scan-row-check="0"'));
    assert.ok(rowsHtml.includes('data-scan-row-field="fecha"'));
    assert.ok(rowsHtml.includes('data-scan-row-field="comercio"'));
    assert.ok(rowsHtml.includes('data-scan-row-field="monto"'));
    assert.ok(rowsHtml.includes('data-scan-row-field="tipo"'));
    assert.ok(rowsHtml.includes('data-scan-row-delete="0"'));
    assert.ok(rowsHtml.includes('🗑️ Eliminar'));

    // 4. Botón dinámico de guardado
    assert.equal(formatSmartScanSubmitButtonLabel(false, 3), 'Guardar Movimiento');
    assert.equal(
      formatSmartScanSubmitButtonLabel(true, 3),
      'Guardar 3 Movimientos Seleccionados'
    );
    assert.equal(
      formatSmartScanSubmitButtonLabel(true, 1),
      'Guardar 1 Movimientos Seleccionados'
    );
  });

  it('valida si la cuenta asociada existe en Firestore, muestra el banner de creación dinámica, ejecuta writeBatch para crear cuenta + transacciones y guarda el patrón en bank_templates', async () => {
    const {
      formatMissingAccountBannerMessage,
      confirmAndPersistStatementBatch,
    } = await import('../src/js/components/SmartScanModal.js');
    const {
      getLocalBankTemplatesSync,
    } = await import('../src/js/services/templateLearner.js');

    // 1. Verificar mensaje exacto del banner de cuenta inexistente
    const bannerMsg = formatMissingAccountBannerMessage('2000998877');
    assert.equal(
      bannerMsg,
      '⚠️ La cuenta N.º 2000998877 no existe en tu espacio. Se creará automáticamente con la información del documento.'
    );

    // 2. Simular Firestore writeBatch + setDoc para creación atómica de cuenta + movimientos + bank_templates
    const batchOperations = [];
    let batchCommitted = false;
    const directSetDocs = [];

    const mockFirestoreModule = {
      doc: (_db, ...pathSegments) => ({ path: pathSegments.join('/') }),
      collection: (_db, ...pathSegments) => ({ path: pathSegments.join('/') }),
      writeBatch: () => ({
        set: (ref, data, options) => {
          batchOperations.push({ op: 'set', path: ref.path, data, options });
        },
        update: (ref, data) => {
          batchOperations.push({ op: 'update', path: ref.path, data });
        },
        commit: async () => {
          batchCommitted = true;
        },
      }),
      setDoc: async (ref, data, options) => {
        directSetDocs.push({ path: ref.path, data, options });
      },
    };

    const state = {
      activeWorkspaceId: 'ws_statement_batch',
      settings: { exchangeRateUSD: 24.85 },
      accounts: [
        {
          id: 'acc_other',
          name: 'Ficohsa Ahorro',
          accountNumber: '1122',
          currency: 'HNL',
          initialBalance: 5000,
          currentBalance: 5000,
        },
      ],
      transactions: [],
    };

    const statementTransactions = [
      {
        selected: true,
        fecha: '2026-10-12',
        comercio: 'SUPERMERCADOS LA COLONIA',
        monto: '1,450.00',
        moneda: 'HNL',
        tipo: 'expense',
        categoryId: 'groceries',
      },
      {
        selected: true,
        fecha: '2026-10-14',
        comercio: 'DEPOSITO DE PLANILLA',
        monto: '18,500.00',
        moneda: 'HNL',
        tipo: 'income',
        categoryId: 'salary',
      },
      {
        selected: false, // Desmarcado por el usuario -> no debe importarse
        fecha: '2026-10-16',
        comercio: 'MOVIMIENTO OMITIDO',
        monto: '500.00',
        moneda: 'HNL',
        tipo: 'expense',
        categoryId: 'other',
      },
    ];

    const rawStatementText = `
      BAC CREDOMATIC HONDURAS
      ESTADO DE CUENTA DE AHORROS
      Cuenta: 2000998877
      12/10/2026 SUPERMERCADOS LA COLONIA 1,450.00
      14/10/2026 DEPOSITO DE PLANILLA 18,500.00
    `;

    const result = await confirmAndPersistStatementBatch({
      statementTransactions,
      accountMetadata: {
        bankName: 'BAC Credomatic Honduras',
        accountNumber: '2000998877',
        accountType: 'bank',
        currency: 'HNL',
      },
      selectedAccountId: '',
      createMissingAccount: true,
      state,
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      workspaceId: 'ws_statement_batch',
      rawText: rawStatementText,
      wasEditedByUser: true,
    });

    assert.equal(result.saved, true);
    assert.equal(result.savedCount, 2);
    assert.ok(result.createdAccount);
    assert.equal(result.createdAccount.accountNumber, '2000998877');
    assert.equal(result.createdAccount.institution, 'BAC Credomatic Honduras');
    assert.equal(result.createdAccount.currency, 'HNL');

    // Verificar que la nueva cuenta fue agregada al estado y su saldo fue recalculado (+18,500 - 1,450 = 17,050)
    assert.equal(state.accounts.length, 2);
    assert.equal(result.newAccountBalance, 17050);

    // Verificar que writeBatch se ejecutó creando la cuenta en `accounts` y los 2 movimientos seleccionados en `transactions`
    assert.equal(batchCommitted, true);
    assert.ok(
      batchOperations.some(
        (op) =>
          op.path === `workspaces/ws_statement_batch/accounts/${result.accountId}` &&
          op.data.accountNumber === '2000998877'
      )
    );
    const txBatchWrites = batchOperations.filter((op) =>
      op.path.startsWith('workspaces/ws_statement_batch/transactions/')
    );
    assert.equal(txBatchWrites.length, 2);

    // 3. Verificar Aprendizaje Adaptativo en `bank_templates` (IndexedDB local + Firestore)
    assert.ok(result.learnedTemplate);
    assert.equal(result.learnedTemplate.bankName, 'BAC Credomatic Honduras');
    assert.ok(
      directSetDocs.some((docWrite) => docWrite.path.startsWith('bank_templates/'))
    );
    const localTemplates = getLocalBankTemplatesSync();
    assert.ok(
      localTemplates.some((tpl) => tpl.bankName === 'BAC Credomatic Honduras')
    );
  });
});

// ---------------------------------------------------------------------------
// 32. Estrategia Híbrida de Extracción en SmartScanModal (OCR Local Tesseract.js -> Gemini 2.5 Flash Respaldo)
// ---------------------------------------------------------------------------
describe('32. Hybrid Smart Scan Extraction (Tesseract.js Local OCR -> Gemini 2.5 Flash Fallback & UI Sync)', () => {
  it('captura archivos PNG, JPG, WEBP y PDF vía change o drop, prioriza Tesseract.js local con limpiadores regex y muestra "⏳ Procesando documento con OCR local..."', async () => {
    const {
      LOCAL_OCR_LOADING_STATUS,
      applySmartScanRegexCleaners,
      evaluateLocalOcrCompleteness,
      extractSmartScanDocument,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      extractFileFromInputOrDropEvent,
    } = await import('../src/js/components/TransactionsView.js');

    assert.equal(LOCAL_OCR_LOADING_STATUS, '⏳ Procesando documento con OCR local...');

    // 1. Verificar captura de archivos desde evento `change` y desde evento `drop`
    const fakePdfFile = new Blob(['%PDF-1.4 fake statement'], { type: 'application/pdf' });
    fakePdfFile.name = 'estado_cuenta_bac.pdf';
    const fakeWebpFile = new Blob(['RIFF....WEBP'], { type: 'image/webp' });
    fakeWebpFile.name = 'comprobante_pos.webp';

    const fromChange = extractFileFromInputOrDropEvent({
      target: { files: [fakeWebpFile] },
    });
    const fromDrop = extractFileFromInputOrDropEvent({
      dataTransfer: { files: [fakePdfFile] },
    });
    assert.equal(fromChange, fakeWebpFile);
    assert.equal(fromDrop, fakePdfFile);

    // 2. Verificar limpiadores regex (Fecha DD/MM/YYYY y YYYY-MM-DD, Montos con comas "3,901.33" -> 3901.33, Cuenta/Tarjeta y Banco/Comercio)
    const rawOcrSample = `
      BAC CREDOMATIC HONDURAS
      SUPERMERCADOS LA COLONIA
      FECHA: 22/10/2026
      TARJETA VISA: **** **** **** 4589
      TOTAL A PAGAR: L. 3,901.33
    `;
    const cleaned = applySmartScanRegexCleaners(rawOcrSample);
    assert.equal(cleaned.date, '2026-10-22');
    assert.equal(cleaned.hasExplicitDate, true);
    assert.equal(cleaned.amount, 3901.33);
    assert.equal(cleaned.hasExplicitAmount, true);
    assert.equal(cleaned.accountNumber, '4589');
    assert.equal(cleaned.hasAccountNumber, true);
    assert.equal(cleaned.hasBankOrMerchant, true);

    // 3. Ejecutar Paso 1 (Tesseract.js worker local exitoso -> NO invoca Gemini Flash)
    const progressMessages = [];
    let geminiCalled = false;
    const mockTesseractWorker = {
      recognize: async () => ({
        data: {
          text: rawOcrSample,
          confidence: 91,
        },
      }),
    };

    const result = await extractSmartScanDocument(
      fakeWebpFile,
      {
        accounts: [
          {
            id: 'acc_visa_4589',
            name: 'Visa BAC *4589',
            accountNumber: '4589',
            currency: 'HNL',
          },
        ],
      },
      {
        tesseractWorker: mockTesseractWorker,
        geminiApiKey: 'AIzaSyFakeKey',
        fetchImpl: async () => {
          geminiCalled = true;
          throw new Error('No debe llamarse a Gemini cuando el OCR local es completo');
        },
      },
      (status) => {
        progressMessages.push(status);
      }
    );

    assert.ok(progressMessages.includes('⏳ Procesando documento con OCR local...'));
    assert.equal(geminiCalled, false);
    assert.equal(result.usedGeminiFallback, false);
    assert.equal(result.extractionSource, 'local-ocr');
    assert.equal(result.fecha, '2026-10-22');
    assert.equal(result.monto, 3901.33);
    assert.equal(result.cuentaIdentificada, '4589');
    assert.equal(result.accountId, 'acc_visa_4589');
    assert.equal(
      evaluateLocalOcrCompleteness(result, rawOcrSample, 91).isComplete,
      true
    );
  });

  it('activa el respaldo Gemini 2.5 Flash ("🤖 Refinando análisis con Gemini Flash AI...") con JSON Schema cuando Tesseract.js falla o devuelve texto incompleto, y sincroniza los campos y alertas del modal', async () => {
    const {
      LOCAL_OCR_LOADING_STATUS,
      GEMINI_FALLBACK_LOADING_STATUS,
      SMART_SCAN_GEMINI_JSON_SCHEMA,
      extractSmartScanDocument,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      formatMissingAccountAlertText,
    } = await import('../src/js/components/SmartScanModal.js');

    assert.equal(GEMINI_FALLBACK_LOADING_STATUS, '🤖 Refinando análisis con Gemini Flash AI...');
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.bankName);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.documentType);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.date);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.amount);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.currency);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.accountNumber);
    assert.ok(SMART_SCAN_GEMINI_JSON_SCHEMA.properties.transactions);

    // Simular imagen PNG donde Tesseract.js devuelve texto ilegible/incompleto
    const fakePngBlob = new Blob(['\x89PNG\r\n\x1a\nfakedata'], { type: 'image/png' });
    fakePngBlob.name = 'estado_cuenta_borroso.png';

    const recordedStatuses = [];
    let capturedGeminiRequest = null;

    const failingOcrWorker = {
      recognize: async () => ({
        data: {
          text: '~~~ ### ???',
          confidence: 12,
        },
      }),
    };

    const mockFetch = async (url, init) => {
      capturedGeminiRequest = {
        url,
        body: JSON.parse(init.body),
      };
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      bankName: 'Banco Atlántida',
                      documentType: 'Estado de Cuenta (Múltiples Movimientos)',
                      date: '2026-10-20',
                      merchant: 'Estado de Cuenta Octubre',
                      amount: '3,901.33',
                      currency: 'HNL',
                      accountNumber: '213130058771',
                      transactions: [
                        {
                          date: '18/10/2026',
                          merchant: 'SUPERMERCADOS LA COLONIA',
                          amount: '1,401.33',
                          type: 'expense',
                          currency: 'HNL',
                        },
                        {
                          date: '2026-10-20',
                          merchant: 'DEPOSITO DE AHORRO CON T/D',
                          amount: '2,500.00',
                          type: 'income',
                          currency: 'HNL',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const extracted = await extractSmartScanDocument(
      fakePngBlob,
      {
        accounts: [
          {
            id: 'acc_existing_1111',
            name: 'Cuenta BAC',
            accountNumber: '1111',
            currency: 'HNL',
          },
        ],
      },
      {
        tesseractWorker: failingOcrWorker,
        geminiApiKey: 'AIzaSyTestGemini25FlashKey',
        fetchImpl: mockFetch,
      },
      (status) => {
        recordedStatuses.push(status);
      }
    );

    // 1. Verificar transición de estados de carga en la UI: OCR Local -> Gemini Flash AI
    assert.ok(recordedStatuses.includes(LOCAL_OCR_LOADING_STATUS));
    assert.ok(recordedStatuses.includes(GEMINI_FALLBACK_LOADING_STATUS));
    assert.ok(
      recordedStatuses.indexOf(LOCAL_OCR_LOADING_STATUS) <
        recordedStatuses.indexOf(GEMINI_FALLBACK_LOADING_STATUS)
    );

    // 2. Verificar que la petición a Gemini 2.5 Flash envió Base64 y el JSON Schema estructurado
    assert.ok(capturedGeminiRequest);
    assert.ok(capturedGeminiRequest.url.includes('gemini-2.5-flash:generateContent'));
    assert.equal(
      capturedGeminiRequest.body.generationConfig.responseMimeType,
      'application/json'
    );
    assert.deepEqual(
      capturedGeminiRequest.body.generationConfig.responseSchema,
      SMART_SCAN_GEMINI_JSON_SCHEMA
    );
    assert.ok(
      capturedGeminiRequest.body.contents[0].parts[1].inline_data.data.length > 0
    );

    // 3. Verificar valores extraídos y normalizados
    assert.equal(extracted.usedGeminiFallback, true);
    assert.equal(extracted.extractionSource, 'gemini-2.5-flash');
    assert.equal(extracted.bankName, 'Banco Atlántida');
    assert.equal(extracted.tipoDocumento, 'Estado de Cuenta (Múltiples Movimientos)');
    assert.equal(extracted.fecha, '2026-10-20');
    assert.equal(extracted.monto, 3901.33);
    assert.equal(extracted.moneda, 'HNL');
    assert.equal(extracted.cuentaIdentificada, '213130058771');
    assert.equal(extracted.accountExists, false);
    assert.equal(extracted.statementItems.length, 2);
    assert.equal(extracted.statementItems[0].fecha, '2026-10-18');
    assert.equal(extracted.statementItems[0].monto, 1401.33);
    assert.equal(extracted.statementItems[0].tipo, 'expense');
    assert.equal(extracted.statementItems[1].fecha, '2026-10-20');
    assert.equal(extracted.statementItems[1].monto, 2500);
    assert.equal(extracted.statementItems[1].tipo, 'income');

    // 4. Verificar alerta cuando la cuenta detectada no existe en el workspace de Firestore
    assert.equal(
      formatMissingAccountAlertText(extracted.cuentaIdentificada),
      '⚠️ La cuenta N.º 213130058771 no existe. Se creará automáticamente'
    );
  });
});

describe('33. Miniaturas de PDF (pdfjs-dist), Extracción Completa de Campos, Creación Dinámica de Cuentas y Resumen de Estado de Cuenta', () => {
  it('renderiza la primera página de un archivo PDF en el Canvas de HTML5 usando pdfjs-dist y genera la miniatura compartida para imágenes y PDFs', async () => {
    const {
      PDFJS_CDN_ESM_URL,
      PDFJS_WORKER_CDN_URL,
      renderPdfFirstPageThumbnail,
      inferSmartScanCategory,
      extractSmartScanDocument,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      SMART_SCAN_THUMBNAIL_CONTAINER_ID,
      SMART_SCAN_PREVIEW_CANVAS_ID,
      SMART_SCAN_PREVIEW_IMG_ID,
      ASSOCIATED_ACCOUNT_SELECT_ID,
      STATEMENT_FOOTER_SUMMARY_ID,
      renderDocumentPreviewThumbnail,
      renderSmartScanModalMarkup,
    } = await import('../src/js/components/SmartScanModal.js');

    assert.ok(PDFJS_CDN_ESM_URL.includes('pdfjs-dist'));
    assert.ok(PDFJS_WORKER_CDN_URL.includes('pdf.worker'));

    // Verificar contenedor de miniatura responsivo compartido y select #associated-account en el markup
    const markup = renderSmartScanModalMarkup();
    assert.ok(markup.includes(`id="${SMART_SCAN_THUMBNAIL_CONTAINER_ID}"`));
    assert.ok(markup.includes(`id="${SMART_SCAN_PREVIEW_CANVAS_ID}"`));
    assert.ok(markup.includes(`id="${SMART_SCAN_PREVIEW_IMG_ID}"`));
    assert.ok(markup.includes(`id="${ASSOCIATED_ACCOUNT_SELECT_ID}"`));
    assert.ok(markup.includes(`id="${STATEMENT_FOOTER_SUMMARY_ID}"`));

    // Simular renderizado de primera página de PDF en Canvas HTML5
    let canvasRendered = false;
    const mockCanvas = {
      width: 0,
      height: 0,
      classList: {
        add: () => {},
        remove: () => {},
      },
      getContext: (type) => {
        assert.equal(type, '2d');
        return { fillRect: () => {} };
      },
      toDataURL: (mime) => {
        assert.equal(mime, 'image/png');
        return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      },
    };

    const mockPdfjsLib = {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 2,
          getPage: async (pageNumber) => {
            assert.equal(pageNumber, 1);
            return {
              getViewport: ({ scale }) => ({
                width: Math.round(600 * scale),
                height: Math.round(800 * scale),
              }),
              render: ({ canvasContext, viewport }) => {
                assert.ok(canvasContext);
                assert.ok(viewport.width > 0);
                canvasRendered = true;
                return { promise: Promise.resolve() };
              },
              getTextContent: async () => ({
                items: [
                  { str: 'BANCO ATLANTIDA' },
                  { str: 'SUPERMERCADOS LA COLONIA' },
                  { str: 'FECHA: 2026-10-22' },
                  { str: 'CUENTA: 213130058771' },
                  { str: 'TOTAL: L 3,901.33' },
                ],
              }),
            };
          },
        }),
      }),
    };

    const fakePdf = new Blob(['%PDF-1.7 sample pdf'], { type: 'application/pdf' });
    fakePdf.name = 'recibo_colonia.pdf';

    const pdfThumbResult = await renderPdfFirstPageThumbnail(fakePdf, {
      pdfjsLib: mockPdfjsLib,
      canvas: mockCanvas,
    });

    assert.equal(canvasRendered, true);
    assert.ok(pdfThumbResult.thumbnailDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(pdfThumbResult.pageCount, 2);
    assert.ok(pdfThumbResult.pageText.includes('SUPERMERCADOS LA COLONIA'));

    // Verificar contenedor compartido para PDF e Imagen en renderDocumentPreviewThumbnail
    const mockPreviewImg = {
      src: '',
      dataset: {},
      classList: { add: () => {}, remove: () => {} },
    };
    const mockContainer = {
      dataset: {},
    };
    const mockDoc = {
      getElementById: (id) => {
        if (id === SMART_SCAN_PREVIEW_CANVAS_ID) return mockCanvas;
        if (id === SMART_SCAN_PREVIEW_IMG_ID) return mockPreviewImg;
        if (id === SMART_SCAN_THUMBNAIL_CONTAINER_ID) return mockContainer;
        return null;
      },
      createElement: (tag) => (tag === 'canvas' ? mockCanvas : {}),
    };

    const previewResult = await renderDocumentPreviewThumbnail(fakePdf, mockDoc, {
      pdfjsLib: mockPdfjsLib,
    });
    assert.equal(previewResult.isPdf, true);
    assert.equal(mockContainer.dataset.previewType, 'pdf');
    assert.ok(mockPreviewImg.src.startsWith('data:image/png;base64,'));

    // Verificar extracción completa de campos + categoriaSugerida pertinente
    assert.equal(
      inferSmartScanCategory('SUPERMERCADOS LA COLONIA', '', 'expense').categoriaSugerida,
      'Supermercado'
    );
    assert.equal(
      inferSmartScanCategory('ENEE ENERGIA HONDURAS', '', 'expense').categoriaSugerida,
      'Servicios Públicos'
    );
    assert.equal(
      inferSmartScanCategory('GASOLINERA UNO', '', 'expense').categoriaSugerida,
      'Combustible'
    );
    assert.equal(
      inferSmartScanCategory('RESTAURANTE EL FOGON', '', 'expense').categoriaSugerida,
      'Restaurantes'
    );
    assert.equal(
      inferSmartScanCategory('PAGO DE PLANILLA QUINCENAL', '', 'income').categoriaSugerida,
      'Salario'
    );

    const extractedPdf = await extractSmartScanDocument(
      fakePdf,
      { accounts: [] },
      {
        pdfjsLib: mockPdfjsLib,
        canvas: mockCanvas,
      }
    );
    assert.equal(extractedPdf.comercio, 'SUPERMERCADOS LA COLONIA');
    assert.equal(extractedPdf.bankName, 'Banco Atlántida');
    assert.equal(extractedPdf.fecha, '2026-10-22');
    assert.equal(extractedPdf.monto, 3901.33);
    assert.equal(extractedPdf.moneda, 'HNL');
    assert.equal(extractedPdf.cuentaIdentificada, '213130058771');
    assert.equal(extractedPdf.categoriaSugerida, 'Supermercado');
    assert.ok(extractedPdf.thumbnailDataUrl.startsWith('data:image/png;base64,'));
  });

  it('asocia cuentas existentes en #associated-account o crea dinámicamente la cuenta faltante con el botón "✨ Crear Cuenta N.º {accountNumber} y Asociar Movimientos" y actualiza el pie del Estado de Cuenta', async () => {
    const fs = await import('node:fs/promises');
    const {
      matchAccountFromWorkspace,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      formatMissingAccountWorkspaceNotice,
      formatCreateAndAssociateAccountButtonLabel,
      formatStatementFooterSummary,
      confirmAndPersistSmartScanTransaction,
      confirmAndPersistStatementBatch,
    } = await import('../src/js/components/SmartScanModal.js');

    // 1. Verificar textos de aviso de cuenta no existente y botón de creación dinámica
    assert.equal(
      formatMissingAccountWorkspaceNotice('213130058771'),
      '⚠️ La cuenta N.º 213130058771 no se encuentra en tu espacio financiero.'
    );
    assert.equal(
      formatCreateAndAssociateAccountButtonLabel('213130058771'),
      '✨ Crear Cuenta N.º 213130058771 y Asociar Movimientos'
    );

    // 2. Verificar coincidencia por número completo o últimos 4 dígitos
    const workspaceAccounts = [
      { id: 'acc_bac_4589', name: 'BAC Credomatic *4589', accountNumber: '726934589', currency: 'HNL' },
    ];
    const matchedLast4 = await matchAccountFromWorkspace('4589', workspaceAccounts);
    assert.equal(matchedLast4.accountExists, true);
    assert.equal(matchedLast4.account.id, 'acc_bac_4589');

    const unmatched = await matchAccountFromWorkspace('213130058771', workspaceAccounts);
    assert.equal(unmatched.accountExists, false);
    assert.equal(unmatched.account, null);

    // 3. Verificar resumen dinámico del pie del modal en modo Estado de Cuenta
    const statementRows = [
      { selected: true, fecha: '2026-10-18', concepto: 'SUPERMERCADOS LA COLONIA', monto: '1,400.00', tipo: 'expense' },
      { selected: true, fecha: '2026-10-20', concepto: 'DEPOSITO DE AHORRO', monto: '2,501.33', tipo: 'income' },
      { selected: false, fecha: '2026-10-21', concepto: 'CARGO OMITIDO', monto: '500.00', tipo: 'expense' },
    ];
    assert.equal(
      formatStatementFooterSummary(statementRows, 'HNL'),
      'Total Seleccionado: L 3,901.33 | N.º de Movimientos: 2'
    );

    // 4. Verificar creación de cuenta en Firestore seguida de inserción de transacción individual
    const firestoreDocs = new Map();
    const mockFirestoreModule = {
      doc: (_db, ...segments) => ({ path: segments.join('/') }),
      setDoc: async (ref, data) => {
        firestoreDocs.set(ref.path, data);
      },
    };

    const stateSingle = { accounts: [], transactions: [] };
    const singleResult = await confirmAndPersistSmartScanTransaction(
      {
        tipoDocumento: 'Comprobante de Crédito (Ingreso)',
        comercio: 'DEPOSITO DE AHORRO CON T/D',
        fecha: '2026-10-22',
        monto: '3,901.33',
        moneda: 'HNL',
        cuentaIdentificada: '213130058771',
        categoriaSugerida: 'Salario',
        categoryId: 'cat_salary',
        bankName: 'Banco Atlántida',
        createMissingAccount: true,
      },
      {
        state: stateSingle,
        workspaceId: 'ws_demo',
        firestoreDb: {},
        firestoreModule: mockFirestoreModule,
      }
    );

    assert.ok(singleResult.createdAccount);
    assert.equal(singleResult.createdAccount.accountNumber, '213130058771');
    assert.equal(singleResult.createdAccount.institution, 'Banco Atlántida');
    assert.equal(singleResult.transaction.accountId, singleResult.createdAccount.id);
    assert.equal(singleResult.transaction.amount, 3901.33);
    assert.equal(singleResult.transaction.categoriaSugerida, 'Salario');
    assert.equal(firestoreDocs.size, 2);

    // 5. Verificar creación de cuenta en Firestore seguida de inserción de lote de Estado de Cuenta
    const firestoreBatchDocs = new Map();
    const stateBatch = { accounts: [], transactions: [] };
    const batchResult = await confirmAndPersistStatementBatch(
      {
        rows: statementRows,
        cuentaIdentificada: '99887766',
        bankName: 'BAC Credomatic',
        moneda: 'HNL',
        createMissingAccount: true,
      },
      {
        state: stateBatch,
        workspaceId: 'ws_demo',
        firestoreDb: {},
        firestoreModule: {
          doc: (_db, ...segments) => ({ path: segments.join('/') }),
          setDoc: async (ref, data) => {
            firestoreBatchDocs.set(ref.path, data);
          },
        },
      }
    );

    assert.ok(batchResult.createdAccount);
    assert.equal(batchResult.createdAccount.accountNumber, '99887766');
    assert.equal(batchResult.savedCount, 2);
    assert.equal(stateBatch.transactions.length, 2);

    // 6. Garantizar cero llamadas a console.log en los módulos refactorizados
    for (const relPath of [
      'src/js/services/smartScanExtractor.js',
      'src/js/components/SmartScanModal.js',
      'src/js/components/TransactionsView.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

describe('34. Motor de Extracción de Estados de Cuenta en PDF (PDF.js Nativo + Pattern Learning en bank_templates)', () => {
  it('extrae la capa de texto vectorial nativa con pdfTextExtractor.js y aplica bankTemplateMatcher.js a costo 0 para el PDF de Banco Promerica', async () => {
    const {
      extractNativePdfTextLayer,
      organizeTextItemsIntoLines,
      organizeLinesIntoHierarchicalBlocks,
    } = await import('../src/js/services/pdfTextExtractor.js');
    const {
      PROMERICA_CREDIT_CARD_SAMPLE_EXTRACTION,
      processPdfStatementWithPatternLearning,
    } = await import('../src/js/services/bankTemplateMatcher.js');

    // Simular documento PDF vectorial nativo de Banco Promerica con coordenadas x/y en page.getTextContent()
    const promericaTextItems = [
      { str: 'Banco Promerica', transform: [1, 0, 0, 1, 40, 760] },
      { str: 'ESTADO DE CUENTA DE TARJETA DE CREDITO', transform: [1, 0, 0, 1, 40, 740] },
      { str: 'MI TARJETA PLATINUM VISA GAS/EDU', transform: [1, 0, 0, 1, 40, 718] },
      { str: 'CUENTA No.: 310074459', transform: [1, 0, 0, 1, 40, 698] },
      { str: 'TITULAR: BARAHONA ALVARADO MAUREEN FLOR', transform: [1, 0, 0, 1, 40, 678] },
      { str: 'FECHA DE CORTE: 2026-09-24', transform: [1, 0, 0, 1, 40, 658] },
      { str: 'FECHA LIMITE DE PAGO: 2026-10-14', transform: [1, 0, 0, 1, 40, 638] },
      { str: 'MONEDA: HNL', transform: [1, 0, 0, 1, 40, 618] },
      { str: 'SALDO ACTUAL: L 1,620.39', transform: [1, 0, 0, 1, 40, 598] },
      { str: 'PAGO MINIMO: L 350.00', transform: [1, 0, 0, 1, 40, 578] },
      { str: 'LIMITE DE CREDITO: L 188,600.00', transform: [1, 0, 0, 1, 40, 558] },
      { str: 'DETALLE DE MOVIMIENTOS DEL PERIODO', transform: [1, 0, 0, 1, 40, 520] },
      {
        str: '2026-09-05 12:00 AM SEGURO DE DEUDA L 1,620.42',
        transform: [1, 0, 0, 1, 40, 495],
      },
    ];

    const lines = organizeTextItemsIntoLines(promericaTextItems);
    assert.equal(lines.length, 13);
    const blocks = organizeLinesIntoHierarchicalBlocks(lines);
    assert.ok(blocks.header.some((l) => l.includes('Banco Promerica')));
    assert.ok(blocks.movements.some((l) => l.includes('SEGURO DE DEUDA')));

    const mockPdfjsLib = {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getTextContent: async () => ({ items: promericaTextItems }),
          }),
        }),
      }),
    };

    const promericaPdfBlob = new Blob(['%PDF-1.7 Banco Promerica vector statement'], {
      type: 'application/pdf',
    });
    promericaPdfBlob.name = 'estado_cuenta_promerica_310074459.pdf';

    const textLayer = await extractNativePdfTextLayer(promericaPdfBlob, {
      pdfjsLib: mockPdfjsLib,
    });
    assert.equal(textLayer.isVectorPdf, true);
    assert.equal(textLayer.pageCount, 1);
    assert.ok(textLayer.firstPageText.includes('MI TARJETA PLATINUM VISA GAS/EDU'));

    let externalApiCalled = false;
    const extracted = await processPdfStatementWithPatternLearning(
      promericaPdfBlob,
      { accounts: [] },
      {
        pdfjsLib: mockPdfjsLib,
        geminiFallbackRunner: async () => {
          externalApiCalled = true;
          return {};
        },
      }
    );

    // Verificar 0 Costo / Local-First sin llamar a Gemini API
    assert.equal(externalApiCalled, false);
    assert.equal(extracted.usedLocalTemplate, true);
    assert.equal(extracted.usedGeminiFallback, false);

    // Verificar coincidencia exacta con el objeto de datos de Banco Promerica
    assert.equal(extracted.bankName, PROMERICA_CREDIT_CARD_SAMPLE_EXTRACTION.bankName);
    assert.equal(extracted.documentType, PROMERICA_CREDIT_CARD_SAMPLE_EXTRACTION.documentType);
    assert.deepEqual(extracted.accountInfo, PROMERICA_CREDIT_CARD_SAMPLE_EXTRACTION.accountInfo);
    assert.deepEqual(extracted.transactions, PROMERICA_CREDIT_CARD_SAMPLE_EXTRACTION.transactions);
  });

  it('aprende automáticamente nuevos formatos con Gemini 2.5 Flash en bank_templates y muestra la alerta de creación de cuenta con límite L 188,600.00 en SmartScanModal', async () => {
    const fs = await import('node:fs/promises');
    const { processPdfStatementWithPatternLearning } = await import(
      '../src/js/services/bankTemplateMatcher.js'
    );
    const {
      formatMissingAccountAlertText,
      formatMissingBankAccountPrompt,
      confirmAndPersistStatementBatch,
    } = await import('../src/js/components/SmartScanModal.js');

    // 1. Simular un formato de banco nuevo ("Banco Cuscatlán Honduras") no existente aún en bank_templates
    const mockStorageMap = new Map();
    const mockStorage = {
      getItem: (k) => (mockStorageMap.has(k) ? mockStorageMap.get(k) : null),
      setItem: (k, v) => mockStorageMap.set(k, String(v)),
      removeItem: (k) => mockStorageMap.delete(k),
    };
    const firestoreSavedTemplates = new Map();
    const mockFirestoreModule = {
      doc: (_db, ...segments) => ({ path: segments.join('/') }),
      setDoc: async (ref, data) => {
        firestoreSavedTemplates.set(ref.path, data);
      },
    };

    const newBankPdfText = [
      'BANCO CUSCATLAN HONDURAS',
      'ESTADO DE CUENTA TARJETA INFINITE',
      'TARJETA CUSCATLAN INFINITE MILLAS',
      'CUENTA: 5544332211',
      'TITULAR: BARAHONA ALVARADO MAUREEN FLOR',
      'FECHA DE CORTE: 2026-10-15',
      'FECHA LIMITE DE PAGO: 2026-11-05',
      'MONEDA: HNL',
      'SALDO ACTUAL: L 4,250.00',
      'PAGO MINIMO: L 500.00',
      'LIMITE DE CREDITO: L 250,000.00',
      '2026-10-10 12:00 AM PRICEMART TEGUCIGALPA L 4,250.00',
    ].join('\n');

    let geminiCalls = 0;
    const firstRead = await processPdfStatementWithPatternLearning(
      newBankPdfText,
      {},
      {
        storage: mockStorage,
        firestoreDb: {},
        firestoreModule: mockFirestoreModule,
        geminiFallbackRunner: async () => {
          geminiCalls += 1;
          return {
            bankName: 'Banco Cuscatlán Honduras',
            documentType: 'Estado de Cuenta (Tarjeta de Crédito)',
            accountInfo: {
              accountName: 'TARJETA CUSCATLAN INFINITE MILLAS',
              accountNumber: '5544332211',
              owner: 'BARAHONA ALVARADO MAUREEN FLOR',
              cutoffDate: '2026-10-15',
              paymentDueDate: '2026-11-05',
              currency: 'HNL',
              currentBalance: 4250.0,
              minimumPayment: 500.0,
              creditLimit: 250000.0,
            },
            transactions: [
              {
                date: '2026-10-10',
                time: '12:00 AM',
                concept: 'PRICEMART TEGUCIGALPA',
                amount: 4250.0,
                type: 'expense',
                currency: 'HNL',
              },
            ],
          };
        },
      }
    );

    assert.equal(geminiCalls, 1);
    assert.equal(firstRead.usedGeminiFallback, true);
    assert.ok(firstRead.learnedTemplate);
    assert.equal(firestoreSavedTemplates.size, 1);

    // Segunda lectura del mismo banco: debe extraerse 100% de forma local y gratis sin volver a llamar a Gemini
    const secondRead = await processPdfStatementWithPatternLearning(
      newBankPdfText,
      {},
      {
        storage: mockStorage,
        geminiFallbackRunner: async () => {
          geminiCalls += 1;
          return {};
        },
      }
    );

    assert.equal(geminiCalls, 1);
    assert.equal(secondRead.usedLocalTemplate, true);
    assert.equal(secondRead.usedGeminiFallback, false);
    assert.equal(secondRead.bankName, 'Banco Cuscatlán Honduras');
    assert.equal(secondRead.accountInfo.accountNumber, '5544332211');
    assert.equal(secondRead.accountInfo.creditLimit, 250000);
    assert.equal(secondRead.transactions.length, 1);
    assert.equal(secondRead.transactions[0].amount, 4250);

    // 2. Verificar alerta de UI para la cuenta N.º 310074459 (Banco Promerica) y creación con límite L 188,600.00
    assert.equal(
      formatMissingAccountAlertText('310074459', 'Banco Promerica'),
      '⚠️ La cuenta N.º 310074459 (Banco Promerica) no existe. ¿Deseas crearla automáticamente?'
    );
    assert.equal(
      formatMissingBankAccountPrompt('310074459', 'Banco Promerica'),
      '⚠️ La cuenta N.º 310074459 (Banco Promerica) no existe. ¿Deseas crearla automáticamente?'
    );

    const workspaceState = { accounts: [], transactions: [] };
    const persistedPromerica = await confirmAndPersistStatementBatch({
      extractedData: {
        bankName: 'Banco Promerica',
        documentType: 'Estado de Cuenta (Tarjeta de Crédito)',
        accountInfo: {
          accountName: 'MI TARJETA PLATINUM VISA GAS/EDU',
          accountNumber: '310074459',
          owner: 'BARAHONA ALVARADO MAUREEN FLOR',
          cutoffDate: '2026-09-24',
          paymentDueDate: '2026-10-14',
          currency: 'HNL',
          currentBalance: 1620.39,
          minimumPayment: 350.0,
          creditLimit: 188600.0,
        },
      },
      statementRows: [
        {
          selected: true,
          date: '2026-09-05',
          time: '12:00 AM',
          concept: 'SEGURO DE DEUDA',
          amount: 1620.42,
          type: 'expense',
          currency: 'HNL',
        },
      ],
      state: workspaceState,
      createMissingAccount: true,
      storage: mockStorage,
    });

    assert.equal(persistedPromerica.saved, true);
    assert.ok(persistedPromerica.createdAccount);
    assert.equal(persistedPromerica.createdAccount.type, 'card');
    assert.equal(persistedPromerica.createdAccount.institution, 'Banco Promerica');
    assert.equal(persistedPromerica.createdAccount.accountNumber, '310074459');
    assert.equal(
      persistedPromerica.createdAccount.accountName,
      'MI TARJETA PLATINUM VISA GAS/EDU'
    );
    assert.equal(persistedPromerica.createdAccount.creditLimit, 188600.0);
    assert.equal(persistedPromerica.createdAccount.minimumPayment, 350.0);
    assert.equal(persistedPromerica.createdAccount.cutoffDate, '2026-09-24');
    assert.equal(persistedPromerica.createdAccount.paymentDueDate, '2026-10-14');
    assert.equal(persistedPromerica.savedTransactions.length, 1);
    assert.equal(persistedPromerica.savedTransactions[0].amount, 1620.42);
    assert.equal(persistedPromerica.savedTransactions[0].note, 'SEGURO DE DEUDA');

    // 3. Verificar cero llamadas a console.log en todos los módulos entregados
    for (const relPath of [
      'src/js/services/pdfTextExtractor.js',
      'src/js/services/bankTemplateMatcher.js',
      'src/js/services/smartScanExtractor.js',
      'src/js/components/SmartScanModal.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

// ============================================================================
// 35. Corrección UI/UX en SmartScanModal.js: Toast en Primer Plano (z-index: 9999),
//     Limpieza de Cajas Redundantes, Botón Único #btn-process-file y Doble Abstracción
// ============================================================================
describe('35. SmartScanModal UI/UX, First-Plane Toast (z-index: 9999), #btn-process-file & Dual-Abstraction Evaluation', () => {
  it('elimina cajas redundantes, renderiza #btn-process-file ("⚡ Procesar y Evaluar Documento"), corrige getActiveWorkspaceId, muestra alertas en primer plano (z-index: 9999) sin blur y ejecuta doble abstracción', async () => {
    const {
      SmartScanModal,
      SMART_SCAN_PROCESS_BUTTON_ID,
      SMART_SCAN_PROCESS_BUTTON_LABEL,
      SMART_SCAN_TOAST_OVERLAY_ID,
      abstractDocumentHeaderAccountData,
      abstractDocumentBodyTransactions,
      renderSmartScanModalMarkup,
      renderStatementTransactionsRowsMarkup,
    } = await import('../src/js/components/SmartScanModal.js');
    const { FinanceAppController } = await import('../public/js/app.js');

    // 1. Verificar limpieza de UI y botón único #btn-process-file en el markup
    const markup = renderSmartScanModalMarkup();
    assert.equal(SMART_SCAN_PROCESS_BUTTON_ID, 'btn-process-file');
    assert.equal(SMART_SCAN_PROCESS_BUTTON_LABEL, '⚡ Procesar y Evaluar Documento');
    assert.ok(markup.includes('id="btn-process-file"'));
    assert.ok(markup.includes('⚡ Procesar y Evaluar Documento'));
    assert.ok(markup.includes(`id="${SMART_SCAN_TOAST_OVERLAY_ID}"`));
    assert.ok(markup.includes('z-index: 9999'));
    assert.equal(markup.includes('id="smart-scan-match-badges"'), false);
    assert.equal(markup.includes('🔎 Selección o creación de cuenta'), false);

    // 2. Verificar que FinanceAppController.prototype.getActiveWorkspaceId exista y no lance error
    assert.equal(typeof FinanceAppController.prototype.getActiveWorkspaceId, 'function');
    const fakeControllerCtx = {
      authService: null,
      state: { activeWorkspaceId: 'ws_promerica_hn' },
    };
    assert.equal(
      FinanceAppController.prototype.getActiveWorkspaceId.call(fakeControllerCtx),
      'ws_promerica_hn'
    );

    // Verificar que SmartScanModal también maneje un callback getWorkspaceId defectuoso sin lanzar error
    const modalInstance = new SmartScanModal({
      getState: () => ({
        activeWorkspaceId: 'ws_fallback_safe',
        accounts: [
          {
            id: 'acc_promerica_4459',
            name: 'Promerica Platinum Visa',
            type: 'card',
            institution: 'Banco Promerica',
            accountNumber: '310074459',
            currency: 'HNL',
            archived: false,
          },
        ],
      }),
      getWorkspaceId: () => {
        throw new TypeError('this.getActiveWorkspaceId is not a function');
      },
    });
    assert.equal(modalInstance.getActiveWorkspaceId(), 'ws_fallback_safe');
    assert.equal(modalInstance.getWorkspaceId(), 'ws_fallback_safe');

    // 3. Verificar Doble Abstracción:
    //    a) Encabezado (Banco, Número de Cuenta/Tarjeta, Moneda, Tipo de Cuenta y Cuenta Asociada)
    //    b) Detalle del Contenido (Fechas, Conceptos/Comercios, Montos y Tipo Ingreso/Gasto)
    const sampleExtracted = {
      bankName: 'Banco Promerica',
      statementDocumentType: 'Estado de Cuenta (Tarjeta de Crédito)',
      accountInfo: {
        accountName: 'MI TARJETA PLATINUM VISA GAS/EDU',
        accountNumber: '310074459',
        currency: 'HNL',
        creditLimit: 188600.0,
      },
      transactions: [
        {
          date: '2026-09-05',
          concept: 'SEGURO DE DEUDA',
          amount: 1620.42,
          type: 'expense',
          currency: 'HNL',
        },
        {
          date: '2026-09-12',
          concept: 'ABONO PAGO GRACIAS',
          amount: 350.0,
          type: 'income',
          currency: 'HNL',
        },
      ],
    };

    const headerData = abstractDocumentHeaderAccountData(
      sampleExtracted,
      modalInstance.getState()
    );
    assert.equal(headerData.bankName, 'Banco Promerica');
    assert.equal(headerData.accountNumber, '310074459');
    assert.equal(headerData.last4Digits, '4459');
    assert.equal(headerData.currency, 'HNL');
    assert.equal(headerData.accountType, 'card');
    assert.equal(headerData.matchedAccountId, 'acc_promerica_4459');

    const bodyRows = abstractDocumentBodyTransactions(sampleExtracted, headerData);
    assert.equal(bodyRows.length, 2);
    assert.equal(bodyRows[0].fecha, '2026-09-05');
    assert.equal(bodyRows[0].comercio, 'SEGURO DE DEUDA');
    assert.equal(bodyRows[0].monto, 1620.42);
    assert.equal(bodyRows[0].tipo, 'expense');
    assert.equal(bodyRows[1].fecha, '2026-09-12');
    assert.equal(bodyRows[1].comercio, 'ABONO PAGO GRACIAS');
    assert.equal(bodyRows[1].monto, 350.0);
    assert.equal(bodyRows[1].tipo, 'income');

    const tableRowsHtml = renderStatementTransactionsRowsMarkup(bodyRows);
    assert.ok(tableRowsHtml.includes('SEGURO DE DEUDA'));
    assert.ok(tableRowsHtml.includes('1620.42'));
    assert.ok(tableRowsHtml.includes('ABONO PAGO GRACIAS'));

    // 4. Verificar CSS de primer plano (z-index: 9999 y filter/backdrop-filter: none)
    const cssContent = await fs.readFile(
      new URL('../public/css/index.css', import.meta.url),
      'utf8'
    );
    assert.ok(cssContent.includes('.smart-scan-toast-overlay'));
    assert.ok(cssContent.includes('z-index: 9999'));
    assert.ok(cssContent.includes('backdrop-filter: none !important'));
  });
});

// ============================================================================
// 36. Extracción Nativa de PDF Vectorial (pdfExtractor.js), Parser Específico
//     (bankParsers.js) y Handler de #btn-process-file en SmartScanModal.js
// ============================================================================
describe('36. Vector PDF Extraction (pdfExtractor.js), Bank Statement Parser (bankParsers.js) & #btn-process-file Handler', () => {
  it('extrae la capa de texto nativa de todas las páginas del PDF (>50 chars), omite Tesseract.js, parsea encabezado y movimientos de Banco Promerica y actualiza atómicamente SmartScanModal', async () => {
    const {
      VECTOR_PDF_MIN_CHARS,
      extractNativePdfTextLayer,
      extractPdfData,
    } = await import('../src/js/services/pdfExtractor.js');
    const {
      parseBankStatementTextData,
      parseStatementHeaderAccountData,
      parseStatementTransactions,
      detectActiveStatementCurrency,
    } = await import('../src/js/services/bankParsers.js');
    const {
      SmartScanModal,
      SMART_SCAN_ANALYZING_PDF_LABEL,
      formatUnregisteredAccountNotice,
      formatStatementFooterSummary,
      renderStatementTransactionsRowsMarkup,
    } = await import('../src/js/components/SmartScanModal.js');

    assert.equal(VECTOR_PDF_MIN_CHARS, 50);
    assert.equal(SMART_SCAN_ANALYZING_PDF_LABEL, '⏳ Analizando PDF...');

    // 1. Simulamos un PDF multipágina vectorial de Banco Promerica con page.getTextContent()
    const mockPdfPages = [
      {
        items: [
          { str: 'Banco Promerica', transform: [1, 0, 0, 1, 40, 760] },
          { str: 'MI TARJETA PLATINUM VISA GAS/EDU', transform: [1, 0, 0, 1, 40, 738] },
          { str: 'BARAHONA ALVARADO MAUREEN FLOR', transform: [1, 0, 0, 1, 40, 718] },
          { str: 'Cuenta: 310074459', transform: [1, 0, 0, 1, 400, 738] },
          { str: 'Fecha de Corte: 24/09/2026', transform: [1, 0, 0, 1, 400, 718] },
          { str: 'Fecha Pago Contado: 14/10/2026', transform: [1, 0, 0, 1, 400, 700] },
          { str: 'Limite de Credito: L 188,600.00', transform: [1, 0, 0, 1, 40, 680] },
          { str: 'LEMPIRAS', transform: [1, 0, 0, 1, 180, 650] },
          { str: 'DÓLARES', transform: [1, 0, 0, 1, 380, 650] },
          { str: 'Saldo de Contado: 1,620.39 0.00', transform: [1, 0, 0, 1, 40, 630] },
          { str: 'Pago Minimo: 350.00 0.00', transform: [1, 0, 0, 1, 40, 612] },
        ],
      },
      {
        items: [
          { str: 'DETALLE DE MOVIMIENTOS', transform: [1, 0, 0, 1, 40, 740] },
          { str: 'LEMPIRAS', transform: [1, 0, 0, 1, 40, 715] },
          {
            str: '05/09/2026 05/09/2026 984125 SEGURO DE DEUDA 1620.42',
            transform: [1, 0, 0, 1, 40, 690],
          },
          { str: 'DÓLARES', transform: [1, 0, 0, 1, 40, 650] },
        ],
      },
    ];

    const mockPdfJsLib = {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument() {
        return {
          promise: Promise.resolve({
            numPages: mockPdfPages.length,
            async getPage(pageNumber) {
              const pageData = mockPdfPages[pageNumber - 1];
              return {
                async getTextContent() {
                  return { items: pageData.items };
                },
              };
            },
          }),
        };
      },
    };

    const mockPdfFile = {
      name: 'Promerica_Estado_Cuenta_310074459.pdf',
      type: 'application/pdf',
      async arrayBuffer() {
        return new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer;
      },
    };

    const nativeLayer = await extractNativePdfTextLayer(mockPdfFile, {
      pdfJsLoader: async () => mockPdfJsLib,
    });

    assert.equal(nativeLayer.pageCount, 2);
    assert.equal(nativeLayer.isVectorPdf, true);
    assert.equal(nativeLayer.skipTesseractOcr, true);
    assert.ok(nativeLayer.charCount > VECTOR_PDF_MIN_CHARS);
    assert.ok(nativeLayer.rawText.includes('Cuenta: 310074459'));
    assert.ok(nativeLayer.rawText.includes('05/09/2026 05/09/2026 984125 SEGURO DE DEUDA 1620.42'));

    // 2. Verificar Parser Específico de Estados de Cuenta y Tarjetas (bankParsers.js)
    const parsedHeader = parseStatementHeaderAccountData(nativeLayer.rawText);
    assert.equal(parsedHeader.accountNumber, '310074459');
    assert.equal(parsedHeader.accountName, 'MI TARJETA PLATINUM VISA GAS/EDU');
    assert.equal(parsedHeader.bankName, 'Banco Promerica');
    assert.equal(parsedHeader.currency, 'HNL');

    const parsedTransactions = parseStatementTransactions(nativeLayer.rawText, parsedHeader.currency);
    assert.equal(parsedTransactions.length, 1);
    assert.equal(parsedTransactions[0].date, '2026-09-05');
    assert.equal(parsedTransactions[0].fecha, '2026-09-05');
    assert.equal(parsedTransactions[0].rawDate, '05/09/2026');
    assert.equal(parsedTransactions[0].concept, 'SEGURO DE DEUDA');
    assert.equal(parsedTransactions[0].comercio, 'SEGURO DE DEUDA');
    assert.equal(parsedTransactions[0].amount, 1620.42);
    assert.equal(parsedTransactions[0].monto, 1620.42);
    assert.equal(parsedTransactions[0].type, 'expense');
    assert.equal(parsedTransactions[0].tipo, 'expense');

    // Verificar detección de moneda USD cuando el bloque activo está bajo DÓLARES
    const usdStatementText = [
      'Banco Promerica',
      'MI TARJETA PLATINUM VISA GAS/EDU',
      'Cuenta: 310074459',
      'DÓLARES',
      '05/09/2026 05/09/2026 112233 AMAZON MARKETPLACE 45.99',
    ].join('\n');
    assert.equal(detectActiveStatementCurrency(usdStatementText), 'USD');
    const usdParsed = parseBankStatementTextData(usdStatementText);
    assert.equal(usdParsed.currency, 'USD');
    assert.equal(usdParsed.transactions[0].currency, 'USD');

    // 3. Verificar extractPdfData(currentFile) y omisión de Tesseract.js
    const pdfExtractedData = await extractPdfData(mockPdfFile, {
      pdfJsLoader: async () => mockPdfJsLib,
    });
    assert.equal(pdfExtractedData.isVectorPdf, true);
    assert.equal(pdfExtractedData.skipTesseractOcr, true);
    assert.equal(pdfExtractedData.usedTesseractOcr, false);
    assert.equal(pdfExtractedData.accountNumber, '310074459');
    assert.equal(pdfExtractedData.accountName, 'MI TARJETA PLATINUM VISA GAS/EDU');
    assert.equal(pdfExtractedData.bankName, 'Banco Promerica');
    assert.equal(pdfExtractedData.currency, 'HNL');
    assert.equal(pdfExtractedData.transactions.length, 1);
    assert.equal(pdfExtractedData.transactions[0].date, '2026-09-05');
    assert.equal(pdfExtractedData.transactions[0].concept, 'SEGURO DE DEUDA');
    assert.equal(pdfExtractedData.transactions[0].amount, 1620.42);
    assert.equal(pdfExtractedData.transactions[0].type, 'expense');

    // 4. Verificar conexión del botón #btn-process-file en SmartScanModal.js,
    //    actualización atómica de DOM/estado y evaluación de existencia de cuenta en Firestore
    const buttonTextStates = [];
    const mockProcessBtn = {
      id: 'btn-process-file',
      disabled: false,
      textContent: '⚡ Procesar y Evaluar Documento',
      classList: {
        classes: new Set(),
        add(cls) {
          this.classes.add(cls);
        },
        remove(cls) {
          this.classes.delete(cls);
        },
      },
      setAttribute() {},
      removeAttribute() {},
    };

    const mockCurrencySelect = { value: 'USD' };
    const mockAccountHintInput = { value: '' };
    const mockStatementTbody = { innerHTML: '<tr><td>Fila por defecto</td></tr>' };
    const mockFooterSummaryEl = { textContent: '' };
    const mockToastOverlayEl = {
      hidden: true,
      innerHTML: '',
      style: { display: 'none' },
      removeAttribute(attr) {
        if (attr === 'hidden') this.hidden = false;
      },
      querySelector() {
        return null;
      },
    };
    const mockMissingBannerEl = {
      hidden: true,
      innerHTML: '',
    };

    const elementMap = {
      '#btn-process-file': mockProcessBtn,
      '#smart-scan-currency': mockCurrencySelect,
      '#smart-scan-account-hint': mockAccountHintInput,
      '#smart-scan-statement-tbody': mockStatementTbody,
      '#smart-scan-statement-footer-summary': mockFooterSummaryEl,
      '#smart-scan-toast-overlay': mockToastOverlayEl,
      '#smart-scan-missing-account-banner': mockMissingBannerEl,
    };

    const modal = new SmartScanModal({
      getState: () => ({
        activeWorkspaceId: 'ws_promerica_test',
        accounts: [], // Cuenta 310074459 no existe en el estado ni en Firestore
        transactions: [],
      }),
      firestoreAccountChecker: async () => [],
    });

    modal.currentFile = mockPdfFile;
    modal.modalEl = {
      querySelector(selector) {
        return elementMap[selector] || null;
      },
      querySelectorAll() {
        return [];
      },
    };

    const origSetLoading = modal.setProcessButtonLoadingState.bind(modal);
    modal.setProcessButtonLoadingState = (isLoading, label) => {
      origSetLoading(isLoading, label);
      buttonTextStates.push(mockProcessBtn.textContent);
    };

    const result = await modal.handleProcessFileButtonClick(null, {
      pdfExtractorRunner: (file) =>
        extractPdfData(file, {
          pdfJsLoader: async () => mockPdfJsLib,
        }),
      firestoreAccountChecker: async () => [],
    });

    // a) Indicador visual "⏳ Analizando PDF..." mostrado durante la ejecución y restaurado al finalizar
    assert.ok(buttonTextStates.includes('⏳ Analizando PDF...'));
    assert.equal(mockProcessBtn.textContent, '⚡ Procesar y Evaluar Documento');
    assert.equal(mockProcessBtn.disabled, false);

    // b) Actualización atómica del estado y controles del DOM
    assert.equal(mockCurrencySelect.value, 'HNL');
    assert.equal(mockAccountHintInput.value, '310074459');
    assert.equal(modal.statementRows.length, 1);
    assert.equal(modal.statementRows[0].date, '2026-09-05');
    assert.equal(modal.statementRows[0].concept, 'SEGURO DE DEUDA');
    assert.equal(modal.statementRows[0].amount, 1620.42);
    assert.equal(modal.statementRows[0].type, 'expense');
    assert.ok(mockStatementTbody.innerHTML.includes('2026-09-05'));
    assert.ok(mockStatementTbody.innerHTML.includes('SEGURO DE DEUDA'));
    assert.ok(mockStatementTbody.innerHTML.includes('1620.42'));
    assert.equal(
      mockFooterSummaryEl.textContent,
      'Total Seleccionado: L 1,620.42 | N.º de Movimientos: 1'
    );
    assert.equal(
      formatStatementFooterSummary(modal.statementRows, 'HNL'),
      'Total Seleccionado: L 1,620.42 | N.º de Movimientos: 1'
    );
    assert.ok(renderStatementTransactionsRowsMarkup(modal.statementRows).includes('SEGURO DE DEUDA'));

    // c) Evaluación de Existencia de Cuenta en Firestore accounts y aviso en primer plano
    const expectedNotice =
      '⚠️ La cuenta N.º 310074459 (Banco Promerica) no está registrada. Se creará automáticamente al guardar.';
    assert.equal(formatUnregisteredAccountNotice('310074459', 'Banco Promerica'), expectedNotice);
    assert.equal(result.headerAbstraction.accountExistsInFirestore, false);
    assert.equal(modal.createMissingAccountConfirmed, true);
    assert.ok(mockToastOverlayEl.innerHTML.includes(expectedNotice));
    assert.ok(mockMissingBannerEl.innerHTML.includes(expectedNotice));

    // 5. Calidad del Código: Cero console.log en pdfExtractor.js, bankParsers.js y SmartScanModal.js
    for (const relPath of [
      'src/js/services/pdfExtractor.js',
      'src/js/services/bankParsers.js',
      'src/js/components/SmartScanModal.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

// ============================================================================
// Suite 37: User Profile Country Field (`users/{uid}`), `#user-country` UI & Country-Aware OCR Templates
// ============================================================================
describe('Suite 37: User Profile Country Field, Firestore updateDoc Persistence & Country-Aware OCR Templates', () => {
  it('1. User Profile Data Model & Firestore Persistence (`user.js` / `auth.js`): defaults to "HN", supports ISO codes, and persists via updateDoc + memory + localStorage', async () => {
    const userMod = await import('../src/js/services/user.js');
    const authMod = await import('../src/js/services/auth.js');

    // Default value is "HN" (Honduras)
    assert.equal(userMod.DEFAULT_USER_COUNTRY, 'HN');
    const defaultSchema = authMod.buildDefaultUserDocument({
      uid: 'uid_hn_01',
      email: 'usuario@pisto.hn',
      displayName: 'Usuario Honduras',
    });
    assert.equal(defaultSchema.country, 'HN');
    assert.equal(defaultSchema.defaultCurrency, 'HNL');

    // Supports ISO country codes ("HN", "GT", "SV", "CR", "NI", "PA", "MX", "US")
    for (const code of ['HN', 'GT', 'SV', 'CR', 'NI', 'PA', 'MX', 'US']) {
      assert.ok(userMod.SUPPORTED_ISO_COUNTRY_CODES.includes(code));
      assert.equal(userMod.normalizeUserCountryCode(code.toLowerCase()), code);
    }

    // Mock localStorage & Firestore SDK (`updateDoc`, `setDoc`, `getDoc`, `doc`)
    const storeMap = new Map();
    const mockStorage = {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k),
    };

    const firestoreDocs = new Map();
    const updateDocCalls = [];
    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ path: `${col}/${id}`, col, id }),
      getDoc: async (ref) => ({
        exists: () => firestoreDocs.has(ref.path),
        data: () => firestoreDocs.get(ref.path),
      }),
      setDoc: async (ref, data, opts) => {
        const prev = firestoreDocs.get(ref.path) || {};
        firestoreDocs.set(ref.path, opts?.merge ? { ...prev, ...data } : { ...data });
      },
      updateDoc: async (ref, data) => {
        updateDocCalls.push({ path: ref.path, data });
        const prev = firestoreDocs.get(ref.path) || {};
        firestoreDocs.set(ref.path, { ...prev, ...data });
      },
    };

    // Sync initial user -> defaults to "HN"
    const synced = await userMod.syncUserProfileDocument(
      { uid: 'uid_country_test', email: 'test@pisto.app', displayName: 'Test User' },
      { firestoreDb: {}, firestoreModule: mockFirestoreModule, storage: mockStorage }
    );
    assert.equal(synced.country, 'HN');
    assert.equal(firestoreDocs.get('users/uid_country_test').country, 'HN');

    // Update profile country to "GT" -> persists via Firestore `updateDoc`, updates in-memory user object & localStorage
    const updated = await userMod.updateUserProfile(
      'uid_country_test',
      { country: 'GT', displayName: 'Test User GT' },
      { firestoreDb: {}, firestoreModule: mockFirestoreModule, storage: mockStorage }
    );

    assert.equal(updateDocCalls.length, 1);
    assert.equal(updateDocCalls[0].path, 'users/uid_country_test');
    assert.equal(updateDocCalls[0].data.country, 'GT');
    assert.equal(updated.country, 'GT');
    assert.equal(updated.defaultCurrency, 'GTQ');
    assert.equal(userMod.getActiveUserCountry({ storage: mockStorage }), 'GT');
    assert.equal(userMod.getCurrentUserProfile({ storage: mockStorage }).country, 'GT');

    const storedProfileJson = JSON.parse(
      mockStorage.getItem('pisto_profile_uid_country_test')
    );
    assert.equal(storedProfileJson.country, 'GT');
  });

  it('2. Profile Settings UI Component (`src/js/components/ProfileView.js`): renders `<select id="user-country">` and saves country changes seamlessly', async () => {
    const {
      ProfileView,
      USER_COUNTRY_SELECT_ID,
      renderUserCountrySelectorHtml,
    } = await import('../src/js/components/ProfileView.js');

    assert.equal(USER_COUNTRY_SELECT_ID, 'user-country');
    const selectMarkup = renderUserCountrySelectorHtml('HN');
    assert.ok(selectMarkup.includes('id="user-country"'));
    assert.ok(selectMarkup.includes('value="HN" selected'));
    for (const code of ['HN', 'GT', 'SV', 'CR', 'NI', 'PA', 'MX', 'US']) {
      assert.ok(selectMarkup.includes(`value="${code}"`));
    }

    // Verify `index.html` and `public/index.html` include `<select id="user-country"`
    const rootIndexHtml = await fs.readFile(new URL('../index.html', import.meta.url), 'utf8');
    const publicIndexHtml = await fs.readFile(
      new URL('../public/index.html', import.meta.url),
      'utf8'
    );
    assert.ok(rootIndexHtml.includes('id="user-country"'));
    assert.ok(publicIndexHtml.includes('id="user-country"'));

    // Verify seamless save via ProfileView.updateCountryPreference
    const storeMap = new Map();
    const mockStorage = {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k),
    };
    const updateDocCalls = [];
    const mockFirestoreModule = {
      doc: (_db, col, id) => ({ path: `${col}/${id}` }),
      updateDoc: async (ref, data) => {
        updateDocCalls.push({ path: ref.path, data });
      },
      setDoc: async () => {},
    };

    let notifiedProfile = null;
    const profileView = new ProfileView({
      uid: 'uid_ui_test',
      storage: mockStorage,
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      onCountryChanged: (profile) => {
        notifiedProfile = profile;
      },
    });

    const saved = await profileView.updateCountryPreference('PA');
    assert.equal(saved.country, 'PA');
    assert.equal(saved.defaultCurrency, 'USD');
    assert.equal(updateDocCalls.length, 1);
    assert.equal(updateDocCalls[0].data.country, 'PA');
    assert.equal(notifiedProfile?.country, 'PA');
  });

  it('3. Document Extractor & Template Engine (`ocrExtractor.js` / `bankTemplateMatcher.js`): filters bank_templates by country, prioritizes regional banks, and adapts tax/currency defaults', async () => {
    const {
      extractBankDataHybrid,
      normalizeHybridBankName,
      parseRegionalInvoiceOrVoucher,
      filterBankTemplatesByCountry,
      detectCountryTaxAndCurrency,
    } = await import('../src/js/services/ocrExtractor.js');
    const {
      DEFAULT_STATEMENT_TEMPLATES,
      loadKnownStatementTemplates,
      matchStatementTemplate,
      processPdfStatementWithPatternLearning,
    } = await import('../src/js/services/bankTemplateMatcher.js');
    const { fetchBankTemplatesFromFirestore } = await import(
      '../src/js/services/templateLearner.js'
    );

    // 3a. Firestore query filters `bank_templates` by `where("country", "==", country)`
    const whereClauses = [];
    const mockFirestoreModule = {
      collection: (_db, name) => ({ name }),
      where: (field, op, val) => {
        whereClauses.push({ field, op, val });
        return { field, op, val };
      },
      query: (col, ...constraints) => ({ col, constraints }),
      getDocs: async () => ({
        forEach: (cb) => {
          cb({
            id: 'ficohsa_hn_mobile',
            data: () => ({
              bankId: 'ficohsa_hn_mobile',
              bankName: 'Banco Ficohsa',
              country: 'HN',
              keywords: ['ficohsa', 'interbanca'],
            }),
          });
        },
      }),
    };

    const hnTemplates = await fetchBankTemplatesFromFirestore({
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
      country: 'HN',
      strictCountryOnly: true,
    });
    assert.ok(
      whereClauses.some(
        (w) => w.field === 'country' && w.op === '==' && w.val === 'HN'
      )
    );
    assert.ok(hnTemplates.every((tpl) => tpl.country === 'HN'));

    // 3b. Prioritize Honduran banks (Atlántida, BAC, Ficohsa, Promerica, Banpaís) when country === "HN"
    const hnBankNames = hnTemplates.map((t) => t.bankName);
    assert.ok(hnBankNames.some((n) => n.includes('Atlántida')));
    assert.ok(hnBankNames.some((n) => n.includes('BAC')));
    assert.ok(hnBankNames.some((n) => n.includes('Ficohsa')));
    assert.ok(hnBankNames.some((n) => n.includes('Promerica')));
    assert.ok(hnBankNames.some((n) => n.includes('Banpaís')));

    assert.equal(normalizeHybridBankName('', 'Interbanca Ficohsa HN', 'HN'), 'Banco Ficohsa');
    assert.equal(normalizeHybridBankName('', 'Banco del País Banpaís', 'HN'), 'Banpaís (Banco del País)');
    assert.equal(normalizeHybridBankName('', 'BI en Línea Guatemala', 'GT'), 'Banco Industrial');

    // 3c. Statement template matching prioritizes GT templates when country === "GT"
    const gtTemplates = filterBankTemplatesByCountry(DEFAULT_STATEMENT_TEMPLATES, 'GT', {
      strictCountryOnly: true,
    });
    assert.ok(gtTemplates.length >= 2);
    assert.ok(gtTemplates.every((t) => t.country === 'GT'));

    const gtMatch = matchStatementTemplate(
      'BANCO INDUSTRIAL BI EN LINEA ESTADO DE CUENTA MONETARIA No. 4500112233 Saldo Q 12,450.00',
      DEFAULT_STATEMENT_TEMPLATES,
      { country: 'GT' }
    );
    assert.equal(gtMatch.matched, true);
    assert.equal(gtMatch.template.country, 'GT');
    assert.equal(gtMatch.template.bankName, 'Banco Industrial');

    // 3d. Tax & currency detection adapts to country (ISV / HNL for HN, IVA / GTQ for GT)
    const hnInvoice = parseRegionalInvoiceOrVoucher(
      'Banco Atlántida Factura Comercial Subtotal: L 1,000.00 ISV 15%: L 150.00 Total a pagar: L 1,150.00',
      { country: 'HN' }
    );
    assert.equal(hnInvoice.country, 'HN');
    assert.equal(hnInvoice.bankName, 'Banco Atlántida');
    assert.equal(hnInvoice.currency, 'HNL');
    assert.equal(hnInvoice.currencySymbol, 'L');
    assert.equal(hnInvoice.taxType, 'ISV');
    assert.equal(hnInvoice.taxRate, 0.15);
    assert.equal(hnInvoice.taxAmount, 150);
    assert.equal(hnInvoice.totalAmount, 1150);

    const gtInvoice = parseRegionalInvoiceOrVoucher(
      'Banco Industrial Factura Electrónica FEL Subtotal: Q 500.00 IVA 12%: Q 60.00 Total a pagar: Q 560.00',
      { country: 'GT' }
    );
    assert.equal(gtInvoice.country, 'GT');
    assert.equal(gtInvoice.bankName, 'Banco Industrial');
    assert.equal(gtInvoice.currency, 'GTQ');
    assert.equal(gtInvoice.currencySymbol, 'Q');
    assert.equal(gtInvoice.taxType, 'IVA');
    assert.equal(gtInvoice.taxRate, 0.12);
    assert.equal(gtInvoice.taxAmount, 60);
    assert.equal(gtInvoice.totalAmount, 560);

    // 3e. Hybrid OCR extraction respects `country` and returns regional currency & taxMetadata
    const hybridGtResult = await extractBankDataHybrid(null, {
      country: 'GT',
      ocrTextFallback:
        'BANCO INDUSTRIAL BI EN LINEA\nCuenta Monetaria No. 4500998877\nSaldo Disponible Q 8,250.50\nIVA: Q 12.00',
      ocrConfidence: 95,
      offline: true,
    });
    assert.equal(hybridGtResult.country, 'GT');
    assert.equal(hybridGtResult.bankName, 'Banco Industrial');
    assert.equal(hybridGtResult.currency, 'GTQ');
    assert.equal(hybridGtResult.currentBalance, 8250.5);
    assert.equal(hybridGtResult.taxMetadata.taxType, 'IVA');
    assert.equal(hybridGtResult.taxMetadata.currency, 'GTQ');

    const statementGtResult = await processPdfStatementWithPatternLearning(
      'BANCO INDUSTRIAL BI EN LINEA\nCuenta No. 4500998877\n15/10/2026 SUPERMERCADO LA TORRE Débito Q 450.00',
      { country: 'GT' }
    );
    assert.equal(statementGtResult.country, 'GT');
    assert.equal(statementGtResult.taxMetadata.taxType, 'IVA');
    assert.equal(statementGtResult.taxMetadata.currency, 'GTQ');

    // 4. Zero console.log in all new/updated modules
    for (const relPath of [
      'src/js/services/user.js',
      'src/js/services/auth.js',
      'src/js/components/ProfileView.js',
      'src/js/services/ocrExtractor.js',
      'src/js/services/bankTemplateMatcher.js',
      'src/js/services/templateLearner.js',
      'public/js/services/authProfileService.js',
      'public/js/ui/profileView.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

// ============================================================================
// Suite 38: `document_templates` Collection (`templateDatabase.js`) & ML Pattern Recognition Loop (`patternLearner.js`)
// ============================================================================
describe('Suite 38: document_templates Collection (templateDatabase.js) & ML Pattern Recognition by Country (patternLearner.js)', () => {
  it('1. Data Model, Firestore/IndexedDB Setup & Pre-Populated Honduran ("HN") Default Templates (`templateDatabase.js`)', async () => {
    const dbMod = await import('../src/js/services/templateDatabase.js');

    assert.equal(dbMod.DOCUMENT_TEMPLATES_COLLECTION, 'document_templates');
    assert.equal(dbMod.MAX_TEMPLATE_ACCURACY_SCORE, 0.999);
    assert.deepEqual(dbMod.DOCUMENT_TEMPLATE_TYPES, {
      BANK_STATEMENT: 'bank_statement',
      POS_VOUCHER: 'pos_voucher',
      TAX_INVOICE: 'tax_invoice',
      RECEIPT: 'receipt',
    });

    const storeMap = new Map();
    const mockStorage = {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k),
    };

    const idbStore = new Map();
    const mockIdb = {
      open: () => {
        const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => ({}),
            transaction: () => {
              const tx = {
                oncomplete: null,
                onerror: null,
                objectStore: () => ({
                  put: (val) => {
                    idbStore.set(val.id, val);
                    queueMicrotask(() => tx.oncomplete && tx.oncomplete());
                  },
                  getAll: () => {
                    const getReq = { result: Array.from(idbStore.values()), onsuccess: null };
                    queueMicrotask(() => getReq.onsuccess && getReq.onsuccess());
                    return getReq;
                  },
                }),
              };
              return tx;
            },
          };
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      },
    };

    const seeded = await dbMod.seedDefaultHonduranDocumentTemplates({
      indexedDb: mockIdb,
      storage: mockStorage,
    });
    assert.ok(seeded.length >= 3);

    // Verify the 3 required Honduran default templates ("HN"):
    // a) Banco Promerica Credit Cards ("MI TARJETA PLATINUM", "Cuenta: 310074459", "SEGURO DE DEUDA")
    const promericaTpl = seeded.find((t) => t.institutionName === 'Banco Promerica');
    assert.ok(promericaTpl);
    assert.equal(promericaTpl.country, 'HN');
    assert.equal(promericaTpl.docType, 'bank_statement');
    assert.ok(promericaTpl.matchingRules.fingerprintKeywords.includes('MI TARJETA PLATINUM'));
    assert.ok(promericaTpl.matchingRules.fingerprintKeywords.includes('Cuenta: 310074459'));
    assert.ok(promericaTpl.matchingRules.fingerprintKeywords.includes('SEGURO DE DEUDA'));
    assert.ok(promericaTpl.matchingRules.headerRegexPatterns.accountNumber);
    assert.ok(promericaTpl.matchingRules.lineItemRegexPattern);
    assert.ok(promericaTpl.metadata.accuracyScore <= 0.999);
    assert.ok(promericaTpl.metadata.sampleCount >= 1);
    assert.ok(promericaTpl.metadata.version >= 1);

    // b) BAC Credomatic Account Summaries ("Resumen de productos", "Cuentas bancarias", "LPS", "USD")
    const bacTpl = seeded.find((t) => t.institutionName === 'BAC Credomatic');
    assert.ok(bacTpl);
    assert.equal(bacTpl.country, 'HN');
    assert.equal(bacTpl.docType, 'bank_statement');
    assert.ok(bacTpl.matchingRules.fingerprintKeywords.includes('Resumen de productos'));
    assert.ok(bacTpl.matchingRules.fingerprintKeywords.includes('Cuentas bancarias'));
    assert.ok(bacTpl.matchingRules.fingerprintKeywords.includes('LPS'));
    assert.ok(bacTpl.matchingRules.fingerprintKeywords.includes('USD'));

    // c) Standard POS Vouchers ("RTN", "CAI", "SUBTOTAL", "ISV 15%")
    const posTpl = seeded.find((t) => t.docType === 'pos_voucher');
    assert.ok(posTpl);
    assert.equal(posTpl.country, 'HN');
    assert.ok(posTpl.matchingRules.fingerprintKeywords.includes('RTN'));
    assert.ok(posTpl.matchingRules.fingerprintKeywords.includes('CAI'));
    assert.ok(posTpl.matchingRules.fingerprintKeywords.includes('SUBTOTAL'));
    assert.ok(posTpl.matchingRules.fingerprintKeywords.includes('ISV 15%'));
  });

  it('2. Match Engine & Learning Loop (`patternLearner.js` & `SmartScanModal.js`): Step 1 Identify by country, Step 2 Parse (>99% confidence at 0 cost), Step 3 Learn/Feedback in Firestore', async () => {
    const {
      identifyDocumentTemplate,
      matchAndParseDocumentWithTemplate,
      recordDocumentTemplateFeedback,
    } = await import('../src/js/services/patternLearner.js');
    const { confirmAndPersistStatementBatch } = await import(
      '../src/js/components/SmartScanModal.js'
    );

    // Step 1 & Step 2a: Banco Promerica Credit Card Statement (>99% confidence, 0 API cost)
    const promericaText = [
      'Banco Promerica',
      'ESTADO DE CUENTA DE TARJETA DE CREDITO',
      'MI TARJETA PLATINUM',
      'Cuenta: 310074459',
      'FECHA DE CORTE: 2026-09-05',
      'FECHA LIMITE DE PAGO: 2026-09-28',
      'LIMITE DE CREDITO: L 188,600.00',
      'PAGO DE CONTADO: L 1,620.42',
      '2026-09-05 12:00 AM SEGURO DE DEUDA L 1,620.42',
    ].join('\n');

    const promericaMatch = await matchAndParseDocumentWithTemplate(promericaText, {
      user: { country: 'HN' },
    });
    assert.equal(promericaMatch.matched, true);
    assert.equal(promericaMatch.highConfidence, true);
    assert.ok(promericaMatch.confidence > 0.99);
    assert.ok(promericaMatch.confidencePercent > 99);
    assert.equal(promericaMatch.template.institutionName, 'Banco Promerica');
    assert.equal(promericaMatch.extracted.apiCost, 0);
    assert.equal(promericaMatch.extracted.usedLocalTemplate, true);
    assert.equal(promericaMatch.extracted.accountInfo.accountNumber, '310074459');
    assert.equal(promericaMatch.extracted.accountInfo.creditLimit, 188600);
    assert.equal(promericaMatch.extracted.transactions.length, 1);
    assert.equal(promericaMatch.extracted.transactions[0].concept, 'SEGURO DE DEUDA');
    assert.equal(promericaMatch.extracted.transactions[0].amount, 1620.42);

    // Step 1 & Step 2b: BAC Credomatic Account Summary (>99% confidence, 0 API cost)
    const bacText = [
      'BAC Credomatic',
      'Resumen de productos',
      'Cuentas bancarias',
      'HN - CUENTA BANCARIA 726935871 LPS 401.28',
      'HN - CUENTA BANCARIA 751666931 USD 3,705.95',
    ].join('\n');

    const bacMatch = await matchAndParseDocumentWithTemplate(bacText, {
      country: 'HN',
    });
    assert.equal(bacMatch.matched, true);
    assert.equal(bacMatch.highConfidence, true);
    assert.ok(bacMatch.confidence > 0.99);
    assert.equal(bacMatch.template.institutionName, 'BAC Credomatic');
    assert.equal(bacMatch.extracted.apiCost, 0);
    assert.ok(bacMatch.extracted.accountsList.length >= 2);

    // Step 1 & Step 2c: Standard POS Voucher ("RTN", "CAI", "SUBTOTAL", "ISV 15%")
    const posVoucherText = [
      'SUPERMERCADOS LA COLONIA',
      'RTN: 08019001234567',
      'CAI: 3A4B5C-6D7E8F-9A0B1C-2D3E4F-5A6B7C-01',
      'FACTURA: 000-001-01-00045678',
      'FECHA: 2026-10-22',
      'SUBTOTAL: L 1,000.00',
      'ISV 15%: L 150.00',
      'TOTAL A PAGAR: L 1,150.00',
    ].join('\n');

    const posMatch = await matchAndParseDocumentWithTemplate(posVoucherText, {
      country: 'HN',
    });
    assert.equal(posMatch.matched, true);
    assert.equal(posMatch.highConfidence, true);
    assert.ok(posMatch.confidence > 0.99);
    assert.equal(posMatch.template.docType, 'pos_voucher');
    assert.equal(posMatch.extracted.apiCost, 0);
    assert.equal(posMatch.extracted.header.rtn, '08019001234567');
    assert.equal(posMatch.extracted.header.subtotal, 1000);
    assert.equal(posMatch.extracted.header.taxAmount, 150);
    assert.equal(posMatch.extracted.header.totalAmount, 1150);

    // Step 3: Learn/Feedback when user edits/confirms fields in SmartScanModal.js
    const firestoreWrites = [];
    const mockFirestoreModule = {
      collection: (_db, name) => ({ name }),
      where: (field, op, val) => ({ field, op, val }),
      query: (col, ...constraints) => ({ col, constraints }),
      getDocs: async () => ({ docs: [] }),
      doc: (_db, ...segments) => ({ path: segments.join('/') }),
      updateDoc: async (ref, data) => {
        firestoreWrites.push({ op: 'updateDoc', path: ref.path, data });
      },
      setDoc: async (ref, data) => {
        firestoreWrites.push({ op: 'setDoc', path: ref.path, data });
      },
    };

    const beforeIdentify = await identifyDocumentTemplate(promericaText, {
      country: 'HN',
    });
    const initialSamples = beforeIdentify.template.metadata.sampleCount;
    const initialVersion = beforeIdentify.template.metadata.version;
    const initialAccuracy = beforeIdentify.template.metadata.accuracyScore;

    const batchConfirmResult = await confirmAndPersistStatementBatch({
      extractedData: {
        country: 'HN',
        bankName: 'Banco Promerica',
        cuentaIdentificada: '310074459',
        detectedAccountTypeLabel: 'MI TARJETA PLATINUM',
        moneda: 'HNL',
        rawText: promericaText,
      },
      statementRows: [
        {
          date: '2026-09-05',
          concept: 'SEGURO DE DEUDA',
          amount: 1620.42,
          type: 'expense',
          selected: true,
        },
      ],
      createMissingAccount: true,
      state: { accounts: [], transactions: [], user: { country: 'HN' } },
      firestoreDb: {},
      firestoreModule: mockFirestoreModule,
    });

    assert.ok(batchConfirmResult.learnedDocumentTemplate);
    assert.equal(
      batchConfirmResult.learnedDocumentTemplate.metadata.sampleCount,
      initialSamples + 1
    );
    assert.equal(
      batchConfirmResult.learnedDocumentTemplate.metadata.version,
      initialVersion + 1
    );
    assert.ok(
      batchConfirmResult.learnedDocumentTemplate.metadata.accuracyScore >= initialAccuracy
    );
    assert.ok(
      batchConfirmResult.learnedDocumentTemplate.metadata.accuracyScore <= 0.999
    );
    assert.ok(
      firestoreWrites.some((w) =>
        w.path.startsWith('document_templates/hn_promerica_credit_card_statement')
      )
    );

    // Direct feedback call also refines fingerprintKeywords and caps accuracyScore at 0.999
    const refined = await recordDocumentTemplateFeedback(
      {
        templateId: 'hn_promerica_credit_card_statement',
        country: 'HN',
        docType: 'bank_statement',
        institutionName: 'Banco Promerica',
        fingerprintKeywords: ['PROMERICA PLATINUM HN'],
      },
      { firestoreDb: {}, firestoreModule: mockFirestoreModule }
    );
    assert.ok(
      refined.matchingRules.fingerprintKeywords.includes('PROMERICA PLATINUM HN')
    );
    assert.ok(refined.metadata.accuracyScore <= 0.999);

    // 4. Zero console.log in templateDatabase.js and patternLearner.js
    for (const relPath of [
      'src/js/services/templateDatabase.js',
      'src/js/services/patternLearner.js',
      'src/js/components/SmartScanModal.js',
    ]) {
      const content = await fs.readFile(new URL(`../${relPath}`, import.meta.url), 'utf8');
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        stripped.includes('console.log('),
        false,
        `Expected zero console.log in ${relPath}`
      );
    }
  });
});

describe('39. Refactor UI/UX de "Presupuestos y Genkit IA" (BudgetsView.js + styles.css)', () => {
  it('1. rediseña las tarjetas de límite de presupuesto (Flexbox justify-between items-center, p-4, barras de progreso y textos legibles para Gastado, Disponible y Excedido)', async () => {
    const {
      renderBudgetLimitCardMarkup,
      renderBudgetsListMarkup,
      formatBudgetCategoryStatusHtml,
    } = await import('../src/js/components/BudgetsView.js');

    const supermercadoCard = renderBudgetLimitCardMarkup(
      {
        id: 'groceries',
        name: 'Supermercado',
        color: '#10b981',
        amount: 3200,
        budgetLimit: 5000,
        budgetPct: 64,
        budgetStatus: 'healthy',
      },
      'HNL'
    );

    assert.ok(supermercadoCard.includes('budget-item-card p-4 status-border-healthy'));
    assert.ok(supermercadoCard.includes('budget-item-header flex justify-between items-center'));
    assert.ok(supermercadoCard.includes('<strong class="budget-cat-name">Supermercado</strong>'));
    assert.ok(supermercadoCard.includes('data-budget-category="groceries"'));
    assert.ok(supermercadoCard.includes('budget-progress-bar progress-healthy'));
    assert.ok(supermercadoCard.includes('Gastado:'));
    assert.ok(supermercadoCard.includes('Disponible:'));
    assert.ok(supermercadoCard.includes('(64%)'));

    const restaurantesExceeded = renderBudgetLimitCardMarkup(
      {
        id: 'food',
        name: 'Restaurantes',
        color: '#f59e0b',
        amount: 4500,
        budgetLimit: 3000,
        budgetPct: 150,
        budgetStatus: 'exceeded',
      },
      'HNL'
    );

    assert.ok(restaurantesExceeded.includes('status-border-exceeded'));
    assert.ok(restaurantesExceeded.includes('progress-exceeded'));
    assert.ok(restaurantesExceeded.includes('Excedido:'));
    assert.ok(restaurantesExceeded.includes('(150%)'));

    const listMarkup = renderBudgetsListMarkup(
      [
        {
          id: 'groceries',
          name: 'Supermercado',
          color: '#10b981',
          amount: 1200,
          budgetLimit: 4000,
          budgetPct: 30,
          budgetStatus: 'healthy',
        },
        {
          id: 'food',
          name: 'Restaurantes',
          color: '#f59e0b',
          amount: 2800,
          budgetLimit: 2500,
          budgetPct: 112,
          budgetStatus: 'exceeded',
        },
      ],
      'HNL'
    );
    assert.ok(listMarkup.includes('Supermercado'));
    assert.ok(listMarkup.includes('Restaurantes'));
    assert.ok(formatBudgetCategoryStatusHtml({ budgetLimit: 0, amount: 100 }, 'HNL').includes('Sin límite asignado'));
  });

  it('2. simplifica el Coach Financiero IA ocultando el JSON y métricas de tokens en <details> ("⚙️ Ver datos técnicos de IA"), destacando el botón "✨ Generar Diagnóstico con Genkit" y el estado vacío limpio, con layout responsivo grid-cols-1 md:grid-cols-3', async () => {
    const fs = await import('node:fs/promises');
    const {
      AI_COACH_CTA_LABEL,
      AI_TECHNICAL_SUMMARY_LABEL,
      renderAiInsightsEmptyStateMarkup,
      renderAiInsightsResultMarkup,
      renderBudgetsAndAiPanelMarkup,
    } = await import('../src/js/components/BudgetsView.js');

    assert.equal(AI_COACH_CTA_LABEL, '✨ Generar Diagnóstico con Genkit');
    assert.equal(AI_TECHNICAL_SUMMARY_LABEL, '⚙️ Ver datos técnicos de IA');

    const panelHtml = renderBudgetsAndAiPanelMarkup();
    assert.ok(panelHtml.includes('grid-cols-1 md:grid-cols-3'));
    assert.ok(panelHtml.includes('md:col-span-2'));
    assert.ok(panelHtml.includes('md:col-span-1'));
    assert.ok(panelHtml.includes('✨ Generar Diagnóstico con Genkit'));
    assert.ok(panelHtml.includes('<details id="ai-technical-details" class="ai-technical-details">'));
    assert.ok(panelHtml.includes('⚙️ Ver datos técnicos de IA'));
    assert.ok(panelHtml.includes('ai-insights-empty-state'));

    // Empty state vs populated insight card
    const emptyStateHtml = renderAiInsightsEmptyStateMarkup();
    assert.ok(emptyStateHtml.includes('ai-insights-empty-state'));

    const populatedInsightHtml = renderAiInsightsResultMarkup({
      score: 88,
      status: 'healthy',
      headline: 'Buen control en Supermercado este mes',
      tips: ['Mantén tus compras semanales planificadas'],
      savingOpportunity: 'Ahorra L 450 reduciendo pedidos a domicilio.',
      cached: true,
    });
    assert.ok(populatedInsightHtml.includes('ai-insight-card'));
    assert.ok(populatedInsightHtml.includes('Buen control en Supermercado este mes'));

    // Verify index.html and styles.css
    const indexHtml = await fs.readFile(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(indexHtml.includes('grid-cols-1 md:grid-cols-3'));
    assert.ok(indexHtml.includes('⚙️ Ver datos técnicos de IA'));
    assert.ok(indexHtml.includes('✨ Generar Diagnóstico con Genkit'));

    const stylesCss = await fs.readFile(new URL('../src/css/styles.css', import.meta.url), 'utf8');
    assert.ok(stylesCss.includes('.md\\:grid-cols-3'));
    assert.ok(stylesCss.includes('.budget-item-header'));
    assert.ok(stylesCss.includes('justify-content: space-between'));
    assert.ok(stylesCss.includes('.ai-technical-details'));

    const budgetsViewContent = await fs.readFile(
      new URL('../src/js/components/BudgetsView.js', import.meta.url),
      'utf8'
    );
    const stripped = budgetsViewContent
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(stripped.includes('console.log('), false);
  });
});

// ============================================================================
// 40. Estado de Cuenta de Débito (Ficohsa), Detección Débito vs. Crédito y
//     Sugerencia / Creación Dinámica de Categorías Faltantes en SmartScanModal
// ============================================================================
describe('40. Estado de Cuenta de Débito (Ficohsa), Detección Débito vs. Crédito y Creación Dinámica de Categorías Sugeridas', () => {
  it('1. parsea el Estado de Cuenta de Débito Ficohsa (tanto en formato OCR agrupado por columnas como PDF vectorial espacial) e identifica Débito vs. Crédito a nivel de cuenta y de movimiento', async () => {
    const {
      detectStatementAccountNature,
      parseStatementHeaderAccountData,
      parseStatementTransactions,
      parseBankStatementTextData,
    } = await import('../src/js/services/bankParsers.js');
    const {
      extractPdfData,
      extractSpatialDebitCreditColumnHints,
    } = await import('../src/js/services/pdfExtractor.js');

    // A) Texto OCR real agrupado por columnas del Estado de Cuenta de Débito Ficohsa compartido
    const ficohsaOcrGroupedText = `
Este documento constituye un resumen de los movimientos y saldos registrados en su cuenta a la fecha de corte indicada.
001- 235 - 000000010733
BL G BLD FFAA N4609 COL GUAYMURAS TEGUCI
 $3,067.33
Fecha No. Documento Descripción Débitos Créditos Saldos
13-11-2026
24-11-2026
24-11-2026
24-11-2026
27-11-2026
14080099
464873
464873
37302238
14250212
CREDITO PAGO PROVEEDORES/BNKEL
DEBITO TRANF GFF
COMISION TRNSF GFF + 7%
COBRO ITBMS 7%
CREDITO PAGO PROVEEDORES/BNKEL
4,500.00
5.00
0.35
1,500.00
1,500.00
4,567.33
67.33
62.33
61.98
1,561.98
 Saldo Inicial 
BARAHONA ALVARADO ,MAUREEN FLOR
 $3,000.00 $4,505.35
 Créditos Débitos 
Cliente:
Dirección:
Moneda: USD
Cuenta:
Fecha de Emisión:
Período: Del 01-11-2026 al 30-11-2026
01-12-2026
 $1,561.98
 Saldo Actual 
    `;

    const header = parseStatementHeaderAccountData(ficohsaOcrGroupedText);
    assert.equal(header.bankName, 'Banco Ficohsa');
    assert.equal(header.accountNumber, '001235000000010733');
    assert.equal(header.currency, 'USD');
    assert.equal(header.accountNature, 'debit');
    assert.equal(header.accountType, 'bank');
    assert.equal(header.statementDocumentType, 'Estado de Cuenta (Débito)');
    assert.equal(header.owner, 'BARAHONA ALVARADO, MAUREEN FLOR');
    assert.equal(header.initialBalance, 3067.33);
    assert.equal(header.totalCredits, 3000);
    assert.equal(header.totalDebits, 4505.35);
    assert.equal(header.currentBalance, 1561.98);
    assert.equal(header.periodStart, '2026-11-01');
    assert.equal(header.periodEnd, '2026-11-30');

    const txs = parseStatementTransactions(ficohsaOcrGroupedText, header.currency);
    assert.equal(txs.length, 5);

    // 13-11-2026 | 14080099 | CREDITO PAGO PROVEEDORES/BNKEL | Crédito 1,500.00 | Saldo 4,567.33
    assert.equal(txs[0].date, '2026-11-13');
    assert.equal(txs[0].documentNumber, '14080099');
    assert.equal(txs[0].concept, 'CREDITO PAGO PROVEEDORES/BNKEL');
    assert.equal(txs[0].amount, 1500);
    assert.equal(txs[0].movementType, 'credit');
    assert.equal(txs[0].type, 'income');

    // 24-11-2026 | 464873 | DEBITO TRANF GFF | Débito 4,500.00 | Saldo 67.33
    assert.equal(txs[1].date, '2026-11-24');
    assert.equal(txs[1].documentNumber, '464873');
    assert.equal(txs[1].concept, 'DEBITO TRANF GFF');
    assert.equal(txs[1].amount, 4500);
    assert.equal(txs[1].movementType, 'debit');
    assert.equal(txs[1].type, 'expense');

    // 24-11-2026 | 464873 | COMISION TRNSF GFF + 7% | Débito 5.00 | Saldo 62.33
    assert.equal(txs[2].date, '2026-11-24');
    assert.equal(txs[2].concept, 'COMISION TRNSF GFF + 7%');
    assert.equal(txs[2].amount, 5);
    assert.equal(txs[2].movementType, 'debit');
    assert.equal(txs[2].type, 'expense');

    // 24-11-2026 | 37302238 | COBRO ITBMS 7% | Débito 0.35 | Saldo 61.98
    assert.equal(txs[3].date, '2026-11-24');
    assert.equal(txs[3].concept, 'COBRO ITBMS 7%');
    assert.equal(txs[3].amount, 0.35);
    assert.equal(txs[3].movementType, 'debit');
    assert.equal(txs[3].type, 'expense');

    // 27-11-2026 | 14250212 | CREDITO PAGO PROVEEDORES/BNKEL | Crédito 1,500.00 | Saldo 1,561.98
    assert.equal(txs[4].date, '2026-11-27');
    assert.equal(txs[4].documentNumber, '14250212');
    assert.equal(txs[4].concept, 'CREDITO PAGO PROVEEDORES/BNKEL');
    assert.equal(txs[4].amount, 1500);
    assert.equal(txs[4].movementType, 'credit');
    assert.equal(txs[4].type, 'income');

    // B) PDF Vectorial espacial (pdfjs-dist) con coordenadas X de columnas Débitos / Créditos / Saldos
    const spatialItems = [
      { str: 'Ficohsa', transform: [1, 0, 0, 1, 30, 780] },
      { str: 'Estado de Cuenta', transform: [1, 0, 0, 1, 420, 780] },
      { str: 'Cliente: BARAHONA ALVARADO ,MAUREEN FLOR', transform: [1, 0, 0, 1, 30, 740] },
      { str: 'Cuenta: 001- 235 - 000000010733', transform: [1, 0, 0, 1, 350, 740] },
      { str: 'Moneda: USD', transform: [1, 0, 0, 1, 30, 710] },
      { str: 'Saldo Inicial', transform: [1, 0, 0, 1, 40, 670] },
      { str: 'Créditos', transform: [1, 0, 0, 1, 180, 670] },
      { str: 'Débitos', transform: [1, 0, 0, 1, 320, 670] },
      { str: 'Saldo Actual', transform: [1, 0, 0, 1, 460, 670] },
      { str: '$3,067.33', transform: [1, 0, 0, 1, 40, 650] },
      { str: '$3,000.00', transform: [1, 0, 0, 1, 180, 650] },
      { str: '$4,505.35', transform: [1, 0, 0, 1, 320, 650] },
      { str: '$1,561.98', transform: [1, 0, 0, 1, 460, 650] },
      { str: 'Fecha', transform: [1, 0, 0, 1, 30, 600] },
      { str: 'No. Documento', transform: [1, 0, 0, 1, 95, 600] },
      { str: 'Descripción', transform: [1, 0, 0, 1, 175, 600] },
      { str: 'Débitos', transform: [1, 0, 0, 1, 330, 600] },
      { str: 'Créditos', transform: [1, 0, 0, 1, 430, 600] },
      { str: 'Saldos', transform: [1, 0, 0, 1, 520, 600] },
      // Fila 1: movimiento sin palabra "CREDITO" explícita, determinado por X=430 (Créditos) y saldo corrido
      { str: '13-11-2026', transform: [1, 0, 0, 1, 30, 580] },
      { str: '14080099', transform: [1, 0, 0, 1, 95, 580] },
      { str: 'LIQUIDACION BNKEL', transform: [1, 0, 0, 1, 175, 580] },
      { str: '1,500.00', transform: [1, 0, 0, 1, 430, 580] },
      { str: '4,567.33', transform: [1, 0, 0, 1, 520, 580] },
      // Fila 2: Débito en X=330
      { str: '24-11-2026', transform: [1, 0, 0, 1, 30, 560] },
      { str: '464873', transform: [1, 0, 0, 1, 95, 560] },
      { str: 'COMISION TRNSF GFF + 7%', transform: [1, 0, 0, 1, 175, 560] },
      { str: '5.00', transform: [1, 0, 0, 1, 330, 560] },
      { str: '4,562.33', transform: [1, 0, 0, 1, 520, 560] },
    ];

    const colHints = extractSpatialDebitCreditColumnHints(spatialItems);
    assert.equal(colHints.size, 2);

    const mockPdfJsLib = {
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument() {
        return {
          promise: Promise.resolve({
            numPages: 1,
            async getPage() {
              return {
                async getTextContent() {
                  return { items: spatialItems };
                },
              };
            },
          }),
        };
      },
    };
    const mockPdfFile = {
      name: 'Ficohsa_Estado_Cuenta_Debito_Nov2026.pdf',
      type: 'application/pdf',
      async arrayBuffer() {
        return new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer;
      },
    };

    const pdfExtracted = await extractPdfData(mockPdfFile, {
      pdfJsLoader: async () => mockPdfJsLib,
      renderThumbnail: false,
    });
    assert.equal(pdfExtracted.accountNature, 'debit');
    assert.equal(pdfExtracted.accountType, 'bank');
    assert.equal(pdfExtracted.currency, 'USD');
    assert.equal(pdfExtracted.transactions.length, 2);
    assert.equal(pdfExtracted.transactions[0].movementType, 'credit');
    assert.equal(pdfExtracted.transactions[0].type, 'income');
    assert.equal(pdfExtracted.transactions[0].amount, 1500);
    assert.equal(pdfExtracted.transactions[1].movementType, 'debit');
    assert.equal(pdfExtracted.transactions[1].type, 'expense');
    assert.equal(pdfExtracted.transactions[1].amount, 5);

    // C) Diferenciación Débito vs. Crédito en detectStatementAccountNature
    assert.equal(
      detectStatementAccountNature('Banco Ficohsa Resumen de cuenta Saldo Inicial Débitos Créditos Saldos').accountNature,
      'debit'
    );
    assert.equal(
      detectStatementAccountNature('TARJETA VISA DÉBITO CUENTA DE AHORRO').accountNature,
      'debit'
    );
    assert.equal(
      detectStatementAccountNature('Banco Promerica MI TARJETA PLATINUM VISA GAS/EDU Límite de Crédito Pago Mínimo').accountNature,
      'credit'
    );

    const parsedFull = parseBankStatementTextData(ficohsaOcrGroupedText);
    assert.equal(parsedFull.accountNature, 'debit');
    assert.equal(parsedFull.transactions.length, 5);
  });

  it('2. sugiere categorías faltantes para los movimientos de Débito/Crédito, las crea y asocia en SmartScanModal (y automáticamente al guardar en lote o individual)', async () => {
    const { DEFAULT_CATEGORIES } = await import('../public/js/domain/models.js');
    const {
      parseSmartScanText,
      inferSmartScanCategory,
      findMissingSuggestedCategories,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      SmartScanModal,
      ACCOUNT_NATURE_BADGE_ID,
      MISSING_CATEGORIES_BANNER_ID,
      DEBIT_CREDIT_BREAKDOWN_ID,
      renderSmartScanModalMarkup,
      renderStatementTransactionsRowsMarkup,
      formatAccountNatureBadgeText,
      formatDebitCreditStatementSummary,
      confirmAndPersistStatementBatch,
      confirmAndPersistSmartScanTransaction,
    } = await import('../src/js/components/SmartScanModal.js');

    const baseCategories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));

    // 1. Verificar inferencia de categorías faltantes para conceptos del estado de cuenta Ficohsa
    const catProv = inferSmartScanCategory(
      'CREDITO PAGO PROVEEDORES/BNKEL',
      '',
      'income',
      baseCategories
    );
    assert.equal(catProv.categoriaSugerida, 'Pago de Proveedores');
    assert.equal(catProv.categoryExists, false);
    assert.equal(catProv.needsCreation, true);
    assert.equal(catProv.suggestedNewCategory.type, 'income');

    const catTransf = inferSmartScanCategory('DEBITO TRANF GFF', '', 'expense', baseCategories);
    assert.equal(catTransf.categoriaSugerida, 'Transferencias Bancarias');
    assert.equal(catTransf.categoryExists, false);
    assert.equal(catTransf.needsCreation, true);

    const catComision = inferSmartScanCategory(
      'COMISION TRNSF GFF + 7%',
      '',
      'expense',
      baseCategories
    );
    assert.equal(catComision.categoriaSugerida, 'Comisiones Bancarias');
    assert.equal(catComision.categoryExists, false);
    assert.equal(catComision.needsCreation, true);

    const catItbms = inferSmartScanCategory('COBRO ITBMS 7%', '', 'expense', baseCategories);
    assert.equal(catItbms.categoriaSugerida, 'Impuestos');
    assert.equal(catItbms.categoryExists, false);
    assert.equal(catItbms.needsCreation, true);

    // 2. Parsear estado de cuenta completo y validar lista deduplicada de categorías por crear
    const rawFicohsaStatement = `
Ficohsa Estado de Cuenta
Cliente: BARAHONA ALVARADO ,MAUREEN FLOR
Cuenta: 001- 235 - 000000010733
Moneda: USD
Saldo Inicial: $3,067.33
Créditos: $3,000.00
Débitos: $4,505.35
Saldo Actual: $1,561.98
Fecha No. Documento Descripción Débitos Créditos Saldos
13-11-2026 14080099 CREDITO PAGO PROVEEDORES/BNKEL 1,500.00 4,567.33
24-11-2026 464873 DEBITO TRANF GFF 4,500.00 67.33
24-11-2026 464873 COMISION TRNSF GFF + 7% 5.00 62.33
24-11-2026 37302238 COBRO ITBMS 7% 0.35 61.98
27-11-2026 14250212 CREDITO PAGO PROVEEDORES/BNKEL 1,500.00 1,561.98
    `;

    const state = {
      activeWorkspaceId: 'ws_ficohsa_debit',
      accounts: [],
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      budgets: {},
      transactions: [],
    };

    const parsed = parseSmartScanText(rawFicohsaStatement, state);
    assert.equal(parsed.accountNature, 'debit');
    assert.equal(parsed.statementTransactions.length, 5);

    const missingCats = findMissingSuggestedCategories(parsed.statementTransactions, state.categories);
    assert.equal(missingCats.length, 4);
    const missingNames = missingCats.map((c) => c.name);
    assert.ok(missingNames.includes('Pago de Proveedores'));
    assert.ok(missingNames.includes('Transferencias Bancarias'));
    assert.ok(missingNames.includes('Comisiones Bancarias'));
    assert.ok(missingNames.includes('Impuestos'));

    // Verificar conteo deduplicado (2 filas de "Pago de Proveedores")
    const provMissing = missingCats.find((c) => c.name === 'Pago de Proveedores');
    assert.equal(provMissing.matchingRowCount, 2);

    // 3. Verificar markup del modal (distintivo Débito/Crédito, columna Categoría y banner de categorías sugeridas)
    const modalHtml = renderSmartScanModalMarkup();
    assert.ok(modalHtml.includes(`id="${ACCOUNT_NATURE_BADGE_ID}"`));
    assert.ok(modalHtml.includes(`id="${MISSING_CATEGORIES_BANNER_ID}"`));
    assert.ok(modalHtml.includes(`id="${DEBIT_CREDIT_BREAKDOWN_ID}"`));
    assert.ok(modalHtml.includes('<th>Categoría</th>'));

    const rowsMarkup = renderStatementTransactionsRowsMarkup(
      parsed.statementTransactions,
      state.categories
    );
    assert.ok(rowsMarkup.includes('✨ Crear: Pago de Proveedores'));
    assert.ok(rowsMarkup.includes('✨ Crear: Comisiones Bancarias'));
    assert.ok(rowsMarkup.includes('✨ Crear: Impuestos'));
    assert.ok(rowsMarkup.includes('Débito (Gasto)'));
    assert.ok(rowsMarkup.includes('Crédito (Ingreso)'));

    assert.ok(
      formatAccountNatureBadgeText('debit', 'Cuenta de Débito', 'debit', true).includes(
        'Estado de Cuenta de Débito'
      )
    );
    const dcSummary = formatDebitCreditStatementSummary(parsed.statementTransactions, 'USD');
    assert.equal(dcSummary.creditsTotal, 3000);
    assert.equal(dcSummary.creditsCount, 2);
    assert.equal(dcSummary.debitsTotal, 4505.35);
    assert.equal(dcSummary.debitsCount, 3);

    // 4. Simular SmartScanModal creando y asociando las categorías sugeridas con un clic
    const createMockEl = (id) => {
      const classes = new Set();
      return {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        dataset: {},
        style: {},
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (c) => classes.has(c),
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        setAttribute: () => {},
        removeAttribute: () => {},
      };
    };
    const domMap = new Map();
    const getOrCreate = (id) => {
      if (!domMap.has(id)) domMap.set(id, createMockEl(id));
      return domMap.get(id);
    };
    const mockDoc = {
      getElementById: (id) => getOrCreate(id),
      querySelector: (sel) => (sel.startsWith('#') ? getOrCreate(sel.slice(1)) : null),
      createElement: (tag) => createMockEl(tag),
      body: { appendChild: () => {} },
    };

    const persistedCategories = [];
    const mockFsModule = {
      doc: (_db, ...segs) => ({ path: segs.join('/') }),
      setDoc: async (ref, data) => {
        persistedCategories.push({ path: ref.path, data });
      },
    };
    let onCatCallbackCount = 0;
    const modal = new SmartScanModal({
      doc: mockDoc,
      getState: () => state,
      getWorkspaceId: () => 'ws_ficohsa_debit',
      firestoreDb: { name: 'mock-db' },
      firestoreModule: mockFsModule,
      onCategoriesCreated: (cats) => {
        onCatCallbackCount += cats.length;
      },
    });
    modal.modalEl = createMockEl('smart-scan-dialog');
    modal.openWithExtractedData(parsed);

    assert.equal(
      mockDoc.getElementById(ACCOUNT_NATURE_BADGE_ID).dataset.accountNature,
      'debit'
    );
    assert.equal(
      mockDoc.getElementById(MISSING_CATEGORIES_BANNER_ID).classList.contains('is-hidden'),
      false
    );
    assert.ok(
      mockDoc.getElementById('btn-accept-create-categories').textContent.includes('Crear 4 Categorías Sugeridas')
    );

    const created = await modal.handleCreateSuggestedCategories();
    assert.equal(created.length, 4);
    assert.equal(onCatCallbackCount, 4);
    assert.equal(persistedCategories.length, 4);
    assert.equal(
      mockDoc.getElementById(MISSING_CATEGORIES_BANNER_ID).classList.contains('is-hidden'),
      true
    );
    // Todas las filas ahora tienen categoryExists = true y apuntan a categorías reales en state.categories
    for (const row of modal.statementRows) {
      assert.equal(row.categoryExists, true);
      assert.equal(row.needsCreation, false);
      assert.ok(state.categories.some((c) => c.id === row.categoryId));
    }

    // 5. Verificar auto-creación al guardar en lote sin haber hecho clic previo en el banner
    const freshState = {
      activeWorkspaceId: 'ws_auto_cat',
      accounts: [],
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      budgets: {},
      transactions: [],
    };
    const freshParsed = parseSmartScanText(rawFicohsaStatement, freshState);
    const batchRes = await confirmAndPersistStatementBatch({
      extractedData: freshParsed,
      statementRows: freshParsed.statementTransactions,
      state: freshState,
      createMissingAccount: true,
    });
    assert.equal(batchRes.saved, true);
    assert.equal(batchRes.createdCategories.length, 4);
    assert.equal(batchRes.savedTransactions.length, 5);
    assert.equal(freshState.categories.some((c) => c.name === 'Comisiones Bancarias'), true);
    assert.equal(freshState.categories.some((c) => c.name === 'Impuestos'), true);
    assert.equal(freshState.categories.some((c) => c.name === 'Pago de Proveedores'), true);
    assert.equal(freshState.categories.some((c) => c.name === 'Transferencias Bancarias'), true);

    // 6. Verificar auto-creación para comprobante individual con categoría sugerida inexistente
    const singleState = {
      activeWorkspaceId: 'ws_single_cat',
      accounts: [{ id: 'acc_1', name: 'Ficohsa USD', currency: 'USD', initialBalance: 100 }],
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      budgets: {},
      transactions: [],
    };
    const singleRes = await confirmAndPersistSmartScanTransaction({
      extractedData: {
        fecha: '2026-11-24',
        comercio: 'COBRO ITBMS 7%',
        monto: 0.35,
        moneda: 'USD',
        tipoDocumento: 'Comprobante de Débito (Gasto)',
        accountId: 'acc_1',
      },
      state: singleState,
    });
    assert.equal(singleRes.saved, true);
    assert.equal(singleRes.createdCategories.length, 1);
    assert.equal(singleRes.createdCategories[0].name, 'Impuestos');
    assert.equal(singleRes.transaction.categoryId, singleRes.createdCategories[0].id);
  });
});

// ============================================================================
// 41. Entrenador de Formatos Bancarios (Crear Cuentas + Estados de Cuenta) y
//     11 Formatos Reales Pre-Entrenados (BAC CSV/TXT/PDF + 6 Bancos HN)
// ============================================================================
describe('41. Entrenador de Formatos Bancarios (formatTrainer.js / FormatTrainerModal.js) y Formatos Reales Pre-Entrenados', () => {
  it('1. parsea los 3 formatos reales de Estado de Cuenta BAC Credomatic (CSV, TXT con pipes y PDF) con doble moneda HNL/USD y pagos negativos como Crédito', async () => {
    const {
      parseBacCreditCardStructuredStatement,
      parseBankStatementTextData,
    } = await import('../src/js/services/bankParsers.js');
    const {
      parseSmartScanText,
    } = await import('../src/js/services/smartScanExtractor.js');

    // A) BAC CSV
    const bacCsv = `Pro000000000000duct, Name, Date, Minimum payment/due date, Minimum payment/ Local Amount, Minimum Payment / Dollars Amount, Cash payment/Due date, Cash payment / Local amount, Cash payment / Dollar amount 
5140-00**-****-2869, MAUREEN/BARAHONA ALVARADO, 15/11/2026, 07/12/2026, 100.00, 5.00, , 5976.64, 26.27 
Date, , Local, Dollars 
, Previous balance, 0.00, 225.90 
, MAUREEN/BARAHONA ALVARADO, 0.00, 0.00 
16/10/2026, EXTRA POS 12M MATRICULA VCUOTA: 01/1, 1255.70, 0.00 
20/10/2026, CINEPOLIS ALTARA EC CYBERSOUSE     22:35, 756.00, 0.00 
01/11/2026, SU PAGO RECIBIDO GRACIAS, 0.00, -225.90 
01/11/2026, GOOGLE *CLOUD ZCSF8S  6502530000   20:19, 0.00, 0.29 
02/11/2026, GOOGLE *YOUTUBEPREMIUM8889867944  \\U, 0.00, 15.99 
08/11/2026, DIUNSA LOS PROCERES, 894.17, 0.00 
, TASA DE INTERES   ANUAL, 0.00, 0.00 
, PUNTOS PUNTOS BAC, 0.00, 0.00 
CURRENT Interest MONTH/LOCAL, CURRENT Interest MONTH/DOLLARS, Balance at cut-off /Local, Balance at cut-off /Dollars 
0.00, 0.00, 5976.64, 26.27`;

    const csvParsed = parseBacCreditCardStructuredStatement(bacCsv);
    assert.equal(csvParsed.matched, true);
    assert.equal(csvParsed.formatVariant, 'bac_csv');
    assert.equal(csvParsed.header.bankName, 'BAC Credomatic');
    assert.equal(csvParsed.header.accountNumber, '5140-00**-****-2869');
    assert.equal(csvParsed.header.accountNature, 'credit');
    assert.equal(csvParsed.header.cutoffDate, '2026-11-15');
    assert.equal(csvParsed.header.paymentDueDate, '2026-12-07');
    assert.equal(csvParsed.transactions.length, 6);

    const paymentRow = csvParsed.transactions.find((t) => t.concept.includes('SU PAGO RECIBIDO'));
    assert.equal(paymentRow.type, 'income');
    assert.equal(paymentRow.movementType, 'credit');
    assert.equal(paymentRow.currency, 'USD');
    assert.equal(paymentRow.amount, 225.9);

    const ytRow = csvParsed.transactions.find((t) => t.concept.includes('YOUTUBEPREMIUM'));
    assert.equal(ytRow.type, 'expense');
    assert.equal(ytRow.currency, 'USD');
    assert.equal(ytRow.amount, 15.99);

    // B) BAC TXT delimitado por pipes `|`
    const bacPipeTxt = `Pro000000000000duct |  Name                      |  Date       |  Minimum payment/due date |  Minimum payment/ Local Amount |  Minimum Payment / Dollars Amount |  Cash payment/Due date |  Cash payment / Local amount |  Cash payment / Dollar amount
====================================================================================================================================================
5491-50**-****-0618 |  MAUREEN/BARAHONA ALVARADO |  15/11/2026 |  07/12/2026               |  1,688.00                      |  165.00                           |                        |  27,591.62                   |  171.49                      
Date                 |                                                                 |            Local |          Dollars 
                     |  Previous balance                                               |        30,957.94 |            11.49 
15/10/2026           |  PRICE SMART  TEGA                                              |           252.29 |             0.00 
16/10/2026           |  SEGUROS CREFISA EXT12M   CUOTA: 11/1                           |         1,249.10 |             0.00 
22/10/2026           |  SU PAGO RECIBIDO GRACIAS                                       |       -10,000.00 |             0.00 
01/11/2026           |  UMAPS CA 3260070021                23:07                       |           298.47 |             0.00 
01/11/2026           |  SU PAGO RECIBIDO GRACIAS                                       |             0.00 |           -11.49 
04/11/2026           |  VALOR DE TARJETA TITULAR                                       |             0.00 |           160.00 
04/11/2026           |  TASA DE SEGURIDAD D.166-2011                                   |           700.00 |             0.00 
12/11/2026           |  FUNDAUNAH                                                      |           168.23 |             0.00`;

    const txtSmart = parseSmartScanText(bacPipeTxt, {});
    assert.equal(txtSmart.bankName, 'BAC Credomatic');
    assert.equal(txtSmart.accountNature, 'credit');
    assert.equal(txtSmart.statementTransactions.length, 8);
    assert.equal(
      txtSmart.statementTransactions.filter((t) => t.type === 'income').length,
      2
    );
    const tasaRow = txtSmart.statementTransactions.find((t) => t.comercio.includes('TASA DE SEGURIDAD'));
    assert.equal(tasaRow.categoriaSugerida, 'Impuestos');
    const cardFeeRow = txtSmart.statementTransactions.find((t) => t.comercio.includes('VALOR DE TARJETA'));
    assert.equal(cardFeeRow.categoriaSugerida, 'Comisiones Bancarias');
    assert.equal(cardFeeRow.moneda, 'USD');

    // C) BAC PDF ("Transacciones del periodo")
    const bacPdfText = `Página # 1
Transacciones del periodo
Producto: 3777-43**-****-3244 Nombre: MAUREEN/BARAHONA ALVARADO Fecha de corte: 15/11/2026
Pago Mínimo/Fecha límite: 07/12/2026 Pago Mínimo/Monto Local: 195.00 Pago Mínimo/Monto Dólares: 0.00
Pago Contado/Fecha limite: Pago Contado/Monto Local: 11729.07 Pago Contado/Monto Dólares: 0.00
Fecha Concepto Local Dólares
Previous balance 7826.46 0.00
17/10/2026 INDUFESA 327.57 0.00
01/11/2026 SU PAGO RECIBIDO GRACIAS -7826.46 0.00
01/11/2026 ENEE PAGOS X INTERNET PI 27622 08:43 1155.11 0.00
13/11/2026 ASISTENCIA FUNERARIA CAI 1-P6AB-23 11:21 269.38 0.00
Saldo Al Corte/Local: 11729.07 Saldo Al Corte/Dólares: 0.00`;

    const pdfParsed = parseBankStatementTextData(bacPdfText);
    assert.equal(pdfParsed.bankName, 'BAC Credomatic');
    assert.equal(pdfParsed.accountName, 'Tarjeta AMEX BAC');
    assert.equal(pdfParsed.accountNumber, '3777-43**-****-3244');
    assert.equal(pdfParsed.transactions.length, 4);
    assert.equal(pdfParsed.transactions[1].type, 'income');
    assert.equal(pdfParsed.transactions[1].amount, 7826.46);
  });

  it('2. extrae cuentas de los 6 formatos reales de bancos hondureños (Ficohsa, Davivienda, Promerica, Occidente, Atlántida y Banpaís)', async () => {
    const { parseMultiProductBankText } = await import('../src/js/services/ocrExtractor.js');

    // 1. Ficohsa Web (4 cuentas de ahorro HN/PA)
    const ficohsaWeb = `Ficohsa Todos mis productos Todas las monedas
CUENTA DE AHORROS
Planilla -NO USAR
Honduras | MAUREEN FLOR BARAHONA
200011910709
Saldo total HNL 0.00 Saldo en reserva HNL 0.00 Saldo pignorado HNL 0.00 Saldo disponible HNL 0.00
CUENTA DE AHORROS
Personaliza
Honduras | MAUREEN FLOR BARAHONA
200017565574
Saldo total USD 44.50 Saldo disponible USD 44.50
CUENTA DE AHORROS
Personaliza
Panamá | MAUREEN FLOR BARAHONA
00123510733
Saldo total USD 1,561.98 Saldo disponible USD 1,561.98
CUENTA DE AHORROS
Personaliza
Honduras | MAUREEN FLOR BARAHONA
200021559589
Saldo total HNL 4,207.18 Saldo disponible HNL 4,207.18`;
    const ficRes = parseMultiProductBankText(ficohsaWeb);
    assert.equal(ficRes.bankName, 'Banco Ficohsa');
    assert.equal(ficRes.accountsList.length, 4);
    assert.equal(ficRes.accountsList[2].accountNumber, '00123510733');
    assert.equal(ficRes.accountsList[2].currency, 'USD');
    assert.equal(ficRes.accountsList[2].currentBalance, 1561.98);
    assert.equal(ficRes.accountsList[3].currentBalance, 4207.18);

    // 2. Davivienda Web ("Mis productos")
    const davWeb = `DAVIVIENDA Mis productos
Cuentas de ahorro
TIPO ALIAS FAVORITO N° CUENTA SALDO DISPONIBLE
Cuenta de Inversion S/Libreta BARAHONA MAUREE 1012048029 LPS 2,621.61
INVERSION TRADICIONAL BARAHONA MAUREE 1780081039 LPS 5,746.06
Dabuenavida
PTM DABUENAVIDA T/CAPITALIZACI BARAHONA MAUREE 14/01/2027 LPS 0.00 LPS 46,469.90
Préstamos
AUTO 0 PAGO HNL 2M/GRACIA BARAHONA MAUREEN 1533044617 17/12/2026 LPS 12,636.34 LPS 260,769.73`;
    const davRes = parseMultiProductBankText(davWeb);
    assert.equal(davRes.bankName, 'Davivienda');
    assert.equal(davRes.accountsList.length, 4);
    assert.equal(davRes.accountsList[2].currentBalance, 46469.9);
    assert.equal(davRes.accountsList[3].productType, 'Préstamo');
    assert.equal(davRes.accountsList[3].currentBalance, 260769.73);

    // 3. Banco Promerica Web ("RESUMEN DE PRODUCTOS")
    const promWeb = `Banco Promerica BANCA DE PERSONAS RESUMEN DE PRODUCTOS
Cuentas de cheques y ahorros
10000000206587 Cuenta de Ahorros Personal (Lempiras) Ahorros Lempiras 8,867.10 8,867.10
Tarjetas de crédito y débito
Visa ****-7898 MI TARJETA PLATINUM VISA GAS/EDU Inactiva 0.00 -0.40 188,955.77 7,020.40
Préstamos
58783 FONDOS RAP HIPOTECARIO Lempiras 500,000.00 298,736.32`;
    const promRes = parseMultiProductBankText(promWeb);
    assert.equal(promRes.bankName, 'Banco Promerica');
    assert.equal(promRes.accountsList.length, 3);
    assert.equal(promRes.accountsList[0].currentBalance, 8867.1);
    assert.equal(promRes.accountsList[1].isCreditCard, true);
    assert.equal(promRes.accountsList[1].status, 'Inactiva');
    assert.equal(promRes.accountsList[2].isLoan, true);
    assert.equal(promRes.accountsList[2].currentBalance, 298736.32);

    // 4. Banco de Occidente Móvil
    const occMobile = `Buenas tardes, Maureen
Cuentas Personales
Cuenta de Ahorros
Cuenta: 21-443-008539-0 L 7,100.15`;
    const occRes = parseMultiProductBankText(occMobile);
    assert.equal(occRes.bankName, 'Banco de Occidente');
    assert.equal(occRes.accountsList.length, 1);
    assert.equal(occRes.accountsList[0].currentBalance, 7100.15);

    // 5. Banco Atlántida Móvil
    const atlMobile = `Banco Atlántida
Cuentas principales
CTA DE AHORROS REGULAR ATL MAS FACIL / L 3,973.65 LPS
13320161733`;
    const atlRes = parseMultiProductBankText(atlMobile);
    assert.equal(atlRes.bankName, 'Banco Atlántida');
    assert.equal(atlRes.accountsList.length, 1);
    assert.equal(atlRes.accountsList[0].accountNumber, '13320161733');
    assert.equal(atlRes.accountsList[0].currentBalance, 3973.65);

    // 6. Banpaís BP Móvil
    const bpMobile = `Cuentas Favoritas Todas Tarjetas
Págamelo Easy Soft Token Extra-financiamiento Solicitud de Productos
AHORRO
213130058771
BARAHONA ALVARADO MAUREEN FLOR
L 1,795.16
Saldo disponible`;
    const bpRes = parseMultiProductBankText(bpMobile);
    assert.equal(bpRes.bankName, 'Banpaís (Banco del País)');
    assert.equal(bpRes.accountsList.length, 1);
    assert.equal(bpRes.accountsList[0].accountNumber, '213130058771');
    assert.equal(bpRes.accountsList[0].currentBalance, 1795.16);
  });

  it('3. permite subir archivos de muestra, analizar campos, entrenar y persistir formatos personalizados y reutilizarlos automáticamente', async () => {
    const fs = await import('node:fs/promises');
    const {
      FORMAT_PURPOSES,
      PRETRAINED_BANK_FORMATS,
      listAllTrainedFormats,
      analyzeSampleFileForTraining,
      trainAndSaveCustomFormat,
      matchTrainedFormat,
      deleteCustomTrainedFormat,
      exportTrainedFormatsJson,
    } = await import('../src/js/services/formatTrainer.js');
    const {
      renderFormatTrainerModalMarkup,
      renderTrainedFormatsListMarkup,
      renderTrainerAnalysisPreviewMarkup,
    } = await import('../src/js/components/FormatTrainerModal.js');

    const memStore = new Map();
    const mockStorage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => memStore.set(k, String(v)),
    };

    assert.equal(PRETRAINED_BANK_FORMATS.length, 12);
    assert.equal(
      listAllTrainedFormats({ purpose: FORMAT_PURPOSES.ACCOUNT_CREATION, storage: mockStorage }).length,
      6
    );
    assert.equal(
      listAllTrainedFormats({ purpose: FORMAT_PURPOSES.BANK_STATEMENT, storage: mockStorage }).length,
      6
    );

    // Analizar un archivo CSV simulado de BAC y verificar reconocimiento automático
    const mockCsvFile = {
      name: 'bac_nov_2026.csv',
      type: 'text/csv',
      async text() {
        return `Pro000000000000duct, Name, Date, Minimum payment/due date, Minimum payment/ Local Amount, Minimum Payment / Dollars Amount, Cash payment/Due date, Cash payment / Local amount, Cash payment / Dollar amount
5140-00**-****-2869, MAUREEN/BARAHONA ALVARADO, 15/11/2026, 07/12/2026, 100.00, 5.00, , 5976.64, 26.27
Date, , Local, Dollars
08/11/2026, DIUNSA LOS PROCERES, 894.17, 0.00`;
      },
    };
    const csvAnalysis = await analyzeSampleFileForTraining(mockCsvFile, { storage: mockStorage });
    assert.equal(csvAnalysis.purpose, FORMAT_PURPOSES.BANK_STATEMENT);
    assert.equal(csvAnalysis.alreadyTrained, true);
    assert.equal(csvAnalysis.bankName, 'BAC Credomatic');
    assert.equal(csvAnalysis.previewTransactions.length, 1);

    // Entrenar un formato personalizado nuevo para un banco cooperativo
    const customSave = await trainAndSaveCustomFormat(
      {
        purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
        bankName: 'Cooperativa Sagrada Familia',
        formatLabel: 'Sagrada Familia Web — Aportaciones y Ahorros',
        country: 'HN',
        accountNature: 'debit',
        fileFormat: 'pdf',
        fingerprintKeywords: ['Sagrada Familia', 'Aportaciones', 'Ahorro Retirable'],
        fieldMappings: {
          accountNumber: 'Columna No. Afiliado / Cuenta',
          currency: 'HNL (Lempiras)',
          balance: 'Columna Saldo Total',
        },
        rawText: 'Cooperativa Sagrada Familia Aportaciones Ahorro Retirable 445566 L 12,500.00',
      },
      { storage: mockStorage }
    );
    assert.equal(customSave.saved, true);
    assert.equal(customSave.trainedFormat.isPretrained, false);

    // Verificar que al volver a subir un archivo de ese banco, el formato ya está entrenado y reconocido
    const matchRes = matchTrainedFormat(
      'Cooperativa Sagrada Familia Estado de Aportaciones y Ahorro Retirable 445566',
      { purpose: FORMAT_PURPOSES.ACCOUNT_CREATION, storage: mockStorage }
    );
    assert.equal(matchRes.matched, true);
    assert.equal(matchRes.format.bankName, 'Cooperativa Sagrada Familia');

    // Verificar renderizado de UI del modal y exportación JSON
    const allFormats = listAllTrainedFormats({ storage: mockStorage });
    assert.equal(allFormats.length, 13);
    const modalHtml = renderFormatTrainerModalMarkup(allFormats);
    assert.ok(modalHtml.includes('id="format-trainer-form"'));
    assert.ok(modalHtml.includes('🎓 Guardar y Entrenar Formato'));
    assert.ok(renderTrainedFormatsListMarkup(allFormats).includes('Cooperativa Sagrada Familia'));
    assert.ok(renderTrainerAnalysisPreviewMarkup(csvAnalysis).includes('DIUNSA LOS PROCERES'));
    assert.ok(exportTrainedFormatsJson({ storage: mockStorage }).includes('pisto.trained_formats.v1'));

    // Limpieza del formato personalizado
    assert.equal(deleteCustomTrainedFormat(customSave.trainedFormat.id, { storage: mockStorage }), true);

    // Cero console.log en los nuevos módulos
    for (const rel of [
      '../src/js/services/formatTrainer.js',
      '../src/js/components/FormatTrainerModal.js',
    ]) {
      const code = await fs.readFile(new URL(rel, import.meta.url), 'utf8');
      const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.equal(stripped.includes('console.log('), false);
    }
  });
});

// ============================================================================
// 42. Arreglo / Listado Editable de Múltiples Cuentas con Tipos de Producto
//     (Débito, Crédito, Préstamo, Ahorro Programado, Inversión, Cheques, Efectivo)
// ============================================================================
describe('42. Arreglo / Listado de Múltiples Cuentas con Tipos de Producto (Débito, Crédito, Préstamo, Ahorro Programado, Inversión)', () => {
  it('1. clasifica automáticamente Davivienda Mis Productos (Ahorro x2, Certificado Dabuenavida x1 y Préstamo x1) y persiste cada tipo interno correctamente', async () => {
    const {
      BANK_PRODUCT_TYPES,
      BANK_PRODUCT_TYPE_OPTIONS,
      parseMultiProductBankText,
    } = await import('../src/js/services/ocrExtractor.js');
    const {
      saveBatchAccountsToFirestore,
    } = await import('../src/js/services/accountExtractor.js');

    assert.equal(BANK_PRODUCT_TYPES.DEBIT, 'Débito');
    assert.equal(BANK_PRODUCT_TYPES.SAVINGS, 'Ahorro');
    assert.equal(BANK_PRODUCT_TYPES.CERTIFICATE, 'Certificado');
    assert.equal(BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS, 'Ahorro Programado');
    assert.equal(BANK_PRODUCT_TYPES.INVESTMENT, 'Inversión');
    assert.equal(BANK_PRODUCT_TYPES.LOAN, 'Préstamo');
    assert.equal(BANK_PRODUCT_TYPES.CREDIT_CARD, 'Tarjeta de Crédito');
    assert.ok(BANK_PRODUCT_TYPE_OPTIONS.length >= 9);

    const daviviendaText = `DAVIVIENDA Mis productos
Cuentas de ahorro
TIPO ALIAS FAVORITO N° CUENTA SALDO DISPONIBLE
Cuenta de Inversion S/Libreta BARAHONA MAUREE 1012048029 LPS 2,621.61
INVERSION TRADICIONAL BARAHONA MAUREE 1780081039 LPS 5,746.06
Dabuenavida
PTM DABUENAVIDA T/CAPITALIZACI BARAHONA MAUREE 14/01/2027 LPS 0.00 LPS 46,469.90
Préstamos
AUTO 0 PAGO HNL 2M/GRACIA BARAHONA MAUREEN 1533044617 17/12/2026 LPS 12,636.34 LPS 260,769.73`;

    const extracted = parseMultiProductBankText(daviviendaText);
    assert.equal(extracted.bankName, 'Davivienda');
    assert.equal(extracted.accountsList.length, 4);
    assert.equal(extracted.accountsList[0].productType, 'Ahorro');
    assert.equal(extracted.accountsList[0].accountNumber, '1012048029');
    assert.equal(extracted.accountsList[0].currentBalance, 2621.61);
    assert.equal(extracted.accountsList[1].productType, 'Ahorro');
    assert.equal(extracted.accountsList[1].accountNumber, '1780081039');
    assert.equal(extracted.accountsList[1].currentBalance, 5746.06);
    assert.equal(extracted.accountsList[2].productType, 'Certificado');
    assert.equal(extracted.accountsList[2].currentBalance, 46469.9);
    assert.equal(extracted.accountsList[3].productType, 'Préstamo');
    assert.equal(extracted.accountsList[3].accountNumber, '1533044617');
    assert.equal(extracted.accountsList[3].isLoan, true);
    assert.equal(extracted.accountsList[3].currentBalance, 260769.73);

    // Persistir el arreglo completo en el workspace y validar el tipo interno de cada cuenta
    const state = { activeWorkspaceId: 'ws_dav_batch', accounts: [] };
    const saved = await saveBatchAccountsToFirestore(
      {
        bankName: 'Davivienda',
        accountsArray: [
          ...extracted.accountsList,
          {
            bankName: 'Davivienda',
            accountType: 'Tarjeta Clásica Davivienda',
            productType: BANK_PRODUCT_TYPES.CREDIT_CARD,
            accountNumber: '4499',
            currency: 'HNL',
            currentBalance: 1200,
            selected: true,
          },
          {
            bankName: 'Davivienda',
            accountType: 'Cuenta Planilla Débito',
            productType: BANK_PRODUCT_TYPES.DEBIT,
            accountNumber: '1012999888',
            currency: 'HNL',
            currentBalance: 9500,
            selected: true,
          },
        ],
      },
      state,
      { workspaceId: 'ws_dav_batch' }
    );

    assert.equal(saved.createdCount, 6);
    assert.equal(state.accounts.length, 6);

    const byProdType = (pt) => state.accounts.find((a) => a.productType === pt);
    assert.equal(byProdType('Ahorro').type, 'bank');
    assert.equal(byProdType('Certificado').type, 'savings');
    assert.equal(byProdType('Préstamo').type, 'debt');
    assert.equal(byProdType('Tarjeta de Crédito').type, 'card');
    assert.equal(byProdType('Débito').type, 'bank');
  });

  it('2. permite construir y editar un arreglo de múltiples cuentas con selector de producto en FormatTrainerModal y BatchAccountsModal', async () => {
    const { BANK_PRODUCT_TYPES } = await import('../src/js/services/ocrExtractor.js');
    const {
      BatchAccountsModal,
      renderBatchAccountsRowsMarkup,
    } = await import('../src/js/components/BatchAccountsModal.js');
    const {
      FormatTrainerModal,
      renderEditableTrainerAccountsArrayMarkup,
    } = await import('../src/js/components/FormatTrainerModal.js');

    // A) BatchAccountsModal: agregar filas y asignar Débito, Ahorro Programado y Préstamo
    const batchModal = new BatchAccountsModal({
      getState: () => ({ accounts: [] }),
    });
    batchModal.bankName = 'Davivienda';
    batchModal.addAccountRow({
      accountType: 'Cuenta de Inversión S/Libreta',
      productType: BANK_PRODUCT_TYPES.DEBIT,
      accountNumber: '1012048029',
      currency: 'HNL',
      currentBalance: 2621.61,
    });
    batchModal.addAccountRow({
      accountType: 'PTM DABUENAVIDA T/CAPITALIZACI',
      productType: BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS,
      accountNumber: 'DABUENAVIDA',
      currency: 'HNL',
      currentBalance: 46469.9,
    });
    batchModal.addAccountRow({
      accountType: 'AUTO 0 PAGO HNL 2M/GRACIA',
      productType: BANK_PRODUCT_TYPES.LOAN,
      accountNumber: '1533044617',
      currency: 'HNL',
      currentBalance: 260769.73,
    });

    assert.equal(batchModal.rows.length, 3);
    batchModal.updateRowField(0, 'productType', BANK_PRODUCT_TYPES.INVESTMENT);
    assert.equal(batchModal.rows[0].productType, 'Inversión');
    assert.equal(batchModal.rows[1].productType, 'Ahorro Programado');
    assert.equal(batchModal.rows[2].isLoan, true);

    const batchHtml = renderBatchAccountsRowsMarkup(batchModal.rows);
    assert.ok(batchHtml.includes('🎯 Ahorro Programado'));
    assert.ok(batchHtml.includes('🏛️ Préstamo'));
    assert.ok(batchHtml.includes('🏦 Débito'));
    assert.ok(batchHtml.includes('💳 Tarjeta de Crédito'));

    // B) FormatTrainerModal: construir arreglo editable de cuentas y crearlas en lote en el workspace
    const wsState = { activeWorkspaceId: 'ws_trainer_batch', accounts: [] };
    let createdCallbackCount = 0;
    const trainerModal = new FormatTrainerModal({
      doc: null,
      getState: () => wsState,
      getWorkspaceId: () => 'ws_trainer_batch',
      onAccountsCreated: (res) => {
        createdCallbackCount = res?.createdCount || 0;
      },
    });

    trainerModal.addTrainedAccountRow({
      bankName: 'Davivienda',
      accountType: 'PTM DABUENAVIDA T/CAPITALIZACI',
      accountNumber: 'DABUENAVIDA-01',
      productType: BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS,
      currency: 'HNL',
      currentBalance: 46469.9,
    });
    trainerModal.addTrainedAccountRow({
      bankName: 'Davivienda',
      accountType: 'AUTO 0 PAGO HNL 2M/GRACIA',
      accountNumber: '1533044617',
      productType: BANK_PRODUCT_TYPES.LOAN,
      currency: 'HNL',
      currentBalance: 260769.73,
    });
    trainerModal.updateTrainedAccountRow(0, 'productType', BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS);

    const trainerMarkup = renderEditableTrainerAccountsArrayMarkup(trainerModal.trainedAccountsArray);
    assert.ok(trainerMarkup.includes('🎯 Ahorro Programado'));
    assert.ok(trainerMarkup.includes('🏛️ Préstamo'));
    assert.ok(trainerMarkup.includes('💾 Crear 2 Cuenta(s) en mi Espacio'));

    const batchResult = await trainerModal.handleCreateAccountsBatch();
    assert.equal(batchResult.createdCount, 2);
    assert.equal(createdCallbackCount, 2);
    assert.equal(wsState.accounts.length, 2);
    assert.equal(wsState.accounts[0].productType, 'Ahorro Programado');
    assert.equal(wsState.accounts[0].type, 'savings');
    assert.equal(wsState.accounts[1].productType, 'Préstamo');
    assert.equal(wsState.accounts[1].type, 'debt');
  });

  it('3. extrae banco Davivienda, números de cuenta exactos y arreglo de 3 tipos (Ahorro x2, Certificado x1, Préstamo x1) incluso con OCR multilínea envuelto o logo rojo omitido', async () => {
    const { parseMultiProductBankText } = await import('../src/js/services/ocrExtractor.js');
    const { parseBatchAccountsFromTextFallback } = await import('../src/js/services/accountExtractor.js');
    const { analyzeSampleFileForTraining } = await import('../src/js/services/formatTrainer.js');
    const { ImportAccountModal } = await import('../src/js/components/ImportAccountModal.js');
    const { renderEditableTrainerAccountsArrayMarkup } = await import(
      '../src/js/components/FormatTrainerModal.js'
    );

    // Caso A: OCR real con celdas envueltas en varias líneas y logo blanco sobre rojo omitido/garbled
    const wrappedOcrText = [
      'DAVIVIENOA',
      'Mis productos',
      'Cuentas',
      'Cuentas de ahorro',
      'TIPO ALIAS FAVORITO N° CUENTA SALDO DISPONIBLE',
      'Cuenta de Inversion',
      'S/Libreta BARAHONA MAUREE 1012048029 LPS 2,621.61',
      'INVERSION TRADICIONAL BARAHONA MAUREE 1780081039 LPS 5,746.06',
      'Dabuenavida',
      'Dabuenavida',
      'TIPO ALIAS FAVORITO VENCIMIENTO PLAZO CUOTA SALDO ACUMULADO',
      'PTM',
      'DABUENAVIDA BARAHONA 14/01/2027 LPS 0.00 LPS 46,469.90',
      'T/CAPITALIZACI MAUREE',
      'Préstamos',
      'Préstamos',
      'TIPO ALIAS FAVORITO N° PRÉSTAMO PRÓXIMO PAGO CUOTA SALDO',
      'AUTO 0 PAGO',
      'HNL BARAHONA 1533044617 17/12/2026 LPS 12,636.34 LPS 260,769.73',
      '2M/GRACIA MAUREEN',
    ].join('\n');

    const wrappedRes = parseMultiProductBankText(wrappedOcrText);
    assert.equal(wrappedRes.bankName, 'Davivienda');
    assert.equal(wrappedRes.accountsList.length, 4);
    assert.deepEqual(
      wrappedRes.accountsList.map((a) => a.accountNumber),
      ['1012048029', '1780081039', 'DABUENAVIDA', '1533044617']
    );
    assert.deepEqual(
      wrappedRes.accountsList.map((a) => a.productType),
      ['Ahorro', 'Ahorro', 'Certificado', 'Préstamo']
    );
    assert.deepEqual(
      wrappedRes.accountsList.map((a) => a.currentBalance),
      [2621.61, 5746.06, 46469.9, 260769.73]
    );

    // Caso B: OCR separado por columnas verticales (números y saldos en líneas separadas y sin encabezado DAVIVIENDA)
    const columnSplitOcrText = [
      'Mis productos',
      'Cuentas de ahorro',
      'Cuenta de Inversion',
      'S/Libreta',
      'BARAHONA MAUREE',
      '1012048029',
      'LPS 2,621.61',
      'INVERSION TRADICIONAL',
      'BARAHONA MAUREE',
      '1780081039',
      'Lps 5,746.06',
      'Dabuenavida',
      'PTM',
      'DABUENAVIDA',
      'T/CAPITALIZACI',
      '14/01/2027',
      'LPS 0.00',
      'LPS 46,469.90',
      'Préstamos',
      'AUTO 0 PAGO',
      'HNL',
      '2M/GRACIA',
      '1533044617',
      '17/12/2026',
      'LPS 12,636.34',
      'LPS 260,769.73',
    ].join('\n');

    const splitRes = parseMultiProductBankText(columnSplitOcrText);
    assert.equal(splitRes.bankName, 'Davivienda');
    assert.equal(splitRes.accountsList.length, 4);
    assert.deepEqual(
      splitRes.accountsList.map((a) => a.accountNumber),
      ['1012048029', '1780081039', 'DABUENAVIDA', '1533044617']
    );
    assert.deepEqual(
      splitRes.accountsList.map((a) => a.productType),
      ['Ahorro', 'Ahorro', 'Certificado', 'Préstamo']
    );

    // Verificar también en parseBatchAccountsFromTextFallback, analyzeSampleFileForTraining e ImportAccountModal.sanitizeExtractedData
    const batchFallback = parseBatchAccountsFromTextFallback(wrappedOcrText);
    assert.equal(batchFallback.bankName, 'Davivienda');
    assert.equal(batchFallback.accountsList.length, 4);
    assert.equal(batchFallback.accountsList[0].accountNumber, '1012048029');
    assert.equal(batchFallback.accountsList[1].accountNumber, '1780081039');
    assert.equal(batchFallback.accountsList[3].accountNumber, '1533044617');

    const analysis = await analyzeSampleFileForTraining(wrappedOcrText, {
      purpose: 'account_creation',
    });
    assert.equal(analysis.bankName, 'Davivienda');
    assert.equal(analysis.previewAccounts.length, 4);
    assert.deepEqual(analysis.accountTypeSummary, [
      { productType: 'Ahorro', count: 2 },
      { productType: 'Certificado', count: 1 },
      { productType: 'Préstamo', count: 1 },
    ]);

    const markup = renderEditableTrainerAccountsArrayMarkup(
      analysis.previewAccounts,
      '',
      analysis.bankName
    );
    assert.ok(markup.includes('🏦 Davivienda'));
    assert.ok(markup.includes('3 tipo(s): Ahorro (2) · Certificado (1) · Préstamo (1)'));
    assert.ok(markup.includes('1012048029'));
    assert.ok(markup.includes('1780081039'));
    assert.ok(markup.includes('1533044617'));

    const importModal = new ImportAccountModal({});
    const sanitized = importModal.sanitizeExtractedData(wrappedRes);
    assert.equal(sanitized.bankName, 'Davivienda');
    assert.equal(sanitized.accountsList.length, 4);
    assert.deepEqual(
      sanitized.accountsList.map((a) => a.productType),
      ['Ahorro', 'Ahorro', 'Certificado', 'Préstamo']
    );
    assert.deepEqual(
      sanitized.accountsList.map((a) => a.accountNumber),
      ['1012048029', '1780081039', 'DABUENAVIDA', '1533044617']
    );
  });

  it('4. identifica formatos con cuenta abajo y moneda+saldo juntos (Ficohsa Interbanca OCR real y bancos genéricos) y registra sus rasgos en FormatTrainer', async () => {
    const { parseMultiProductBankText } = await import('../src/js/services/ocrExtractor.js');
    const {
      detectAccountLayoutTraits,
      analyzeSampleFileForTraining,
      trainAndSaveCustomFormat,
    } = await import('../src/js/services/formatTrainer.js');
    const { renderEditableTrainerAccountsArrayMarkup } = await import(
      '../src/js/components/FormatTrainerModal.js'
    );

    // Caso A: OCR horizontal real de Ficohsa Interbanca (4 columnas de moneda+saldo juntos en la misma línea y número de cuenta ABAJO)
    const ficohsaHorizontalOcr = [
      'Ficohsa MAUREEN FLOR BARAHONA ALV...',
      'Buscar Todos mis productos Todas las monedas',
      'CUENTA DE AHORROS',
      'Planilla -NO USAR Saldo total Saldo en reserva Saldo pignorado Saldo disponible',
      'Honduras | MAUREEN FLOR BARAHONA... HNL 0.00 HNL 0.00 HNL 0.00 HNL 0.00',
      '200011910709',
      'CUENTA DE AHORROS',
      'Personaliza Saldo total Saldo en reserva Saldo pignorado Saldo disponible',
      'Honduras | MAUREEN FLOR BARAHONA... USD 44.50 USD 0.00 USD 0.00 USD 44.50',
      '200017565574',
      'CUENTA DE AHORROS',
      'Personaliza Saldo total Saldo en reserva Saldo pignorado Saldo disponible',
      'Panamá | MAUREEN FLOR BARAHONA A... USD 1,561.98 USD 0.00 USD 0.00 USD 1,561.98',
      '00123510733',
      'CUENTA DE AHORROS',
      'Personaliza Saldo total Saldo en reserva Saldo pignorado Saldo disponible',
      'Honduras | MAUREEN FLOR BARAHONA... HNL 4,207.18 HNL 0.00 HNL 0.00 HNL 4,207.18',
      '200021559589',
    ].join('\n');

    const ficParsed = parseMultiProductBankText(ficohsaHorizontalOcr);
    assert.equal(ficParsed.bankName, 'Banco Ficohsa');
    assert.equal(ficParsed.accountsList.length, 4);
    assert.deepEqual(
      ficParsed.accountsList.map((a) => a.accountNumber),
      ['200011910709', '200017565574', '00123510733', '200021559589']
    );
    assert.deepEqual(
      ficParsed.accountsList.map((a) => a.currency),
      ['HNL', 'USD', 'USD', 'HNL']
    );
    assert.deepEqual(
      ficParsed.accountsList.map((a) => a.currentBalance),
      [0, 44.5, 1561.98, 4207.18]
    );
    assert.deepEqual(
      ficParsed.accountsList.map((a) => a.productType),
      ['Ahorro', 'Ahorro', 'Ahorro', 'Ahorro']
    );
    assert.ok(ficParsed.accountsList[0].accountType.includes('Planilla -NO USAR'));
    assert.ok(ficParsed.accountsList[2].accountType.includes('Panamá'));

    // Caso B: OCR de Ficohsa cuando las etiquetas grises ("Saldo disponible", "Saldo en reserva") se omiten por OCR
    const ficohsaNoGrayLabelsOcr = [
      'Ficohsa',
      'CUENTA DE AHORROS',
      'Personaliza',
      'Honduras | MAUREEN FLOR BARAHONA...',
      'USD 44.50 USD 0.00 USD 0.00 USD 44.50',
      '200017565574',
      'CUENTA DE AHORROS',
      'Personaliza',
      'Honduras | MAUREEN FLOR BARAHONA...',
      'HNL 4,207.18 HNL 0.00 HNL 0.00 HNL 4,207.18',
      '200021559589',
    ].join('\n');
    const ficNoGray = parseMultiProductBankText(ficohsaNoGrayLabelsOcr);
    assert.equal(ficNoGray.bankName, 'Banco Ficohsa');
    assert.equal(ficNoGray.accountsList.length, 2);
    assert.deepEqual(
      ficNoGray.accountsList.map((a) => a.accountNumber),
      ['200017565574', '200021559589']
    );
    assert.deepEqual(
      ficNoGray.accountsList.map((a) => a.currentBalance),
      [44.5, 4207.18]
    );

    // Caso C: Banco nuevo genérico ("Banco Lafise") usando el MISMO estilo visual (TIPO arriba, Moneda+Saldo juntos, cuenta ABAJO)
    const genericCardBelowOcr = [
      'Banco Lafise',
      'CUENTA DE AHORROS',
      'Ahorro Personal',
      'USD 320.45 USD 0.00 USD 0.00 USD 320.45',
      'Honduras | CLIENTE DEMO',
      '110045678901',
      'CUENTA DE CHEQUES',
      'Operaciones',
      'HNL 18,500.00 HNL 500.00 HNL 0.00 HNL 18,000.00',
      'Honduras | CLIENTE DEMO',
      '110098765432',
    ].join('\n');

    const genericParsed = parseMultiProductBankText(genericCardBelowOcr);
    assert.equal(genericParsed.bankName, 'Banco Lafise');
    assert.equal(genericParsed.accountsList.length, 2);
    assert.deepEqual(
      genericParsed.accountsList.map((a) => a.accountNumber),
      ['110045678901', '110098765432']
    );
    assert.deepEqual(
      genericParsed.accountsList.map((a) => a.currency),
      ['USD', 'HNL']
    );
    assert.deepEqual(
      genericParsed.accountsList.map((a) => a.currentBalance),
      [320.45, 18000]
    );
    assert.deepEqual(
      genericParsed.accountsList.map((a) => a.productType),
      ['Ahorro', 'Cheques']
    );

    // Caso D: Aprendizaje automático de rasgos estructurales (layoutTraits) en FormatTrainer
    const traits = detectAccountLayoutTraits(ficohsaHorizontalOcr, ficParsed.accountsList);
    assert.equal(traits.accountNumberPosition, 'below');
    assert.equal(traits.currencyBalanceFormat, 'prefix_together');
    assert.equal(traits.productTypePosition, 'card_header');
    assert.equal(traits.multiBalanceColumns, true);

    const analysis = await analyzeSampleFileForTraining(ficohsaHorizontalOcr, {
      purpose: 'account_creation',
    });
    assert.equal(analysis.bankName, 'Banco Ficohsa');
    assert.equal(analysis.previewAccounts.length, 4);
    assert.equal(analysis.layoutTraits.accountNumberPosition, 'below');
    assert.equal(analysis.layoutTraits.currencyBalanceFormat, 'prefix_together');

    const markup = renderEditableTrainerAccountsArrayMarkup(
      analysis.previewAccounts,
      '',
      analysis.bankName,
      analysis.layoutTraits
    );
    assert.ok(markup.includes('Cuenta abajo'));
    assert.ok(markup.includes('Moneda + Saldo juntos'));

    const memStore = new Map();
    const mockStorage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => memStore.set(k, String(v)),
    };
    const savedCustom = await trainAndSaveCustomFormat(
      {
        purpose: 'account_creation',
        bankName: 'Banco Lafise',
        rawText: genericCardBelowOcr,
        previewAccounts: genericParsed.accountsList,
      },
      { storage: mockStorage }
    );
    assert.equal(savedCustom.trainedFormat.layoutTraits.accountNumberPosition, 'below');
    assert.equal(savedCustom.trainedFormat.layoutTraits.currencyBalanceFormat, 'prefix_together');
  });
});

// ============================================================================
// 43. Estados de Cuenta en Transacciones (Relación 1 Cuenta -> 1..N Transacciones)
//     Banco Ficensa PDF + BAC PDF/CSV/TXT + Ficohsa Débito PDF + Aprendizaje 1:N
// ============================================================================
describe('43. Estados de Cuenta en Transacciones (1 Cuenta -> 1..N Transacciones) y Banco Ficensa', () => {
  it('1. parsea el Estado de Cuenta real de Banco Ficensa / Banca Web (17 transacciones con No./Hora/Referencia/Débitos/Créditos/Balance) y detecta sus rasgos 1:N', async () => {
    const { parseBankStatementTextData } = await import('../src/js/services/bankParsers.js');
    const {
      classifySmartScanDocumentType,
      extractStatementTransactionsFromText,
      SMART_SCAN_DOCUMENT_TYPES,
    } = await import('../src/js/services/smartScanExtractor.js');
    const {
      analyzeSampleFileForTraining,
      detectStatementLayoutTraits,
      FORMAT_PURPOSES,
    } = await import('../src/js/services/formatTrainer.js');

    const ficensaPdfOcr = [
      'BANCO FICENSA / BANCA WEB FECHA:',
      'PERIODO DESDE: 01/12/2025 HASTA: 04:35:38 PM',
      '01/12/26',
      '01/12/2026',
      'CUENTA: 41000037641 / CTA. AHORRO SOL LPS',
      'MONEDA: Lempiras',
      'TIPO DE CUENTA: Ahorros',
      'HORA:',
      'No. Fecha Hora Referencia Descripción Débitos Créditos Balance',
      '1 31/12/2025 16:42:04 0 INTERESES 0.00 0.54 3,111.51',
      '2 08/01/2026 15:46:02 141084017 DEPOSITO CUENTA DE AHOR 0.00 1,500.00 4,611.51',
      '3 31/01/2026 22:42:44 0 INTERESES 0.00 0.78 4,612.29',
      '4 16/02/2026 10:33:34 31133040 DEPOSITO CUENTA DE AHOR 0.00 1,000.00 5,612.29',
      '5 28/02/2026 22:49:18 0 INTERESES 0.00 0.96 5,613.25',
      '6 31/03/2026 22:46:56 0 INTERESES 0.00 1.07 5,614.32',
      '7 01/04/2026 07:58:14 2438 Recepción Transacción ACH: 0.00 500.00 6,114.32',
      '8 30/04/2026 23:04:59 0 INTERESES 0.00 1.17 6,115.49',
      '9 20/05/2026 13:03:55 21010627 DEPOSITO CUENTA DE AHOR 0.00 1,000.00 7,115.49',
      '10 30/05/2026 22:47:29 0 INTERESES 0.00 1.25 7,116.74',
      '11 30/06/2026 22:49:15 0 INTERESES 0.00 0.64 7,117.38',
      '12 31/07/2026 22:57:35 0 INTERESES 0.00 0.28 7,117.66',
      '13 31/08/2026 22:52:58 0 INTERESES 0.00 0.28 7,117.94',
      '14 30/09/2026 23:24:48 0 INTERESES 0.00 0.28 7,118.22',
      '15 15/10/2026 11:39:28 51126635 DEPOSITO CUENTA DE AHOR 0.00 500.00 7,618.22',
      '16 31/10/2026 22:58:41 0 INTERESES 0.00 0.29 7,618.51',
      '17 30/11/2026 23:02:22 0 INTERESES 0.00 0.30 7,618.81',
      'TOTALES: 0.00 4,507.84',
    ].join('\n');

    const parsed = parseBankStatementTextData(ficensaPdfOcr);
    assert.equal(parsed.bankName, 'Banco Ficensa');
    assert.equal(parsed.accountNumber, '41000037641');
    assert.equal(parsed.accountName, 'CTA. AHORRO SOL LPS');
    assert.equal(parsed.accountNature, 'debit');
    assert.equal(parsed.currency, 'HNL');
    assert.equal(parsed.transactions.length, 17);
    assert.equal(parsed.accountInfo.totalDebits, 0);
    assert.equal(parsed.accountInfo.totalCredits, 4507.84);
    assert.equal(parsed.accountInfo.currentBalance, 7618.81);
    assert.equal(parsed.accountInfo.initialBalance, 3110.97);
    assert.equal(parsed.transactions[0].date, '2025-12-31');
    assert.equal(parsed.transactions[0].amount, 0.54);
    assert.equal(parsed.transactions[0].type, 'income');
    assert.equal(parsed.transactions[1].documentNumber, '141084017');
    assert.equal(parsed.transactions[1].amount, 1500);
    assert.equal(parsed.transactions[6].concept, 'Recepción Transacción ACH');
    assert.equal(parsed.transactions[6].amount, 500);
    assert.equal(parsed.transactions[16].date, '2026-11-30');
    assert.equal(parsed.transactions[16].balance, 7618.81);

    // Verificar clasificación y extracción en SmartScanExtractor
    const smartRows = extractStatementTransactionsFromText(ficensaPdfOcr);
    assert.equal(smartRows.length, 17);
    assert.equal(smartRows[0].categoriaSugerida, 'Inversiones');
    assert.equal(smartRows[6].categoriaSugerida, 'Transferencias Recibidas');
    assert.equal(
      classifySmartScanDocumentType(ficensaPdfOcr, smartRows),
      SMART_SCAN_DOCUMENT_TYPES.BANK_STATEMENT
    );

    // Verificar aprendizaje automático y detección de rasgos 1:N en FormatTrainer
    const traits = detectStatementLayoutTraits(ficensaPdfOcr, parsed.transactions, parsed.accountInfo);
    assert.equal(traits.cardinality, '1:N');
    assert.equal(traits.transactionCount, 17);
    assert.equal(traits.hasRowIndexColumn, true);
    assert.equal(traits.hasTimeColumn, true);
    assert.equal(traits.hasReferenceColumn, true);
    assert.equal(traits.amountLayout, 'debit_credit_balance');

    const analysis = await analyzeSampleFileForTraining(ficensaPdfOcr, {
      purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    });
    assert.equal(analysis.alreadyTrained, true);
    assert.equal(analysis.bankName, 'Banco Ficensa');
    assert.equal(analysis.previewTransactions.length, 17);
    assert.equal(analysis.statementTraits.cardinality, '1:N');
  });

  it('2. permite editar y guardar relaciones 1-a-muchos (1 Cuenta -> 1..N Transacciones) desde FormatTrainerModal para Ficensa, BAC y Ficohsa', async () => {
    const {
      FormatTrainerModal,
      renderEditableTrainerTransactionsArrayMarkup,
    } = await import('../src/js/components/FormatTrainerModal.js');

    const ficensaMini = [
      'BANCO FICENSA / BANCA WEB',
      'CUENTA: 41000037641 / CTA. AHORRO SOL LPS',
      'MONEDA: Lempiras',
      'TIPO DE CUENTA: Ahorros',
      'No. Fecha Hora Referencia Descripción Débitos Créditos Balance',
      '1 31/12/2025 16:42:04 0 INTERESES 0.00 0.54 3,111.51',
      '2 08/01/2026 15:46:02 141084017 DEPOSITO CUENTA DE AHOR 0.00 1,500.00 4,611.51',
      '3 01/04/2026 07:58:14 2438 Recepción Transacción ACH: 0.00 500.00 6,114.32',
    ].join('\n');

    const wsState = {
      activeWorkspaceId: 'ws_tx_1_to_many',
      accounts: [],
      transactions: [],
      categories: [],
    };
    let importedCallbackCount = 0;
    const trainer = new FormatTrainerModal({
      doc: null,
      getState: () => wsState,
      getWorkspaceId: () => 'ws_tx_1_to_many',
      onTransactionsImported: (res) => {
        importedCallbackCount = res?.savedTransactions?.length || 0;
      },
    });

    const analysis = await trainer.analyzeFileOrText(ficensaMini, {
      purpose: 'bank_statement',
    });
    assert.equal(trainer.trainedTransactionsArray.length, 3);

    // Agregar 1 fila manual (1..N) y editarla
    trainer.addTrainedTransactionRow({
      date: '2026-04-15',
      concept: 'RETIRO ATM FICENSA',
      type: 'expense',
      currency: 'HNL',
      amount: 200,
    });
    assert.equal(trainer.trainedTransactionsArray.length, 4);
    trainer.updateTrainedTransactionRow(3, 'amount', '250.00');
    assert.equal(trainer.trainedTransactionsArray[3].amount, 250);

    const html = renderEditableTrainerTransactionsArrayMarkup(
      trainer.trainedTransactionsArray,
      '',
      analysis.headerPreview,
      analysis.statementTraits
    );
    assert.ok(html.includes('1 Cuenta → 4 Transacción(es)'));
    assert.ok(html.includes('💾 Importar 4 Transacción(es) a mi Espacio'));
    assert.ok(html.includes('41000037641'));

    // Importar el lote 1-a-muchos: crea 1 cuenta y asocia las 4 transacciones a esa misma cuenta
    const importRes = await trainer.handleImportTransactionsBatch();
    assert.equal(importRes.saved, true);
    assert.equal(importedCallbackCount, 4);
    assert.equal(wsState.accounts.length, 1);
    assert.equal(wsState.accounts[0].accountNumber, '41000037641');
    assert.equal(wsState.transactions.length, 4);
    assert.ok(wsState.transactions.every((tx) => tx.accountId === wsState.accounts[0].id));
  });
});

// ============================================================================
// 44. Validación Estricta Anti-Duplicados: Cuenta Única y Transacciones Únicas
//     en Imagen, PDF, CSV, Excel (TSV/XLS) y TXT
// ============================================================================
describe('44. Anti-Duplicados Estricto: Cuenta Única y Transacciones Sin Duplicados (Imagen, PDF, CSV, Excel)', () => {
  it('1. impide cuentas duplicadas en vista previa, importación por lote (incluso con distinto formato de número) y al reimportar estados de cuenta', async () => {
    const {
      isSameUniqueAccount,
      saveBatchAccountsToFirestore,
    } = await import('../src/js/services/accountExtractor.js');
    const { ImportAccountModal } = await import('../src/js/components/ImportAccountModal.js');

    // A) isSameUniqueAccount detecta equivalencia exacta, con guiones/espacios, prefijos y tarjetas enmascaradas
    assert.equal(
      isSameUniqueAccount(
        { bankName: 'Banco Ficohsa', accountNumber: '001- 235 - 000000010733' },
        { bankName: 'Banco Ficohsa', accountNumber: '00123510733' }
      ),
      true
    );
    assert.equal(
      isSameUniqueAccount(
        { bankName: 'BAC Credomatic', accountNumber: '3777-43**-****-3244' },
        { bankName: 'BAC Credomatic', accountNumber: '3244' }
      ),
      true
    );

    // B) sanitizeExtractedData elimina duplicados dentro del mismo arreglo extraído
    const modal = new ImportAccountModal({
      getState: () => ({
        accounts: [
          {
            id: 'acc_existing_1',
            name: 'BAC Credomatic - Cuenta',
            accountNumber: '726935871',
            currency: 'HNL',
          },
        ],
        transactions: [],
      }),
    });
    const sanitized = modal.sanitizeExtractedData({
      bankName: 'BAC Credomatic',
      accountsList: [
        { bankName: 'BAC Credomatic', accountType: 'HN - CUENTA BANCARIA', accountNumber: '726935871', currency: 'HNL', currentBalance: 401.28 },
        { bankName: 'BAC Credomatic', accountType: 'HN - CUENTA BANCARIA', accountNumber: '726935871', currency: 'USD', currentBalance: 401.28 },
        { bankName: 'BAC Credomatic', accountType: 'HN - CUENTA BANCARIA', accountNumber: '751666931', currency: 'USD', currentBalance: 3705.95 },
      ],
    });
    assert.equal(sanitized.accountsList.length, 2);
    modal.currentExtracted = sanitized;
    modal.reconcileAccountAndTransactionDuplicates();
    assert.equal(modal.currentExtracted.accounts[0].isDuplicateAccount, true);
    assert.equal(modal.currentExtracted.accounts[0].selected, false);
    assert.equal(modal.currentExtracted.accounts[1].isDuplicateAccount, false);
    assert.equal(modal.currentExtracted.accounts[1].selected, true);

    // C) saveBatchAccountsToFirestore omite duplicados contra el workspace y dentro del mismo lote
    const wsState = {
      activeWorkspaceId: 'ws_unique_accounts',
      accounts: [],
    };
    const firstBatch = await saveBatchAccountsToFirestore(
      {
        bankName: 'Banco Ficohsa',
        accountsArray: [
          { bankName: 'Banco Ficohsa', accountType: 'Cuenta Ahorros', accountNumber: '001- 235 - 000000010733', currency: 'USD', currentBalance: 1561.98 },
          { bankName: 'Banco Ficohsa', accountType: 'Cuenta Ahorros', accountNumber: '00123510733', currency: 'USD', currentBalance: 1561.98 },
          { bankName: 'Banco Ficohsa', accountType: 'Cuenta Ahorros', accountNumber: '200021559589', currency: 'HNL', currentBalance: 4207.18 },
        ],
      },
      wsState,
      { workspaceId: 'ws_unique_accounts' }
    );
    assert.equal(firstBatch.createdCount, 2);
    assert.equal(firstBatch.skippedCount, 1);
    assert.equal(wsState.accounts.length, 2);

    // Re-subir el mismo lote: 0 creadas, 2 omitidas
    const secondBatch = await saveBatchAccountsToFirestore(
      {
        bankName: 'Banco Ficohsa',
        accountsArray: [
          { bankName: 'Banco Ficohsa', accountType: 'Cuenta Ahorros', accountNumber: '00123510733', currency: 'USD', currentBalance: 1561.98 },
          { bankName: 'Banco Ficohsa', accountType: 'Cuenta Ahorros', accountNumber: '200021559589', currency: 'HNL', currentBalance: 4207.18 },
        ],
      },
      wsState,
      { workspaceId: 'ws_unique_accounts' }
    );
    assert.equal(secondBatch.createdCount, 0);
    assert.equal(secondBatch.skippedCount, 2);
    assert.equal(wsState.accounts.length, 2);
  });

  it('2. impide transacciones duplicadas al re-subir el mismo PDF/CSV/Excel o cruzar voucher de Imagen con estado de cuenta, preservando cargos legítimos dobles del mismo día', async () => {
    const {
      confirmAndPersistStatementBatch,
    } = await import('../src/js/components/SmartScanModal.js');
    const {
      parseBankStatementTextData,
    } = await import('../src/js/services/bankParsers.js');
    const {
      deduplicateStatementBatchTransactions,
    } = await import('../src/js/services/smartScanExtractor.js');

    const wsState = {
      activeWorkspaceId: 'ws_unique_txs',
      accounts: [],
      transactions: [],
      categories: [],
    };

    const excelTsvStatement = [
      'BANCO FICENSA / BANCA WEB',
      'CUENTA: 41000037641 / CTA. AHORRO SOL LPS',
      'MONEDA: Lempiras',
      'Fecha\tReferencia\tConcepto\tDébitos\tCréditos\tBalance',
      '08/01/2026\t141084017\tDEPOSITO CUENTA DE AHOR\t0.00\t1,500.00\t4,611.51',
      '16/02/2026\t31133040\tDEPOSITO CUENTA DE AHOR\t0.00\t1,000.00\t5,612.29',
    ].join('\n');

    const parsedExcel = parseBankStatementTextData(excelTsvStatement);
    assert.equal(parsedExcel.transactions.length, 2);

    // 1ra importación: crea 1 cuenta y guarda 2 transacciones
    const firstImport = await confirmAndPersistStatementBatch({
      extractedData: {
        bankName: parsedExcel.bankName,
        accountNumber: parsedExcel.accountNumber,
        cuentaIdentificada: parsedExcel.accountNumber,
        moneda: parsedExcel.currency,
        accountInfo: parsedExcel.accountInfo,
      },
      statementRows: parsedExcel.transactions,
      state: wsState,
      createMissingAccount: true,
      workspaceId: 'ws_unique_txs',
    });
    assert.equal(firstImport.savedCount, 2);
    assert.equal(firstImport.skippedDuplicatesCount, 0);
    assert.equal(wsState.accounts.length, 1);
    assert.equal(wsState.transactions.length, 2);

    // 2da importación del MISMO archivo (re-subido): reutiliza la cuenta única (0 cuentas nuevas) y omite las 2 transacciones duplicadas
    const secondImport = await confirmAndPersistStatementBatch({
      extractedData: {
        bankName: parsedExcel.bankName,
        accountNumber: parsedExcel.accountNumber,
        cuentaIdentificada: parsedExcel.accountNumber,
        moneda: parsedExcel.currency,
        accountInfo: parsedExcel.accountInfo,
      },
      statementRows: parsedExcel.transactions,
      state: wsState,
      createMissingAccount: true,
      workspaceId: 'ws_unique_txs',
    });
    assert.equal(secondImport.createdAccount, null);
    assert.equal(secondImport.savedCount, 0);
    assert.equal(secondImport.skippedDuplicatesCount, 2);
    assert.equal(wsState.accounts.length, 1);
    assert.equal(wsState.transactions.length, 2);

    // 3ra importación mixta (1 duplicada desde CSV/PDF + 1 nueva): solo guarda la nueva
    const mixedImport = await confirmAndPersistStatementBatch({
      extractedData: {
        bankName: 'Banco Ficensa',
        accountNumber: '41000037641',
        cuentaIdentificada: '41000037641',
        moneda: 'HNL',
      },
      statementRows: [
        { date: '2026-01-08', concept: 'DEPOSITO CUENTA DE AHOR', amount: 1500, type: 'income', currency: 'HNL' },
        { date: '2026-04-01', concept: 'Recepción Transacción ACH', amount: 500, type: 'income', currency: 'HNL', documentNumber: '2438' },
      ],
      state: wsState,
      createMissingAccount: true,
      workspaceId: 'ws_unique_txs',
    });
    assert.equal(mixedImport.savedCount, 1);
    assert.equal(mixedImport.skippedDuplicatesCount, 1);
    assert.equal(wsState.transactions.length, 3);

    // 4. Cargos legítimos dobles el mismo día en un estado de cuenta nuevo -> ambos pasan la 1ra vez, ambos se omiten la 2da vez
    const doubleSameDay = [
      { date: '2026-11-04', concept: 'PRICE SMART TEGA', amount: 100, type: 'expense', currency: 'HNL' },
      { date: '2026-11-04', concept: 'PRICE SMART TEGA', amount: 100, type: 'expense', currency: 'HNL' },
    ];
    const firstDouble = deduplicateStatementBatchTransactions(doubleSameDay, [], 'acc_1');
    assert.equal(firstDouble.uniqueRows.length, 2);
    assert.equal(firstDouble.skippedDuplicatesCount, 0);

    const existingAfterFirst = doubleSameDay.map((r) => ({ ...r, accountId: 'acc_1', note: r.concept }));
    const secondDouble = deduplicateStatementBatchTransactions(doubleSameDay, existingAfterFirst, 'acc_1');
    assert.equal(secondDouble.uniqueRows.length, 0);
    assert.equal(secondDouble.skippedDuplicatesCount, 2);
  });
});

// ============================================================================
// Suite 45: Formato estricto de montos (2 decimales con punto '.' y '.00' para enteros)
// ============================================================================
describe('Suite 45: Strict 2-Decimal Dot Amount Formatting across UI Inputs', () => {
  it('Money.formatDecimal & cleanAmount normalize integers, 1-decimal, comma-decimal, and >2 decimals to X.XX', async () => {
    const { cleanAmount } = await import('../public/js/schemas/accountScan.js');

    // Enteros -> siempre agregan .00
    assert.equal(Money.formatDecimal(756), '756.00');
    assert.equal(Money.formatDecimal(265), '265.00');
    assert.equal(Money.formatDecimal(0), '0.00');
    assert.equal(Money.formatDecimal('150'), '150.00');

    // Un solo decimal o coma decimal europea/española -> exactamente 2 dígitos con punto (.)
    assert.equal(Money.formatDecimal(1255.7), '1255.70');
    assert.equal(Money.formatDecimal('1255,7'), '1255.70');
    assert.equal(Money.formatDecimal('345,37'), '345.37');
    assert.equal(Money.formatDecimal('1,255.70'), '1255.70');
    assert.equal(Money.formatDecimal('1.255,70'), '1255.70');
    assert.equal(Money.formatDecimal(46469.9), '46469.90');

    // Más de 2 decimales -> redondeo a exactamente 2 dígitos
    assert.equal(Money.formatDecimal(12.345), '12.35');
    assert.equal(Money.formatDecimal(12.344), '12.34');

    // cleanAmount también interpreta correctamente 1 o 2 decimales separados por coma
    assert.equal(cleanAmount('1255,7'), 1255.7);
    assert.equal(cleanAmount('345,37'), 345.37);
    assert.equal(cleanAmount('756.00'), 756);
    assert.equal(cleanAmount('1,255.70'), 1255.7);
  });

  it('SmartScanModal, FormatTrainerModal, BatchAccountsModal y BudgetsView renderizan montos con 2 decimales y punto (.) sin type="number"', async () => {
    const { renderStatementTransactionsRowsMarkup } = await import('../src/js/components/SmartScanModal.js');
    const {
      renderEditableTrainerAccountsArrayMarkup,
      renderEditableTrainerTransactionsArrayMarkup,
    } = await import('../src/js/components/FormatTrainerModal.js');
    const { renderBatchAccountsRowsMarkup } = await import('../src/js/components/BatchAccountsModal.js');
    const { renderBudgetLimitCardMarkup } = await import('../src/js/components/BudgetsView.js');

    // 1. SmartScanModal tabla de movimientos (valores exactos del reporte del usuario)
    const stmtHtml = renderStatementTransactionsRowsMarkup(
      [
        { fecha: '2026-10-16', descripcion: 'EXTRA POS 12M MATRICULA', monto: 1255.7, tipoTransaccion: 'expense', categoriaSugerida: 'Educación', selected: true },
        { fecha: '2026-10-20', descripcion: 'CINEPOLIS ALTARA', monto: 756, tipoTransaccion: 'expense', categoriaSugerida: 'Ocio y Streaming', selected: true },
        { fecha: '2026-10-22', descripcion: 'POLLOLANDIA N5 TEGUCIGALPA', monto: 345.37, tipoTransaccion: 'expense', categoriaSugerida: 'Restaurantes', selected: true },
        { fecha: '2026-10-24', descripcion: 'RESTAURANTE RINCON', monto: 265, tipoTransaccion: 'expense', categoriaSugerida: 'Restaurantes', selected: true },
      ],
      []
    );
    assert.ok(stmtHtml.includes('value="1255.70"'), '1255.7 debe mostrarse como 1255.70');
    assert.ok(stmtHtml.includes('value="756.00"'), '756 entero debe mostrarse como 756.00');
    assert.ok(stmtHtml.includes('value="345.37"'), '345.37 debe mostrarse con punto decimal');
    assert.ok(stmtHtml.includes('value="265.00"'), '265 entero debe mostrarse como 265.00');
    assert.ok(stmtHtml.includes('type="text"'), 'Debe usar type="text" para evitar formato regional con coma');
    assert.ok(stmtHtml.includes('inputmode="decimal"'), 'Debe incluir inputmode="decimal"');
    assert.ok(!stmtHtml.includes('type="number"'), 'No debe usar type="number"');
    assert.ok(!stmtHtml.includes('1255,7'), 'No debe mostrar coma decimal');

    // 2. FormatTrainerModal cuentas y transacciones
    const trainerAccHtml = renderEditableTrainerAccountsArrayMarkup([
      { bankName: 'Banco Ficohsa', accountNumber: '200011910709', productType: 'savings', currency: 'HNL', currentBalance: 756 },
      { bankName: 'Banco Ficohsa', accountNumber: '200017565574', productType: 'savings', currency: 'USD', currentBalance: 44.5 },
    ]);
    assert.ok(trainerAccHtml.includes('value="756.00"'));
    assert.ok(trainerAccHtml.includes('value="44.50"'));
    assert.ok(!trainerAccHtml.includes('type="number"'));

    const trainerTxHtml = renderEditableTrainerTransactionsArrayMarkup([
      { date: '2026-10-20', concept: 'CINEPOLIS ALTARA', type: 'expense', currency: 'HNL', amount: 756 },
      { date: '2026-10-16', concept: 'EXTRA POS', type: 'expense', currency: 'HNL', amount: 1255.7 },
    ]);
    assert.ok(trainerTxHtml.includes('value="756.00"'));
    assert.ok(trainerTxHtml.includes('value="1255.70"'));
    assert.ok(!trainerTxHtml.includes('type="number"'));

    // 3. BatchAccountsModal
    const batchHtml = renderBatchAccountsRowsMarkup([
      { bankName: 'Banco Davivienda', accountType: 'Ahorro', accountNumber: '1012048029', currency: 'HNL', currentBalance: 2621.6, selected: true },
      { bankName: 'Banco Davivienda', accountType: 'Préstamo', accountNumber: '1533044617', currency: 'HNL', currentBalance: 500, selected: true },
    ]);
    assert.ok(batchHtml.includes('value="2621.60"'));
    assert.ok(batchHtml.includes('value="500.00"'));
    assert.ok(!batchHtml.includes('type="number"'));

    // 4. BudgetsView
    const budgetHtml = renderBudgetLimitCardMarkup({
      id: 'groceries',
      name: 'Supermercado',
      color: '#10b981',
      amount: 3200,
      budgetLimit: 5000,
      budgetPct: 64,
      budgetStatus: 'healthy',
    }, 'HNL');
    assert.ok(budgetHtml.includes('value="5000.00"'));
    assert.ok(!budgetHtml.includes('type="number"'));
  });
});





