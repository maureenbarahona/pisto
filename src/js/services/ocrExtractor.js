/**
 * @fileoverview Motor Híbrido de Extracción de Cuentas Bancarias (`src/js/services/ocrExtractor.js`).
 *
 * combina Tesseract.js (OCR de código abierto local) con Gemini 2.5 Flash Vision para procesar
 * cualquier formato bancario (imágenes o PDF) en cuentas de ahorro, débito/cheques, tarjetas de
 * crédito (incluyendo doble saldo HNL/USD) y préstamos:
 *
 * 1. Etapa Primaria (Motor Local Open-Source - Local-First, Costo API $0):
 *    - Ejecuta Tesseract.js (y PDF.js para PDFs) localmente en el navegador.
 *    - Compara el texto extraído contra los patrones y huellas en `bank_templates`
 *      (IndexedDB `bank_templates_local` / Firestore `bank_templates`).
 *    - Extrae: Nombre del Banco (`bankName`), Número de Cuenta/Tarjeta (`accountNumber`),
 *      Moneda (`HNL`/`USD`), Saldo/Monto (`currentBalance`) y Tipo de Producto
 *      (`productType`: `Ahorro`, `Cheques`, `Tarjeta de Crédito`, `Préstamo`).
 *
 * 2. Etapa Secundaria (Fallback con Gemini 2.5 Flash Vision API):
 *    - Si la confianza del OCR local es baja o el formato es totalmente nuevo,
 *      envía la imagen/PDF a la API de Gemini 2.5 Flash (`gemini-2.5-flash`).
 *    - Fuerza una respuesta estructurada en JSON con los arreglos `accountsList` y `transactionsList`.
 *
 * 3. Soporte Multiproducto y Multicuenta + Sanitización Estricta:
 *    - Soporta cuentas individuales, listas de movimientos y resúmenes de productos por lote
 *      (ahorros, cheques, tarjetas de crédito con doble saldo HNL/USD y préstamos).
 *    - Sanitización estricta de montos numéricos eliminando comas de miles `,` antes de parsear
 *      (ej. `"3,901.33"` -> `3901.33`).
 *
 * 4. Reglas del Stack:
 *    - JavaScript Vanilla (ESNext) puro, cero llamadas a `console.log`.
 */

import {
  cleanAmount,
  cleanMobileUiText,
  isMobileUiNoiseLine,
  normalizeScanDateToIso,
  normalizeScanCurrency,
  normalizeAccountOrCardNumber,
  classifyTransactionType,
} from '../../../public/js/schemas/accountScan.js';
import {
  BANK_TEMPLATES_COLLECTION,
  BANK_TEMPLATES_LOCAL_STORE,
  normalizeTemplateCurrency,
  computeLayoutFingerprint,
  filterBankTemplatesByCountry,
  fetchBankTemplatesFromFirestore,
  getAllLocalBankTemplates,
  extractOfflineWithLearnedTemplates,
  buildFewShotPromptWithTemplates,
  learnBankTemplateFromConfirmation,
} from './templateLearner.js';
import {
  DEFAULT_USER_COUNTRY,
  normalizeUserCountryCode,
  getCountryRegionalConfig,
  getActiveUserCountry,
} from './user.js';
import { detectCountryTaxAndCurrency } from './bankTemplateMatcher.js';

export const GEMINI_VISION_MODEL = 'gemini-2.5-flash';
export const GEMINI_VISION_FALLBACK_MODEL = 'gemini-1.5-flash';
export const DEFAULT_OCR_CONFIDENCE_THRESHOLD = 65;

export const BANK_PRODUCT_TYPES = Object.freeze({
  DEBIT: 'Débito',
  SAVINGS: 'Ahorro',
  CERTIFICATE: 'Certificado',
  SCHEDULED_SAVINGS: 'Ahorro Programado',
  INVESTMENT: 'Inversión',
  CHECKING: 'Cheques',
  CREDIT_CARD: 'Tarjeta de Crédito',
  LOAN: 'Préstamo',
  CASH: 'Efectivo / Billetera',
});

export const BANK_PRODUCT_TYPE_OPTIONS = Object.freeze([
  Object.freeze({ value: BANK_PRODUCT_TYPES.DEBIT, label: '🏦 Débito', accountType: 'bank' }),
  Object.freeze({ value: BANK_PRODUCT_TYPES.SAVINGS, label: '💰 Ahorro', accountType: 'bank' }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.CERTIFICATE,
    label: '📜 Certificado / Depósito a Plazo',
    accountType: 'savings',
  }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS,
    label: '🎯 Ahorro Programado',
    accountType: 'savings',
  }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.INVESTMENT,
    label: '📈 Inversión',
    accountType: 'savings',
  }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.CHECKING,
    label: '🧾 Cheques / Corriente',
    accountType: 'bank',
  }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.CREDIT_CARD,
    label: '💳 Tarjeta de Crédito',
    accountType: 'card',
  }),
  Object.freeze({ value: BANK_PRODUCT_TYPES.LOAN, label: '🏛️ Préstamo', accountType: 'debt' }),
  Object.freeze({
    value: BANK_PRODUCT_TYPES.CASH,
    label: '💵 Efectivo / Billetera',
    accountType: 'cash',
  }),
]);

/**
 * Sanitiza estrictamente un monto numérico eliminando comas de miles `,` y símbolos monetarios
 * para evitar recortar cifras (ej. de `"3,901.33"` a `3901.33`).
 *
 * @param {string|number|null|undefined} rawValue
 * @returns {number}
 */
export function sanitizeNumericAmount(rawValue) {
  return cleanAmount(rawValue);
}

/**
 * Devuelve la representación en cadena limpia sin comas de miles (ej. `"3,901.33"` -> `"3901.33"`).
 *
 * @param {string|number|null|undefined} rawValue
 * @returns {string}
 */
export function sanitizeNumericAmountString(rawValue) {
  const numeric = cleanAmount(rawValue);
  return numeric.toFixed(2);
}

/**
 * Clasifica el Tipo de Producto bancario en una de las 4 categorías canónicas:
 * `Ahorro`, `Cheques`, `Tarjeta de Crédito` o `Préstamo`.
 *
 * @param {string} rawTypeOrLine
 * @param {string} [accountNumber='']
 * @returns {{
 *   productType: 'Ahorro' | 'Cheques' | 'Tarjeta de Crédito' | 'Préstamo',
 *   productKey: 'savings' | 'checking' | 'credit_card' | 'loan',
 *   isCreditCard: boolean,
 *   isLoan: boolean
 * }}
 */
export function classifyBankProductType(rawTypeOrLine = '', accountNumber = '') {
  const combined = `${String(rawTypeOrLine || '')} ${String(accountNumber || '')}`.toLowerCase();
  const digits = String(accountNumber || '').replace(/\D+/g, '');

  if (
    /\b(?:pr[eé]stamo|prestamos|cr[eé]dito\s+hipotecario|cr[eé]dito\s+personal|cr[eé]dito\s+fiduciario|cr[eé]dito\s+veh[ií]culo|cr[eé]dito\s+automotriz|extrafinanciamiento|financiamiento|hipoteca|hipotecario|fondos\s+rap|auto\s+0\s+pago|loan)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.LOAN,
      productKey: 'loan',
      isCreditCard: false,
      isLoan: true,
    };
  }

  if (
    /\b(?:certificado(?:\s+de\s+dep[oó]sito)?|dabuenav[il1]da|t\/capitalizaci|capitalizaci[oó]?n?|dep[oó]sito\s+a\s+plazo|plazo\s+fijo|cdp)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.CERTIFICATE,
      productKey: 'certificate',
      isCreditCard: false,
      isLoan: false,
    };
  }

  if (
    /\b(?:ahorro\s+programado|plan\s+de\s+ahorro|ahorro\s+navide[ñn]o|meta\s+de\s+ahorro)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.SCHEDULED_SAVINGS,
      productKey: 'scheduled_savings',
      isCreditCard: false,
      isLoan: false,
    };
  }

  if (
    !/\bcuentas?\s+de\s+ahorros?\b|\bahorro\b/i.test(combined) &&
    /\b(?:cuenta\s+de\s+inversi[oó]n|inversi[oó]n\s+tradicional|inversi[oó]n|inversion)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.INVESTMENT,
      productKey: 'investment',
      isCreditCard: false,
      isLoan: false,
    };
  }

  if (
    /\b(?:tarjeta\s+de\s+d[eé]bito|(?:visa|mastercard)\s+d[eé]bito|cuenta\s+de\s+d[eé]bito|^d[eé]bito$)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.DEBIT,
      productKey: 'debit',
      isCreditCard: false,
      isLoan: false,
    };
  }

  if (
    /\b(?:efectivo|billetera|cash|tigo\s+money|tengo|dilo|kash)\b/i.test(combined)
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.CASH,
      productKey: 'cash',
      isCreditCard: false,
      isLoan: false,
    };
  }

  if (
    /\b(?:tarjeta\s+de\s+cr[eé]dito|tarjetas\s+de\s+cr[eé]dito|tarjeta\s+personales|hn\s*-\s*tarjeta|american\s+express|amex|mastercard|mcard|visa|credomatic\s+card|cashback|lifemiles|blue\s+amex)\b/i.test(
      combined
    ) ||
    (digits.length === 4 && !/\b(?:cuenta|ahorro|cheque|pr[eé]stamo|d[eé]bito|inversi[oó]n)\b/i.test(combined))
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.CREDIT_CARD,
      productKey: 'credit_card',
      isCreditCard: true,
      isLoan: false,
    };
  }

  if (
    /\b(?:cheques?|cuenta\s+corriente|corriente|checking|negocio\s+lempiras|negocio\s+d[oó]lares|cuenta\s+de\s+cheques)\b/i.test(
      combined
    )
  ) {
    return {
      productType: BANK_PRODUCT_TYPES.CHECKING,
      productKey: 'checking',
      isCreditCard: false,
      isLoan: false,
    };
  }

  return {
    productType: BANK_PRODUCT_TYPES.SAVINGS,
    productKey: 'savings',
    isCreditCard: false,
    isLoan: false,
  };
}

export const HYBRID_ACCOUNT_ITEM_JSON_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    bankName: {
      type: 'STRING',
      description: 'Nombre del banco detectado (ej. "BAC Credomatic", "Banco Atlántida", "Banco Promerica", "Ficohsa", "Banpaís")',
    },
    accountNumber: {
      type: 'STRING',
      description: 'Número completo de cuenta/préstamo o últimos 4 dígitos en tarjeta de crédito',
    },
    accountType: {
      type: 'STRING',
      description: 'Nombre descriptivo del producto (ej. "CUENTA DE AHORRO SOS", "HN - CUENTA BANCARIA", "AMERICAN EXPRESS", "Préstamo Personal")',
    },
    productType: {
      type: 'STRING',
      enum: [
        'Débito',
        'Ahorro',
        'Certificado',
        'Ahorro Programado',
        'Inversión',
        'Cheques',
        'Tarjeta de Crédito',
        'Préstamo',
        'Efectivo / Billetera',
      ],
      description:
        'Clasificación canónica del producto: "Débito", "Ahorro", "Certificado", "Ahorro Programado", "Inversión", "Cheques", "Tarjeta de Crédito", "Préstamo" o "Efectivo / Billetera"',
    },
    currency: {
      type: 'STRING',
      enum: ['HNL', 'USD'],
      description: 'Moneda en código ISO: "HNL" (Lempiras/LPS/L) o "USD" (Dólares/$)',
    },
    currentBalance: {
      type: 'NUMBER',
      description: 'Saldo o monto numérico Float sin comas de miles (ej. 3901.33)',
    },
    isCreditCard: {
      type: 'BOOLEAN',
      description: 'true si es Tarjeta de Crédito',
    },
    isLoan: {
      type: 'BOOLEAN',
      description: 'true si es Préstamo o Financiamiento',
    },
  },
  required: ['bankName', 'accountNumber', 'accountType', 'productType', 'currency', 'currentBalance'],
});

export const HYBRID_TRANSACTION_ITEM_JSON_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    date: {
      type: 'STRING',
      description: 'Fecha del movimiento en formato YYYY-MM-DD',
    },
    concept: {
      type: 'STRING',
      description: 'Descripción o concepto del movimiento bancario',
    },
    type: {
      type: 'STRING',
      enum: ['income', 'expense'],
      description: '"income" para créditos/depósitos; "expense" para débitos/retiros/compras',
    },
    amount: {
      type: 'NUMBER',
      description: 'Monto numérico Float sin comas de miles (ej. 200.00)',
    },
    currency: {
      type: 'STRING',
      enum: ['HNL', 'USD'],
      description: 'Moneda del movimiento ("HNL" o "USD")',
    },
  },
  required: ['date', 'concept', 'type', 'amount'],
});

