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
 * Renderiza la vista previa de campos extraídos tras analizar una muestra.
 *
 * @param {object} analysis
 * @returns {string}
 */
export function renderTrainerAnalysisPreviewMarkup(analysis = null) {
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
    const accounts = Array.isArray(analysis.previewAccounts) ? analysis.previewAccounts : [];
    const rowsHtml =
      accounts.length > 0
        ? accounts
            .map(
              (acc) => `
                <tr>
                  <td>${escapeHtml(acc.bankName)}</td>
                  <td>${escapeHtml(acc.accountType)}</td>
                  <td><code>${escapeHtml(acc.accountNumber || '—')}</code></td>
                  <td>${escapeHtml(acc.productType)}</td>
                  <td>${escapeHtml(acc.currency)} ${Number(acc.currentBalance || 0).toFixed(2)}</td>
                </tr>
              `.trim()
            )
            .join('')
        : `<tr><td colspan="5" style="text-align:center;color:var(--text-secondary);">No se detectaron cuentas automáticamente. Ajusta las palabras clave y guarda el formato para entrenarlo.</td></tr>`;

    return `
      <div class="trainer-preview-header">
        <strong>🏦 Vista previa de Cuentas Detectadas (${accounts.length})</strong>
        ${alreadyBadge}
      </div>
      <div class="statement-table-wrapper" style="max-height: 200px; overflow-y: auto;">
        <table class="statement-table">
          <thead>
            <tr>
              <th>Banco</th>
              <th>Descripción</th>
              <th>N.º Cuenta / Tarjeta</th>
              <th>Tipo</th>
              <th>Saldo</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `.trim();
  }

  const txs = Array.isArray(analysis.previewTransactions) ? analysis.previewTransactions : [];
  const rowsHtml =
    txs.length > 0
      ? txs
          .slice(0, 12)
          .map(
            (tx) => `
              <tr>
                <td>${escapeHtml(tx.date || tx.fecha)}</td>
                <td>${escapeHtml(tx.concept || tx.comercio)}</td>
                <td>${tx.type === 'income' ? '💰 Crédito' : '💸 Débito'}</td>
                <td>${escapeHtml(tx.currency || tx.moneda || 'HNL')} ${Number(tx.amount || tx.monto || 0).toFixed(2)}</td>
              </tr>
            `.trim()
          )
          .join('')
      : `<tr><td colspan="4" style="text-align:center;color:var(--text-secondary);">No se detectaron filas de movimientos automáticamente. Ajusta los campos y guarda para entrenar el formato.</td></tr>`;

  return `
    <div class="trainer-preview-header">
      <strong>📄 Vista previa de Movimientos Detectados (${txs.length}${txs.length > 12 ? ', mostrando 12' : ''})</strong>
      ${alreadyBadge}
    </div>
    <div class="statement-table-wrapper" style="max-height: 200px; overflow-y: auto;">
      <table class="statement-table">
        <thead>
          <tr>
            <th>Fecha</th>
            <th>Concepto / Comercio</th>
            <th>Naturaleza</th>
            <th>Monto</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `.trim();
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
              accept=".pdf,.csv,.txt,.png,.jpg,.jpeg,.webp,application/pdf,text/csv,text/plain,image/*"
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
    this.storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.firestoreDb = options.firestoreDb || null;
    this.firestoreModule = options.firestoreModule || null;
    this.indexedDb =
      options.indexedDb || (typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined);
    this.showToast = typeof options.showToast === 'function' ? options.showToast : () => {};
    this.onFormatTrained =
      typeof options.onFormatTrained === 'function' ? options.onFormatTrained : null;

    this.lastAnalysis = null;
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
    const selectedPurpose = extraOptions.purpose || purposeSelect?.value || 'auto';

    const analysis = await analyzeSampleFileForTraining(fileOrText, {
      purpose: selectedPurpose,
      storage: this.storage,
      ...extraOptions,
    });
    this.lastAnalysis = analysis;

    if (dialogEl) {
      const sampleTextEl = dialogEl.querySelector('#format-trainer-sample-text');
      const bankInput = dialogEl.querySelector('#format-trainer-bank-name');
      const labelInput = dialogEl.querySelector('#format-trainer-label');
      const countrySelect = dialogEl.querySelector('#format-trainer-country');
      const natureSelect = dialogEl.querySelector('#format-trainer-nature');
      const keywordsInput = dialogEl.querySelector('#format-trainer-keywords');
      const fieldAccInput = dialogEl.querySelector('#format-trainer-field-account');
      const fieldCurInput = dialogEl.querySelector('#format-trainer-field-currency');
      const previewBox = dialogEl.querySelector('#format-trainer-preview-box');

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
        fieldAccInput.value = String(analysis.fieldMappings?.accountNumber || '');
      }
      if (fieldCurInput) {
        fieldCurInput.value = String(
          analysis.fieldMappings?.currency || analysis.fieldMappings?.localAmount || ''
        );
      }
      if (previewBox) {
        previewBox.innerHTML = renderTrainerAnalysisPreviewMarkup(analysis);
      }
    }

    return analysis;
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
        previewAccounts: this.lastAnalysis?.previewAccounts || [],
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
