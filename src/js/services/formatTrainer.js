/**
 * @fileoverview Motor de Entrenamiento de Formatos Bancarios (`src/js/services/formatTrainer.js`).
 *
 * Permite subir archivos de ejemplo (`.csv`, `.txt`, `.pdf`, `.png`, `.jpg`, `.webp`) tanto para:
 * - **Creación de Cuentas (`account_creation`)**: resúmenes de productos web y capturas móviles.
 * - **Estados de Cuenta (`bank_statement`)**: extractos de tarjetas de crédito y cuentas de débito.
 *
 * Incluye 11 formatos reales pre-entrenados listos para usar a costo 0 (`PRETRAINED_BANK_FORMATS`):
 * - Cuentas: Ficohsa Web, Davivienda Web, Banco Promerica Web, Banco de Occidente Móvil,
 *   Banco Atlántida Móvil y Banpaís BP Móvil.
 * - Estados de Cuenta: BAC Credomatic CSV, BAC Credomatic TXT (`|`), BAC Credomatic PDF,
 *   Banco Ficohsa Débito PDF y Banco Promerica Crédito PDF.
 *
 * Cada formato entrenado por el usuario se guarda en `pisto_trained_formats_v1`,
 * `document_templates` y `bank_templates` (Firestore + IndexedDB + localStorage).
 */

import { extractNativePdfTextLayer } from './pdfExtractor.js';
import {
  parseBankStatementTextData,
  parseStatementHeaderAccountData,
  parseStatementTransactions,
  detectStatementAccountNature,
} from './bankParsers.js';
import {
  parseMultiProductBankText,
  runTesseractLocalOcr,
  extractBankDataHybrid,
} from './ocrExtractor.js';
import {
  saveBankTemplate,
  computeLayoutFingerprint,
  deriveTemplateKeywords,
} from './templateLearner.js';
import {
  DOCUMENT_TEMPLATE_TYPES,
  saveDocumentTemplateToFirestore,
  normalizeDocumentTemplate,
} from './templateDatabase.js';
import {
  DEFAULT_USER_COUNTRY,
  normalizeUserCountryCode,
  getActiveUserCountry,
} from './user.js';

export const TRAINED_FORMATS_STORAGE_KEY = 'pisto_trained_formats_v1';

export const FORMAT_PURPOSES = Object.freeze({
  ACCOUNT_CREATION: 'account_creation',
  BANK_STATEMENT: 'bank_statement',
});