export const HYBRID_EXTRACTOR_JSON_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    bankName: {
      type: 'STRING',
      description: 'Nombre del banco principal detectado en el documento',
    },
    accountsList: {
      type: 'ARRAY',
      description: 'Lista estructurada de cuentas bancarias, tarjetas de crédito (incluyendo doble saldo HNL/USD) y préstamos detectados',
      items: HYBRID_ACCOUNT_ITEM_JSON_SCHEMA,
    },
    transactionsList: {
      type: 'ARRAY',
      description: 'Lista estructurada de movimientos o transacciones detectadas en el estado de cuenta o captura',
      items: HYBRID_TRANSACTION_ITEM_JSON_SCHEMA,
    },
  },
  required: ['bankName', 'accountsList', 'transactionsList'],
});

export const HYBRID_EXTRACTOR_SYSTEM_PROMPT = [
  'Eres un motor experto de visión artificial financiera (Gemini 2.5 Flash Vision) especializado en extraer cuentas de ahorro, débito, cheques, tarjetas de crédito y préstamos de cualquier banco (BAC Credomatic, Banco Atlántida, Banco Promerica, Ficohsa, Banpaís, Davivienda, Banco de Occidente, Lafise, Banrural o cualquier institución).',
  '',
  'REGLAS ESTRICTAS DE SALIDA JSON (`accountsList` y `transactionsList` — EXTRACCIÓN COMPLETA DE N ELEMENTOS SIN LÍMITE):',
  '1. Devuelve SIEMPRE un JSON válido con los arreglos `accountsList` y `transactionsList`.',
  '2. PROCESA TODOS LOS BLOQUES Y SECCIONES PRESENTES EN LA IMAGEN O PDF SIN TRUNCAR AL LLEGAR A 2 ELEMENTOS:',
  '   - Lee SIEMPRE el logotipo o encabezado superior de la imagen para identificar el banco (`bankName`, ej. "DAVIVIENDA", "Ficohsa", "Banco Promerica", "BAC Credomatic", "Banco Atlántida").',
  '   - Continúa escaneando TODAS las secciones ("Cuentas de ahorro", "Cuentas personales", "Cuentas bancarias", "Dabuenavida", "Certificados", "Tarjetas personales", "Tarjetas de crédito" y "Préstamos"), agregando CADA fila o bloque encontrado al arreglo `accountsList`.',
  '   - Ejemplo de referencia (Davivienda "Mis productos" - 3 tipos / 4 cuentas en `accountsList`):',
  '     * Sección "Cuentas de ahorro" -> 2 cuentas con `productType: "Ahorro"` y sus números exactos de la columna `N° CUENTA` (ej. `1012048029` y `1780081039`).',
  '     * Sección "Dabuenavida" -> 1 cuenta con `productType: "Certificado"` y su `SALDO ACUMULADO` (omitiendo `CUOTA`).',
  '     * Sección "Préstamos" -> 1 cuenta con `productType: "Préstamo"`, `isLoan: true`, su número de `N° PRÉSTAMO` (ej. `1533044617`) y su `SALDO` (omitiendo `CUOTA`).',
  '   - Ejemplo de referencia (Ficohsa Interbanca / Tarjetas con cuenta abajo y moneda+saldo juntos):',
  '     * Cada tarjeta tiene el TIPO arriba ("CUENTA DE AHORROS"), el alias ("Planilla -NO USAR" / "Personaliza"), país/titular, el número de cuenta ABAJO (ej. `200011910709`, `200017565574`, `00123510733`, `200021559589`) y moneda+saldo juntos ("HNL 0.00", "USD 44.50", "USD 1,561.98", "HNL 4,207.18").',
  '     * Cuando aparezcan múltiples columnas de saldo en la misma tarjeta ("Saldo total", "Saldo en reserva", "Saldo pignorado", "Saldo disponible"), usa el "Saldo disponible" (última columna).',
  '   - Ejemplo de referencia (BAC Credomatic - 5 posiciones completas que DEBEN extraerse en su totalidad):',
  '     1) Cuenta bancaria `726935871` -> L 401.28 HNL',
  '     2) Cuenta bancaria `751666931` -> $ 3,705.95 USD',
  '     3) Negocio Lempiras `758886371` -> L 5,963.18 HNL',
  '     4) Tarjeta AMEX `3244` -> L 8,154.03 HNL (y $ 0.00 USD)',
  '     5) Tarjeta MCARD `0618` -> L 46,852.97 HNL (y $ 11.49 USD)',
  '3. Para cada producto en `accountsList`, extrae:',
  '   - `bankName`: Nombre del banco (leído del banner/encabezado superior).',
  '   - `accountNumber`: Número de cuenta/préstamo completo tal como aparece en la columna `N° CUENTA` / `N° PRÉSTAMO` (o últimos 4 dígitos en tarjeta).',
  '   - `accountType`: Nombre completo del producto.',
  '   - `productType`: Uno de ["Débito", "Ahorro", "Certificado", "Ahorro Programado", "Inversión", "Cheques", "Tarjeta de Crédito", "Préstamo", "Efectivo / Billetera"].',
  '   - `currency`: "HNL" (si dice L, LPS, HNL, Lempiras) o "USD" (si dice $, US$, USD, Dólares).',
  '   - `currentBalance`: Número Float sanitizando obligatoriamente las comas de miles `,` (ej. "3,901.33" -> 3901.33).',
  '4. SOPORTE MULTIPRODUCTO Y DOBLE SALDO (HNL / USD):',
  '   - Si una tarjeta de crédito muestra saldo en Lempiras (HNL/LPS) y en Dólares (USD/$), extrae la tarjeta sin omitir ninguna fila después de "Tarjetas personales" o "Tarjetas de crédito".',
  '   - Si el resumen incluye préstamos ("Préstamo Personal", "Préstamo Hipotecario", "Financiamiento"), clasifícalos con `productType: "Préstamo"` e `isLoan: true`.',
  '5. Si existen movimientos o transacciones, devuélvelos en `transactionsList` con `date` (YYYY-MM-DD), `concept`, `type` ("income"|"expense") y `amount` (Float sin comas).',
].join('\n');

/**
 * Resuelve un nombre de banco a partir de una cadena individual sin mezclar pistas de contexto.
 * @param {string} text
 * @returns {string}
 */
function matchCanonicalBankFromString(text) {
  const lower = String(text ?? '').trim().toLowerCase();
  if (!lower) return '';

  if (lower.includes('atlantida') || lower.includes('atlántida')) return 'Banco Atlántida';
  if (/\bbac\b/.test(lower) || lower.includes('credomatic')) return 'BAC Credomatic';
  if (lower.includes('promerica')) return 'Banco Promerica';
  if (lower.includes('ficohsa')) return 'Banco Ficohsa';
  if (
    lower.includes('banpais') ||
    lower.includes('banpaís') ||
    lower.includes('banco del pais') ||
    lower.includes('banco del país') ||
    lower.includes('pagamelo easy') ||
    lower.includes('págamelo easy') ||
    (lower.includes('soft token') && lower.includes('solicitud de productos'))
  ) {
    return 'Banpaís (Banco del País)';
  }
  if (lower.includes('occidente') || /\b21-\d{3}-\d{6}-\d\b/.test(lower)) {
    return 'Banco de Occidente';
  }
  if (
    lower.includes('davivienda') ||
    /daviv[il1]end|oaviviend|dav[il1]v[il1]en|dabuenav[il1]da|dabuenav|t\/capitalizaci/i.test(lower) ||
    (/alias\s+favorito/i.test(lower) &&
      /saldo\s+disponible|saldo\s+acumulado|pr[oó]ximo\s+pago|s\/libreta|n[°ºo.]?\s*pr[eé]stamo/i.test(lower)) ||
    (/cuenta\s+de\s+inversi[oó]n\s*s\/libreta|inversi[oó]n\s+tradicional/i.test(lower) &&
      /cuentas\s+de\s+ahorro|pr[eé]stamos/i.test(lower))
  ) {
    return 'Davivienda';
  }
  if (lower.includes('lafise')) return 'Banco Lafise';
  if (lower.includes('banrural')) return 'Banrural';
  if (lower.includes('banhcafe') || lower.includes('banhcafé')) {
    return 'Banco Hondureño del Café (Banhcafé)';
  }
  if (lower.includes('azteca')) return 'Banco Azteca';
  if (lower.includes('popular')) return 'Banco Popular';
  if (lower.includes('banhprovi')) return 'Banhprovi';

  if (lower.includes('industrial') || /\bbi\s+en\s+l[ií]nea\b/.test(lower)) {
    return 'Banco Industrial';
  }
  if (lower.includes('g&t') || lower.includes('continental')) {
    return 'Banco G&T Continental';
  }
  if (lower.includes('agricola') || lower.includes('agrícola')) {
    return 'Banco Agrícola';
  }
  if (lower.includes('general')) {
    return 'Banco General';
  }
  if (lower.includes('bbva')) {
    return 'BBVA México';
  }
  if (lower.includes('banorte')) {
    return 'Banorte';
  }

  return '';
}

/**
 * Normaliza el nombre del banco a su nombre canónico o conserva el nombre personalizado,
 * priorizando los bancos de la región seleccionada (`country`).
 *
 * @param {string} rawBank
 * @param {string} [contextHint='']
 * @param {string} [country='']
 * @returns {string}
 */
export function normalizeHybridBankName(rawBank, contextHint = '', country = '') {
  const raw = String(rawBank ?? '').trim();
  const hint = String(contextHint ?? '').trim();
  const targetCountry = normalizeUserCountryCode(country || DEFAULT_USER_COUNTRY);
  const regionalConfig = getCountryRegionalConfig(targetCountry);

  // 1. Si `raw` es un nombre de banco explícito de una sola línea, priorizarlo sin que `contextHint` lo sobreescriba
  if (raw && !/\r?\n/.test(raw) && raw !== hint) {
    const directCanonical = matchCanonicalBankFromString(raw);
    if (directCanonical) return directCanonical;

    const isLikelyBankOrEntityName =
      /\b(?:banco|cooperativa|financiera|billetera|credomatic|banpa[ií]s|ficohsa|davivienda|promerica|lafise|banrural|industrial|continental|banhcaf[eé]|banhprovi|azteca|popular|tigo\s+money|tenge|kash|paypal|efectivo)\b/i.test(
        raw
      );
    if (isLikelyBankOrEntityName) {
      return raw.replace(/\s+/g, ' ').trim();
    }
  }

  const combined = `${raw} ${hint}`.toLowerCase();

  // Priorización regional cuando `country === "HN"` (Atlántida, BAC, Ficohsa, Promerica, Davivienda, Banpaís)
  if (targetCountry === 'HN') {
    if (
      combined.includes('davivienda') ||
      /daviv[il1]end|oaviviend|dav[il1]v[il1]en|dabuenav[il1]da|dabuenav|t\/capitalizaci/i.test(combined) ||
      (/alias\s+favorito/i.test(combined) &&
        /saldo\s+disponible|saldo\s+acumulado|pr[oó]ximo\s+pago|s\/libreta|n[°ºo.]?\s*pr[eé]stamo/i.test(
          combined
        )) ||
      (/cuenta\s+de\s+inversi[oó]n\s*s\/libreta|inversi[oó]n\s+tradicional/i.test(combined) &&
        /cuentas\s+de\s+ahorro|pr[eé]stamos/i.test(combined))
    ) {
      return 'Davivienda';
    }
    if (combined.includes('atlantida') || combined.includes('atlántida')) return 'Banco Atlántida';
    if (
      /\bbac\b/.test(combined) ||
      combined.includes('credomatic') ||
      combined.includes('cuentas personales') ||
      combined.includes('tarjetas personales') ||
      combined.includes('resumen de productos') ||
      /\bhn\s*-\s*(?:cuenta|negocio|tarjeta|american\s+express|mastercard|visa|pr[eé]stamo)/i.test(
        combined
      )
    ) {
      return 'BAC Credomatic';
    }
    if (combined.includes('ficohsa')) return 'Banco Ficohsa';
    if (combined.includes('promerica')) return 'Banco Promerica';
    if (
      combined.includes('banpais') ||
      combined.includes('banpaís') ||
      combined.includes('banco del pais') ||
      combined.includes('banco del país')
    ) {
      return 'Banpaís (Banco del País)';
    }
  }

  if (combined.includes('industrial') || /\bbi\s+en\s+l[ií]nea\b/.test(combined)) {
    return 'Banco Industrial';
  }
  if (combined.includes('banrural')) return 'Banrural';
  if (combined.includes('g&t') || combined.includes('continental')) return 'Banco G&T Continental';
  if (combined.includes('atlantida') || combined.includes('atlántida')) return 'Banco Atlántida';
  if (
    /\bbac\b/.test(combined) ||
    combined.includes('credomatic') ||
    combined.includes('cuentas personales') ||
    combined.includes('tarjetas personales') ||
    combined.includes('resumen de productos') ||
    /\bhn\s*-\s*(?:cuenta|negocio|tarjeta|american\s+express|mastercard|visa|pr[eé]stamo)/i.test(
      combined
    )
  ) {
    return 'BAC Credomatic';
  }
  if (combined.includes('promerica')) return 'Banco Promerica';
  if (combined.includes('ficohsa')) return 'Banco Ficohsa';
  if (
    combined.includes('banpais') ||
    combined.includes('banpaís') ||
    combined.includes('banco del pais') ||
    combined.includes('banco del país')
  ) {
    return 'Banpaís (Banco del País)';
  }
  if (combined.includes('occidente')) return 'Banco de Occidente';
  if (
    combined.includes('davivienda') ||
    /daviv[il1]end|oaviviend|dabuenav[il1]da|dabuenav|t\/capitalizaci/i.test(combined) ||
    (/alias\s+favorito/i.test(combined) &&
      /saldo\s+disponible|saldo\s+acumulado|pr[oó]ximo\s+pago|s\/libreta|n[°ºo.]?\s*pr[eé]stamo/i.test(
        combined
      ))
  ) {
    return 'Davivienda';
  }
  if (combined.includes('lafise')) return 'Banco Lafise';

  if (raw && raw.length >= 3 && !/^\d+$/.test(raw) && !/\n/.test(raw)) {
    return raw.replace(/\s+/g, ' ').trim();
  }

  const customMatch = `${raw}\n${hint}`.match(
    /\b((?:Banco|Cooperativa|Financiera)\s+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9 ]{2,30})/i
  );
  if (customMatch?.[1]) {
    return customMatch[1].replace(/\s+/g, ' ').trim();
  }

  return regionalConfig.priorityBanks?.[0] || 'Banco Atlántida';
}

