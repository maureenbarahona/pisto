/**
 * @fileoverview Modal de Entrenamiento de Formatos de Archivos (`src/js/components/FormatTrainerModal.js`).
 *
 * Permite a los usuarios:
 * 1. Subir archivos de muestra (PDF, CSV, TXT, PNG, JPG, WEBP) o pegar texto para entrenar
 *    formatos tanto de **Creación de Cuentas** como de **Estados de Cuenta**.
 * 2. Visualizar en tiempo real los campos detectados (cuentas o movimientos Débito/Crédito),
 *    ajustar banco, naturaleza, palabras clave huella y mapeo de campos, y guardar el formato
 *    en `pisto_trained_formats_v1`, `document_templates` y `bank_templates`.
 * 3. Explorar los 11 formatos bancarios pre-entrenados (Ficohsa, Davivienda, Promerica,
 *    Banco de Occidente, Atlántida, Banpaís, BAC CSV/TXT/PDF) y exportar/eliminar formatos propios.
 */

import {
  FORMAT_PURPOSES,
  listAllTrainedFormats,
  analyzeSampleFileForTraining,
  trainAndSaveCustomFormat,
  deleteCustomTrainedFormat,
  exportTrainedFormatsJson,
} from '../services/formatTrainer.js';
import {
  BANK_PRODUCT_TYPES,
  BANK_PRODUCT_TYPE_OPTIONS,
  sanitizeNumericAmount,
} from '../services/ocrExtractor.js';
import {
  saveBatchAccountsToFirestore,
} from '../services/accountExtractor.js';
import {
  confirmAndPersistStatementBatch,
} from './SmartScanModal.js';
import { Money } from '../../../public/js/domain/models.js';

export const FORMAT_TRAINER_MODAL_ID = 'format-trainer-dialog';

function escapeHtml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Renderiza el listado de tarjetas de formatos entrenados (pre-entrenados + personalizados).
 *
 * @param {Array<object>} [formats=[]]
 * @returns {string}
 */
export function renderTrainedFormatsListMarkup(formats = []) {
  if (!Array.isArray(formats) || formats.length === 0) {
    return `
      <div class="format-trainer-empty">
        No hay formatos entrenados para este filtro todavía. Sube un archivo de muestra en la pestaña "Subir y Entrenar".
      </div>
    `.trim();
  }

  return formats
    .map((fmt) => {
      const purposeLabel =
        fmt.purpose === FORMAT_PURPOSES.ACCOUNT_CREATION
          ? '🏦 Crear Cuentas'
          : '📄 Estado de Cuenta';
      const natureLabel =
        fmt.accountNature === 'credit'
          ? 'Crédito'
          : fmt.accountNature === 'mixed'
            ? 'Mixto (Débito/Crédito)'
            : 'Débito';
      const extBadges = (Array.isArray(fmt.fileFormats) ? fmt.fileFormats : [])
        .map((ext) => `<span class="format-ext-pill">${escapeHtml(ext.toUpperCase())}</span>`)
        .join('');
      const fieldEntries = Object.entries(fmt.fieldMappings || {})
        .slice(0, 6)
        .map(
          ([k, v]) =>
            `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(String(v || ''))}</li>`
        )
        .join('');
      const accuracyPct = `${(Number(fmt.accuracyScore || 0.99) * 100).toFixed(1)}%`;

      return `
        <article class="trained-format-card" data-format-id="${escapeHtml(fmt.id)}" data-purpose="${escapeHtml(fmt.purpose)}">
          <div class="trained-format-header">
            <div>
              <strong class="trained-format-title">${escapeHtml(fmt.formatLabel || fmt.bankName)}</strong>
              <div class="trained-format-meta">
                <span class="format-badge format-badge-purpose">${purposeLabel}</span>
                <span class="format-badge format-badge-bank">${escapeHtml(fmt.bankName)} (${escapeHtml(fmt.country || 'HN')})</span>
                <span class="format-badge format-badge-nature">${natureLabel}</span>
                <span class="format-badge format-badge-status">${fmt.isPretrained ? '✨ Pre-entrenado' : '🎓 Personalizado'} · ${accuracyPct}</span>
                ${extBadges}
              </div>
            </div>
            ${
              fmt.isPretrained
                ? ''
                : `<button type="button" class="btn-secondary btn-sm" data-action="delete-trained-format" data-format-id="${escapeHtml(fmt.id)}" aria-label="Eliminar formato personalizado">🗑️</button>`
            }
          </div>
          ${
            fieldEntries
              ? `<ul class="trained-format-fields">${fieldEntries}</ul>`
              : ''
          }
        </article>
      `.trim();
    })
    .join('\n');
}

/**
 * Renderiza el arreglo/listado editable de múltiples cuentas para Crear Cuentas,
 * permitiendo elegir para cada fila: Débito, Ahorro, Ahorro Programado, Inversión,
 * Cheques, Tarjeta de Crédito, Préstamo o Efectivo/Billetera.
 *
 * @param {Array<object>} [accounts=[]]
 * @param {string} [alreadyBadge='']
 * @returns {string}
 */