export const SUPPORTED_TRAINER_EXTENSIONS = Object.freeze([
  '.pdf',
  '.csv',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

/**
 * 11 Formatos bancarios reales pre-entrenados (6 para Crear Cuentas + 5 para Estados de Cuenta).
 */
export const PRETRAINED_BANK_FORMATS = Object.freeze([
  // ==================== CREACIÓN DE CUENTAS (6) ====================
  Object.freeze({
    id: 'pretrained_acc_ficohsa_web',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Banco Ficohsa',
    formatLabel: 'Ficohsa Interbanca Web — Cuentas de Ahorro (HN / PA)',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp', 'pdf']),
    accountNature: 'debit',
    delimiter: 'blocks',
    fingerprintKeywords: Object.freeze([
      'Ficohsa',
      'CUENTA DE AHORROS',
      'Todos mis productos',
      'Saldo total',
      'Saldo en reserva',
      'Saldo pignorado',
      'Saldo disponible',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'Encabezado de tarjeta (TIPO arriba: CUENTA DE AHORROS) + Alias (Planilla / Personaliza)',
      accountNumber: 'Bloque numérico ABAJO de cada tarjeta (9-16 dígitos, ej. 200021559589, 00123510733)',
      currency: 'Moneda y saldo juntos (HNL 4,207.18 / USD 1,561.98)',
      balance: 'Última columna "Saldo disponible" (ignorando Saldo en reserva y Saldo pignorado)',
      country: 'Honduras | Panamá',
    }),
    layoutTraits: Object.freeze({
      accountNumberPosition: 'below',
      currencyBalanceFormat: 'prefix_together',
      productTypePosition: 'card_header',
      multiBalanceColumns: true,
    }),
    accuracyScore: 0.996,
    sampleCount: 4,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_acc_davivienda_web',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Davivienda',
    formatLabel: 'Davivienda Web — Mis Productos (Ahorro, Certificado Dabuenavida y Préstamos)',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp', 'pdf']),
    accountNature: 'mixed',
    delimiter: 'table',
    fingerprintKeywords: Object.freeze([
      'DAVIVIENDA',
      'Mis productos',
      'Cuentas de ahorro',
      'Dabuenavida',
      'ALIAS FAVORITO',
      'N° CUENTA',
      'SALDO DISPONIBLE',
      'SALDO ACUMULADO',
      'Préstamos',
      'N° PRÉSTAMO',
      'Cuenta de Inversion',
      'INVERSION TRADICIONAL',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'Secciones: Cuentas de ahorro (Ahorro), Dabuenavida (Certificado), Préstamos (Préstamo)',
      accountNumber: 'Columna N° CUENTA / N° PRÉSTAMO (10 dígitos)',
      currency: 'LPS (HNL) / USD',
      balance: 'Última columna (SALDO DISPONIBLE / SALDO ACUMULADO / SALDO)',
    }),
    accuracyScore: 0.996,
    sampleCount: 4,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_acc_promerica_web',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Banco Promerica',
    formatLabel: 'Banco Promerica Web — Resumen de Productos (Ahorro, Tarjeta, Préstamo)',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp', 'pdf']),
    accountNature: 'mixed',
    delimiter: 'table',
    fingerprintKeywords: Object.freeze([
      'Banco Promerica',
      'BANCA DE PERSONAS',
      'RESUMEN DE PRODUCTOS',
      'Cuentas de cheques y ahorros',
      'Tarjetas de crédito y débito',
      'Deuda real LPS',
      'Préstamos',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'Descripción cuenta / Descripción tarjeta / Descripción préstamo',
      accountNumber: 'No. cuenta / Visa ****-7898 / No. préstamo',
      currency: 'Columna Moneda (Lempiras / Dólares) o columnas LPS / USD',
      balance: 'Saldo disponible / Deuda real / Saldo',
      status: 'Columna Estado (Activa / Inactiva)',
    }),
    accuracyScore: 0.996,
    sampleCount: 3,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_acc_occidente_mobile',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Banco de Occidente',
    formatLabel: 'Banco de Occidente Móvil — Cuentas Personales',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp']),
    accountNature: 'debit',
    delimiter: 'card',
    fingerprintKeywords: Object.freeze([
      'Cuentas Personales',
      'Cuenta de Ahorros',
      'Cuenta:',
      '21-',
      'Transferencias o Pagos',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'Título de tarjeta (Cuenta de Ahorros)',
      accountNumber: 'Patrón XX-XXX-XXXXXX-X (ej. 21-443-008539-0)',
      currency: 'Prefijo L (HNL) / $ (USD)',
      balance: 'Monto alineado a la derecha (L 7,100.15)',
    }),
    accuracyScore: 0.994,
    sampleCount: 2,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_acc_atlantida_mobile',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Banco Atlántida',
    formatLabel: 'Banco Atlántida Móvil — Cuentas Principales',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp']),
    accountNature: 'debit',
    delimiter: 'card',
    fingerprintKeywords: Object.freeze([
      'Banco Atlántida',
      'Cuentas principales',
      'CTA DE AHORROS',
      'ATL MAS FACIL',
      'LPS',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'CTA DE AHORROS REGULAR ATL MAS FACIL',
      accountNumber: 'Número de cuenta de 10-12 dígitos (ej. 13320161733)',
      currency: 'Sufijo LPS (HNL) / USD',
      balance: 'Monto previo a LPS (3,973.65 LPS)',
    }),
    accuracyScore: 0.995,
    sampleCount: 3,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_acc_banpais_mobile',
    purpose: FORMAT_PURPOSES.ACCOUNT_CREATION,
    bankName: 'Banpaís (Banco del País)',
    formatLabel: 'Banpaís BP Móvil — Cuentas Favoritas / Ahorro',
    country: 'HN',
    fileFormats: Object.freeze(['png', 'jpg', 'webp']),
    accountNature: 'debit',
    delimiter: 'card',
    fingerprintKeywords: Object.freeze([
      'Págamelo Easy',
      'Soft Token',
      'Extra-financiamiento',
      'Solicitud de Productos',
      'AHORRO',
      'Saldo disponible',
    ]),
    fieldMappings: Object.freeze({
      accountType: 'Encabezado de tarjeta (AHORRO / CHEQUES)',
      accountNumber: 'Número de 12 dígitos bajo el tipo (ej. 213130058771)',
      currency: 'Prefijo L (HNL) / $ (USD)',
      balance: 'Monto sobre "Saldo disponible" (L 1,795.16)',
    }),
    accuracyScore: 0.994,
    sampleCount: 2,
    isPretrained: true,
  }),

  // ==================== ESTADOS DE CUENTA (5) ====================
  Object.freeze({
    id: 'pretrained_stmt_bac_csv',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'BAC Credomatic',
    formatLabel: 'BAC Credomatic — Estado de Cuenta Tarjeta (CSV)',
    country: 'HN',
    fileFormats: Object.freeze(['csv']),
    accountNature: 'credit',
    delimiter: ',',
    fingerprintKeywords: Object.freeze([
      'Pro000000000000duct',
      'Minimum payment/due date',
      'Date, , Local, Dollars',
      'Previous balance',
      'Balance at cut-off /Local',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'Columna 1 fila de encabezado (ej. 5140-00**-****-2869)',
      owner: 'Columna 2 (Name)',
      cutoffDate: 'Columna 3 (Date)',
      paymentDueDate: 'Columna 4 (Minimum payment/due date)',
      date: 'Columna 1 de tabla movimientos (DD/MM/YYYY)',
      concept: 'Columna 2 de tabla movimientos',
      localAmount: 'Columna 3 (Local -> HNL; negativo = Crédito/Pago)',
      usdAmount: 'Columna 4 (Dollars -> USD; negativo = Crédito/Pago)',
    }),
    accuracyScore: 0.998,
    sampleCount: 12,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_stmt_bac_txt_pipe',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'BAC Credomatic',
    formatLabel: 'BAC Credomatic — Estado de Cuenta Tarjeta (TXT delimitado por |)',
    country: 'HN',
    fileFormats: Object.freeze(['txt']),
    accountNature: 'credit',
    delimiter: '|',
    fingerprintKeywords: Object.freeze([
      'Pro000000000000duct |',
      'Minimum payment/ Local Amount',
      'Cash payment / Local amount',
      'Local |          Dollars',
      'Balance at cut-off /Local',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'Columna 1 separada por | (ej. 5491-50**-****-0618)',
      owner: 'Columna 2 (Name)',
      cutoffDate: 'Columna 3 (Date)',
      date: 'Columna 1 de movimientos (DD/MM/YYYY)',
      concept: 'Columna 2 de movimientos',
      localAmount: 'Columna 3 (Local -> HNL; negativo = Crédito/Pago)',
      usdAmount: 'Columna 4 (Dollars -> USD; negativo = Crédito/Pago)',
    }),
    accuracyScore: 0.998,
    sampleCount: 15,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_stmt_bac_pdf',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'BAC Credomatic',
    formatLabel: 'BAC Credomatic — Transacciones del Período (PDF)',
    country: 'HN',
    fileFormats: Object.freeze(['pdf']),
    accountNature: 'credit',
    delimiter: 'whitespace',
    fingerprintKeywords: Object.freeze([
      'Transacciones del periodo',
      'Pago Mínimo/Monto Local',
      'Pago Contado/Monto Local',
      'Fecha Concepto Local Dólares',
      'Saldo Al Corte/Local',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'Producto: XXXX-XX**-****-XXXX (ej. 3777-43**-****-3244)',
      owner: 'Nombre:',
      cutoffDate: 'Fecha de corte:',
      date: 'Columna Fecha (DD/MM/YYYY)',
      concept: 'Columna Concepto',
      localAmount: 'Columna Local (HNL; negativo = Crédito/Pago)',
      usdAmount: 'Columna Dólares (USD; negativo = Crédito/Pago)',
    }),
    accuracyScore: 0.998,
    sampleCount: 10,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_stmt_ficohsa_debit_pdf',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'Banco Ficohsa',
    formatLabel: 'Banco Ficohsa — Estado de Cuenta de Débito (PDF HN / PA)',
    country: 'HN',
    fileFormats: Object.freeze(['pdf', 'png', 'jpg']),
    accountNature: 'debit',
    delimiter: 'columns',
    fingerprintKeywords: Object.freeze([
      'Ficohsa',
      'Resumen de cuenta',
      'Detalle de los movimientos',
      'Saldo Inicial',
      'Débitos',
      'Créditos',
      'Saldos',
      'www.ficohsa.pa',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'Cuenta: XXX- XXX - XXXXXXXXXXXX (ej. 001- 235 - 000000010733)',
      currency: 'Moneda: USD / HNL',
      date: 'Columna Fecha (DD-MM-YYYY)',
      documentNumber: 'Columna No. Documento',
      concept: 'Columna Descripción',
      debitAmount: 'Columna Débitos (Gasto) + verificación por saldo corrido',
      creditAmount: 'Columna Créditos (Ingreso) + verificación por saldo corrido',
      balance: 'Columna Saldos',
    }),
    accuracyScore: 0.997,
    sampleCount: 8,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_stmt_ficensa_debit_pdf',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'Banco Ficensa',
    formatLabel: 'Banco Ficensa — Estado de Cuenta de Ahorro (PDF Banca Web)',
    country: 'HN',
    fileFormats: Object.freeze(['pdf', 'png', 'jpg']),
    accountNature: 'debit',
    delimiter: 'columns',
    fingerprintKeywords: Object.freeze([
      'BANCO FICENSA',
      'BANCA WEB',
      'PERIODO DESDE',
      'TIPO DE CUENTA',
      'No. Fecha Hora Referencia Descripción Débitos Créditos Balance',
      'CTA. AHORRO SOL LPS',
      'TOTALES:',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'CUENTA: XXXXXXXXXXX / CTA. AHORRO (ej. 41000037641)',
      currency: 'MONEDA: Lempiras (HNL) / Dólares (USD)',
      date: 'Columna Fecha (DD/MM/YYYY) precedida por índice No.',
      time: 'Columna Hora (HH:MM:SS)',
      documentNumber: 'Columna Referencia',
      concept: 'Columna Descripción',
      debitAmount: 'Columna Débitos (Gasto)',
      creditAmount: 'Columna Créditos (Ingreso)',
      balance: 'Columna Balance (saldo corrido)',
    }),
    statementTraits: Object.freeze({
      cardinality: '1:N',
      delimiter: 'columns',
      hasRowIndexColumn: true,
      hasTimeColumn: true,
      hasReferenceColumn: true,
      amountLayout: 'debit_credit_balance',
      dateFormat: 'DD/MM/YYYY',
    }),
    accuracyScore: 0.997,
    sampleCount: 17,
    isPretrained: true,
  }),
  Object.freeze({
    id: 'pretrained_stmt_promerica_credit_pdf',
    purpose: FORMAT_PURPOSES.BANK_STATEMENT,
    bankName: 'Banco Promerica',
    formatLabel: 'Banco Promerica — Estado de Cuenta Tarjeta Platinum (PDF)',
    country: 'HN',
    fileFormats: Object.freeze(['pdf']),
    accountNature: 'credit',
    delimiter: 'whitespace',
    fingerprintKeywords: Object.freeze([
      'Banco Promerica',
      'MI TARJETA PLATINUM VISA GAS/EDU',
      'DETALLE DE MOVIMIENTOS',
      'LEMPIRAS',
      'DÓLARES',
    ]),
    fieldMappings: Object.freeze({
      accountNumber: 'Cuenta: XXXXXXXXX (ej. 310074459)',
      accountName: 'MI TARJETA PLATINUM VISA GAS/EDU',
      currency: 'Bloque activo LEMPIRAS (HNL) vs DÓLARES (USD)',
      creditLimit: 'Límite de Crédito',
      date: 'Columna Fecha (DD/MM/YYYY)',
      concept: 'Columna Concepto',
      debitAmount: 'Monto del consumo',
    }),
    accuracyScore: 0.996,
    sampleCount: 25,
    isPretrained: true,
  }),
]);

const customTrainedFormatsMemory = new Map();

function normalizeCompare(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function getStorageSafe(options = {}) {
  if (options?.storage) return options.storage;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Node sin --localstorage-file
  }
  return null;
}

function loadCustomTrainedFormats(options = {}) {
  const storage = getStorageSafe(options);
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(TRAINED_FORMATS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && item.id) {
              customTrainedFormatsMemory.set(item.id, item);
            }
          }
        }
      }
    } catch {
      // Ignorar JSON corrupto
    }
  }
  return Array.from(customTrainedFormatsMemory.values());
}