/**
 * Normaliza un registro de cuenta/producto bancario garantizando sanitización numérica
 * y clasificación de `productType` (`Ahorro`, `Cheques`, `Tarjeta de Crédito`, `Préstamo`).
 *
 * @param {object} rawItem
 * @param {number} [index=0]
 * @param {string} [defaultBankName='']
 */
export function normalizeHybridAccountItem(rawItem = {}, index = 0, defaultBankName = '') {
  const rawType = String(
    rawItem?.accountType || rawItem?.productType || rawItem?.name || 'Cuenta de Ahorro'
  )
    .replace(/\s+/g, ' ')
    .trim();

  const classification = classifyBankProductType(
    `${rawType} ${rawItem?.productType || ''} ${rawItem?.isLoan ? 'Préstamo' : ''} ${rawItem?.isCreditCard ? 'Tarjeta de Crédito' : ''}`,
    rawItem?.accountNumber
  );

  const isCreditCard =
    typeof rawItem?.isCreditCard === 'boolean'
      ? rawItem.isCreditCard
      : classification.isCreditCard;
  const isLoan =
    typeof rawItem?.isLoan === 'boolean' ? rawItem.isLoan : classification.isLoan;

  const productType = isLoan
    ? BANK_PRODUCT_TYPES.LOAN
    : isCreditCard
      ? BANK_PRODUCT_TYPES.CREDIT_CARD
      : rawItem?.productType &&
          Object.values(BANK_PRODUCT_TYPES).includes(rawItem.productType)
        ? rawItem.productType
        : classification.productType;

  const accountNumber = normalizeAccountOrCardNumber(
    rawItem?.accountNumber ?? '',
    isCreditCard ? `Tarjeta de Crédito ${rawType}` : rawType
  );

  const targetCountry = normalizeUserCountryCode(rawItem?.country || DEFAULT_USER_COUNTRY);
  const regionalConfig = getCountryRegionalConfig(targetCountry);
  const currency = normalizeTemplateCurrency(
    rawItem?.currency || regionalConfig.currency || 'HNL',
    targetCountry
  );
  const currentBalance = sanitizeNumericAmount(
    rawItem?.currentBalance ?? rawItem?.balance ?? rawItem?.amount ?? 0
  );
  const bankName = normalizeHybridBankName(
    rawItem?.bankName || defaultBankName,
    rawType,
    targetCountry
  );
  const selected = rawItem?.selected !== undefined ? Boolean(rawItem.selected) : true;
  const status = /^inactiv/i.test(String(rawItem?.status || 'Activa'))
    ? 'Inactiva'
    : 'Activa';

  return {
    id: String(rawItem?.id || `hyb_acc_${index}_${accountNumber || index}_${currency}`),
    bankName,
    accountType: rawType || productType,
    productType,
    accountNumber,
    currency,
    country: targetCountry,
    currentBalance,
    isCreditCard,
    isLoan,
    status,
    selected,
    ...(rawItem?.dualBalances ? { dualBalances: rawItem.dualBalances } : {}),
  };
}

/**
 * Normaliza un movimiento/transacción garantizando sanitización estricta de montos.
 *
 * @param {object} rawTx
 * @param {number} [index=0]
 * @param {string} [defaultCurrency='HNL']
 * @param {string} [country='HN']
 */
export function normalizeHybridTransactionItem(
  rawTx = {},
  index = 0,
  defaultCurrency = 'HNL',
  country = 'HN'
) {
  const targetCountry = normalizeUserCountryCode(rawTx?.country || country || DEFAULT_USER_COUNTRY);
  const concept = String(rawTx?.concept || rawTx?.description || 'Movimiento bancario')
    .replace(/\s+/g, ' ')
    .trim();
  const amount = Math.abs(sanitizeNumericAmount(rawTx?.amount));
  const type = classifyTransactionType(rawTx?.type, concept);
  const date = normalizeScanDateToIso(rawTx?.date);
  const currency = normalizeTemplateCurrency(rawTx?.currency || defaultCurrency, targetCountry);
  const selected = rawTx?.selected !== undefined ? Boolean(rawTx.selected) : true;

  return {
    id: String(rawTx?.id || `hyb_tx_${index}_${Date.now().toString(36)}`),
    date,
    concept,
    type,
    amount,
    currency,
    country: targetCountry,
    selected,
  };
}

/**
 * Parsea facturas, recibos (vouchers POS) o comprobantes bancarios adaptando
 * el impuesto (`ISV` en HN, `IVA` en GT/SV/CR/NI/MX, `ITBMS` en PA), la moneda
 * (`HNL` / Lempiras para HN, `GTQ` / Quetzales para GT, etc.) y priorizando
 * los bancos de la región seleccionada.
 *
 * @param {string} rawText
 * @param {{ country?: string, storage?: Storage }} [options]
 */
export function parseRegionalInvoiceOrVoucher(rawText, options = {}) {
  const targetCountry = normalizeUserCountryCode(
    options.country || getActiveUserCountry({ storage: options.storage })
  );
  const taxAndCurrency = detectCountryTaxAndCurrency(rawText, targetCountry);
  const bankName = normalizeHybridBankName('', rawText, targetCountry);

  const totalMatch =
    String(rawText || '').match(
      /\b(?:total(?:\s+a\s+pagar|\s+factura|\s+recibo)?|monto(?:\s+total)?|importe\s+total)\s*[:|-]?\s*(?:LPS|HNL|GTQ|USD|US\$|\$|L\.?|Q\.?|C\$|₡)?\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})/i
    ) ||
    String(rawText || '').match(
      /(?:LPS|HNL|GTQ|USD|US\$|\$|L\.?|Q\.?|C\$|₡)\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})/i
    );

  const totalAmount = totalMatch ? sanitizeNumericAmount(totalMatch[1]) : 0;
  const subtotalMatch = String(rawText || '').match(
    /(?:subtotal|importe\s+gravado|base\s+imponible)\s*[:|-]?\s*(?:LPS|HNL|GTQ|USD|US\$|\$|L\.?|Q\.?|C\$|₡)?\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})/i
  );
  const subtotalAmount = subtotalMatch
    ? sanitizeNumericAmount(subtotalMatch[1])
    : totalAmount > 0 && taxAndCurrency.taxAmount > 0
      ? Number((totalAmount - taxAndCurrency.taxAmount).toFixed(2))
      : totalAmount;

  return {
    country: targetCountry,
    bankName,
    currency: taxAndCurrency.currency,
    currencySymbol: taxAndCurrency.currencySymbol,
    taxType: taxAndCurrency.taxType,
    taxLabel: taxAndCurrency.taxLabel,
    taxRate: taxAndCurrency.taxRate,
    taxAmount: taxAndCurrency.taxAmount,
    subtotalAmount,
    totalAmount,
  };
}

/**
 * Estima la confianza (0..100) del texto OCR extraído localmente por Tesseract.js.
 *
 * @param {string} text
 * @param {number|null|undefined} rawConfidence
 * @returns {number}
 */
export function computeOcrTextConfidence(text, rawConfidence = null) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return 0;

  if (typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)) {
    return Math.max(0, Math.min(100, Math.round(rawConfidence)));
  }

  let score = 40;
  if (cleaned.length >= 25) score += 15;
  if (/\b\d{4,20}\b/.test(cleaned)) score += 15;
  if (/(?:^|[^\w])(?:LPS|HNL|USD|US\$|\$|L\.?)\b/i.test(cleaned)) score += 15;
  if (/\d{1,3}(?:,\d{3})*\.\d{2}/.test(cleaned)) score += 15;

  return Math.min(98, score);
}

/**
 * Ejecuta la Etapa Primaria de extracción de texto OCR local con Tesseract.js (y PDF.js si es PDF).
 * Soporta inyección de `ocrReader`, `tesseractWorker`, `globalThis.Tesseract` o carga dinámica WASM.
 *
 * @param {File | Blob | string | object} fileOrDataUrl
 * @param {{
 *   ocrTextFallback?: string,
 *   ocrFallbackText?: string,
 *   ocrConfidence?: number,
 *   ocrReader?: Function,
 *   tesseractWorker?: { recognize: Function },
 *   onProgress?: (status: string, progress?: number) => void
 * }} [options]
 * @returns {Promise<{ text: string, confidence: number, engine: string }>}
 */
export async function runTesseractLocalOcr(fileOrDataUrl, options = {}) {
  const explicitText = String(
    options.ocrTextFallback ||
      options.ocrFallbackText ||
      fileOrDataUrl?.extractedText ||
      fileOrDataUrl?.ocrText ||
      ''
  ).trim();

  if (explicitText) {
    return {
      text: explicitText,
      confidence: computeOcrTextConfidence(explicitText, options.ocrConfidence),
      engine: 'tesseract-local-text',
    };
  }

  if (typeof options.ocrReader === 'function') {
    try {
      const res = await options.ocrReader(fileOrDataUrl);
      if (res && typeof res === 'object' && 'text' in res) {
        const text = String(res.text || '').trim();
        return {
          text,
          confidence: computeOcrTextConfidence(text, res.confidence ?? options.ocrConfidence),
          engine: 'tesseract-custom-reader',
        };
      }
      if (typeof res === 'string' && res.trim()) {
        const text = res.trim();
        return {
          text,
          confidence: computeOcrTextConfidence(text, options.ocrConfidence),
          engine: 'tesseract-custom-reader',
        };
      }
    } catch {
      // Fallback a worker o globalThis.Tesseract
    }
  }

  if (options.tesseractWorker && typeof options.tesseractWorker.recognize === 'function') {
    try {
      const result = await options.tesseractWorker.recognize(fileOrDataUrl);
      const text = String(result?.data?.text || result?.text || '').trim();
      const rawConf = result?.data?.confidence ?? result?.confidence ?? options.ocrConfidence;
      return {
        text,
        confidence: computeOcrTextConfidence(text, rawConf),
        engine: 'tesseract-worker',
      };
    } catch {
      // Continúa al siguiente método
    }
  }

  if (
    typeof globalThis !== 'undefined' &&
    globalThis.Tesseract &&
    typeof globalThis.Tesseract.recognize === 'function'
  ) {
    try {
      const result = await globalThis.Tesseract.recognize(fileOrDataUrl, 'spa+eng');
      const text = String(result?.data?.text || '').trim();
      const rawConf = result?.data?.confidence ?? options.ocrConfidence;
      return {
        text,
        confidence: computeOcrTextConfidence(text, rawConf),
        engine: 'tesseract-global',
      };
    } catch {
      // Continúa a importación dinámica en navegador
    }
  }

  // En navegador: importar dinámicamente PDF.js (si es PDF) o Tesseract.js v5
  const isBrowserRuntime = typeof window !== 'undefined' && typeof document !== 'undefined';
  if (isBrowserRuntime && fileOrDataUrl) {
    const isPdf =
      fileOrDataUrl?.type === 'application/pdf' ||
      /\.pdf$/i.test(String(fileOrDataUrl?.name || '')) ||
      (typeof fileOrDataUrl === 'string' &&
        fileOrDataUrl.trim().startsWith('data:application/pdf'));

    if (isPdf && typeof fileOrDataUrl?.arrayBuffer === 'function') {
      try {
        options.onProgress?.('Extrayendo texto de PDF con PDF.js...', 25);
        const pdfjsLib = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.6.82/+esm');
        pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.6.82/build/pdf.worker.min.mjs';
        const arrayBuffer = await fileOrDataUrl.arrayBuffer();
        const pdfDoc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const pageTexts = [];
        const maxPages = Math.min(pdfDoc.numPages || 1, 5);
        for (let p = 1; p <= maxPages; p += 1) {
          const page = await pdfDoc.getPage(p);
          const content = await page.getTextContent();
          const lineStr = (content.items || []).map((it) => it.str).join(' ');
          if (lineStr.trim()) pageTexts.push(lineStr.trim());
        }
        const joinedPdfText = pageTexts.join('\n').trim();
        if (joinedPdfText.length >= 15) {
          return {
            text: joinedPdfText,
            confidence: computeOcrTextConfidence(joinedPdfText, 92),
            engine: 'pdfjs-local',
          };
        }
      } catch {
        // Fallback a Tesseract WASM
      }
    }

    try {
      options.onProgress?.('Ejecutando OCR local con Tesseract.js...', 40);
      let recognitionTarget = fileOrDataUrl;
      if (
        !isPdf &&
        typeof document !== 'undefined' &&
        typeof createImageBitmap === 'function' &&
        (fileOrDataUrl instanceof Blob || (typeof File !== 'undefined' && fileOrDataUrl instanceof File))
      ) {
        try {
          const bitmap = await createImageBitmap(fileOrDataUrl);
          if (bitmap.width > 0 && bitmap.height > 0 && bitmap.width < 1500) {
            const scale = bitmap.width < 900 ? 2.2 : 1.6;
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.imageSmoothingEnabled = true;
              ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
              recognitionTarget = canvas;
            }
          }
          bitmap.close?.();
        } catch {
          recognitionTarget = fileOrDataUrl;
        }
      }
      const TesseractModule = await import(
        'https://cdn.jsdelivr.net/npm/tesseract.js@5/+esm'
      );
      const Tesseract = TesseractModule.default || TesseractModule;
      const worker = await Tesseract.createWorker('spa+eng', 1);
      try {
        const recognition = await worker.recognize(recognitionTarget);
        const text = String(recognition?.data?.text || '').trim();
        const rawConf = recognition?.data?.confidence;
        return {
          text,
          confidence: computeOcrTextConfidence(text, rawConf),
          engine: 'tesseract-wasm',
        };
      } finally {
        await worker.terminate();
      }
    } catch {
      // Sin red para CDN o entorno restringido
    }
  }

  return {
    text: '',
    confidence: 0,
    engine: 'none',
  };
}