export function renderEditableTrainerAccountsArrayMarkup(
  accounts = [],
  alreadyBadge = '',
  detectedBankName = '',
  layoutTraits = null
) {
  const list = Array.isArray(accounts) ? accounts : [];
  const typeCountsMap = new Map();
  for (const acc of list) {
    const prod =
      acc.productType ||
      (acc.isLoan
        ? BANK_PRODUCT_TYPES.LOAN
        : acc.isCreditCard
          ? BANK_PRODUCT_TYPES.CREDIT_CARD
          : BANK_PRODUCT_TYPES.DEBIT);
    typeCountsMap.set(prod, (typeCountsMap.get(prod) || 0) + 1);
  }
  const traitLabels = Array.isArray(layoutTraits?.summaryLabels) ? layoutTraits.summaryLabels : [];
  const typeSummaryBadges =
    typeCountsMap.size > 0 || traitLabels.length > 0
      ? `<div style="display:flex;gap:0.35rem;flex-wrap:wrap;margin-bottom:0.45rem;align-items:center;">
          ${
            detectedBankName
              ? `<span class="format-badge format-badge-bank">🏦 ${escapeHtml(detectedBankName)}</span>`
              : ''
          }
          ${
            typeCountsMap.size > 0
              ? `<span class="format-badge format-badge-purpose">📊 ${typeCountsMap.size} tipo(s): ${Array.from(
                  typeCountsMap.entries()
                )
                  .map(([t, c]) => `${escapeHtml(t)} (${c})`)
                  .join(' · ')}</span>`
              : ''
          }
          ${
            traitLabels.length > 0
              ? `<span class="format-badge format-badge-status">🧩 Patrón: ${escapeHtml(traitLabels.join(' · '))}</span>`
              : ''
          }
        </div>`
      : '';
  const rowsHtml =
    list.length > 0
      ? list
          .map((acc, idx) => {
            const currentProdType =
              acc.productType ||
              (acc.isLoan
                ? BANK_PRODUCT_TYPES.LOAN
                : acc.isCreditCard
                  ? BANK_PRODUCT_TYPES.CREDIT_CARD
                  : BANK_PRODUCT_TYPES.DEBIT);
            const typeOptionsHtml = BANK_PRODUCT_TYPE_OPTIONS.map(
              (opt) =>
                `<option value="${escapeHtml(opt.value)}" ${currentProdType === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
            ).join('');
            return `
              <tr data-trainer-acc-row="${idx}">
                <td>
                  <input
                    type="text"
                    class="text-input"
                    data-trainer-acc-field="accountType"
                    data-trainer-acc-index="${idx}"
                    value="${escapeHtml(acc.accountType || '')}"
                    placeholder="Ej: Cuenta de Inversión / Dabuenavida / Préstamo Auto"
                    aria-label="Nombre de cuenta fila ${idx + 1}"
                  />
                </td>
                <td>
                  <input
                    type="text"
                    class="text-input"
                    data-trainer-acc-field="accountNumber"
                    data-trainer-acc-index="${idx}"
                    value="${escapeHtml(acc.accountNumber || '')}"
                    placeholder="N.º cuenta o préstamo"
                    aria-label="Número de cuenta fila ${idx + 1}"
                  />
                </td>
                <td>
                  <select
                    class="select-input"
                    data-trainer-acc-field="productType"
                    data-trainer-acc-index="${idx}"
                    aria-label="Tipo de producto fila ${idx + 1}"
                  >
                    ${typeOptionsHtml}
                  </select>
                </td>
                <td>
                  <select
                    class="select-input"
                    data-trainer-acc-field="currency"
                    data-trainer-acc-index="${idx}"
                    aria-label="Moneda fila ${idx + 1}"
                  >
                    <option value="HNL" ${acc.currency !== 'USD' ? 'selected' : ''}>HNL</option>
                    <option value="USD" ${acc.currency === 'USD' ? 'selected' : ''}>USD</option>
                  </select>
                </td>
                <td>
                  <input
                    type="text"
                    inputmode="decimal"
                    placeholder="0.00"
                    class="text-input"
                    data-trainer-acc-field="currentBalance"
                    data-trainer-acc-index="${idx}"
                    value="${Money.formatDecimal(acc.currentBalance || 0)}"
                    style="text-align: right; font-variant-numeric: tabular-nums;"
                    aria-label="Saldo fila ${idx + 1}"
                  />
                </td>
                <td style="text-align: center;">
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-action="remove-trainer-account-row"
                    data-trainer-acc-remove="${idx}"
                    aria-label="Quitar cuenta fila ${idx + 1}"
                  >🗑️</button>
                </td>
              </tr>
            `.trim();
          })
          .join('\n')
      : `<tr><td colspan="6" style="text-align:center;color:var(--text-secondary);padding:0.85rem;">Aún no hay cuentas en el listado. Sube una imagen/PDF o pulsa <strong>"+ Agregar Cuenta"</strong> para construir tu arreglo de cuentas.</td></tr>`;

  return `
    <div class="trainer-preview-header">
      <strong>🏦 Listado / Arreglo de Cuentas (${list.length})</strong>
      <div style="display:flex;gap:0.45rem;align-items:center;flex-wrap:wrap;">
        ${alreadyBadge}
        <button
          type="button"
          id="btn-trainer-add-account-row"
          class="btn-secondary btn-sm"
          data-action="add-trainer-account-row"
        >+ Agregar Cuenta</button>
      </div>
    </div>
    ${typeSummaryBadges}
    <div class="statement-table-wrapper" style="max-height: 240px; overflow-y: auto;">
      <table class="statement-table" aria-label="Listado editable de múltiples cuentas">
        <thead>
          <tr>
            <th>Nombre / Producto</th>
            <th>N.º Cuenta / Préstamo</th>
            <th>Tipo (Ahorro / Certificado / Débito / Crédito / Préstamo)</th>
            <th>Moneda</th>
            <th>Saldo</th>
            <th style="text-align:center;">Quitar</th>
          </tr>
        </thead>
        <tbody id="format-trainer-accounts-tbody">${rowsHtml}</tbody>
      </table>
    </div>
    ${
      list.length > 0
        ? `<div style="display:flex;justify-content:flex-end;margin-top:0.55rem;">
            <button
              type="button"
              id="btn-trainer-create-accounts-batch"
              class="btn-primary btn-sm"
              data-action="create-trainer-accounts-batch"
            >💾 Crear ${list.length} Cuenta(s) en mi Espacio</button>
          </div>`
        : ''
    }
  `.trim();
}

/**
 * Renderiza el arreglo/listado editable de transacciones (relación 1 Cuenta -> 1..N Transacciones)
 * para Estados de Cuenta, permitiendo revisar/editar fecha, concepto, naturaleza (Débito/Crédito),
 * moneda y monto, agregar/quitar filas e importarlas en lote al espacio financiero.
 *
 * @param {Array<object>} [transactions=[]]
 * @param {string} [alreadyBadge='']
 * @param {object|null} [headerPreview=null]
 * @param {object|null} [statementTraits=null]
 * @returns {string}
 */
export function renderEditableTrainerTransactionsArrayMarkup(
  transactions = [],
  alreadyBadge = '',
  headerPreview = null,
  statementTraits = null
) {
  const list = Array.isArray(transactions) ? transactions : [];
  const debitCount = list.filter((t) => (t.type || t.tipo) !== 'income').length;
  const creditCount = list.filter((t) => (t.type || t.tipo) === 'income').length;
  const bankLabel = String(headerPreview?.bankName || '').trim();
  const accNum = String(headerPreview?.accountNumber || '').trim();
  const natureLabel =
    headerPreview?.accountNature === 'credit' ? '💳 Crédito' : '🏦 Débito / Ahorro';
  const traitLabels = Array.isArray(statementTraits?.summaryLabels)
    ? statementTraits.summaryLabels
    : [];

  const headerBadgesHtml =
    bankLabel || accNum || traitLabels.length > 0 || list.length > 0
      ? `<div style="display:flex;gap:0.35rem;flex-wrap:wrap;margin-bottom:0.45rem;align-items:center;">
          ${bankLabel ? `<span class="format-badge format-badge-bank">🏦 ${escapeHtml(bankLabel)}</span>` : ''}
          ${accNum ? `<span class="format-badge format-badge-purpose">Cuenta: ${escapeHtml(accNum)} (${natureLabel})</span>` : ''}
          <span class="format-badge format-badge-nature">💸 ${debitCount} Débito(s) · 💰 ${creditCount} Crédito(s)</span>
          ${
            traitLabels.length > 0
              ? `<span class="format-badge format-badge-status">🧩 Patrón: ${escapeHtml(traitLabels.join(' · '))}</span>`
              : ''
          }
        </div>`
      : '';

  const rowsHtml =
    list.length > 0
      ? list
          .map((tx, idx) => {
            const txDate = String(tx.date || tx.fecha || '').slice(0, 10);
            const txConcept = String(tx.concept || tx.comercio || '').trim();
            const txType = (tx.type || tx.tipo) === 'income' ? 'income' : 'expense';
            const txCur = (tx.currency || tx.moneda) === 'USD' ? 'USD' : 'HNL';
            const txAmt = Number(tx.amount ?? tx.monto ?? 0);
            return `
              <tr data-trainer-tx-row="${idx}">
                <td>
                  <input
                    type="date"
                    class="text-input"
                    data-trainer-tx-field="date"
                    data-trainer-tx-index="${idx}"
                    value="${escapeHtml(txDate)}"
                    aria-label="Fecha transacción ${idx + 1}"
                  />
                </td>
                <td>
                  <input
                    type="text"
                    class="text-input"
                    data-trainer-tx-field="concept"
                    data-trainer-tx-index="${idx}"
                    value="${escapeHtml(txConcept)}"
                    placeholder="Comercio o concepto"
                    aria-label="Concepto transacción ${idx + 1}"
                  />
                </td>
                <td>
                  <select
                    class="select-input"
                    data-trainer-tx-field="type"
                    data-trainer-tx-index="${idx}"
                    aria-label="Naturaleza transacción ${idx + 1}"
                  >
                    <option value="expense" ${txType !== 'income' ? 'selected' : ''}>💸 Débito (Gasto)</option>
                    <option value="income" ${txType === 'income' ? 'selected' : ''}>💰 Crédito (Ingreso)</option>
                  </select>
                </td>
                <td>
                  <select
                    class="select-input"
                    data-trainer-tx-field="currency"
                    data-trainer-tx-index="${idx}"
                    aria-label="Moneda transacción ${idx + 1}"
                  >
                    <option value="HNL" ${txCur !== 'USD' ? 'selected' : ''}>HNL</option>
                    <option value="USD" ${txCur === 'USD' ? 'selected' : ''}>USD</option>
                  </select>
                </td>
                <td>
                  <input
                    type="text"
                    inputmode="decimal"
                    placeholder="0.00"
                    class="text-input"
                    data-trainer-tx-field="amount"
                    data-trainer-tx-index="${idx}"
                    value="${Money.formatDecimal(txAmt)}"
                    style="text-align: right; font-variant-numeric: tabular-nums;"
                    aria-label="Monto transacción ${idx + 1}"
                  />
                </td>
                <td style="text-align: center;">
                  <button
                    type="button"
                    class="btn-secondary btn-sm"
                    data-action="remove-trainer-tx-row"
                    data-trainer-tx-remove="${idx}"
                    aria-label="Quitar transacción ${idx + 1}"
                  >🗑️</button>
                </td>
              </tr>
            `.trim();
          })
          .join('\n')
      : `<tr><td colspan="6" style="text-align:center;color:var(--text-secondary);padding:0.85rem;">No se detectaron filas de movimientos automáticamente. Sube un estado de cuenta (PDF, CSV, TXT) o pulsa <strong>"+ Agregar Transacción"</strong>.</td></tr>`;

  return `
    <div class="trainer-preview-header">
      <strong>📄 Movimientos del Estado de Cuenta — 1 Cuenta → ${list.length} Transacción(es)</strong>
      <div style="display:flex;gap:0.45rem;align-items:center;flex-wrap:wrap;">
        ${alreadyBadge}
        <button
          type="button"
          id="btn-trainer-add-tx-row"
          class="btn-secondary btn-sm"
          data-action="add-trainer-tx-row"
        >+ Agregar Transacción</button>
      </div>
    </div>
    ${headerBadgesHtml}
    <div class="statement-table-wrapper" style="max-height: 240px; overflow-y: auto;">
      <table class="statement-table" aria-label="Listado editable de transacciones 1 a muchos">
        <thead>
          <tr>
            <th>Fecha</th>
            <th>Concepto / Comercio</th>
            <th>Naturaleza</th>
            <th>Moneda</th>
            <th>Monto</th>
            <th style="text-align:center;">Quitar</th>
          </tr>
        </thead>
        <tbody id="format-trainer-tx-tbody">${rowsHtml}</tbody>
      </table>
    </div>
    ${
      list.length > 0
        ? `<div style="display:flex;justify-content:flex-end;margin-top:0.55rem;">
            <button
              type="button"
              id="btn-trainer-import-txs-batch"
              class="btn-primary btn-sm"
              data-action="import-trainer-txs-batch"
            >💾 Importar ${list.length} Transacción(es) a mi Espacio</button>
          </div>`
        : ''
    }
  `.trim();
}

/**
 * Renderiza la vista previa de campos extraídos tras analizar una muestra.
 *
 * @param {object} analysis
 * @param {Array<object>|null} [editableAccounts=null]
 * @param {Array<object>|null} [editableTransactions=null]
 * @returns {string}
 */
export function renderTrainerAnalysisPreviewMarkup(
  analysis = null,
  editableAccounts = null,
  editableTransactions = null
) {
  if (!analysis && Array.isArray(editableAccounts)) {
    return renderEditableTrainerAccountsArrayMarkup(editableAccounts, '');
  }
  if (!analysis && Array.isArray(editableTransactions)) {
    return renderEditableTrainerTransactionsArrayMarkup(editableTransactions, '');
  }

  if (!analysis || !analysis.rawText) {
    return `
      <div class="format-trainer-empty">
        Sube un archivo (<code>.pdf</code>, <code>.csv</code>, <code>.txt</code>, <code>.png</code>, <code>.jpg</code>) o pega texto de ejemplo y pulsa <strong>"⚡ Analizar Muestra"</strong> para inspeccionar los campos detectados.
      </div>
    `.trim();
  }

  const isAccountMode = analysis.purpose === FORMAT_PURPOSES.ACCOUNT_CREATION;
  const alreadyBadge = analysis.alreadyTrained
    ? `<span class="format-badge format-badge-status">✅ Formato reconocido: ${escapeHtml(analysis.matchedFormat?.formatLabel || analysis.bankName)} (${Math.round((analysis.matchedConfidence || 0.99) * 100)}%)</span>`
    : `<span class="format-badge format-badge-nature">🆕 Formato nuevo listo para entrenar</span>`;

  if (isAccountMode) {
    const accounts = Array.isArray(editableAccounts)
      ? editableAccounts
      : Array.isArray(analysis.previewAccounts)
        ? analysis.previewAccounts
        : [];
    return renderEditableTrainerAccountsArrayMarkup(
      accounts,
      alreadyBadge,
      analysis.bankName || '',
      analysis.layoutTraits || null
    );
  }

  const txs = Array.isArray(editableTransactions)
    ? editableTransactions
    : Array.isArray(analysis.previewTransactions)
      ? analysis.previewTransactions
      : [];
  return renderEditableTrainerTransactionsArrayMarkup(
    txs,
    alreadyBadge,
    analysis.headerPreview || { bankName: analysis.bankName, accountNature: analysis.accountNature },
    analysis.statementTraits || null
  );
}

/**
 * Construye el HTML del modal `#format-trainer-dialog`.
 *
 * @param {Array<object>} [initialFormats=[]]
 * @returns {string}
 */
export function renderFormatTrainerModalMarkup(initialFormats = []) {
  const count = initialFormats.length;
  return `
    <div class="modal-header">
      <div>
        <h3 id="format-trainer-dialog-title">🎓 Entrenador de Formatos Bancarios</h3>
        <p style="font-size: 0.78rem; color: var(--text-secondary); margin-top: 2px;">
          Sube muestras de archivos (PDF, CSV, TXT o capturas) para entrenar formatos de Creación de Cuentas y Estados de Cuenta.
        </p>
      </div>
      <button type="button" class="btn-icon" data-close-modal="${FORMAT_TRAINER_MODAL_ID}" aria-label="Cerrar entrenador de formatos">✕</button>
    </div>

    <div class="format-trainer-tabs" role="tablist">
      <button
        type="button"
        id="tab-format-trainer-upload"
        class="btn-primary btn-sm"
        data-trainer-tab="train"
        role="tab"
        aria-selected="true"
      >📤 Subir y Entrenar Formato</button>
      <button
        type="button"
        id="tab-format-trainer-catalog"
        class="btn-secondary btn-sm"
        data-trainer-tab="catalog"
        role="tab"
        aria-selected="false"
      >📚 Formatos Entrenados (<span id="format-trainer-count">${count}</span>)</button>
    </div>

    <section id="format-trainer-panel-train" class="format-trainer-panel">
      <form id="format-trainer-form">
        <div class="form-grid-2">
          <div class="field">
            <label for="format-trainer-purpose">Tipo de Uso del Formato</label>
            <select id="format-trainer-purpose" name="purpose" class="select-input">
              <option value="${FORMAT_PURPOSES.ACCOUNT_CREATION}">🏦 Crear Cuentas (Resumen de Productos / Captura)</option>
              <option value="${FORMAT_PURPOSES.BANK_STATEMENT}">📄 Estado de Cuenta (PDF / CSV / TXT / Imagen)</option>
            </select>
          </div>
          <div class="field">
            <label for="format-trainer-file-input">Subir Archivo de Muestra</label>
            <input
              type="file"
              id="format-trainer-file-input"
              accept=".pdf,.csv,.tsv,.xls,.xlsx,.txt,.png,.jpg,.jpeg,.webp,application/pdf,text/csv,text/tab-separated-values,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/plain,image/*"
              class="text-input"
            />
          </div>
        </div>

        <div class="field" style="margin-top: 0.55rem;">
          <label for="format-trainer-sample-text">Contenido de Muestra Extraído (editable para afinar el entrenamiento)</label>
          <textarea
            id="format-trainer-sample-text"
            name="rawText"
            class="text-input"
            rows="4"
            placeholder="Sube un archivo .pdf, .csv, .txt o imagen arriba, o pega aquí un extracto de muestra para entrenar el formato..."
          ></textarea>
          <div style="display: flex; justify-content: flex-end; margin-top: 0.4rem;">
            <button type="button" id="btn-analyze-format-sample" class="btn-secondary btn-sm">
              ⚡ Analizar Muestra y Detectar Campos
            </button>
          </div>
        </div>

        <div id="format-trainer-preview-box" class="format-trainer-preview-box" style="margin-top: 0.65rem;">
          ${renderTrainerAnalysisPreviewMarkup(null)}
        </div>

        <div class="form-grid-2" style="margin-top: 0.75rem;">
          <div class="field">
            <label for="format-trainer-bank-name">Banco / Institución</label>
            <input
              type="text"
              id="format-trainer-bank-name"
              name="bankName"
              class="text-input"
              required
              placeholder="Ej: BAC Credomatic, Banco Ficohsa, Davivienda"
            />
          </div>
          <div class="field">
            <label for="format-trainer-label">Nombre del Formato</label>
            <input
              type="text"
              id="format-trainer-label"
              name="formatLabel"
              class="text-input"
              placeholder="Ej: BAC Tarjeta CSV / Ficohsa Web Ahorros"
            />
          </div>
        </div>

        <div class="form-grid-2" style="margin-top: 0.5rem;">
          <div class="field">
            <label for="format-trainer-country">País</label>
            <select id="format-trainer-country" name="country" class="select-input">
              <option value="HN">Honduras (HN)</option>
              <option value="PA">Panamá (PA)</option>
              <option value="GT">Guatemala (GT)</option>
              <option value="SV">El Salvador (SV)</option>
              <option value="CR">Costa Rica (CR)</option>
              <option value="NI">Nicaragua (NI)</option>
              <option value="MX">México (MX)</option>
            </select>
          </div>
          <div class="field">
            <label for="format-trainer-nature">Naturaleza de Cuenta</label>
            <select id="format-trainer-nature" name="accountNature" class="select-input">
              <option value="debit">🏦 Débito / Ahorro / Cheques</option>
              <option value="credit">💳 Tarjeta / Línea de Crédito</option>
              <option value="mixed">📊 Mixto (Cuentas + Tarjetas + Préstamos)</option>
            </select>
          </div>
        </div>

        <div class="field" style="margin-top: 0.5rem;">
          <label for="format-trainer-keywords">Palabras Clave Huella (separadas por coma)</label>
          <input
            type="text"
            id="format-trainer-keywords"
            name="fingerprintKeywords"
            class="text-input"
            placeholder="Ej: Resumen de cuenta, Saldo Inicial, Débitos, Créditos, Saldos"
          />
        </div>

        <div class="form-grid-2" style="margin-top: 0.5rem;">
          <div class="field">
            <label for="format-trainer-field-account">Regla / Columna de Cuenta o Tarjeta</label>
            <input
              type="text"
              id="format-trainer-field-account"
              name="fieldAccount"
              class="text-input"
              placeholder="Ej: Columna No. cuenta / Producto: XXXX-XX**-****-XXXX"
            />
          </div>
          <div class="field">
            <label for="format-trainer-field-currency">Regla / Columna de Moneda y Saldos</label>
            <input
              type="text"
              id="format-trainer-field-currency"
              name="fieldCurrency"
              class="text-input"
              placeholder="Ej: Local (HNL) / Dollars (USD) o Saldo disponible"
            />
          </div>
        </div>

        <div style="display: flex; gap: 0.6rem; margin-top: 0.9rem; flex-wrap: wrap;">
          <button type="button" class="btn-secondary" data-close-modal="${FORMAT_TRAINER_MODAL_ID}">Cancelar</button>
          <button type="submit" id="btn-save-trained-format" class="btn-primary" style="flex: 1;">
            🎓 Guardar y Entrenar Formato
          </button>
        </div>
      </form>
    </section>

    <section id="format-trainer-panel-catalog" class="format-trainer-panel is-hidden">
      <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.65rem;">
        <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
          <button type="button" class="btn-primary btn-sm" data-catalog-filter="all">Todos</button>
          <button type="button" class="btn-secondary btn-sm" data-catalog-filter="${FORMAT_PURPOSES.ACCOUNT_CREATION}">🏦 Crear Cuentas</button>
          <button type="button" class="btn-secondary btn-sm" data-catalog-filter="${FORMAT_PURPOSES.BANK_STATEMENT}">📄 Estados de Cuenta</button>
        </div>
        <button type="button" id="btn-export-trained-formats" class="btn-secondary btn-sm">
          ⬇️ Exportar JSON
        </button>
      </div>
      <div id="format-trainer-catalog-list" class="format-trainer-catalog-list">
        ${renderTrainedFormatsListMarkup(initialFormats)}
      </div>
    </section>
  `.trim();
}

/**
 * Controlador del Modal de Entrenamiento de Formatos (`FormatTrainerModal`).
 */
export class FormatTrainerModal {
  constructor(options = {}) {
    this.doc = options.doc || (typeof document !== 'undefined' ? document : null);
    this.getState = typeof options.getState === 'function' ? options.getState : () => ({});
    this.getWorkspaceId =
      typeof options.getWorkspaceId === 'function' ? options.getWorkspaceId : () => 'ws_default';
    this.getApiKey = typeof options.getApiKey === 'function' ? options.getApiKey : () => '';
    this.storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.firestoreDb = options.firestoreDb || null;
    this.firestoreModule = options.firestoreModule || null;
    this.indexedDb =
      options.indexedDb || (typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined);
    this.showToast = typeof options.showToast === 'function' ? options.showToast : () => {};
    this.onFormatTrained =
      typeof options.onFormatTrained === 'function' ? options.onFormatTrained : null;
    this.onAccountsCreated =
      typeof options.onAccountsCreated === 'function' ? options.onAccountsCreated : null;
    this.onTransactionsImported =
      typeof options.onTransactionsImported === 'function' ? options.onTransactionsImported : null;

    this.lastAnalysis = null;
    this.trainedAccountsArray = [];
    this.trainedTransactionsArray = [];
    this.activeFilter = 'all';
  }

  ensureDialogElement() {
    if (!this.doc) return null;
    let dialogEl = this.doc.getElementById(FORMAT_TRAINER_MODAL_ID);
    if (!dialogEl) {
      dialogEl = this.doc.createElement('dialog');
      dialogEl.id = FORMAT_TRAINER_MODAL_ID;
      dialogEl.className = 'modal-dialog modal-dialog-wide';
      dialogEl.setAttribute('closedby', 'any');
      dialogEl.setAttribute('aria-labelledby', 'format-trainer-dialog-title');
      dialogEl.innerHTML = renderFormatTrainerModalMarkup(
        listAllTrainedFormats({ storage: this.storage })
      );
      this.doc.body?.appendChild(dialogEl);
    } else if (!dialogEl.querySelector('#format-trainer-form')) {
      dialogEl.innerHTML = renderFormatTrainerModalMarkup(
        listAllTrainedFormats({ storage: this.storage })
      );
      delete dialogEl.dataset.formatTrainerBound;
    }

    this.bindEvents(dialogEl);
    return dialogEl;
  }

  bindEvents(dialogEl) {
    if (!dialogEl || dialogEl.dataset.formatTrainerBound === 'true') return;
    dialogEl.dataset.formatTrainerBound = 'true';

    dialogEl.querySelectorAll(`[data-close-modal="${FORMAT_TRAINER_MODAL_ID}"]`).forEach((btn) => {
      btn.addEventListener('click', () => this.close());
    });

    dialogEl.querySelectorAll('[data-trainer-tab]').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        const target = tabBtn.getAttribute('data-trainer-tab') || 'train';
        this.switchTab(target);
      });
    });

    const fileInput = dialogEl.querySelector('#format-trainer-file-input');
    fileInput?.addEventListener('change', async (event) => {
      const file = event.target?.files?.[0];
      if (file) {
        await this.analyzeFileOrText(file);
      }
    });

    const analyzeBtn = dialogEl.querySelector('#btn-analyze-format-sample');
    analyzeBtn?.addEventListener('click', async () => {
      const sampleText = dialogEl.querySelector('#format-trainer-sample-text')?.value || '';
      if (!sampleText.trim()) {
        this.showToast('⚠️ Sube un archivo de muestra o pega texto para analizar.');
        return;
      }
      await this.analyzeFileOrText(sampleText);
    });

    const formEl = dialogEl.querySelector('#format-trainer-form');
    formEl?.addEventListener('submit', async (event) => {
      event.preventDefault();
      await this.handleSaveTrainedFormat();
    });

    const purposeSelect = dialogEl.querySelector('#format-trainer-purpose');
    purposeSelect?.addEventListener('change', () => {
      this.refreshPreviewBox();
    });

    const previewBox = dialogEl.querySelector('#format-trainer-preview-box');
    previewBox?.addEventListener('click', async (event) => {
      if (event.target?.closest?.('[data-action="add-trainer-account-row"]')) {
        this.addTrainedAccountRow();
        return;
      }
      const removeBtn = event.target?.closest?.('[data-action="remove-trainer-account-row"]');
      if (removeBtn) {
        const idx = Number.parseInt(removeBtn.getAttribute('data-trainer-acc-remove') || '-1', 10);
        this.removeTrainedAccountRow(idx);
        return;
      }
      if (event.target?.closest?.('[data-action="create-trainer-accounts-batch"]')) {
        await this.handleCreateAccountsBatch();
        return;
      }
      if (event.target?.closest?.('[data-action="add-trainer-tx-row"]')) {
        this.addTrainedTransactionRow();
        return;
      }
      const removeTxBtn = event.target?.closest?.('[data-action="remove-trainer-tx-row"]');
      if (removeTxBtn) {
        const idx = Number.parseInt(removeTxBtn.getAttribute('data-trainer-tx-remove') || '-1', 10);
        this.removeTrainedTransactionRow(idx);
        return;
      }
      if (event.target?.closest?.('[data-action="import-trainer-txs-batch"]')) {
        await this.handleImportTransactionsBatch();
      }
    });

    const handleArrayEdit = (event) => {
      const target = event.target;
      const accField = target?.getAttribute?.('data-trainer-acc-field');
      const accIdxAttr = target?.getAttribute?.('data-trainer-acc-index');
      if (accField && accIdxAttr !== null && accIdxAttr !== undefined) {
        const idx = Number.parseInt(accIdxAttr, 10);
        this.updateTrainedAccountRow(idx, accField, target.value);
        if (event.type === 'change' && accField === 'currentBalance' && this.trainedAccountsArray[idx]) {
          target.value = Money.formatDecimal(this.trainedAccountsArray[idx].currentBalance);
        }
        return;
      }
      const txField = target?.getAttribute?.('data-trainer-tx-field');
      const txIdxAttr = target?.getAttribute?.('data-trainer-tx-index');
      if (txField && txIdxAttr !== null && txIdxAttr !== undefined) {
        const idx = Number.parseInt(txIdxAttr, 10);
        this.updateTrainedTransactionRow(idx, txField, target.value);
        if (event.type === 'change' && txField === 'amount' && this.trainedTransactionsArray[idx]) {
          target.value = Money.formatDecimal(this.trainedTransactionsArray[idx].amount);
        }
      }
    };
    previewBox?.addEventListener('input', handleArrayEdit);
    previewBox?.addEventListener('change', handleArrayEdit);

    dialogEl.querySelectorAll('[data-catalog-filter]').forEach((filterBtn) => {
      filterBtn.addEventListener('click', () => {
        this.activeFilter = filterBtn.getAttribute('data-catalog-filter') || 'all';
        this.refreshCatalog();
      });
    });

    const catalogList = dialogEl.querySelector('#format-trainer-catalog-list');
    catalogList?.addEventListener('click', (event) => {
      const delBtn = event.target?.closest?.('[data-action="delete-trained-format"]');
      if (!delBtn) return;
      const formatId = delBtn.getAttribute('data-format-id') || '';
      if (deleteCustomTrainedFormat(formatId, { storage: this.storage })) {
        this.refreshCatalog();
        this.showToast('🗑️ Formato personalizado eliminado.');
      }
    });

    const exportBtn = dialogEl.querySelector('#btn-export-trained-formats');
    exportBtn?.addEventListener('click', () => {
      const json = exportTrainedFormatsJson({ storage: this.storage });
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = this.doc.createElement('a');
        a.href = url;
        a.download = `pisto-formatos-entrenados-${new Date().toISOString().slice(0, 10)}.json`;
        a.click?.();
        URL.revokeObjectURL(url);
      }
      this.showToast('⬇️ Formatos entrenados exportados en JSON.');
    });
  }

  switchTab(tabName = 'train') {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    if (!dialogEl) return;
    const isCatalog = tabName === 'catalog';
    dialogEl.querySelector('#format-trainer-panel-train')?.classList.toggle('is-hidden', isCatalog);
    dialogEl.querySelector('#format-trainer-panel-catalog')?.classList.toggle('is-hidden', !isCatalog);
    const uploadTab = dialogEl.querySelector('#tab-format-trainer-upload');
    const catalogTab = dialogEl.querySelector('#tab-format-trainer-catalog');
    if (uploadTab) {
      uploadTab.className = isCatalog ? 'btn-secondary btn-sm' : 'btn-primary btn-sm';
      uploadTab.setAttribute('aria-selected', String(!isCatalog));
    }
    if (catalogTab) {
      catalogTab.className = isCatalog ? 'btn-primary btn-sm' : 'btn-secondary btn-sm';
      catalogTab.setAttribute('aria-selected', String(isCatalog));
    }
    if (isCatalog) {
      this.refreshCatalog();
    }
  }

  refreshCatalog() {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    if (!dialogEl) return;
    const all = listAllTrainedFormats({ storage: this.storage });
    const filtered = listAllTrainedFormats({
      purpose: this.activeFilter,
      storage: this.storage,
    });
    const countEl = dialogEl.querySelector('#format-trainer-count');
    if (countEl) countEl.textContent = String(all.length);
    const listEl = dialogEl.querySelector('#format-trainer-catalog-list');
    if (listEl) listEl.innerHTML = renderTrainedFormatsListMarkup(filtered);
  }

  async analyzeFileOrText(fileOrText, extraOptions = {}) {
    const dialogEl = this.ensureDialogElement();
    const purposeSelect = dialogEl?.querySelector('#format-trainer-purpose');
    const previewBox = dialogEl?.querySelector('#format-trainer-preview-box');
    const selectedPurpose = extraOptions.purpose || purposeSelect?.value || 'auto';

    if (previewBox && fileOrText && typeof fileOrText !== 'string') {
      previewBox.innerHTML = `<div class="format-trainer-empty">⏳ Analizando archivo y extrayendo banco, números de cuenta y secciones...</div>`;
    }

    const analysis = await analyzeSampleFileForTraining(fileOrText, {
      purpose: selectedPurpose,
      storage: this.storage,
      apiKey: extraOptions.apiKey || this.getApiKey() || '',
      onProgress: (msg) => {
        if (previewBox && msg) {
          previewBox.innerHTML = `<div class="format-trainer-empty">⏳ ${escapeHtml(msg)}</div>`;
        }
      },
      ...extraOptions,
    });
    this.lastAnalysis = analysis;
    this.trainedAccountsArray = Array.isArray(analysis.previewAccounts)
      ? analysis.previewAccounts.map((acc) => ({ ...acc, selected: true }))
      : [];
    this.trainedTransactionsArray = Array.isArray(analysis.previewTransactions)
      ? analysis.previewTransactions.map((tx) => ({
          ...tx,
          date: tx.date || tx.fecha || new Date().toISOString().slice(0, 10),
          fecha: tx.date || tx.fecha || new Date().toISOString().slice(0, 10),
          concept: tx.concept || tx.comercio || '',
          comercio: tx.concept || tx.comercio || '',
          type: (tx.type || tx.tipo) === 'income' ? 'income' : 'expense',
          tipo: (tx.type || tx.tipo) === 'income' ? 'income' : 'expense',
          currency: (tx.currency || tx.moneda) === 'USD' ? 'USD' : 'HNL',
          moneda: (tx.currency || tx.moneda) === 'USD' ? 'USD' : 'HNL',
          amount: sanitizeNumericAmount(tx.amount ?? tx.monto ?? 0),
          monto: sanitizeNumericAmount(tx.amount ?? tx.monto ?? 0),
          selected: true,
        }))
      : [];

    if (dialogEl) {
      const sampleTextEl = dialogEl.querySelector('#format-trainer-sample-text');
      const bankInput = dialogEl.querySelector('#format-trainer-bank-name');
      const labelInput = dialogEl.querySelector('#format-trainer-label');
      const countrySelect = dialogEl.querySelector('#format-trainer-country');
      const natureSelect = dialogEl.querySelector('#format-trainer-nature');
      const keywordsInput = dialogEl.querySelector('#format-trainer-keywords');
      const fieldAccInput = dialogEl.querySelector('#format-trainer-field-account');
      const fieldCurInput = dialogEl.querySelector('#format-trainer-field-currency');

      if (purposeSelect && analysis.purpose) purposeSelect.value = analysis.purpose;
      if (sampleTextEl) sampleTextEl.value = analysis.rawText;
      if (bankInput) bankInput.value = analysis.bankName || '';
      if (labelInput) {
        labelInput.value =
          analysis.matchedFormat?.formatLabel ||
          `${analysis.bankName} — ${analysis.purpose === FORMAT_PURPOSES.ACCOUNT_CREATION ? 'Crear Cuentas' : 'Estado de Cuenta'} (${analysis.fileFormat.toUpperCase()})`;
      }
      if (countrySelect && analysis.country) countrySelect.value = analysis.country;
      if (natureSelect && analysis.accountNature) natureSelect.value = analysis.accountNature;
      if (keywordsInput) {
        keywordsInput.value = (analysis.fingerprintKeywords || []).join(', ');
      }
      if (fieldAccInput) {
        const detectedNums = Array.isArray(analysis.detectedAccountNumbers)
          ? analysis.detectedAccountNumbers
          : [];
        const baseRule = String(analysis.fieldMappings?.accountNumber || '');
        fieldAccInput.value =
          detectedNums.length > 0 && baseRule && !baseRule.includes(detectedNums[0])
            ? `${baseRule} · Detectados: ${detectedNums.join(', ')}`
            : baseRule || detectedNums.join(', ');
      }
      if (fieldCurInput) {
        fieldCurInput.value = String(
          analysis.fieldMappings?.currency || analysis.fieldMappings?.localAmount || ''
        );
      }
      this.refreshPreviewBox();
    }

    return analysis;
  }

  refreshPreviewBox() {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    const previewBox = dialogEl?.querySelector('#format-trainer-preview-box');
    if (!previewBox) return;

    const purpose =
      dialogEl?.querySelector('#format-trainer-purpose')?.value ||
      this.lastAnalysis?.purpose ||
      FORMAT_PURPOSES.BANK_STATEMENT;

    if (purpose === FORMAT_PURPOSES.ACCOUNT_CREATION) {
      const analysisForAccounts = this.lastAnalysis
        ? { ...this.lastAnalysis, purpose: FORMAT_PURPOSES.ACCOUNT_CREATION }
        : null;
      previewBox.innerHTML = renderTrainerAnalysisPreviewMarkup(
        analysisForAccounts,
        this.trainedAccountsArray
      );
      return;
    }

    const analysisForStatements = this.lastAnalysis
      ? { ...this.lastAnalysis, purpose: FORMAT_PURPOSES.BANK_STATEMENT }
      : null;
    previewBox.innerHTML = renderTrainerAnalysisPreviewMarkup(
      analysisForStatements,
      null,
      this.trainedTransactionsArray
    );
  }

  addTrainedTransactionRow(defaults = {}) {
    const defaultCurrency = this.lastAnalysis?.headerPreview?.currency === 'USD' ? 'USD' : 'HNL';
    const nextTx = {
      date: defaults.date || defaults.fecha || new Date().toISOString().slice(0, 10),
      fecha: defaults.date || defaults.fecha || new Date().toISOString().slice(0, 10),
      concept: defaults.concept || defaults.comercio || '',
      comercio: defaults.concept || defaults.comercio || '',
      type: (defaults.type || defaults.tipo) === 'income' ? 'income' : 'expense',
      tipo: (defaults.type || defaults.tipo) === 'income' ? 'income' : 'expense',
      currency: defaults.currency === 'USD' ? 'USD' : defaultCurrency,
      moneda: defaults.currency === 'USD' ? 'USD' : defaultCurrency,
      amount: sanitizeNumericAmount(defaults.amount ?? defaults.monto ?? 0),
      monto: sanitizeNumericAmount(defaults.amount ?? defaults.monto ?? 0),
      selected: true,
    };
    this.trainedTransactionsArray.push(nextTx);
    this.refreshPreviewBox();
    return nextTx;
  }

  updateTrainedTransactionRow(index, field, value) {
    const row = this.trainedTransactionsArray[index];
    if (!row) return null;
    if (field === 'date') {
      const cleanDate = String(value || '').slice(0, 10);
      row.date = cleanDate;
      row.fecha = cleanDate;
    } else if (field === 'concept') {
      const cleanConcept = String(value || '').trim();
      row.concept = cleanConcept;
      row.comercio = cleanConcept;
    } else if (field === 'type') {
      const cleanType = value === 'income' ? 'income' : 'expense';
      row.type = cleanType;
      row.tipo = cleanType;
    } else if (field === 'currency') {
      const cleanCur = String(value || '').toUpperCase() === 'USD' ? 'USD' : 'HNL';
      row.currency = cleanCur;
      row.moneda = cleanCur;
    } else if (field === 'amount') {
      const amt = Math.abs(sanitizeNumericAmount(value));
      row.amount = amt;
      row.monto = amt;
    }
    return row;
  }

  removeTrainedTransactionRow(index) {
    if (index < 0 || index >= this.trainedTransactionsArray.length) return false;
    this.trainedTransactionsArray.splice(index, 1);
    this.refreshPreviewBox();
    return true;
  }

  async handleImportTransactionsBatch() {
    const validRows = (Array.isArray(this.trainedTransactionsArray) ? this.trainedTransactionsArray : []).filter(
      (r) => r && Number(r.amount ?? r.monto ?? 0) > 0
    );
    if (validRows.length === 0) {
      this.showToast('⚠️ Agrega al menos una transacción con monto mayor a 0 antes de importar.');
      return null;
    }
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    const bankName =
      (dialogEl?.querySelector('#format-trainer-bank-name')?.value || '').trim() ||
      this.lastAnalysis?.bankName ||
      'Banco Local';
    const accountNature =
      dialogEl?.querySelector('#format-trainer-nature')?.value ||
      this.lastAnalysis?.accountNature ||
      'debit';
    const headerInfo = {
      ...(this.lastAnalysis?.headerPreview || {}),
      bankName,
      accountNature,
    };
    const state = this.getState();

    const result = await confirmAndPersistStatementBatch({
      extractedData: {
        bankName,
        accountNature,
        accountNumber: headerInfo.accountNumber || '',
        cuentaIdentificada: headerInfo.accountNumber || '',
        moneda: headerInfo.currency || validRows[0].currency || 'HNL',
        accountInfo: headerInfo,
        rawText: this.lastAnalysis?.rawText || '',
      },
      statementRows: validRows.map((r) => ({
        ...r,
        selected: true,
        fecha: r.date || r.fecha,
        date: r.date || r.fecha,
        comercio: r.concept || r.comercio || 'Movimiento bancario',
        concept: r.concept || r.comercio || 'Movimiento bancario',
        monto: sanitizeNumericAmount(r.amount ?? r.monto ?? 0),
        amount: sanitizeNumericAmount(r.amount ?? r.monto ?? 0),
        tipo: (r.type || r.tipo) === 'income' ? 'income' : 'expense',
        type: (r.type || r.tipo) === 'income' ? 'income' : 'expense',
        moneda: (r.currency || r.moneda) === 'USD' ? 'USD' : 'HNL',
        currency: (r.currency || r.moneda) === 'USD' ? 'USD' : 'HNL',
      })),
      state,
      createMissingAccount: true,
      autoCreateSuggestedCategories: true,
      workspaceId: this.getWorkspaceId(),
      firestoreDb: this.firestoreDb,
      firestoreModule: this.firestoreModule,
      storage: this.storage,
    });

    if (result?.saved) {
      const savedCount = Array.isArray(result.savedTransactions) ? result.savedTransactions.length : 0;
      const skippedDupCount = Number(result.skippedDuplicatesCount || 0);
      const toastMsg =
        skippedDupCount > 0
          ? `🎉 Se importaron ${savedCount} transacción(es) de ${bankName} (y se omitieron ${skippedDupCount} duplicada(s)).`
          : `🎉 Se importaron ${savedCount} transacción(es) de ${bankName} correctamente.`;
      this.showToast(toastMsg);
      if (typeof this.onTransactionsImported === 'function') {
        this.onTransactionsImported(result);
      }
    }

    return result;
  }

  addTrainedAccountRow(defaults = {}) {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    const bankName =
      (dialogEl?.querySelector('#format-trainer-bank-name')?.value || '').trim() ||
      this.lastAnalysis?.bankName ||
      'Banco Local';
    const nextRow = {
      bankName: defaults.bankName || bankName,
      accountType: defaults.accountType || '',
      accountNumber: defaults.accountNumber || '',
      productType: defaults.productType || BANK_PRODUCT_TYPES.DEBIT,
      currency: defaults.currency === 'USD' ? 'USD' : 'HNL',
      currentBalance: sanitizeNumericAmount(defaults.currentBalance ?? 0),
      isCreditCard: defaults.productType === BANK_PRODUCT_TYPES.CREDIT_CARD,
      isLoan: defaults.productType === BANK_PRODUCT_TYPES.LOAN,
      selected: true,
    };
    this.trainedAccountsArray.push(nextRow);
    this.refreshPreviewBox();
    return nextRow;
  }

  updateTrainedAccountRow(index, field, value) {
    const row = this.trainedAccountsArray[index];
    if (!row) return null;
    if (field === 'accountType') {
      row.accountType = String(value || '').trim();
    } else if (field === 'accountNumber') {
      row.accountNumber = String(value || '').trim();
    } else if (field === 'productType') {
      const cleanProd = String(value || BANK_PRODUCT_TYPES.DEBIT).trim();
      row.productType = cleanProd;
      row.isCreditCard = cleanProd === BANK_PRODUCT_TYPES.CREDIT_CARD;
      row.isLoan = cleanProd === BANK_PRODUCT_TYPES.LOAN;
    } else if (field === 'currency') {
      row.currency = String(value || '').toUpperCase() === 'USD' ? 'USD' : 'HNL';
    } else if (field === 'currentBalance') {
      row.currentBalance = sanitizeNumericAmount(value);
    }
    return row;
  }

  removeTrainedAccountRow(index) {
    if (index < 0 || index >= this.trainedAccountsArray.length) return false;
    this.trainedAccountsArray.splice(index, 1);
    this.refreshPreviewBox();
    return true;
  }

  async handleCreateAccountsBatch() {
    if (!Array.isArray(this.trainedAccountsArray) || this.trainedAccountsArray.length === 0) {
      this.showToast('⚠️ Agrega al menos una cuenta al listado antes de guardar.');
      return null;
    }
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    const bankName =
      (dialogEl?.querySelector('#format-trainer-bank-name')?.value || '').trim() ||
      this.lastAnalysis?.bankName ||
      'Banco Local';
    const state = this.getState();
    const preparedList = this.trainedAccountsArray.map((row) => ({
      ...row,
      bankName: row.bankName || bankName,
      accountType: row.accountType || row.productType || 'Cuenta Bancaria',
      selected: true,
    }));

    const result = await saveBatchAccountsToFirestore(
      {
        bankName,
        accountsArray: preparedList,
      },
      state,
      {
        workspaceId: this.getWorkspaceId(),
        firestoreDb: this.firestoreDb,
        firestoreModule: this.firestoreModule,
        storage: this.storage,
        notifyToast: (msg) => this.showToast(msg),
      }
    );

    if (typeof this.onAccountsCreated === 'function') {
      this.onAccountsCreated(result);
    }

    return result;
  }

  async handleSaveTrainedFormat() {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    if (!dialogEl) return null;

    const purpose =
      dialogEl.querySelector('#format-trainer-purpose')?.value ||
      this.lastAnalysis?.purpose ||
      FORMAT_PURPOSES.BANK_STATEMENT;
    const bankName = (dialogEl.querySelector('#format-trainer-bank-name')?.value || '').trim();
    const formatLabel = (dialogEl.querySelector('#format-trainer-label')?.value || '').trim();
    const country = dialogEl.querySelector('#format-trainer-country')?.value || 'HN';
    const accountNature = dialogEl.querySelector('#format-trainer-nature')?.value || 'debit';
    const fingerprintKeywords =
      dialogEl.querySelector('#format-trainer-keywords')?.value || '';
    const fieldAccount =
      (dialogEl.querySelector('#format-trainer-field-account')?.value || '').trim();
    const fieldCurrency =
      (dialogEl.querySelector('#format-trainer-field-currency')?.value || '').trim();
    const rawText = (dialogEl.querySelector('#format-trainer-sample-text')?.value || '').trim();

    if (!bankName) {
      this.showToast('⚠️ Indica el nombre del banco o institución para entrenar el formato.');
      return null;
    }

    const result = await trainAndSaveCustomFormat(
      {
        purpose,
        bankName,
        formatLabel,
        country,
        accountNature,
        fileFormat: this.lastAnalysis?.fileFormat || 'pdf',
        delimiter: this.lastAnalysis?.delimiter || 'whitespace',
        fingerprintKeywords,
        fieldMappings: {
          ...(this.lastAnalysis?.fieldMappings || {}),
          ...(fieldAccount ? { accountNumber: fieldAccount } : {}),
          ...(fieldCurrency ? { currency: fieldCurrency } : {}),
        },
        rawText,
        layoutTraits: this.lastAnalysis?.layoutTraits || null,
        statementTraits: this.lastAnalysis?.statementTraits || null,
        headerPreview: this.lastAnalysis?.headerPreview || null,
        previewAccounts:
          this.trainedAccountsArray.length > 0
            ? this.trainedAccountsArray
            : this.lastAnalysis?.previewAccounts || [],
        previewTransactions:
          this.trainedTransactionsArray.length > 0
            ? this.trainedTransactionsArray
            : this.lastAnalysis?.previewTransactions || [],
      },
      {
        firestoreDb: this.firestoreDb,
        firestoreModule: this.firestoreModule,
        indexedDb: this.indexedDb,
        storage: this.storage,
      }
    );

    this.refreshCatalog();
    this.switchTab('catalog');
    this.showToast(`🎓 Formato "${result.trainedFormat.formatLabel}" entrenado y guardado.`);

    if (typeof this.onFormatTrained === 'function') {
      this.onFormatTrained(result);
    }

    return result;
  }

  open(options = {}) {
    const dialogEl = this.ensureDialogElement();
    if (!dialogEl) return;

    const purposeSelect = dialogEl.querySelector('#format-trainer-purpose');
    if (
      purposeSelect &&
      (options.purpose === FORMAT_PURPOSES.ACCOUNT_CREATION ||
        options.purpose === FORMAT_PURPOSES.BANK_STATEMENT)
    ) {
      purposeSelect.value = options.purpose;
    }

    this.refreshCatalog();
    this.refreshPreviewBox();
    this.switchTab(options.tab === 'catalog' ? 'catalog' : 'train');

    if (typeof dialogEl.showModal === 'function' && !dialogEl.open) {
      dialogEl.showModal();
    } else if (typeof dialogEl.setAttribute === 'function') {
      dialogEl.setAttribute('open', '');
    }
  }

  close() {
    const dialogEl = this.doc?.getElementById(FORMAT_TRAINER_MODAL_ID);
    if (!dialogEl) return;
    if (typeof dialogEl.close === 'function' && dialogEl.open) {
      dialogEl.close();
    } else if (typeof dialogEl.removeAttribute === 'function') {
      dialogEl.removeAttribute('open');
    }
  }
}