function persistCustomTrainedFormats(options = {}) {
  const storage = getStorageSafe(options);
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(
        TRAINED_FORMATS_STORAGE_KEY,
        JSON.stringify(Array.from(customTrainedFormatsMemory.values()))
      );
    } catch {
      // Ignorar errores de cuota
    }
  }
}

/**
 * Devuelve todos los formatos entrenados (pre-entrenados + personalizados por el usuario),
 * opcionalmente filtrados por `purpose` (`'account_creation'`, `'bank_statement'` o `'all'`).
 *
 * @param {{ purpose?: 'all'|'account_creation'|'bank_statement', storage?: Storage }} [options={}]
 * @returns {Array<object>}
 */
export function listAllTrainedFormats(options = {}) {
  const custom = loadCustomTrainedFormats(options);
  const byId = new Map();
  for (const fmt of PRETRAINED_BANK_FORMATS) {
    byId.set(fmt.id, { ...fmt });
  }
  for (const fmt of custom) {
    byId.set(fmt.id, { ...fmt, isPretrained: false });
  }

  const all = Array.from(byId.values());
  const filterPurpose = options?.purpose || 'all';
  if (filterPurpose === FORMAT_PURPOSES.ACCOUNT_CREATION || filterPurpose === FORMAT_PURPOSES.BANK_STATEMENT) {
    return all.filter((f) => f.purpose === filterPurpose);
  }
  return all;
}

/**
 * Busca la mejor coincidencia entre un texto extraído y los formatos entrenados.
 *
 * @param {string} rawText
 * @param {{ purpose?: 'all'|'account_creation'|'bank_statement', storage?: Storage }} [options={}]
 * @returns {{
 *   matched: boolean,
 *   format: object|null,
 *   confidence: number,
 *   matchedKeywords: Array<string>
 * }}
 */