/**
 * Extrae cuentas multiproducto (Ahorro, Cheques, Tarjetas de Crédito con doble saldo HNL/USD y Préstamos)
 * y transacciones (`transactionsList`) a partir de texto OCR sin truncar ningún bloque.
 *
 * @param {string} rawText
 * @param {{ defaultBankName?: string, expandDualCurrencyCards?: boolean }} [options]
 * @returns {{
 *   bankName: string,
 *   accountsList: Array<object>,
 *   transactionsList: Array<object>
 * }}
 */
export function parseMultiProductBankText(rawText, options = {}) {
  const expandDual = Boolean(options.expandDualCurrencyCards);
  const targetCountry = normalizeUserCountryCode(
    options.country || getActiveUserCountry({ storage: options.storage })
  );
  const regionalConfig = getCountryRegionalConfig(targetCountry);
  const cleanedText = cleanMobileUiText(String(rawText || ''));
  const lines = cleanedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !isMobileUiNoiseLine(l));

  const bankName = normalizeHybridBankName(
    options.defaultBankName || cleanedText,
    cleanedText,
    targetCountry
  );

  const accountsList = [];
  const seenKeys = new Set();
  let currentSection = '';

  const amountPattern =
    /(?:(LPS|HNL|GTQ|NIO|CRC|MXN|USD|US\$|\$|L\.?|Q\.?|C\$|₡)\s*(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})(?:\s*(?:LPS|HNL|GTQ|NIO|CRC|MXN|USD)(?!\s*\d))?|(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})\s*(LPS|HNL|GTQ|NIO|CRC|MXN|USD|US\$|\$|L\.?|Q\.?|C\$|₡))/gi;

  const extractAmountsFromStr = (str) =>
    [...String(str || '').matchAll(amountPattern)].map((m) => ({
      rawMatch: m[0],
      currency: normalizeTemplateCurrency(m[1] || m[4], targetCountry),
      balance: sanitizeNumericAmount(m[2] || m[3]),
    }));

  const addAccountEntry = (rawEntry) => {
    const norm = normalizeHybridAccountItem(
      { ...rawEntry, country: targetCountry },
      accountsList.length,
      bankName
    );
    const cleanDigits = String(norm.accountNumber || '').replace(/\D/g, '');
    // Garantizar cuenta única por número normalizado (permitiendo doble moneda solo en tarjetas con expandDual activo)
    const key = cleanDigits
      ? norm.isCreditCard && expandDual
        ? `${cleanDigits}::${norm.currency}`
        : `${cleanDigits}`
      : `${norm.bankName.toLowerCase()}::${norm.accountType.toLowerCase()}::${norm.currency}::${norm.productType}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      accountsList.push(norm);
    }
  };

  // --- Parsers especializados para los 6 formatos bancarios entrenados ---
  // 1) Banco Ficohsa Web (Interbanca: tarjetas horizontales con TIPO arriba, cuenta ABAJO y Moneda+Saldo juntos en múltiples columnas)
  const isFicohsaCardList =
    /(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE)/i.test(cleanedText) &&
    (/ficohsa/i.test(cleanedText) ||
      /Todos\s+mis\s+productos/i.test(cleanedText) ||
      /Todas\s+las\s+monedas/i.test(cleanedText) ||
      /Saldo\s+en\s+reserva/i.test(cleanedText) ||
      /Saldo\s+pignorado/i.test(cleanedText));

  if (isFicohsaCardList) {
    const extractFicohsaAmounts = (str) => {
      // Normalizar errores OCR comunes en códigos de moneda junto al saldo (HNI/HN1 -> HNL, US0/U5D -> USD)
      const normalizedStr = String(str || '')
        .replace(/\b(?:HNI|HN1|HNL\.)\s*(?=\d)/gi, 'HNL ')
        .replace(/\b(?:US0|U5D|USD\.)\s*(?=\d)/gi, 'USD ')
        .replace(/\b(?:1PS|LP\$)\s*(?=\d)/gi, 'LPS ');
      return extractAmountsFromStr(normalizedStr);
    };

    const extractFicohsaAccNum = (str) => {
      const stripped = String(str || '')
        .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
        .replace(/\b\d{1,3}(?:,\d{3})*\.\d{2}\b/g, ' ')
        .replace(/\b\d+\.\d{2}\b/g, ' ');
      const direct = stripped.match(/\b(\d{8,16})\b/);
      if (direct) return direct[1];
      const splitNum = stripped.match(/\b(\d{4,6})\s+(\d{4,8})\b/);
      if (splitNum) {
        const joined = `${splitNum[1]}${splitNum[2]}`;
        if (joined.length >= 8 && joined.length <= 16) return joined;
      }
      return '';
    };

    const pickFicohsaAvailableBalance = (amtsList) => {
      if (!Array.isArray(amtsList) || amtsList.length === 0) {
        return { currency: targetCountry === 'HN' ? 'HNL' : regionalConfig.currency || 'HNL', balance: 0 };
      }
      // En Ficohsa Interbanca las 4 columnas son: Saldo total | Saldo en reserva | Saldo pignorado | Saldo disponible.
      // Si están presentes las 4 columnas (o las 2 principales Total+Disponible), la última columna es el Saldo disponible.
      if (amtsList.length >= 4) {
        return amtsList[amtsList.length - 1];
      }
      const nonZero = amtsList.filter((a) => a.balance > 0);
      if (nonZero.length > 0) {
        return nonZero[nonZero.length - 1];
      }
      return amtsList[amtsList.length - 1];
    };

    const ficohsaBlocks = cleanedText
      .split(
        /(?=(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE|TARJETA\s+DE\s+CR[EÉ]DITO|PR[EÉ]STAMO|CERTIFICADO)\b)/i
      )
      .filter((b) =>
        /^(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE|TARJETA\s+DE\s+CR[EÉ]DITO|PR[EÉ]STAMO|CERTIFICADO)\b/i.test(
          b.trim()
        )
      );

    // Extraer todas las tarjetas con su número (abajo) y sus montos (moneda + saldo juntos)
    const parsedCards = [];
    for (const block of ficohsaBlocks) {
      const accNum = extractFicohsaAccNum(block);
      if (!accNum) continue;

      const blockAmts = extractFicohsaAmounts(block);
      const headerMatch = block.match(
        /^(CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE|TARJETA\s+DE\s+CR[EÉ]DITO|PR[EÉ]STAMO|CERTIFICADO)/i
      );
      const rawCardHeader = headerMatch ? headerMatch[1].trim() : 'CUENTA DE AHORROS';
      const cardClass = classifyBankProductType(rawCardHeader, accNum);

      const blockLines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      let aliasLine = '';
      for (const rawLine of blockLines) {
        if (/^(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE|TARJETA\s+DE\s+CR[EÉ]DITO|PR[EÉ]STAMO|CERTIFICADO)\b/i.test(rawLine)) {
          continue;
        }
        // Limpiar columnas de etiquetas de saldo y montos que Tesseract pueda poner en la misma línea horizontal
        const cleanedLine = rawLine
          .replace(/Saldo\s+(?:total|en\s+reserva|pignorado|disponible)[\s\S]*$/i, '')
          .replace(/(?:HNL|USD|LPS|HNI|US0)\s*[\d,]+\.\d{2}/gi, '')
          .replace(/\b\d{8,16}\b/g, '')
          .replace(/[|•:]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (
          cleanedLine.length >= 3 &&
          cleanedLine.length <= 42 &&
          !/^(?:Honduras|Panam[aá]|Saldo|HNL|USD|LPS|Todos\s+mis|Todas\s+las|Buscar|\d+)/i.test(
            cleanedLine
          )
        ) {
          aliasLine = cleanedLine;
          break;
        }
      }
      if (!aliasLine) aliasLine = 'Personaliza';

      const countryTag = /\bPanam[aá](?![a-zA-Z])/i.test(block)
        ? ' (Panamá)'
        : /\bHonduras\b/i.test(block)
          ? ' (Honduras)'
          : '';
      const baseTypeTitle =
        cardClass.productType === BANK_PRODUCT_TYPES.CHECKING
          ? 'Cuenta de Cheques'
          : cardClass.productType === BANK_PRODUCT_TYPES.CREDIT_CARD
            ? 'Tarjeta de Crédito'
            : cardClass.productType === BANK_PRODUCT_TYPES.LOAN
              ? 'Préstamo'
              : cardClass.productType === BANK_PRODUCT_TYPES.CERTIFICATE
                ? 'Certificado'
                : 'Cuenta de Ahorros';

      parsedCards.push({
        accNum,
        blockAmts,
        cardClass,
        accountType: `${baseTypeTitle} · ${aliasLine}${countryTag}`,
      });
    }

    // Si Tesseract separó columnas verticalmente (tarjetas a la izquierda sin montos, montos agrupados al final/derecha),
    // emparejar los bloques de saldos con cada tarjeta en orden
    const cardsMissingAmts = parsedCards.filter((c) => c.blockAmts.length === 0);
    if (parsedCards.length > 0 && cardsMissingAmts.length > 0) {
      const allDocAmts = extractFicohsaAmounts(cleanedText);
      if (allDocAmts.length >= parsedCards.length) {
        const perCard = Math.max(1, Math.floor(allDocAmts.length / parsedCards.length));
        for (let idx = 0; idx < parsedCards.length; idx += 1) {
          if (parsedCards[idx].blockAmts.length === 0) {
            const slice = allDocAmts.slice(idx * perCard, (idx + 1) * perCard);
            parsedCards[idx].blockAmts = slice;
          }
        }
      }
    }

    for (const card of parsedCards) {
      const chosenAmt = pickFicohsaAvailableBalance(card.blockAmts);
      addAccountEntry({
        bankName: 'Banco Ficohsa',
        accountType: card.accountType,
        productType: card.cardClass.productType,
        accountNumber: card.accNum,
        currency: chosenAmt.currency,
        currentBalance: chosenAmt.balance,
        isCreditCard: card.cardClass.isCreditCard,
        isLoan: card.cardClass.isLoan,
      });
    }
  }

  // 2) Banco Davivienda Web ("Mis productos": Cuentas de ahorro, Dabuenavida / Certificados y Préstamos)
  const isDaviviendaScreen =
    accountsList.length === 0 &&
    (/daviv[il1]end|oaviviend|dav[il1]v[il1]en|dabuenav[il1]da|dabuenav|t\/capitalizaci/i.test(
      cleanedText
    ) ||
      (/alias\s+favorito/i.test(cleanedText) &&
        /cuentas\s+de\s+ahorro|pr[eé]stamos|saldo\s+disponible|saldo\s+acumulado|n[°ºo.]?\s*pr[eé]stamo/i.test(
          cleanedText
        )) ||
      (/cuentas\s+de\s+ahorro/i.test(cleanedText) &&
        /s\/libreta|inversi[oó]n\s+tradicional|auto\s+0\s+pago/i.test(cleanedText)));

  if (isDaviviendaScreen) {
    const isDavHeaderLine = (lineStr) =>
      /^(?:mis\s+productos|consultas|transferencias|pagos|cuentas|cuentas\s+de\s+ahorro|dabuenav[il1]da|pr[eé]stamos?|tipo(?:\s+alias.*)?|alias\s*favorito|n[°ºo.]?\s*(?:cuenta|pr[eé]stamo)|saldo(?:\s+disponible|\s+acumulado)?|vencimiento|plazo|cuota|pr[oó]ximo\s*pago|daviv[il1]end\w*)$/i.test(
        String(lineStr || '')
          .replace(/^[v^<>•*|\-\s]+/, '')
          .replace(/\s+/g, ' ')
          .trim()
      ) ||
      (/\bTIPO\b/i.test(lineStr) && /\b(?:ALIAS|CUENTA|SALDO|VENCIMIENTO|CUOTA|PR[EÉ]STAMO)\b/i.test(lineStr));

    const extractDavAmounts = (textChunk) => {
      const tagged = [
        ...String(textChunk || '').matchAll(
          /(LPS|Lps|LP\$|1PS|HNL|USD|US\$|\$|L\.?)\s*(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})/gi
        ),
      ].map((m) => ({
        rawMatch: m[0],
        currency: normalizeTemplateCurrency(
          /^(?:LP\$|1PS|Lps)$/i.test(m[1]) ? 'LPS' : m[1],
          targetCountry
        ),
        balance: sanitizeNumericAmount(m[2]),
      }));
      if (tagged.length > 0) return tagged;
      return [...String(textChunk || '').matchAll(/\b(\d{1,3}(?:,\d{3})+\.\d{2}|\d+\.\d{2})\b/g)].map(
        (m) => ({
          rawMatch: m[0],
          currency: targetCountry === 'HN' ? 'HNL' : regionalConfig.currency || 'HNL',
          balance: sanitizeNumericAmount(m[1]),
        })
      );
    };

    const extractDavAccountNums = (textChunk) => {
      const stripped = String(textChunk || '')
        .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
        .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ')
        .replace(/\b\d{1,3}(?:,\d{3})*\.\d{2}\b/g, ' ')
        .replace(/\b\d+\.\d{2}\b/g, ' ');
      const found = [];
      for (const m of stripped.matchAll(/\b(\d{8,14})\b/g)) {
        if (!found.includes(m[1])) found.push(m[1]);
      }
      if (found.length === 0) {
        // Tolerar un espacio OCR accidental dentro de un número de 10 dígitos (ej. "101204 8029")
        for (const m of stripped.matchAll(/\b(\d{4,6})\s+(\d{4,6})\b/g)) {
          const joined = `${m[1]}${m[2]}`;
          if (joined.length >= 8 && joined.length <= 14 && !found.includes(joined)) {
            found.push(joined);
          }
        }
      }
      return found;
    };

    const cleanDavLabel = (rawTextChunk, fallbackLabel) => {
      let cleaned = String(rawTextChunk || '');
      cleaned = cleaned
        .replace(/(?:LPS|Lps|LP\$|1PS|HNL|USD|US\$|\$|L\.?)\s*\d{1,3}(?:,\d{3})*\.\d{2}/gi, ' ')
        .replace(/(?:LPS|Lps|LP\$|1PS|HNL|USD|US\$|\$|L\.?)\s*\d+\.\d{2}/gi, ' ')
        .replace(/\b\d{1,3}(?:,\d{3})+\.\d{2}\b/g, ' ')
        .replace(/\b\d{8,14}\b/g, ' ')
        .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
        .replace(/\b(?:TIPO|ALIAS\s+FAVORITO|N[°ºo.]?\s*CUENTA|N[°ºo.]?\s*PR[EÉ]STAMO|SALDO\s+DISPONIBLE|SALDO\s+ACUMULADO|VENCIMIENTO|PLAZO|CUOTA|PR[OÓ]XIMO\s+PAGO|SALDO)\b/gi, ' ')
        .replace(/\bBARAHONA\s*MAUREE[N]?\b/gi, ' ')
        .replace(/\b(?:BARAHONA|MAUREEN|MAUREE)\b/gi, ' ')
        .replace(/[|•^<>]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return cleaned.length >= 3 ? cleaned : fallbackLabel;
    };

    // Separar las líneas en los 3 bloques de sección: Cuentas de ahorro, Dabuenavida (Certificado) y Préstamos
    const sectionBuckets = {
      savings: [],
      certificate: [],
      loan: [],
    };
    let activeDavBucket = 'savings';
    for (const rawL of lines) {
      const strippedLead = rawL.replace(/^[v^<>•*|\-\s]+/, '').trim();
      const lineHasDataTokens =
        extractDavAmounts(strippedLead).length > 0 ||
        /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(strippedLead) ||
        /\b\d{8,14}\b/.test(strippedLead);

      if (!lineHasDataTokens && /^Cuentas\s+de\s+ahorro\b/i.test(strippedLead)) {
        activeDavBucket = 'savings';
        continue;
      }
      if (!lineHasDataTokens && /^Dabuenav[il1]da\s*$/i.test(strippedLead)) {
        activeDavBucket = 'certificate';
        continue;
      }
      if (!lineHasDataTokens && /^Pr[eé]stamos?\s*$/i.test(strippedLead)) {
        activeDavBucket = 'loan';
        continue;
      }
      // Si el encabezado de sección fue omitido por OCR, detectar por palabra clave única de la fila
      if (
        activeDavBucket === 'savings' &&
        /\b(?:PTM\s+DABUENAV|DABUENAV[IL1]DA|T\/CAPITALIZACI|SALDO\s+ACUMULADO)\b/i.test(strippedLead)
      ) {
        activeDavBucket = 'certificate';
      } else if (
        activeDavBucket !== 'loan' &&
        /\b(?:AUTO\s+0\s+PAGO|N[°ºo.]?\s*PR[EÉ]STAMO|PR[OÓ]XIMO\s+PAGO)\b/i.test(strippedLead)
      ) {
        activeDavBucket = 'loan';
      }
      if (!lineHasDataTokens && isDavHeaderLine(strippedLead)) continue;
      sectionBuckets[activeDavBucket].push(rawL);
    }

    // 2A) Sección "Cuentas de ahorro" -> Tipo: Ahorro (soporta celdas envueltas en varias líneas y OCR por columnas)
    if (sectionBuckets.savings.length > 0) {
      const savText = sectionBuckets.savings.join('\n');
      const allSavNums = extractDavAccountNums(savText);
      const allSavAmts = extractDavAmounts(savText);

      // Intentar agrupar por filas: cada vez que una línea aporta un monto se cierra la fila acumulada
      const rowChunks = [];
      let pendingLines = [];
      for (const sLine of sectionBuckets.savings) {
        pendingLines.push(sLine);
        if (extractDavAmounts(sLine).length > 0) {
          rowChunks.push(pendingLines.join(' '));
          pendingLines = [];
        }
      }
      if (pendingLines.length > 0 && rowChunks.length > 0) {
        // Si quedó un número de cuenta o etiqueta colgando tras el último monto, asociarlo si falta número
        const trailingNums = extractDavAccountNums(pendingLines.join(' '));
        if (trailingNums.length > 0 && extractDavAccountNums(rowChunks[rowChunks.length - 1]).length === 0) {
          rowChunks[rowChunks.length - 1] = `${rowChunks[rowChunks.length - 1]} ${pendingLines.join(' ')}`;
        }
      }

      const savingsParsed = [];
      for (let rIdx = 0; rIdx < rowChunks.length; rIdx += 1) {
        const chunk = rowChunks[rIdx];
        const chunkAmts = extractDavAmounts(chunk);
        const chunkNums = extractDavAccountNums(chunk);
        if (chunkAmts.length === 0) continue;
        const chosenAmt = chunkAmts[chunkAmts.length - 1];
        const accNum = chunkNums[0] || allSavNums[rIdx] || '';
        savingsParsed.push({
          accountType: cleanDavLabel(chunk, `Cuenta de Ahorro Davivienda ${rIdx + 1}`),
          accountNumber: accNum,
          currency: chosenAmt.currency,
          currentBalance: chosenAmt.balance,
        });
      }

      // Rescate si Tesseract separó columnas verticalmente (todos los números juntos y todos los saldos juntos)
      const targetSavCount = Math.max(savingsParsed.length, allSavNums.length, allSavAmts.length);
      if (savingsParsed.length < targetSavCount && allSavAmts.length > 0) {
        // Extraer posibles etiquetas limpias de líneas que no son solo números ni montos
        const labelCandidates = [];
        let labelBuf = [];
        for (const sLine of sectionBuckets.savings) {
          const isPureNumOrAmt =
            extractDavAmounts(sLine).length > 0 ||
            /^\d{8,14}$/.test(sLine.replace(/\s+/g, '')) ||
            /^(?:BARAHONA|MAUREE[N]?|\s)+$/i.test(sLine);
          if (isPureNumOrAmt) {
            if (labelBuf.length > 0) {
              const joinedLbl = cleanDavLabel(labelBuf.join(' '), '');
              if (joinedLbl) labelCandidates.push(joinedLbl);
              labelBuf = [];
            }
          } else {
            labelBuf.push(sLine);
          }
        }
        if (labelBuf.length > 0) {
          const joinedLbl = cleanDavLabel(labelBuf.join(' '), '');
          if (joinedLbl) labelCandidates.push(joinedLbl);
        }

        const totalRows = Math.max(allSavNums.length, allSavAmts.length);
        for (let k = 0; k < totalRows; k += 1) {
          const amt = allSavAmts[k] || { currency: 'HNL', balance: 0 };
          addAccountEntry({
            bankName: 'Davivienda',
            accountType:
              savingsParsed[k]?.accountType ||
              labelCandidates[k] ||
              `Cuenta de Ahorro Davivienda ${k + 1}`,
            productType: BANK_PRODUCT_TYPES.SAVINGS,
            accountNumber: allSavNums[k] || savingsParsed[k]?.accountNumber || '',
            currency: amt.currency,
            currentBalance: amt.balance,
            isCreditCard: false,
            isLoan: false,
          });
        }
      } else {
        for (const savItem of savingsParsed) {
          addAccountEntry({
            bankName: 'Davivienda',
            accountType: savItem.accountType,
            productType: BANK_PRODUCT_TYPES.SAVINGS,
            accountNumber: savItem.accountNumber,
            currency: savItem.currency,
            currentBalance: savItem.currentBalance,
            isCreditCard: false,
            isLoan: false,
          });
        }
      }
    }

    // 2B) Sección "Dabuenavida" -> Tipo: Certificado (toma SALDO ACUMULADO y omite CUOTA)
    if (sectionBuckets.certificate.length > 0) {
      const certText = sectionBuckets.certificate.join(' ');
      const certAmts = extractDavAmounts(certText);
      const certNums = extractDavAccountNums(certText);
      if (certAmts.length > 0) {
        const finalCertAmt = certAmts[certAmts.length - 1];
        const certLabel = cleanDavLabel(certText, 'Dabuenavida Certificado');
        addAccountEntry({
          bankName: 'Davivienda',
          accountType: certLabel,
          productType: BANK_PRODUCT_TYPES.CERTIFICATE,
          accountNumber: certNums[0] || 'DABUENAVIDA',
          currency: finalCertAmt.currency,
          currentBalance: finalCertAmt.balance,
          isCreditCard: false,
          isLoan: false,
        });
      }
    }

    // 2C) Sección "Préstamos" -> Tipo: Préstamo (toma N° PRÉSTAMO y SALDO final, omitiendo CUOTA)
    if (sectionBuckets.loan.length > 0) {
      const loanText = sectionBuckets.loan.join(' ');
      const loanAmts = extractDavAmounts(loanText);
      const loanNums = extractDavAccountNums(loanText);
      if (loanNums.length > 1 && loanAmts.length >= loanNums.length) {
        const amtsPerLoan = Math.max(1, Math.floor(loanAmts.length / loanNums.length));
        for (let lIdx = 0; lIdx < loanNums.length; lIdx += 1) {
          const sliceEnd = Math.min(loanAmts.length, (lIdx + 1) * amtsPerLoan);
          const chosenLoanAmt = loanAmts[sliceEnd - 1] || loanAmts[loanAmts.length - 1];
          addAccountEntry({
            bankName: 'Davivienda',
            accountType: cleanDavLabel(loanText, `Préstamo Davivienda ${lIdx + 1}`),
            productType: BANK_PRODUCT_TYPES.LOAN,
            accountNumber: loanNums[lIdx],
            currency: chosenLoanAmt.currency,
            currentBalance: chosenLoanAmt.balance,
            isCreditCard: false,
            isLoan: true,
          });
        }
      } else if (loanAmts.length > 0) {
        const finalLoanAmt = loanAmts[loanAmts.length - 1];
        addAccountEntry({
          bankName: 'Davivienda',
          accountType: cleanDavLabel(loanText, 'Préstamo Davivienda'),
          productType: BANK_PRODUCT_TYPES.LOAN,
          accountNumber: loanNums[0] || '',
          currency: finalLoanAmt.currency,
          currentBalance: finalLoanAmt.balance,
          isCreditCard: false,
          isLoan: true,
        });
      }
    }
  }

  // 3) Banco Promerica Web ("RESUMEN DE PRODUCTOS": Cuentas de cheques y ahorros, Tarjetas y Préstamos)
  if (
    accountsList.length === 0 &&
    /PROMERICA/i.test(cleanedText) &&
    (/Cuentas\s+de\s+cheques\s+y\s+ahorros/i.test(cleanedText) ||
      /Deuda\s+real\s+LPS/i.test(cleanedText) ||
      /FONDOS\s+RAP/i.test(cleanedText))
  ) {
    let promSection = 'Ahorro';
    for (let idx = 0; idx < lines.length; idx += 1) {
      const l = lines[idx];
      if (/Cuentas\s+de\s+cheques\s+y\s+ahorros/i.test(l)) {
        promSection = 'Ahorro';
        continue;
      }
      if (/Tarjetas\s+de\s+cr[eé]dito/i.test(l)) {
        promSection = 'Tarjeta de Crédito';
        continue;
      }
      if (/^Pr[eé]stamos\b/i.test(l)) {
        promSection = 'Préstamo';
        continue;
      }
      if (/^(?:No\.\s*(?:cuenta|Tarjeta|pr[eé]stamo)|Descripci[oó]n|RESUMEN\s+DE\s+PRODUCTOS)/i.test(l)) {
        continue;
      }

      if (promSection === 'Tarjeta de Crédito' && /(?:Visa|Mastercard|AMEX)[^\r\n]*(\d{4})/i.test(l)) {
        const cardNumMatch = l.match(/(?:Visa|Mastercard|AMEX)\s*[*X•-]*(\d{4})/i);
        const nums = [...l.matchAll(/(-?\d{1,3}(?:,\d{3})*\.\d{2}|-?\d+\.\d{2})/g)].map((m) =>
          sanitizeNumericAmount(m[1])
        );
        const status = /\bInactiva\b/i.test(l) ? 'Inactiva' : 'Activa';
        const descMatch = l.match(/(?:MI\s+TARJETA[^0-9|]+|TARJETA\s+[A-Z0-9\s/-]+)/i);
        addAccountEntry({
          bankName: 'Banco Promerica',
          accountType: descMatch ? descMatch[0].replace(/\b(?:Inactiva|Activa)\b/i, '').trim() : 'Tarjeta Promerica',
          productType: BANK_PRODUCT_TYPES.CREDIT_CARD,
          accountNumber: cardNumMatch ? cardNumMatch[1] : '',
          currency: 'HNL',
          currentBalance: nums[0] || 0,
          isCreditCard: true,
          isLoan: false,
          status,
        });
        continue;
      }

      const plainNums = [...l.matchAll(/(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})/g)].map((m) =>
        sanitizeNumericAmount(m[1])
      );
      if (plainNums.length === 0) continue;
      const idMatch = l.match(/^(\d{4,18})\b/);
      if (!idMatch) continue;
      const cur = /\b(?:D[oó]lares|USD)\b/i.test(l) ? 'USD' : 'HNL';
      const label = l
        .replace(idMatch[0], '')
        .replace(/(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})/g, ' ')
        .replace(/\b(?:Ahorros|Cheques|Lempiras|D[oó]lares|HNL|USD)\b/gi, ' ')
        .replace(/[|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const isLoanRow = promSection === 'Préstamo' || /HIPOTECARIO|PR[EÉ]STAMO|FONDOS\s+RAP/i.test(l);
      addAccountEntry({
        bankName: 'Banco Promerica',
        accountType: label || (isLoanRow ? 'Préstamo Promerica' : 'Cuenta de Ahorros Promerica'),
        productType: isLoanRow ? BANK_PRODUCT_TYPES.LOAN : BANK_PRODUCT_TYPES.SAVINGS,
        accountNumber: idMatch[1],
        currency: cur,
        currentBalance: plainNums[plainNums.length - 1],
        isCreditCard: false,
        isLoan: isLoanRow,
      });
    }
  }

  // 4) Banco de Occidente App Móvil ("Cuentas Personales" + "Cuenta: 21-443-008539-0" + "L 7,100.15")
  if (accountsList.length === 0 && /\b(\d{2}-\d{3}-\d{6}-\d)\b/.test(cleanedText)) {
    const occNumMatch = cleanedText.match(/\b(\d{2}-\d{3}-\d{6}-\d)\b/);
    const occAmts = extractAmountsFromStr(cleanedText);
    if (occNumMatch && occAmts.length > 0) {
      addAccountEntry({
        bankName: 'Banco de Occidente',
        accountType: /Cuenta\s+de\s+Ahorros?/i.test(cleanedText)
          ? 'Cuenta de Ahorros'
          : 'Cuenta Bancaria Occidente',
        productType: BANK_PRODUCT_TYPES.SAVINGS,
        accountNumber: occNumMatch[1],
        currency: occAmts[0].currency,
        currentBalance: occAmts[0].balance,
        isCreditCard: false,
        isLoan: false,
      });
    }
  }

  // 5) Banco Atlántida Móvil ("Cuentas principales" + "CTA DE AHORROS ..." + "3,973.65 LPS" + "13320161733")
  if (
    accountsList.length === 0 &&
    /ATL[AÁ]NTIDA/i.test(cleanedText) &&
    /Cuentas\s+principales/i.test(cleanedText) &&
    /CTA\s+DE\s+AHORROS/i.test(cleanedText)
  ) {
    const atlNumMatch = cleanedText.match(/\b(\d{9,14})\b/);
    const atlAmts = extractAmountsFromStr(cleanedText);
    if (atlNumMatch && atlAmts.length > 0) {
      const labelMatch = cleanedText.match(/(CTA\s+DE\s+AHORROS[^\r\n]*)/i);
      const cleanLabel = labelMatch
        ? labelMatch[1].replace(/\d{1,3}(?:,\d{3})*\.\d{2}\s*(?:LPS|HNL|USD)/i, '').trim()
        : 'Cuenta de Ahorros Atlántida';
      addAccountEntry({
        bankName: 'Banco Atlántida',
        accountType: cleanLabel,
        productType: BANK_PRODUCT_TYPES.SAVINGS,
        accountNumber: atlNumMatch[1],
        currency: atlAmts[0].currency,
        currentBalance: atlAmts[0].balance,
        isCreditCard: false,
        isLoan: false,
      });
    }
  }

  // 6) Banpaís BP Móvil ("Págamelo Easy" / "Soft Token" + "AHORRO" + "213130058771" + "L 1,795.16")
  if (
    accountsList.length === 0 &&
    (/P[aá]gamelo\s+Easy/i.test(cleanedText) ||
      /Banpa[ií]s/i.test(cleanedText) ||
      (/Soft\s+Token/i.test(cleanedText) && /Solicitud\s+de\s+Productos/i.test(cleanedText))) &&
    /\b\d{10,14}\b/.test(cleanedText)
  ) {
    const bpNumMatch = cleanedText.match(/\b(\d{10,14})\b/);
    const bpAmts = extractAmountsFromStr(cleanedText);
    if (bpNumMatch && bpAmts.length > 0) {
      addAccountEntry({
        bankName: 'Banpaís (Banco del País)',
        accountType: /\bCHEQUES\b/i.test(cleanedText) ? 'Cuenta de Cheques' : 'Cuenta de Ahorro',
        productType: /\bCHEQUES\b/i.test(cleanedText)
          ? BANK_PRODUCT_TYPES.CHECKING
          : BANK_PRODUCT_TYPES.SAVINGS,
        accountNumber: bpNumMatch[1],
        currency: bpAmts[0].currency,
        currentBalance: bpAmts[0].balance,
        isCreditCard: false,
        isLoan: false,
      });
    }
  }

  const shouldRunGenericAccountLoop = accountsList.length === 0;
  for (let i = 0; shouldRunGenericAccountLoop && i < lines.length; i += 1) {
    const rawLine = lines[i];
    // Limpiar numeración de lista inicial como "1) " o "2. " para no confundirla con número de cuenta
    const line = rawLine.replace(/^\d+\s*[).]\s*/, '').trim();

    // Ignorar filas de totales de resumen
    if (/^total(?:es)?\s+(?:cuentas|tarjetas|pr[eé]stamos|en)\b/i.test(line)) {
      continue;
    }

    // Detectar encabezados de sección ("Tarjetas personales", "Tarjetas de crédito", "Cuentas personales", etc.)
    if (/^tarjetas?\s+(?:de\s+cr[eé]dito|personales)\b/i.test(line)) {
      currentSection = 'Tarjeta de Crédito';
      continue;
    }
    if (/^pr[eé]stamos?\b|^financiamientos?\b/i.test(line)) {
      currentSection = 'Préstamo';
      continue;
    }
    if (/^cuentas?\s+(?:bancarias|personales|de\s+ahorro|de\s+cheques)\b/i.test(line)) {
      currentSection = 'Ahorro';
      continue;
    }

    // Saltar filas que inician con una fecha de transacción (DD/MM/YYYY o YYYY-MM-DD)
    if (/^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|20\d{2}-\d{2}-\d{2})\b/.test(line)) {
      continue;
    }

    // Extraer todos los pares (moneda, monto) presentes en la línea
    let amountMatches = extractAmountsFromStr(line);
    if (amountMatches.length === 0) continue;

    // Buscar número de cuenta, préstamo o tarjeta enmascarada en la línea o líneas adyacentes
    let textWithoutAmounts = line;
    for (const am of amountMatches) {
      textWithoutAmounts = textWithoutAmounts.replace(am.rawMatch, ' ');
    }

    const prevLine = i > 0 ? lines[i - 1].replace(/^\d+\s*[).]\s*/, '').trim() : '';
    const prevPrevLine = i > 1 ? lines[i - 2].replace(/^\d+\s*[).]\s*/, '').trim() : '';
    const prev3Line = i > 2 ? lines[i - 3].replace(/^\d+\s*[).]\s*/, '').trim() : '';
    const nextLine = i + 1 < lines.length ? lines[i + 1].replace(/^\d+\s*[).]\s*/, '').trim() : '';

    // Limpiar fechas (DD/MM/YYYY o YYYY-MM-DD) antes de buscar números de cuenta/tarjeta para no confundir un año (2026/2027) con los 4 dígitos de una tarjeta
    const textWithoutDatesAndAmounts = textWithoutAmounts
      .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
      .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ');

    const lineMaskedCardMatch =
      textWithoutDatesAndAmounts.match(/\d{4}-\d{2}[*X•]{2}-[*X•]{4}-(\d{4})/) ||
      textWithoutDatesAndAmounts.match(
        /(?:(?:AMEX|MCARD|MASTERCARD|VISA|AMERICAN\s+EXPRESS)\s*(?:[*X•.°+-]+\s*-?\s*|-\s*|\s+)(\d{4})\b(?!-[\d*X•])|[*X•]{2,4}-?(\d{4})\b)/i
      );
    const lineAccountNumMatch =
      textWithoutDatesAndAmounts.match(/(?:N\.?°?\s*|No\.?\s*|#\s*|`)(\d[\d-]{3,20}\d)`?\b/i) ||
      textWithoutDatesAndAmounts.match(/\b(\d{6,20})\b/) ||
      textWithoutDatesAndAmounts.match(/\b(\d{4})\b(?!-[\d*X•])/);

    let resolvedNumber = lineMaskedCardMatch
      ? lineMaskedCardMatch[1] || lineMaskedCardMatch[2]
      : lineAccountNumMatch
        ? String(lineAccountNumMatch[1] || '').replace(/-/g, '').trim()
        : '';

    let consumedForwardLines = 0;
    let nextLineBrand = '';

    // Si la línea actual tiene el monto (moneda + saldo juntos) pero la cuenta está ABAJO (1 a 3 líneas debajo),
    // explorar hacia adelante hasta encontrar el número de cuenta/tarjeta o topar con otro producto/monto
    if (!resolvedNumber) {
      for (let look = 1; look <= 3 && i + look < lines.length; look += 1) {
        const candLine = lines[i + look].replace(/^\d+\s*[).]\s*/, '').trim();
        if (!candLine) continue;
        // Detener si empieza una nueva tarjeta/producto
        if (
          /^(?:CUENTA\s+DE\s+AHORROS?|CUENTA\s+DE\s+CHEQUES?|CUENTA\s+CORRIENTE|TARJETA\s+DE\s+CR[EÉ]DITO|PR[EÉ]STAMO|CERTIFICADO|HN\s*-)/i.test(
            candLine
          )
        ) {
          break;
        }
        const candAmounts = extractAmountsFromStr(candLine);
        let candWithoutAmounts = candLine;
        for (const cam of candAmounts) {
          candWithoutAmounts = candWithoutAmounts.replace(cam.rawMatch, ' ');
        }
        const candSanitized = candWithoutAmounts
          .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
          .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ');
        const candCardMatch = candSanitized.match(
          /(?:\b(AMEX|MCARD|MASTERCARD|VISA|AMERICAN\s+EXPRESS)\s*(?:\d{4}-\d{2}[*X•]{2}-[*X•]{4}-|[*X•.°+-]+\s*-?\s*|-\s*|\s+)(\d{4})\b(?!-[\d*X•])|(?:\d{4}-\d{2}[*X•]{2}-[*X•]{4}-|[*X•]{2,4}-?)(\d{4})\b)/i
        );
        const candPlainAccMatch =
          candAmounts.length === 0
            ? candSanitized.match(/(?:cuenta\s*[:#-]?\s*|n\.?°?\s*|no\.?\s*)?(\d{7,20})\b/i)
            : null;

        if (look === 1 && candCardMatch) {
          resolvedNumber = candCardMatch[2] || candCardMatch[3] || '';
          nextLineBrand = candCardMatch[1] || '';
          amountMatches = [...amountMatches, ...candAmounts];
          consumedForwardLines = 1;
          break;
        }
        if (candPlainAccMatch) {
          resolvedNumber = candPlainAccMatch[1];
          consumedForwardLines = look;
          break;
        }
        // Si esta línea trae montos nuevos sin ser la tarjeta enmascarada de look===1, detener búsqueda
        if (candAmounts.length > 0) {
          break;
        }
      }
    }

    if (!resolvedNumber) {
      const neighborPrev = `${prevLine} ${prevPrevLine}`
        .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
        .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ');
      const prevMaskedMatch =
        neighborPrev.match(/\d{4}-\d{2}[*X•]{2}-[*X•]{4}-(\d{4})/) ||
        neighborPrev.match(
          /(?:(?:AMEX|MCARD|MASTERCARD|VISA|AMERICAN\s+EXPRESS)\s*(?:[*X•.°+-]+\s*-?\s*|-\s*|\s+)(\d{4})\b(?!-[\d*X•])|[*X•]{2,4}-?(\d{4})\b)/i
        );
      const prevAccMatch =
        neighborPrev.match(/(?:N\.?°?\s*|No\.?\s*|#\s*)(\d[\d-]{3,20}\d)\b/i) ||
        neighborPrev.match(/\b(\d{6,20})\b/);

      resolvedNumber = prevMaskedMatch
        ? prevMaskedMatch[1] || prevMaskedMatch[2]
        : prevAccMatch
          ? String(prevAccMatch[1] || '').replace(/-/g, '').trim()
          : '';
    }

    if (!resolvedNumber) continue;

    let labelCandidate = textWithoutAmounts
      .replace(/\d{4}-\d{2}[*X•]{2}-[*X•]{4}-\d{4}/g, ' ')
      .replace(/[*X•]{2,4}-?\d{4}/g, ' ')
      .replace(/`\d{4,20}`/g, ' ')
      .replace(/\b\d{4,20}\b/g, ' ')
      .replace(/\(\s*y\s*\)/gi, ' ')
      .replace(/->/g, ' ')
      .replace(/\b(?:saldo|disponible|en\s+reserva|pignorado|actual|balance|n\.?°?|no\.?|moneda|total)\b\s*[:|-]?/gi, ' ')
      .replace(/[|•:;()]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (nextLineBrand && /HN\s*-\s*Tarjeta/i.test(labelCandidate)) {
      labelCandidate = `${labelCandidate} (${nextLineBrand.toUpperCase()})`;
    }

    // Si el label en la línea del monto está vacío o es solo país/titular, mirar 1 a 3 líneas arriba para capturar TIPO (ej. CUENTA DE AHORROS)
    const isOwnerOrCountryOnly =
      /^(?:Honduras|Panam[aá]|Guatemala|El\s+Salvador|Costa\s+Rica|Nicaragua)\b/i.test(labelCandidate);
    if (!labelCandidate || labelCandidate.length < 3 || isOwnerOrCountryOnly) {
      const aboveCandidates = [prevLine, prevPrevLine, prev3Line];
      for (const aboveRaw of aboveCandidates) {
        if (!aboveRaw) continue;
        if (extractAmountsFromStr(aboveRaw).length > 0) break;
        const cleanAbove = aboveRaw
          .replace(/Saldo\s+(?:total|en\s+reserva|pignorado|disponible)[\s\S]*$/i, '')
          .replace(/\b\d{6,20}\b/g, ' ')
          .replace(/[|•:;/]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (
          cleanAbove.length >= 3 &&
          !/^(?:resumen|banca|productos|estado|cuentas\s+personales|tarjetas\s+personales|buenas|todos\s+mis)/i.test(
            cleanAbove
          )
        ) {
          labelCandidate =
            /\b(?:cuenta\s+de\s+ahorros?|cuenta\s+de\s+cheques?|cuenta\s+corriente|tarjeta\s+de\s+cr[eé]dito|pr[eé]stamo|certificado)\b/i.test(
              cleanAbove
            )
              ? cleanAbove
              : labelCandidate && !isOwnerOrCountryOnly
                ? labelCandidate
                : cleanAbove;
          if (
            /\b(?:cuenta\s+de\s+ahorros?|cuenta\s+de\s+cheques?|cuenta\s+corriente|tarjeta\s+de\s+cr[eé]dito|pr[eé]stamo|certificado)\b/i.test(
              cleanAbove
            )
          ) {
            break;
          }
        }
      }
    }

    const classification = classifyBankProductType(
      `${currentSection} ${labelCandidate} ${prevLine} ${prevPrevLine} ${line} ${nextLineBrand}`,
      resolvedNumber
    );

    const finalLabel =
      labelCandidate && labelCandidate.length >= 3
        ? labelCandidate
        : classification.productType;

    const dualBalances = {};
    for (const a of amountMatches) {
      dualBalances[a.currency] = a.balance;
    }

    // Verificar si se solicitó expandir tarjetas con doble saldo HNL y USD (> 0 en ambas monedas)
    const nonZeroAmounts = amountMatches.filter((a) => a.balance > 0);
    const distinctCurrencies = new Set(amountMatches.map((a) => a.currency));
    const hasDualCurrencies =
      expandDual &&
      classification.isCreditCard &&
      nonZeroAmounts.length >= 2 &&
      new Set(nonZeroAmounts.map((a) => a.currency)).size >= 2;

    if (hasDualCurrencies) {
      for (const a of nonZeroAmounts) {
        addAccountEntry({
          bankName,
          accountType: finalLabel,
          productType: classification.productType,
          accountNumber: resolvedNumber,
          currency: a.currency,
          currentBalance: a.balance,
          isCreditCard: true,
          isLoan: false,
          dualBalances,
        });
      }
    } else {
      // Si hay múltiples columnas de saldo de la MISMA moneda en la línea (ej. Total | Reserva | Pignorado | Disponible),
      // tomar el Saldo disponible (última columna si hay >=4 columnas, o el último monto distinto de cero).
      const chosen =
        distinctCurrencies.size === 1 && amountMatches.length >= 2
          ? amountMatches.length >= 4
            ? amountMatches[amountMatches.length - 1]
            : nonZeroAmounts[nonZeroAmounts.length - 1] || amountMatches[amountMatches.length - 1]
          : nonZeroAmounts[0] || amountMatches[0];
      addAccountEntry({
        bankName,
        accountType: finalLabel,
        productType: classification.productType,
        accountNumber: resolvedNumber,
        currency: chosen.currency,
        currentBalance: chosen.balance,
        isCreditCard: classification.isCreditCard,
        isLoan: classification.isLoan,
        ...(Object.keys(dualBalances).length > 1 ? { dualBalances } : {}),
      });
    }

    if (consumedForwardLines > 0) {
      i += consumedForwardLines;
    }
  }

  // Extraer lista de movimientos / transacciones (`transactionsList`)
  const transactionsList = [];
  const txRegex =
    /(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|20\d{2}-\d{2}-\d{2})\s+([\s\S]+?)\s+(?:(Cr[eé]dito|D[eé]bito|Abono|Cargo|Dep[oó]sito|Retiro)\s+)?(?:(LPS|HNL|USD|US\$|\$|L\.?)\s*)?(\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,9}\.\d{2})/gi;

  let txMatch;
  while ((txMatch = txRegex.exec(cleanedText)) !== null) {
    const rawDate = txMatch[1];
    const rawConcept = txMatch[2]
      .replace(/\r?\n/g, ' ')
      .replace(/\b(?:Cr[eé]dito|D[eé]bito|Abono|Cargo)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rawTypeHint = txMatch[3] || '';
    const rawCur = txMatch[4] || accountsList[0]?.currency || regionalConfig.currency || 'HNL';
    const rawAmt = txMatch[5];

    const amount = sanitizeNumericAmount(rawAmt);
    if (amount > 0 && rawConcept && !isMobileUiNoiseLine(rawConcept)) {
      transactionsList.push(
        normalizeHybridTransactionItem(
          {
            date: rawDate,
            concept: rawConcept,
            type: classifyTransactionType(rawTypeHint, rawConcept),
            amount,
            currency: rawCur,
            country: targetCountry,
            selected: true,
          },
          transactionsList.length,
          accountsList[0]?.currency || regionalConfig.currency || 'HNL',
          targetCountry
        )
      );
    }
  }

  return {
    country: targetCountry,
    bankName: accountsList[0]?.bankName || bankName,
    accountsList,
    transactionsList,
    taxMetadata: detectCountryTaxAndCurrency(cleanedText, targetCountry),
  };
}

/**
 * Convierte un archivo (`File` / `Blob`) o Data URL a `{ base64Data, mimeType, dataUrl, isPdf }`.
 *
 * @param {File | Blob | string} fileOrDataUrl
 */
async function encodeMediaForGeminiVision(fileOrDataUrl) {
  if (typeof fileOrDataUrl === 'string') {
    const trimmed = fileOrDataUrl.trim();
    const match = trimmed.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      return {
        mimeType: match[1],
        base64Data: match[2],
        dataUrl: trimmed,
        isPdf: match[1] === 'application/pdf',
      };
    }
    return {
      mimeType: 'image/png',
      base64Data: trimmed,
      dataUrl: `data:image/png;base64,${trimmed}`,
      isPdf: false,
    };
  }

  if (!fileOrDataUrl || typeof fileOrDataUrl !== 'object') {
    return {
      mimeType: 'image/png',
      base64Data: '',
      dataUrl: '',
      isPdf: false,
    };
  }

  const fileName = String(fileOrDataUrl.name || '');
  const isPdf =
    fileOrDataUrl.type === 'application/pdf' || /\.pdf$/i.test(fileName);
  const mimeType = isPdf
    ? 'application/pdf'
    : fileOrDataUrl.type || 'image/png';

  if (typeof FileReader !== 'undefined' && typeof Blob !== 'undefined' && fileOrDataUrl instanceof Blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const base64Data = dataUrl.replace(/^data:[^;]+;base64,/, '');
        resolve({ base64Data, mimeType, dataUrl, isPdf });
      };
      reader.onerror = () => reject(new Error('No se pudo codificar el archivo.'));
      reader.readAsDataURL(fileOrDataUrl);
    });
  }

  if (typeof fileOrDataUrl.arrayBuffer === 'function') {
    const arrayBuffer = await fileOrDataUrl.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64Data =
      typeof btoa === 'function'
        ? btoa(binary)
        : Buffer.from(arrayBuffer).toString('base64');
    return {
      base64Data,
      mimeType,
      dataUrl: `data:${mimeType};base64,${base64Data}`,
      isPdf,
    };
  }

  return {
    mimeType,
    base64Data: String(fileOrDataUrl.base64Data || ''),
    dataUrl: '',
    isPdf,
  };
}

/**
 * Etapa Secundaria (Fallback con Gemini 2.5 Flash Vision API):
 * Envía la imagen o PDF a Gemini 2.5 Flash forzando una respuesta estructurada en JSON
 * con los arreglos `accountsList` y `transactionsList`.
 *
 * @param {File | Blob | string | object} fileOrDataUrl
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   ocrText?: string,
 *   bankTemplates?: Array<object>,
 *   model?: string
 * }} [options]
 */
export async function invokeGemini25FlashFallback(fileOrDataUrl, options = {}) {
  const fetchFn =
    options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) {
    return null;
  }

  const { base64Data, mimeType } = await encodeMediaForGeminiVision(fileOrDataUrl);
  const apiKey = String(options.apiKey || '').trim();
  const model = String(options.model || GEMINI_VISION_MODEL).trim() || GEMINI_VISION_MODEL;
  const templates = Array.isArray(options.bankTemplates) ? options.bankTemplates : [];
  const promptWithTemplates = buildFewShotPromptWithTemplates(
    HYBRID_EXTRACTOR_SYSTEM_PROMPT,
    templates
  );

  // 1. Llamada directa a Gemini 2.5 Flash API si hay API Key disponible
  if (apiKey && base64Data) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: promptWithTemplates },
                {
                  inlineData: {
                    mimeType,
                    data: base64Data,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: HYBRID_EXTRACTOR_JSON_SCHEMA,
          },
        }),
      });

      if (response.ok) {
        const payload = await response.json();
        const rawJson = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (rawJson) {
          const parsed = JSON.parse(rawJson);
          return {
            parsed,
            source: model,
            promptUsed: promptWithTemplates,
          };
        }
      }
    } catch {
      // Fallback al endpoint del servidor `/api/ai/scan-account`
    }
  }

  // 2. Llamada al endpoint del proyecto `/api/ai/scan-account`
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers['x-gemini-api-key'] = apiKey;
    }
    const res = await fetchFn('/api/ai/scan-account', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        imageBase64: base64Data,
        mimeType,
        ocrTextFallback: options.ocrText || '',
        fewShotPrompt: promptWithTemplates,
        bankTemplates: templates,
        apiKey: apiKey || undefined,
      }),
    });
    if (res.ok) {
      const body = await res.json();
      if (body?.ok && body?.data) {
        return {
          parsed: body.data,
          source: body.source || `genkit:${model}`,
          promptUsed: promptWithTemplates,
        };
      }
    }
  } catch {
    // Fallback local si no hay red
  }

  return null;
}

/**
 * Motor Principal de Procesamiento Híbrido (`extractBankDataHybrid`):
 *
 * - Etapa Primaria (Motor Local Open-Source):
 *   1. Ejecuta Tesseract.js localmente en el navegador (costo de API $0, Local-First).
 *   2. Compara el texto extraído contra los patrones almacenados en `bank_templates` (IndexedDB / Firestore).
 *   3. Si la confianza es suficiente y coincide con un formato conocido en `bank_templates`,
 *      devuelve `accountsList` y `transactionsList` de inmediato sin consumir API.
 *
 * - Etapa Secundaria (Fallback con Gemini 2.5 Flash Vision API):
 *   1. Si la confianza del OCR local es baja (`< confidenceThreshold`) o el formato es totalmente nuevo,
 *      envía la imagen/PDF a la API de Gemini 2.5 Flash (`gemini-2.5-flash`).
 *   2. Fuerza una respuesta estructurada en JSON con `accountsList` y `transactionsList`.
 *
 * @param {File | Blob | string | object} fileOrDataUrl
 * @param {{
 *   apiKey?: string,
 *   ocrTextFallback?: string,
 *   ocrFallbackText?: string,
 *   ocrConfidence?: number,
 *   confidenceThreshold?: number,
 *   ocrReader?: Function,
 *   tesseractWorker?: { recognize: Function },
 *   fetchImpl?: typeof fetch,
 *   storage?: Storage,
 *   indexedDb?: IDBFactory,
 *   firestoreDb?: any,
 *   firestoreModule?: any,
 *   templates?: Array<object>,
 *   expandDualCurrencyCards?: boolean,
 *   offline?: boolean,
 *   onProgress?: (status: string, progress?: number) => void
 * }} [options]
 */
export async function extractBankDataHybrid(fileOrDataUrl, options = {}) {
  const confidenceThreshold =
    typeof options.confidenceThreshold === 'number'
      ? options.confidenceThreshold
      : DEFAULT_OCR_CONFIDENCE_THRESHOLD;
  const targetCountry = normalizeUserCountryCode(
    options.country || getActiveUserCountry({ storage: options.storage })
  );
  const regionalConfig = getCountryRegionalConfig(targetCountry);

  // Cargar plantillas desde `bank_templates` filtradas por el `country` del usuario
  const bankTemplates =
    Array.isArray(options.templates) && options.templates.length > 0
      ? filterBankTemplatesByCountry(options.templates, targetCountry, {
          strictCountryOnly: Boolean(options.strictCountryOnly),
        })
      : await fetchBankTemplatesFromFirestore({
          firestoreDb: options.firestoreDb,
          firestoreModule: options.firestoreModule,
          indexedDb: options.indexedDb,
          storage: options.storage,
          country: targetCountry,
          strictCountryOnly: Boolean(options.strictCountryOnly),
        });

  // =========================================================================
  // ETAPA PRIMARIA: Motor Local Open-Source (Tesseract.js + `bank_templates`)
  // =========================================================================
  const localOcr = await runTesseractLocalOcr(fileOrDataUrl, options);
  const ocrText = localOcr.text;
  const ocrConfidence = localOcr.confidence;

  if (ocrText && ocrConfidence >= confidenceThreshold) {
    const templateMatch = await extractOfflineWithLearnedTemplates(ocrText, {
      indexedDb: options.indexedDb,
      storage: options.storage,
      templates: bankTemplates,
      country: targetCountry,
      strictCountryOnly: Boolean(options.strictCountryOnly),
    });

    if (templateMatch.matched && templateMatch.accountsList.length > 0) {
      let rawAccounts = templateMatch.accountsList;

      // Comparar siempre contra el parser multiproducto para evitar truncamientos o pérdida de números de cuenta/secciones
      const multiParsed = parseMultiProductBankText(ocrText, {
        defaultBankName: templateMatch.bankName,
        expandDualCurrencyCards: options.expandDualCurrencyCards === true,
        country: targetCountry,
      });
      const templateValidNums = rawAccounts.filter((a) => String(a?.accountNumber || '').trim()).length;
      const multiValidNums = multiParsed.accountsList.filter((a) =>
        String(a?.accountNumber || '').trim()
      ).length;
      if (
        multiParsed.accountsList.length > rawAccounts.length ||
        (multiParsed.accountsList.length === rawAccounts.length && multiValidNums > templateValidNums)
      ) {
        rawAccounts = multiParsed.accountsList;
      }

      const normalizedAccounts = rawAccounts.map((acc, idx) =>
        normalizeHybridAccountItem(
          { ...acc, country: targetCountry },
          idx,
          templateMatch.bankName
        )
      );
      const normalizedTransactions = (templateMatch.detectedTransactions || []).map(
        (tx, idx) =>
          normalizeHybridTransactionItem(
            tx,
            idx,
            normalizedAccounts[0]?.currency || regionalConfig.currency || 'HNL',
            targetCountry
          )
      );

      const primary = normalizedAccounts[0];
      const taxMetadata = detectCountryTaxAndCurrency(ocrText, targetCountry);
      return {
        stage: 'primary-local-ocr',
        usedGeminiFallback: false,
        apiCost: 0,
        country: targetCountry,
        taxMetadata,
        ocrConfidence,
        ocrText,
        matchedTemplate: templateMatch.template,
        source: `local-tesseract:${templateMatch.template.bankId}`,
        bankName: primary.bankName,
        accountType: primary.accountType,
        productType: primary.productType,
        accountNumber: primary.accountNumber,
        currency: primary.currency,
        currentBalance: primary.currentBalance,
        isCreditCard: primary.isCreditCard,
        isLoan: primary.isLoan,
        status: primary.status,
        accountsList: normalizedAccounts,
        accounts: normalizedAccounts,
        accountsArray: normalizedAccounts,
        transactionsList: normalizedTransactions,
        detectedTransactions: normalizedTransactions,
      };
    }
  }

  // =========================================================================
  // ETAPA SECUNDARIA: Fallback con Gemini 2.5 Flash Vision API
  // (Se activa cuando la confianza del OCR local es baja o el formato es nuevo)
  // =========================================================================
  const isOffline =
    options.offline === true ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);

  if (!isOffline) {
    const geminiResult = await invokeGemini25FlashFallback(fileOrDataUrl, {
      apiKey: options.apiKey,
      fetchImpl: options.fetchImpl,
      ocrText,
      bankTemplates,
      model: options.model || GEMINI_VISION_MODEL,
    });

    if (geminiResult?.parsed) {
      const raw = geminiResult.parsed;
      const rawAccounts =
        Array.isArray(raw.accountsList) && raw.accountsList.length > 0
          ? raw.accountsList
          : Array.isArray(raw.accounts) && raw.accounts.length > 0
            ? raw.accounts
            : Array.isArray(raw.accountsArray) && raw.accountsArray.length > 0
              ? raw.accountsArray
              : raw.accountNumber || raw.currentBalance !== undefined
                ? [raw]
                : [];

      const rawTransactions =
        Array.isArray(raw.transactionsList) && raw.transactionsList.length > 0
          ? raw.transactionsList
          : Array.isArray(raw.detectedTransactions) && raw.detectedTransactions.length > 0
            ? raw.detectedTransactions
            : Array.isArray(raw.transactions)
              ? raw.transactions
              : [];

      const defaultBank = normalizeHybridBankName(
        raw.bankName ||
          rawAccounts[0]?.bankName ||
          regionalConfig.priorityBanks?.[0] ||
          'Banco Atlántida',
        ocrText,
        targetCountry
      );

      const normalizedAccounts = rawAccounts.map((acc, idx) =>
        normalizeHybridAccountItem(
          { ...acc, country: targetCountry },
          idx,
          defaultBank
        )
      );
      const normalizedTransactions = rawTransactions.map((tx, idx) =>
        normalizeHybridTransactionItem(
          tx,
          idx,
          normalizedAccounts[0]?.currency || regionalConfig.currency || 'HNL',
          targetCountry
        )
      );

      if (normalizedAccounts.length > 0) {
        const primary = normalizedAccounts[0];
        const taxMetadata = detectCountryTaxAndCurrency(ocrText, targetCountry);
        return {
          stage: 'secondary-gemini-vision',
          usedGeminiFallback: true,
          apiCost: 1,
          country: targetCountry,
          taxMetadata,
          ocrConfidence,
          ocrText,
          matchedTemplate: null,
          source: geminiResult.source || GEMINI_VISION_MODEL,
          fewShotPromptUsed: geminiResult.promptUsed,
          bankName: primary.bankName,
          accountType: primary.accountType,
          productType: primary.productType,
          accountNumber: primary.accountNumber,
          currency: primary.currency,
          currentBalance: primary.currentBalance,
          isCreditCard: primary.isCreditCard,
          isLoan: primary.isLoan,
          status: primary.status,
          accountsList: normalizedAccounts,
          accounts: normalizedAccounts,
          accountsArray: normalizedAccounts,
          transactionsList: normalizedTransactions,
          detectedTransactions: normalizedTransactions,
        };
      }
    }
  }

  // =========================================================================
  // RESCATE LOCAL HEURÍSTICO MULTIPRODUCTO (Si no hay red/API Key y el formato es nuevo)
  // Permite mostrar la vista previa editable en `ImportAccountModal.js` para que el
  // usuario confirme y guarde la huella en `bank_templates`.
  // =========================================================================
  if (ocrText) {
    const multiParsed = parseMultiProductBankText(ocrText, {
      expandDualCurrencyCards: options.expandDualCurrencyCards !== false,
      country: targetCountry,
    });

    if (multiParsed.accountsList.length > 0 || multiParsed.transactionsList.length > 0) {
      const fallbackAccounts =
        multiParsed.accountsList.length > 0
          ? multiParsed.accountsList
          : [
              normalizeHybridAccountItem(
                {
                  bankName: multiParsed.bankName,
                  accountType: 'Cuenta de Ahorro',
                  productType: BANK_PRODUCT_TYPES.SAVINGS,
                  accountNumber: '',
                  currency: regionalConfig.currency || 'HNL',
                  country: targetCountry,
                  currentBalance: 0,
                },
                0,
                multiParsed.bankName
              ),
            ];

      const primary = fallbackAccounts[0];
      return {
        stage: 'local-heuristic-new-format',
        usedGeminiFallback: false,
        apiCost: 0,
        country: targetCountry,
        taxMetadata: multiParsed.taxMetadata,
        ocrConfidence,
        ocrText,
        matchedTemplate: null,
        source: 'local-ocr-heuristic',
        bankName: primary.bankName,
        accountType: primary.accountType,
        productType: primary.productType,
        accountNumber: primary.accountNumber,
        currency: primary.currency,
        currentBalance: primary.currentBalance,
        isCreditCard: primary.isCreditCard,
        isLoan: primary.isLoan,
        status: primary.status,
        accountsList: fallbackAccounts,
        accounts: fallbackAccounts,
        accountsArray: fallbackAccounts,
        transactionsList: multiParsed.transactionsList,
        detectedTransactions: multiParsed.transactionsList,
      };
    }
  }

  throw new Error(
    'No se pudo extraer la información bancaria. Verifica la imagen/PDF o configura tu Gemini API Key.'
  );
}

export {
  BANK_TEMPLATES_COLLECTION,
  BANK_TEMPLATES_LOCAL_STORE,
  computeLayoutFingerprint,
  filterBankTemplatesByCountry,
  getAllLocalBankTemplates,
  learnBankTemplateFromConfirmation,
  detectCountryTaxAndCurrency,
};