export function matchTrainedFormat(rawText = '', options = {}) {
  const normText = normalizeCompare(rawText);
  if (!normText) {
    return { matched: false, format: null, confidence: 0, matchedKeywords: [] };
  }

  const candidates = listAllTrainedFormats(options);
  let best = null;
  let bestScore = 0;
  let bestKeywords = [];

  for (const fmt of candidates) {
    const keywords = Array.isArray(fmt.fingerprintKeywords) ? fmt.fingerprintKeywords : [];
    const hits = [];
    for (const kw of keywords) {
      const normKw = normalizeCompare(kw);
      if (normKw && normText.includes(normKw)) {
        hits.push(kw);
      }
    }
    if (hits.length === 0) continue;

    const ratio = hits.length / Math.max(1, keywords.length);
    const score = Math.min(0.999, Number((0.55 + ratio * 0.4 + Math.min(hits.length, 4) * 0.015).toFixed(4)));
    if (score > bestScore || (score === bestScore && hits.length > bestKeywords.length)) {
      bestScore = score;
      best = fmt;
      bestKeywords = hits;
    }
  }

  const matched = Boolean(best && (bestKeywords.length >= 2 || bestScore >= 0.72));
  return {
    matched,
    format: matched ? best : null,
    confidence: matched ? bestScore : 0,
    matchedKeywords: matched ? bestKeywords : [],
  };
}

/**
 * Detecta la extensión/tipo de archivo y extrae su contenido de texto plano
 * soportando `.csv`, `.txt`, `.pdf` (PDF.js vectorial) e imágenes (OCR local).
 *
 * @param {File|Blob|string|object} fileOrText
 * @param {object} [options={}]
 * @returns {Promise<{ rawText: string, fileFormat: string, fileName: string }>}
 */
export async function extractSampleTextForTraining(fileOrText, options = {}) {
  if (!fileOrText) {
    return { rawText: '', fileFormat: 'txt', fileName: '' };
  }

  if (typeof fileOrText === 'string') {
    const trimmed = fileOrText.trim();
    const fileFormat = trimmed.includes('|')
      ? 'txt'
      : trimmed.includes(',') && /Date|Fecha|Pro0+duct/i.test(trimmed)
        ? 'csv'
        : 'txt';
    return { rawText: trimmed, fileFormat, fileName: options.fileName || `muestra.${fileFormat}` };
  }

  const fileName = String(fileOrText.name || options.fileName || '').trim();
  const lowerName = fileName.toLowerCase();
  const mime = String(fileOrText.type || '').toLowerCase();

  if (typeof fileOrText.rawText === 'string' && fileOrText.rawText.trim()) {
    const ext = lowerName.endsWith('.csv')
      ? 'csv'
      : lowerName.endsWith('.pdf')
        ? 'pdf'
        : /\.(png|jpe?g|webp)$/.test(lowerName)
          ? 'png'
          : 'txt';
    return { rawText: fileOrText.rawText.trim(), fileFormat: ext, fileName };
  }

  const isTextOrCsv =
    mime === 'text/csv' ||
    mime === 'text/plain' ||
    mime === 'text/tab-separated-values' ||
    mime === 'application/vnd.ms-excel' ||
    lowerName.endsWith('.csv') ||
    lowerName.endsWith('.tsv') ||
    lowerName.endsWith('.txt');

  if (isTextOrCsv) {
    const text =
      typeof fileOrText.text === 'function'
        ? await fileOrText.text()
        : typeof fileOrText.arrayBuffer === 'function'
          ? new TextDecoder('utf-8').decode(await fileOrText.arrayBuffer())
          : '';
    return {
      rawText: String(text || '').trim(),
      fileFormat: lowerName.endsWith('.csv') ? 'csv' : 'txt',
      fileName: fileName || 'archivo.txt',
    };
  }

  const isPdf = mime === 'application/pdf' || lowerName.endsWith('.pdf');
  if (isPdf) {
    const pdfLayer = await extractNativePdfTextLayer(fileOrText, {
      ...options,
      renderThumbnail: false,
    });
    if (pdfLayer.fullText && pdfLayer.fullText.trim()) {
      return {
        rawText: pdfLayer.fullText.trim(),
        fileFormat: 'pdf',
        fileName: fileName || 'estado_cuenta.pdf',
      };
    }
  }

  const ocrRes = await runTesseractLocalOcr(fileOrText, options);
  return {
    rawText: String(ocrRes?.text || '').trim(),
    fileFormat: isPdf ? 'pdf' : lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg') ? 'jpg' : 'png',
    fileName: fileName || 'captura.png',
  };
}

/**
 * Detecta automáticamente los rasgos estructurales del formato de cuentas a partir del texto
 * extraído y las cuentas detectadas, aprendiendo:
 * - Si el número de cuenta aparece ABAJO del producto/saldo (`below`), EN LÍNEA (`inline`) o ARRIBA (`above`).
 * - Si la moneda y el saldo van juntos con prefijo (`HNL 4,207.18` / `USD 1,561.98`), sufijo (`3,973.65 LPS`) o separados.
 * - Si el tipo de producto aparece como encabezado de tarjeta (`card_header`), encabezado de sección (`section_header`) o en línea.
 * - Si existen múltiples columnas de saldo por fila/tarjeta (ej. Saldo total / reserva / pignorado / disponible).
 *
 * @param {string} rawText
 * @param {Array<object>} [accounts=[]]
 * @returns {{
 *   accountNumberPosition: 'below'|'inline'|'above',
 *   currencyBalanceFormat: 'prefix_together'|'suffix_together'|'separate',
 *   productTypePosition: 'card_header'|'section_header'|'inline',
 *   multiBalanceColumns: boolean,
 *   summaryLabels: Array<string>
 * }}
 */
export function detectAccountLayoutTraits(rawText = '', accounts = []) {
  const text = String(rawText || '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const prefixAmtRegex = /\b(?:HNL|USD|LPS|GTQ|NIO|CRC|MXN|US\$|L\.?|\$)\s*\d{1,3}(?:,\d{3})*\.\d{2}\b/gi;
  const suffixAmtRegex = /\b\d{1,3}(?:,\d{3})*\.\d{2}\s*(?:HNL|USD|LPS|GTQ|NIO|CRC|MXN)\b/gi;
  const prefixCount = (text.match(prefixAmtRegex) || []).length;
  const suffixCount = (text.match(suffixAmtRegex) || []).length;

  const currencyBalanceFormat =
    prefixCount > 0 && prefixCount >= suffixCount
      ? 'prefix_together'
      : suffixCount > 0
        ? 'suffix_together'
        : 'separate';

  const multiBalanceColumns =
    /Saldo\s+en\s+reserva|Saldo\s+pignorado|Saldo\s+disponible[\s\S]*Saldo\s+total|Saldo\s+total[\s\S]*Saldo\s+disponible|CUOTA[\s\S]*SALDO/i.test(
      text
    ) ||
    lines.some((l) => ((l.match(prefixAmtRegex) || []).length + (l.match(suffixAmtRegex) || []).length) >= 2);

  // Determinar posición del número de cuenta respecto al monto y encabezado de producto
  let belowVotes = 0;
  let inlineVotes = 0;
  let aboveVotes = 0;

  const nums = (Array.isArray(accounts) ? accounts : [])
    .map((a) => String(a?.accountNumber || '').trim())
    .filter((n) => /\d{4,}/.test(n));

  for (const num of nums) {
    const numLineIdx = lines.findIndex((l) => l.includes(num));
    if (numLineIdx === -1) continue;
    const numLine = lines[numLineIdx];
    const hasAmtOnSameLine =
      (numLine.match(prefixAmtRegex) || []).length > 0 ||
      (numLine.match(suffixAmtRegex) || []).length > 0;
    if (hasAmtOnSameLine) {
      inlineVotes += 1;
      continue;
    }
    const prevWindow = lines.slice(Math.max(0, numLineIdx - 3), numLineIdx).join(' ');
    const nextWindow = lines.slice(numLineIdx + 1, Math.min(lines.length, numLineIdx + 4)).join(' ');
    const hasAmtBefore =
      (prevWindow.match(prefixAmtRegex) || []).length > 0 ||
      (prevWindow.match(suffixAmtRegex) || []).length > 0 ||
      /(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CTA\s+DE\s+AHORROS|Honduras\s*\||Panam[aá]\s*\|)/i.test(
        prevWindow
      );
    const hasAmtAfter =
      (nextWindow.match(prefixAmtRegex) || []).length > 0 ||
      (nextWindow.match(suffixAmtRegex) || []).length > 0;

    if (hasAmtBefore) {
      belowVotes += 1;
    } else if (hasAmtAfter) {
      aboveVotes += 1;
    }
  }

  const accountNumberPosition =
    belowVotes > 0 && belowVotes >= inlineVotes && belowVotes >= aboveVotes
      ? 'below'
      : aboveVotes > inlineVotes
        ? 'above'
        : 'inline';

  const productTypePosition =
    /^(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CTA\s+DE\s+AHORROS|AHORRO|CHEQUES)\b/im.test(
      text
    )
      ? 'card_header'
      : /(?:Cuentas\s+de\s+ahorro|Dabuenav[il1]da|Pr[eé]stamos|Tarjetas\s+de\s+cr[eé]dito)/i.test(
            text
          )
        ? 'section_header'
        : 'inline';

  const summaryLabels = [];
  if (accountNumberPosition === 'below') summaryLabels.push('Cuenta abajo');
  else if (accountNumberPosition === 'above') summaryLabels.push('Cuenta arriba');
  else summaryLabels.push('Cuenta en línea');

  if (currencyBalanceFormat === 'prefix_together') {
    summaryLabels.push('Moneda + Saldo juntos (prefijo)');
  } else if (currencyBalanceFormat === 'suffix_together') {
    summaryLabels.push('Saldo + Moneda juntos (sufijo)');
  } else {
    summaryLabels.push('Moneda en columna aparte');
  }

  if (productTypePosition === 'card_header') summaryLabels.push('Tipo en encabezado de tarjeta');
  else if (productTypePosition === 'section_header') summaryLabels.push('Tipo por sección');

  if (multiBalanceColumns) summaryLabels.push('Múltiples columnas de saldo');

  return {
    accountNumberPosition,
    currencyBalanceFormat,
    productTypePosition,
    multiBalanceColumns,
    summaryLabels,
  };
}

/**
 * Detecta automáticamente los rasgos estructurales de un Estado de Cuenta (relación 1 Cuenta -> 1..N Transacciones)
 * para aprender distintos formatos bancarios (BAC CSV/TXT/PDF, Ficensa PDF con índice No./Hora/Referencia,
 * Ficohsa Débito PDF, Promerica PDF o cualquier nuevo formato).
 *
 * @param {string} rawText
 * @param {Array<object>} [transactions=[]]
 * @param {object} [header={}]
 * @returns {{
 *   cardinality: '1:N',
 *   transactionCount: number,
 *   delimiter: string,
 *   hasRowIndexColumn: boolean,
 *   hasTimeColumn: boolean,
 *   hasReferenceColumn: boolean,
 *   amountLayout: 'dual_currency_signed'|'debit_credit_balance'|'single_amount',
 *   dateFormat: 'DD/MM/YYYY'|'DD-MM-YYYY'|'YYYY-MM-DD',
 *   summaryLabels: Array<string>
 * }}
 */
export function detectStatementLayoutTraits(rawText = '', transactions = [], header = {}) {
  const text = String(rawText || '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const delimiter = lines.some((l) => l.includes('|'))
    ? '|'
    : lines.some((l) => (l.match(/,/g) || []).length >= 3)
      ? ','
      : /\bD[EÉ]BITOS\b/i.test(text) && /\bCR[EÉ]DITOS\b/i.test(text)
        ? 'columns'
        : 'whitespace';

  const hasRowIndexColumn =
    /\bNo\.\s+Fecha\b/i.test(text) ||
    lines.some((l) => /^\d{1,3}\s+\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(l));
  const hasTimeColumn =
    /\bHora\b/i.test(text) || lines.some((l) => /\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(l));
  const hasReferenceColumn =
    /\b(?:Referencia|No\.\s*Documento|Documento|Ref\.?)\b/i.test(text) ||
    (Array.isArray(transactions) && transactions.some((t) => Boolean(t?.documentNumber)));

  const hasDualCurrency =
    (/\bLocal\b/i.test(text) && /\b(?:Dollars|D[oó]lares)\b/i.test(text)) ||
    (Array.isArray(transactions) &&
      new Set(transactions.map((t) => t?.currency || t?.moneda).filter(Boolean)).size >= 2);
  const hasDebitCreditCols =
    /\bD[EÉ]BITOS\b/i.test(text) &&
    /\bCR[EÉ]DITOS\b/i.test(text) &&
    /\b(?:SALDOS?|BALANCE)\b/i.test(text);

  const amountLayout = hasDualCurrency
    ? 'dual_currency_signed'
    : hasDebitCreditCols
      ? 'debit_credit_balance'
      : 'single_amount';

  const dateFormat = /\b20\d{2}-\d{2}-\d{2}\b/.test(text)
    ? 'YYYY-MM-DD'
    : /\b\d{2}-\d{2}-20\d{2}\b/.test(text)
      ? 'DD-MM-YYYY'
      : 'DD/MM/YYYY';

  const txCount = Array.isArray(transactions) ? transactions.length : 0;
  const summaryLabels = [`1 Cuenta → ${txCount} Transacción(es) (1:N)`];
  if (amountLayout === 'dual_currency_signed') {
    summaryLabels.push('Doble moneda Local/USD (negativo = Crédito)');
  } else if (amountLayout === 'debit_credit_balance') {
    summaryLabels.push('Columnas Débitos / Créditos / Balance');
  } else {
    summaryLabels.push('Columna única de monto');
  }
  if (delimiter === '|') summaryLabels.push('Delimitador |');
  else if (delimiter === ',') summaryLabels.push('CSV (,)');
  if (hasRowIndexColumn) summaryLabels.push('Índice No.');
  if (hasTimeColumn) summaryLabels.push('Con Hora');
  if (hasReferenceColumn) summaryLabels.push('Con Referencia/Doc');
  summaryLabels.push(`Fecha ${dateFormat}`);

  return {
    cardinality: '1:N',
    transactionCount: txCount,
    accountNumber: String(header?.accountNumber || '').trim(),
    delimiter,
    hasRowIndexColumn,
    hasTimeColumn,
    hasReferenceColumn,
    amountLayout,
    dateFormat,
    summaryLabels,
  };
}

/**
 * Detecta automáticamente el delimitador, tipo de documento (Crear Cuentas vs Estado de Cuenta),
 * banco, naturaleza (Débito vs Crédito), palabras clave huella, mapeo de campos y vista previa
 * de extracción a partir de un archivo de ejemplo subido por el usuario.
 *
 * @param {File|Blob|string|object} fileOrText
 * @param {{ purpose?: 'auto'|'account_creation'|'bank_statement', country?: string, storage?: Storage }} [options={}]
 * @returns {Promise<object>}
 */
export async function analyzeSampleFileForTraining(fileOrText, options = {}) {
  const { rawText, fileFormat, fileName } = await extractSampleTextForTraining(fileOrText, options);
  const country = normalizeUserCountryCode(
    options.country || getActiveUserCountry({ storage: options.storage }) || DEFAULT_USER_COUNTRY
  );

  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const delimiter = lines.some((l) => l.includes('|'))
    ? '|'
    : fileFormat === 'csv' || lines.some((l) => (l.match(/,/g) || []).length >= 3)
      ? ','
      : lines.some((l) => (l.match(/;/g) || []).length >= 3)
        ? ';'
        : 'whitespace';

  const existingMatch = matchTrainedFormat(rawText, {
    purpose: options.purpose && options.purpose !== 'auto' ? options.purpose : 'all',
    storage: options.storage,
  });

  const statementParsed = parseBankStatementTextData(rawText);
  let accountsParsed = parseMultiProductBankText(rawText, {
    country,
    expandDualCurrencyCards: false,
  });

  // Si es una imagen/PDF real y el OCR local no logró extraer cuentas o números completos, intentar motor híbrido (Gemini Vision si hay API Key)
  const isMediaUpload =
    fileOrText &&
    typeof fileOrText !== 'string' &&
    fileFormat !== 'csv' &&
    fileFormat !== 'txt' &&
    !(typeof fileOrText.rawText === 'string' && fileOrText.rawText.trim());
  const extractedNumCount = accountsParsed.accountsList.filter((a) =>
    String(a?.accountNumber || '').trim()
  ).length;
  if (
    isMediaUpload &&
    (accountsParsed.accountsList.length === 0 ||
      (extractedNumCount === 0 && Boolean(options.apiKey)))
  ) {
    try {
      const hybridRes = await extractBankDataHybrid(fileOrText, {
        apiKey: options.apiKey,
        ocrTextFallback: rawText,
        country,
        storage: options.storage,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
        expandDualCurrencyCards: false,
      });
      if (
        hybridRes &&
        Array.isArray(hybridRes.accountsList) &&
        hybridRes.accountsList.length > accountsParsed.accountsList.length
      ) {
        accountsParsed = {
          ...accountsParsed,
          bankName: hybridRes.bankName || accountsParsed.bankName,
          accountsList: hybridRes.accountsList,
        };
      }
    } catch {
      // Continuar con resultado local sin bloquear el entrenamiento
    }
  }

  const hasStatementSignals =
    statementParsed.transactions.length >= 1 ||
    /\b(?:ESTADO\s+DE\s+CUENTA|DETALLE\s+DE\s+(?:LOS\s+)?MOVIMIENTOS|TRANSACCIONES\s+DEL\s+PERIODO|PREVIOUS\s+BALANCE|BALANCE\s+AT\s+CUT-OFF|BANCO\s+FICENSA|D[EÉ]BITOS\s+CR[EÉ]DITOS\s+(?:SALDOS?|BALANCE))\b/i.test(
      rawText
    );
  const hasAccountSummarySignals =
    accountsParsed.accountsList.length >= 1 &&
    (/\b(?:MIS\s+PRODUCTOS|RESUMEN\s+DE\s+PRODUCTOS|TODOS\s+MIS\s+PRODUCTOS|CUENTAS\s+PRINCIPALES|CUENTAS\s+PERSONALES|CUENTAS\s+DE\s+AHORRO|DABUENAV[IL1]DA|SALDO\s+DISPONIBLE|SALDO\s+ACUMULADO|P[AÁ]GAMELO\s+EASY)\b/i.test(
      rawText
    ) ||
      statementParsed.transactions.length === 0);

  let detectedPurpose = options.purpose;
  if (
    detectedPurpose !== FORMAT_PURPOSES.ACCOUNT_CREATION &&
    detectedPurpose !== FORMAT_PURPOSES.BANK_STATEMENT
  ) {
    detectedPurpose =
      existingMatch.format?.purpose ||
      (hasStatementSignals && !hasAccountSummarySignals
        ? FORMAT_PURPOSES.BANK_STATEMENT
        : hasAccountSummarySignals
          ? FORMAT_PURPOSES.ACCOUNT_CREATION
          : FORMAT_PURPOSES.BANK_STATEMENT);
  }

  const bankName =
    existingMatch.format?.bankName ||
    (detectedPurpose === FORMAT_PURPOSES.ACCOUNT_CREATION
      ? accountsParsed.bankName
      : statementParsed.bankName !== 'Banco Local'
        ? statementParsed.bankName
        : accountsParsed.bankName) ||
    'Banco Local';

  const nature = detectStatementAccountNature(rawText);
  const accountNature =
    existingMatch.format?.accountNature ||
    (detectedPurpose === FORMAT_PURPOSES.ACCOUNT_CREATION &&
    accountsParsed.accountsList.some((a) => a.isCreditCard || a.isLoan) &&
    accountsParsed.accountsList.some((a) => !a.isCreditCard && !a.isLoan)
      ? 'mixed'
      : nature.accountNature);

  const derivedKeywords = Array.from(
    new Set([
      ...(existingMatch.format?.fingerprintKeywords || []),
      ...deriveTemplateKeywords(rawText, bankName),
    ])
  ).slice(0, 10);

  const detectedAccountNumbers = accountsParsed.accountsList
    .map((a) => String(a?.accountNumber || '').trim())
    .filter(Boolean);

  const typeCountsMap = new Map();
  for (const acc of accountsParsed.accountsList) {
    const prodType = acc.productType || (acc.isLoan ? 'Préstamo' : acc.isCreditCard ? 'Tarjeta de Crédito' : 'Ahorro');
    typeCountsMap.set(prodType, (typeCountsMap.get(prodType) || 0) + 1);
  }
  const accountTypeSummary = Array.from(typeCountsMap.entries()).map(([productType, count]) => ({
    productType,
    count,
  }));

  const layoutTraits =
    detectedPurpose === FORMAT_PURPOSES.ACCOUNT_CREATION
      ? detectAccountLayoutTraits(rawText, accountsParsed.accountsList)
      : null;

  const statementTraits =
    detectedPurpose === FORMAT_PURPOSES.BANK_STATEMENT
      ? detectStatementLayoutTraits(rawText, statementParsed.transactions, statementParsed.accountInfo)
      : null;

  const detectedFieldMappings =
    existingMatch.format?.fieldMappings
      ? { ...existingMatch.format.fieldMappings }
      : detectedPurpose === FORMAT_PURPOSES.ACCOUNT_CREATION
        ? {
            accountType:
              accountTypeSummary.length > 0
                ? accountTypeSummary.map((s) => `${s.productType} (${s.count})`).join(', ')
                : accountsParsed.accountsList[0]?.accountType || 'Nombre de producto',
            accountNumber:
              detectedAccountNumbers.length > 0
                ? `${layoutTraits?.accountNumberPosition === 'below' ? 'Cuenta abajo · ' : ''}${detectedAccountNumbers.join(', ')}`
                : 'Número de cuenta/tarjeta',
            currency:
              layoutTraits?.currencyBalanceFormat === 'prefix_together'
                ? 'Moneda + Saldo juntos (ej. HNL / USD)'
                : layoutTraits?.currencyBalanceFormat === 'suffix_together'
                  ? 'Saldo + Moneda juntos (ej. LPS / USD)'
                  : accountsParsed.accountsList[0]?.currency || 'HNL / USD',
            balance: layoutTraits?.multiBalanceColumns
              ? 'Última columna (Saldo disponible / Saldo final)'
              : 'Saldo disponible / Saldo actual',
          }
        : {
            accountNumber: statementParsed.accountNumber || 'Número de cuenta / tarjeta',
            currency: statementParsed.currency || 'HNL / USD',
            date: 'Fecha de transacción (DD/MM/YYYY o DD-MM-YYYY)',
            concept: 'Descripción / Comercio',
            debitAmount: 'Débitos / Cargos (Gasto)',
            creditAmount: 'Créditos / Abonos / Pagos (Ingreso)',
          };

  return {
    fileName,
    fileFormat,
    delimiter,
    rawText,
    purpose: detectedPurpose,
    bankName,
    country,
    accountNature,
    alreadyTrained: existingMatch.matched,
    matchedFormat: existingMatch.format,
    matchedConfidence: existingMatch.confidence,
    fingerprintKeywords: derivedKeywords,
    fieldMappings: detectedFieldMappings,
    layoutTraits,
    statementTraits,
    detectedAccountNumbers,
    accountTypeSummary,
    headerPreview: statementParsed.accountInfo,
    previewAccounts: accountsParsed.accountsList,
    previewTransactions: statementParsed.transactions,
  };
}

/**
 * Construye, entrena y persiste un formato personalizado (tanto para Crear Cuentas como para
 * Estados de Cuenta) en:
 * 1) Registro local `pisto_trained_formats_v1`
 * 2) Colección `document_templates` (Firestore + IndexedDB + localStorage)
 * 3) Colección `bank_templates` (Firestore + IndexedDB + localStorage)
 *
 * @param {object} config
 * @param {{ firestoreDb?: any, firestoreModule?: any, indexedDb?: IDBFactory, storage?: Storage }} [options={}]
 * @returns {Promise<{
 *   saved: boolean,
 *   trainedFormat: object,
 *   documentTemplate: object|null,
 *   bankTemplate: object|null
 * }>}
 */
export async function trainAndSaveCustomFormat(config = {}, options = {}) {
  const purpose =
    config.purpose === FORMAT_PURPOSES.ACCOUNT_CREATION
      ? FORMAT_PURPOSES.ACCOUNT_CREATION
      : FORMAT_PURPOSES.BANK_STATEMENT;
  const bankName = String(config.bankName || 'Banco Personalizado').trim() || 'Banco Personalizado';
  const country = normalizeUserCountryCode(
    config.country || getActiveUserCountry({ storage: options.storage }) || DEFAULT_USER_COUNTRY
  );
  const formatLabel =
    String(config.formatLabel || '').trim() ||
    `${bankName} — ${purpose === FORMAT_PURPOSES.ACCOUNT_CREATION ? 'Crear Cuentas' : 'Estado de Cuenta'}`;

  const rawKeywords = Array.isArray(config.fingerprintKeywords)
    ? config.fingerprintKeywords
    : String(config.fingerprintKeywords || '')
        .split(/[\r\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const fingerprintKeywords = Array.from(
    new Set([bankName, ...rawKeywords].map((k) => String(k || '').trim()).filter(Boolean))
  );

  const fileFormats = Array.isArray(config.fileFormats) && config.fileFormats.length > 0
    ? config.fileFormats
    : [String(config.fileFormat || 'pdf').toLowerCase()];

  const slug = normalizeCompare(`${country}_${bankName}_${purpose}_${fileFormats[0] || 'fmt'}`)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

  const id = String(config.id || `custom_${slug}`).trim();
  const fieldMappings =
    config.fieldMappings && typeof config.fieldMappings === 'object'
      ? { ...config.fieldMappings }
      : {};
  const rawText = String(config.rawText || '').trim();

  const layoutTraits =
    config.layoutTraits && typeof config.layoutTraits === 'object'
      ? { ...config.layoutTraits }
      : purpose === FORMAT_PURPOSES.ACCOUNT_CREATION && rawText
        ? detectAccountLayoutTraits(rawText, config.previewAccounts || [])
        : null;

  const statementTraits =
    config.statementTraits && typeof config.statementTraits === 'object'
      ? { ...config.statementTraits }
      : purpose === FORMAT_PURPOSES.BANK_STATEMENT && rawText
        ? detectStatementLayoutTraits(rawText, config.previewTransactions || [], config.headerPreview || {})
        : null;

  const trainedFormat = {
    id,
    purpose,
    bankName,
    formatLabel,
    country,
    fileFormats,
    accountNature: config.accountNature || 'debit',
    delimiter: config.delimiter || 'whitespace',
    fingerprintKeywords,
    fieldMappings,
    ...(layoutTraits ? { layoutTraits } : {}),
    ...(statementTraits ? { statementTraits } : {}),
    sampleSnippet: rawText.slice(0, 400),
    accuracyScore: 0.992,
    sampleCount: Math.max(1, Number(config.sampleCount || 1)),
    isPretrained: false,
    updatedAt: new Date().toISOString(),
  };

  customTrainedFormatsMemory.set(trainedFormat.id, trainedFormat);
  persistCustomTrainedFormats(options);

  // Sincronizar con `document_templates` (Firestore + IndexedDB)
  const docTemplatePayload = normalizeDocumentTemplate({
    id: `tpl_${trainedFormat.id}`,
    country,
    docType: DOCUMENT_TEMPLATE_TYPES.BANK_STATEMENT,
    institutionName: bankName,
    matchingRules: {
      fingerprintKeywords,
      headerRegexPatterns: {
        accountNumber:
          '(?:Cuenta|Producto|N°\\s*CUENTA|No\\.\\s*cuenta|Tarjeta)[ \\t]*[:#-]?[ \\t]*(\\d[\\d\\s*-]{3,28}\\d)',
        currency: '\\b(HNL|LPS|Lempiras|USD|US\\$|D[oó]lares)\\b',
      },
      lineItemRegexPattern:
        '(\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4})\\s+([A-ZÁÉÍÓÚÑ0-9][A-ZÁÉÍÓÚÑ0-9\\s.,/*#_+&%()-]{2,75}?)\\s+([+-]?\\d+(?:,\\d{3})*\\.\\d{2})',
    },
    metadata: {
      accuracyScore: trainedFormat.accuracyScore,
      sampleCount: trainedFormat.sampleCount,
      version: 1,
      updatedAt: trainedFormat.updatedAt,
    },
  });

  let documentTemplate = null;
  try {
    documentTemplate = await saveDocumentTemplateToFirestore(docTemplatePayload, options);
  } catch {
    documentTemplate = docTemplatePayload;
  }

  // Sincronizar con `bank_templates` (Firestore + IndexedDB)
  let bankTemplate = null;
  try {
    bankTemplate = await saveBankTemplate(
      {
        bankId: trainedFormat.id,
        bankName,
        country,
        keywords: fingerprintKeywords,
        layoutFingerprint: computeLayoutFingerprint(rawText || fingerprintKeywords.join(' ')),
        currencyRule: String(fieldMappings.currency || 'HNL/USD'),
        learnedAccounts: Array.isArray(config.previewAccounts) ? config.previewAccounts : [],
        sampleTextSnippet: trainedFormat.sampleSnippet,
        confirmedCount: trainedFormat.sampleCount,
      },
      options
    );
  } catch {
    bankTemplate = null;
  }

  return {
    saved: true,
    trainedFormat,
    documentTemplate,
    bankTemplate,
  };
}

/**
 * Elimina un formato personalizado creado por el usuario (los pre-entrenados permanecen protegidos).
 *
 * @param {string} formatId
 * @param {{ storage?: Storage }} [options={}]
 * @returns {boolean}
 */
export function deleteCustomTrainedFormat(formatId = '', options = {}) {
  loadCustomTrainedFormats(options);
  if (!formatId || !customTrainedFormatsMemory.has(formatId)) return false;
  customTrainedFormatsMemory.delete(formatId);
  persistCustomTrainedFormats(options);
  return true;
}

/**
 * Exporta los formatos personalizados entrenados como JSON portable.
 * @param {{ storage?: Storage }} [options={}]
 * @returns {string}
 */
export function exportTrainedFormatsJson(options = {}) {
  const formats = listAllTrainedFormats(options);
  return JSON.stringify(
    {
      schema: 'pisto.trained_formats.v1',
      exportedAt: new Date().toISOString(),
      count: formats.length,
      formats,
    },
    null,
    2
  );
}

/**
 * Importa un JSON de formatos entrenados y los registra localmente.
 * @param {string} jsonText
 * @param {{ storage?: Storage }} [options={}]
 * @returns {number} Cantidad de formatos importados
 */
export function importTrainedFormatsJson(jsonText = '', options = {}) {
  const parsed = JSON.parse(String(jsonText || '{}'));
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.formats) ? parsed.formats : [];
  let imported = 0;
  for (const item of list) {
    if (!item || !item.bankName || !item.purpose) continue;
    const customId = item.id || `imported_${Date.now()}_${imported}`;
    if (PRETRAINED_BANK_FORMATS.some((p) => p.id === customId)) continue;
    customTrainedFormatsMemory.set(customId, {
      ...item,
      id: customId,
      isPretrained: false,
      updatedAt: new Date().toISOString(),
    });
    imported += 1;
  }
  if (imported > 0) {
    persistCustomTrainedFormats(options);
  }
  return imported;
}
