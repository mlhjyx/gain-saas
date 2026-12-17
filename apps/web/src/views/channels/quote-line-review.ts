import type { PurchaseQuoteVersionView } from '#/api/purchases';

export interface LineReviewEnv {
  DEV?: boolean;
  VITE_COMMUNICATION_MODE?: string;
}

export type LineReviewStatus = 'matched' | 'needs_confirm' | 'unmatched';
export type LineReviewFormat = 'plain' | 'tsv';

export type LineConflictKind =
  | 'comma_decimal_ambiguous'
  | 'duplicate_item_no'
  | 'missing_quantity'
  | 'model_price_conflict'
  | 'model_quantity_conflict'
  | 'model_spec_conflict'
  | 'negation_or_cancel'
  | 'partial_model_match'
  | 'unrecognized_format';

export interface LineReviewRow {
  lineNumber: number;
  itemNumber: string | null;
  rawLine: string;
  format: LineReviewFormat;
  model: string | null;
  quantityRaw: string | null;
  unit: string | null;
  requirements: string | null;
  specTokens: string[];
  priceHint: string | null;
  matchedModels: string[];
  status: LineReviewStatus;
  conflicts: LineConflictKind[];
  reasons: string[];
  conflictWithLines: number[];
}

export interface LineReviewSummary {
  rawText: string;
  inputFormat: 'empty' | 'mixed' | 'plain' | 'tsv';
  headerSkipped: boolean;
  headerLine: { lineNumber: number; rawLine: string } | null;
  knownModels: string[];
  rows: LineReviewRow[];
  totalLines: number;
  nonEmptyLines: number;
  blankLines: number;
  matchedCount: number;
  needsConfirmCount: number;
  unmatchedCount: number;
  conflictRowCount: number;
}

const EXCLUDED_MODEL_TOKENS = new Set([
  'CFR',
  'CIF',
  'CNY',
  'DAP',
  'DDP',
  'EUR',
  'EXW',
  'FCA',
  'FOB',
  'GBP',
  'HZ',
  'KG',
  'MM',
  'MXN',
  'NO',
  'PC',
  'PCS',
  'QTY',
  'SET',
  'SETS',
  'TON',
  'TONS',
  'UNIT',
  'UNITS',
  'USD',
]);

const HEADER_MODEL_RE = /^(?:型号|产品|品名|物料|料号|货号|model|sku|product|item\s*code|part\s*(?:no|number)?)$/i;
const HEADER_ITEM_NO_RE = /^(?:序号|编号|项次|行号|no\.?|#|item(?:\s*no\.?)?|line)$/i;
const HEADER_QTY_RE = /^(?:数量|订购数量|qty|quantity|amount)$/i;
const HEADER_UNIT_RE = /^(?:单位|unit|uom)$/i;
const HEADER_REQ_RE = /^(?:要求|规格|备注|条款|说明|spec|specs|requirement|requirements|note|notes|remarks|terms)$/i;
const HEADER_PRICE_RE = /^(?:单价|价格|报价|目标价|price|unit\s*price|target\s*price)$/i;

const UNIT_PATTERN = '(?:pcs|pc|sets?|units?|boxes?|cartons?|bags?|rolls?|kg|g|tons?|mt|m|cm|mm|台|套|件|个|箱|只|支|批|米|吨)';
const STANDALONE_UNIT_RE = new RegExp(`^\\s*(${UNIT_PATTERN})\\s*$`, 'i');
const QTY_WITH_UNIT_RE = new RegExp(`(?<![A-Za-z0-9-])(\\d+(?:[.,]\\d+)*)\\s*(${UNIT_PATTERN})(?![A-Za-z])`, 'i');
const QTY_WITH_UNIT_ALL_RE = new RegExp(`(?<![A-Za-z0-9-])(\\d+(?:[.,]\\d+)*)\\s*(${UNIT_PATTERN})(?![A-Za-z])`, 'gi');
const QTY_PREFIXED_RE = new RegExp(`(?:qty|quantity|数量|×|\\bx)\\s*[:：=]?\\s*(\\d+(?:[.,]\\d+)*)(?:\\s*(${UNIT_PATTERN}))?`, 'i');
const QTY_PREFIXED_ALL_RE = new RegExp(`(?:qty|quantity|数量|×|\\bx)\\s*[:：=]?\\s*(\\d+(?:[.,]\\d+)*)(?:\\s*(${UNIT_PATTERN}))?`, 'gi');
const BARE_QTY_CELL_RE = new RegExp(`^\\s*(\\d+(?:[.,]\\d+)*)(?:\\s*(${UNIT_PATTERN}))?\\s*$`, 'i');

const COMMA_DECIMAL_RE = /(?<!\d)\d+,\d+(?!\d)/;
const NEGATION_RE = /(?:\b(?:not|no(?!\s*(?:[.:：#]|\d))|don't|dont|cancel(?:led|ed)?|exclude(?:d)?|instead\s+of|without|change(?:d)?\s+(?:from|to)|replace(?:d)?\s+with)\b|不要|取消|不含|不是|改为|改成|改作|换作|换成|删掉|去掉|作废|非(?=[A-Za-z0-9\u4e00-\u9fff]))/i;
const FREQ_RE = /\b(50|60)\s*hz\b/gi;
const VOLT_RE = /\b(110|120|220|230|240|380|400|415|440|480)\s*v\b/gi;
const INCOTERM_RE = /\b(EXW|FCA|FOB|CFR|CIF|DAP|DDP)\b/gi;
const PRICE_HINT_RE = /(?:(?:USD|EUR|CNY|GBP|MXN|\$|€|¥)\s*\d+(?:[.,]\d+)*|\b\d+(?:[.,]\d+)*\s*(?:USD|EUR|CNY|GBP|MXN)\b)/i;
const PRICE_HINT_ALL_RE = /(?:(?:USD|EUR|CNY|GBP|MXN|\$|€|¥)\s*\d+(?:[.,]\d+)*|\b\d+(?:[.,]\d+)*\s*(?:USD|EUR|CNY|GBP|MXN)\b)/gi;

export function isQuoteLineReviewEnabled(env?: LineReviewEnv): boolean {
  const source = env ?? (import.meta.env as LineReviewEnv | undefined);
  return source?.DEV === true && source?.VITE_COMMUNICATION_MODE === 'stub';
}

export function normalizeModelKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s_]+/g, '-');
}

export function extractConversationQuoteModels(
  quotes: readonly Pick<PurchaseQuoteVersionView, 'conversationId' | 'modelOrOfferingRefs' | 'status'>[],
  conversationId: string,
): string[] {
  const seen = new Map<string, string>();
  for (const quote of quotes) {
    if (quote.conversationId !== conversationId) continue;
    if (quote.status === 'revoked') continue;
    for (const ref of quote.modelOrOfferingRefs) {
      const trimmed = ref.trim();
      if (!trimmed) continue;
      const key = normalizeModelKey(trimmed);
      if (!seen.has(key)) seen.set(key, trimmed);
    }
  }
  return [...seen.values()];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeItemNumber(raw: string): string {
  return raw.trim().replace(/^[#No.\s]+/i, '').replace(/^0+(?=\d)/, '').toUpperCase();
}

function isSpecLikeToken(token: string): boolean {
  const upper = token.trim().toUpperCase();
  if (!upper || EXCLUDED_MODEL_TOKENS.has(upper)) return true;
  if (/^\d+(?:[.,]\d+)*$/.test(upper)) return true;
  if (/^\d+\s*(?:HZ|V|KW|W|A|MM|CM|M|KG|G|L|PCS|PC|SET|SETS)$/i.test(upper)) return true;
  return false;
}

function detectTsvHeader(cells: string[]): {
  isHeader: boolean;
  cols: {
    itemNo: number;
    model: number;
    qty: number;
    unit: number;
    price: number;
    req: number[];
  };
} {
  const cols = { itemNo: -1, model: -1, qty: -1, unit: -1, price: -1, req: [] as number[] };
  if (cells.length < 2) return { isHeader: false, cols };
  // Real data lines usually contain digits; never treat a row containing digits as a header.
  if (cells.some((cell) => /\d/.test(cell))) return { isHeader: false, cols };

  let matchedHeaderCells = 0;
  cells.forEach((cell, idx) => {
    const trimmed = cell.trim();
    if (!trimmed) return;
    if (cols.itemNo < 0 && HEADER_ITEM_NO_RE.test(trimmed)) {
      cols.itemNo = idx;
      matchedHeaderCells += 1;
    } else if (cols.model < 0 && HEADER_MODEL_RE.test(trimmed)) {
      cols.model = idx;
      matchedHeaderCells += 1;
    } else if (cols.qty < 0 && HEADER_QTY_RE.test(trimmed)) {
      cols.qty = idx;
      matchedHeaderCells += 1;
    } else if (cols.unit < 0 && HEADER_UNIT_RE.test(trimmed)) {
      cols.unit = idx;
      matchedHeaderCells += 1;
    } else if (cols.price < 0 && HEADER_PRICE_RE.test(trimmed)) {
      cols.price = idx;
      matchedHeaderCells += 1;
    } else if (HEADER_REQ_RE.test(trimmed)) {
      cols.req.push(idx);
      matchedHeaderCells += 1;
    }
  });

  const isHeader = matchedHeaderCells >= 2 && (cols.model >= 0 || cols.qty >= 0 || cols.itemNo >= 0);
  return { isHeader, cols };
}

function extractQuantity(text: string): { quantityRaw: string | null; unit: string | null } {
  const prefixed = QTY_PREFIXED_RE.exec(text);
  if (prefixed) {
    return {
      quantityRaw: prefixed[1] ?? null,
      unit: prefixed[2] ? prefixed[2].trim() : null,
    };
  }
  const withUnit = QTY_WITH_UNIT_RE.exec(text);
  if (withUnit) {
    return {
      quantityRaw: withUnit[1] ?? null,
      unit: withUnit[2] ? withUnit[2].trim() : null,
    };
  }
  return { quantityRaw: null, unit: null };
}

function extractSpecs(text: string): {
  specTokens: string[];
  freqs: string[];
  volts: string[];
  incoterms: string[];
} {
  const freqs = new Set<string>();
  const volts = new Set<string>();
  const incoterms = new Set<string>();

  for (const m of text.matchAll(FREQ_RE)) {
    if (m[1]) freqs.add(`${m[1]}Hz`);
  }
  for (const m of text.matchAll(VOLT_RE)) {
    if (m[1]) volts.add(`${m[1]}V`);
  }
  for (const m of text.matchAll(INCOTERM_RE)) {
    if (m[1]) incoterms.add(m[1].toUpperCase());
  }

  return {
    specTokens: [...freqs, ...volts, ...incoterms],
    freqs: [...freqs],
    volts: [...volts],
    incoterms: [...incoterms],
  };
}

function normalizeUnit(unit: string | null): string | null {
  if (!unit) return null;
  const lower = unit.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'pc' || lower === 'pcs') return 'pcs';
  if (lower === 'set' || lower === 'sets') return 'sets';
  if (lower === 'unit' || lower === 'units') return 'units';
  if (lower === 'box' || lower === 'boxes') return 'boxes';
  if (lower === 'carton' || lower === 'cartons') return 'cartons';
  if (lower === 'bag' || lower === 'bags') return 'bags';
  if (lower === 'roll' || lower === 'rolls') return 'rolls';
  if (lower === 'ton' || lower === 'tons' || lower === 'mt') return 'tons';
  return lower;
}

function extractAllQuantities(text: string): Array<{ qty: string; unit: string | null }> {
  const found: Array<{ qty: string; unit: string | null }> = [];
  const seen = new Set<string>();
  const push = (qty: string | undefined, unit: string | undefined) => {
    if (!qty) return;
    const normQty = qty.trim().toLowerCase();
    const normUnit = normalizeUnit(unit ?? null);
    const key = `${normQty}|${normUnit ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ qty: normQty, unit: normUnit });
    }
  };
  for (const m of text.matchAll(QTY_PREFIXED_ALL_RE)) {
    push(m[1], m[2]);
  }
  for (const m of text.matchAll(QTY_WITH_UNIT_ALL_RE)) {
    push(m[1], m[2]);
  }
  return found;
}

function extractAllPriceHints(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(PRICE_HINT_ALL_RE)) {
    if (m[0]) seen.add(m[0].replace(/\s+/g, ' ').trim().toUpperCase());
  }
  return [...seen];
}

function extractPriceHint(text: string): string | null {
  const m = PRICE_HINT_RE.exec(text);
  return m ? m[0].trim() : null;
}

function extractModelFromText(text: string, sortedKnownModels: readonly string[]): string | null {
  // Prefer direct matches against current conversation's visible quote models (longest first).
  for (const known of sortedKnownModels) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(known)}(?![A-Za-z0-9_-])`, 'i');
    const match = pattern.exec(text);
    if (match) return match[0];
  }

  // Fallback: look for structured SKU / model tokens containing letters and digits (e.g. WP-500, GX-UNKNOWN-99).
  const candidateRe = /\b[A-Za-z]{1,10}(?:[-_][A-Za-z0-9]+)+|\b[A-Za-z]{2,8}\d+[A-Za-z0-9._/-]*\b/g;
  for (const m of text.matchAll(candidateRe)) {
    const token = m[0];
    if (!isSpecLikeToken(token) && /\d/.test(token)) {
      return token;
    }
  }
  return null;
}

function matchAgainstKnownModels(
  model: string | null,
  knownModels: readonly string[],
): { matchedModels: string[]; exact: boolean } {
  if (!model || !knownModels.length) return { matchedModels: [], exact: false };
  const norm = normalizeModelKey(model);

  const exactMatches: string[] = [];
  for (const known of knownModels) {
    if (normalizeModelKey(known) === norm) {
      exactMatches.push(known);
    }
  }
  if (exactMatches.length) {
    return { matchedModels: exactMatches, exact: true };
  }

  const partialMatches: string[] = [];
  const baseOf = (k: string) => {
    const parts = k.split('-');
    return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : k;
  };
  const normBase = baseOf(norm);

  for (const known of knownModels) {
    const knownNorm = normalizeModelKey(known);
    const knownBase = baseOf(knownNorm);
    const containsEither =
      (norm.length >= 3 && (knownNorm.startsWith(`${norm}-`) || knownNorm.includes(norm))) ||
      (knownNorm.length >= 3 && (norm.startsWith(`${knownNorm}-`) || norm.includes(knownNorm)));
    const sameBase = normBase.length >= 4 && normBase === knownBase && normBase.includes('-');
    if (containsEither || sameBase) {
      partialMatches.push(known);
    }
  }
  return { matchedModels: partialMatches, exact: false };
}

function addConflict(
  row: LineReviewRow,
  kind: LineConflictKind,
  reason: string,
  relatedLines?: readonly number[],
) {
  if (!row.conflicts.includes(kind)) {
    row.conflicts.push(kind);
  }
  if (!row.reasons.includes(reason)) {
    row.reasons.push(reason);
  }
  if (relatedLines) {
    for (const ln of relatedLines) {
      if (ln !== row.lineNumber && !row.conflictWithLines.includes(ln)) {
        row.conflictWithLines.push(ln);
      }
    }
    row.conflictWithLines.sort((a, b) => a - b);
  }
}

export function parseQuoteLineReview(
  rawText: string,
  knownModelsInput: readonly string[] = [],
): LineReviewSummary {
  const knownModels = [...new Map(
    knownModelsInput
      .map((m) => m.trim())
      .filter(Boolean)
      .map((m) => [normalizeModelKey(m), m] as const),
  ).values()];
  const sortedKnownModels = [...knownModels].sort((a, b) => b.length - a.length);

  if (!rawText.trim()) {
    return {
      rawText,
      inputFormat: 'empty',
      headerSkipped: false,
      headerLine: null,
      knownModels,
      rows: [],
      totalLines: rawText ? rawText.split(/\r?\n/).length : 0,
      nonEmptyLines: 0,
      blankLines: rawText ? rawText.split(/\r?\n/).length : 0,
      matchedCount: 0,
      needsConfirmCount: 0,
      unmatchedCount: 0,
      conflictRowCount: 0,
    };
  }

  const allLines = rawText.split(/\r?\n/);
  let blankLines = 0;
  let nonEmptyLines = 0;
  let headerLine: { lineNumber: number; rawLine: string } | null = null;
  let headerCols: ReturnType<typeof detectTsvHeader>['cols'] | null = null;
  let tsvRowCount = 0;
  let plainRowCount = 0;

  const rows: LineReviewRow[] = [];
  const specsByRow = new Map<number, ReturnType<typeof extractSpecs>>();

  for (let i = 0; i < allLines.length; i += 1) {
    const rawLine = allLines[i] ?? '';
    const lineNumber = i + 1;
    if (!rawLine.trim()) {
      blankLines += 1;
      continue;
    }
    nonEmptyLines += 1;

    const isTsv = rawLine.includes('\t');
    if (isTsv && rows.length === 0 && !headerLine) {
      const cells = rawLine.split('\t');
      const headerCheck = detectTsvHeader(cells);
      if (headerCheck.isHeader) {
        headerLine = { lineNumber, rawLine };
        headerCols = headerCheck.cols;
        continue;
      }
    }

    let itemNumber: string | null = null;
    let model: string | null = null;
    let quantityRaw: string | null = null;
    let unit: string | null = null;
    let requirements: string | null = null;
    let priceHint: string | null = null;

    if (isTsv) {
      tsvRowCount += 1;
      const cells = rawLine.split('\t').map((c) => c.trim());
      if (headerCols) {
        if (headerCols.itemNo >= 0 && cells[headerCols.itemNo]) {
          itemNumber = cells[headerCols.itemNo]!;
        }
        if (headerCols.model >= 0 && cells[headerCols.model]) {
          model = cells[headerCols.model]!;
        }
        if (headerCols.qty >= 0 && cells[headerCols.qty]) {
          const qtyCell = cells[headerCols.qty]!;
          const bare = BARE_QTY_CELL_RE.exec(qtyCell);
          if (bare) {
            quantityRaw = bare[1] ?? null;
            unit = bare[2] ? bare[2].trim() : null;
          } else {
            const q = extractQuantity(qtyCell);
            quantityRaw = q.quantityRaw;
            unit = q.unit;
          }
        }
        if (headerCols.unit >= 0 && cells[headerCols.unit] && !unit) {
          unit = cells[headerCols.unit]!;
        }
        if (headerCols.price >= 0 && cells[headerCols.price]) {
          priceHint = cells[headerCols.price]!;
        }
        const usedCols = new Set<number>([
          headerCols.itemNo,
          headerCols.model,
          headerCols.qty,
          headerCols.unit,
          headerCols.price,
        ]);
        const reqParts = cells.filter((c, idx) => Boolean(c) && !usedCols.has(idx));
        requirements = reqParts.length ? reqParts.join(' · ') : null;
      } else {
        // Headerless TSV inference
        let offset = 0;
        if (cells.length >= 3 && /^(?:#\s*|no\.?\s*|item\s*)?\d+[a-z]?\.?$/i.test(cells[0] ?? '')) {
          itemNumber = (cells[0] ?? '').replace(/\.$/, '');
          offset = 1;
        }
        const modelCandidate = cells[offset] ?? '';
        if (modelCandidate && !isSpecLikeToken(modelCandidate)) {
          model = modelCandidate;
        } else {
          model = extractModelFromText(rawLine, sortedKnownModels);
        }
        const qtyCell = cells[offset + 1] ?? '';
        if (qtyCell) {
          const bare = BARE_QTY_CELL_RE.exec(qtyCell);
          if (bare) {
            quantityRaw = bare[1] ?? null;
            unit = bare[2] ? bare[2].trim() : null;
          } else {
            const q = extractQuantity(qtyCell);
            quantityRaw = q.quantityRaw;
            unit = q.unit;
          }
        }
        let consumedAfterQty = 0;
        if (quantityRaw && !unit) {
          const nextCell = cells[offset + 2] ?? '';
          const unitMatch = STANDALONE_UNIT_RE.exec(nextCell);
          if (unitMatch?.[1]) {
            unit = unitMatch[1].trim();
            consumedAfterQty = 1;
          }
        }
        const remaining = cells
          .slice(offset + (quantityRaw ? 2 + consumedAfterQty : 1))
          .filter(Boolean);
        requirements = remaining.length ? remaining.join(' · ') : null;
      }
      if (!quantityRaw) {
        const q = extractQuantity(rawLine);
        quantityRaw = q.quantityRaw;
        unit = unit ?? q.unit;
      }
      if (!priceHint) {
        priceHint = extractPriceHint(rawLine);
      }
    } else {
      plainRowCount += 1;
      let rest = rawLine.trim();
      const itemPrefix = /^(?:(?:#|No\.?|Item)\s*([0-9]{1,4}(?:-[A-Za-z0-9]+)?)(?:[.)、:：]?\s+|\s+)|([0-9]{1,4}(?:-[A-Za-z0-9]+)?)[.)、:：]\s*)/i.exec(rest);
      if (itemPrefix) {
        itemNumber = (itemPrefix[1] ?? itemPrefix[2] ?? '').trim() || null;
        rest = rest.slice(itemPrefix[0].length).trim();
      }
      model = extractModelFromText(rest, sortedKnownModels);
      const q = extractQuantity(rest);
      quantityRaw = q.quantityRaw;
      unit = q.unit;
      priceHint = extractPriceHint(rest);
      requirements = rest || null;
    }

    const specs = extractSpecs(rawLine);
    specsByRow.set(lineNumber, specs);

    const { matchedModels, exact } = matchAgainstKnownModels(model, knownModels);
    const row: LineReviewRow = {
      lineNumber,
      itemNumber,
      rawLine,
      format: isTsv ? 'tsv' : 'plain',
      model,
      quantityRaw,
      unit,
      requirements,
      specTokens: specs.specTokens,
      priceHint,
      matchedModels,
      status: matchedModels.length ? 'matched' : 'unmatched',
      conflicts: [],
      reasons: [],
      conflictWithLines: [],
    };

    if (!model && !quantityRaw) {
      addConflict(row, 'unrecognized_format', '未识别出型号或数量，已完整保留原文供人工复核');
    } else if (!matchedModels.length) {
      row.reasons.push(
        knownModels.length
          ? '未匹配到当前会话可见报价型号，已保留原文'
          : '当前会话暂无可对照报价型号，已保留原文待核',
      );
    } else if (!exact) {
      addConflict(row, 'partial_model_match', '仅部分匹配当前会话报价型号，请核对型号与规格差异');
    }

    if (matchedModels.length && !quantityRaw) {
      addConflict(row, 'missing_quantity', '缺少数量信息，需人工核实');
    }

    if (
      (quantityRaw && COMMA_DECIMAL_RE.test(quantityRaw)) ||
      (priceHint && COMMA_DECIMAL_RE.test(priceHint)) ||
      COMMA_DECIMAL_RE.test(rawLine)
    ) {
      addConflict(row, 'comma_decimal_ambiguous', '含逗号数字（可能是小数或千分位），需人工核实');
    }

    if (NEGATION_RE.test(rawLine)) {
      addConflict(row, 'negation_or_cancel', '含否定或变更表述，请回查原文确认意图');
    }

    // Intra-row conflict checks (multiple specs, quantities, or prices within the same line)
    if (specs.freqs.length > 1) {
      addConflict(row, 'model_spec_conflict', `同一行存在频率冲突（${specs.freqs.join(' / ')}）`);
    }
    if (specs.volts.length > 1) {
      addConflict(row, 'model_spec_conflict', `同一行存在电压冲突（${specs.volts.join(' / ')}）`);
    }
    if (specs.incoterms.length > 1) {
      addConflict(row, 'model_spec_conflict', `同一行存在贸易条款冲突（${specs.incoterms.join(' / ')}）`);
    }
    const lineQtys = extractAllQuantities(rawLine);
    if (quantityRaw) {
      const normQty = quantityRaw.trim().toLowerCase();
      const normUnit = normalizeUnit(unit);
      if (!lineQtys.some((q) => q.qty === normQty && (q.unit === normUnit || (!normUnit && q.unit !== null)))) {
        lineQtys.push({ qty: normQty, unit: normUnit });
      }
    }
    const lineDistinctQtyNums = new Set(lineQtys.map((q) => q.qty));
    const lineDistinctQtyUnits = new Set(lineQtys.map((q) => q.unit).filter((u): u is string => Boolean(u)));
    if (lineDistinctQtyNums.size > 1 || lineDistinctQtyUnits.size > 1) {
      addConflict(row, 'model_quantity_conflict', '同一行存在多个不同数量或单位，请核对最终数量');
    }
    const linePrices = extractAllPriceHints(rawLine);
    if (priceHint) {
      const normHint = priceHint.replace(/\s+/g, ' ').trim().toUpperCase();
      if (normHint && !linePrices.includes(normHint)) {
        const bareNum = /^\d+(?:[.,]\d+)*$/.test(normHint) ? normHint : null;
        const alreadyCovered =
          bareNum !== null &&
          linePrices.some((p) => p.replace(/[^0-9.,]/g, '') === bareNum);
        if (!alreadyCovered) {
          linePrices.push(normHint);
        }
      }
    }
    if (linePrices.length > 1) {
      addConflict(row, 'model_price_conflict', '同一行存在多个不同价格线索，请以核准报价为准');
    }

    rows.push(row);
  }

  // Cross-row conflict checks: duplicate item numbers
  const byItemNo = new Map<string, LineReviewRow[]>();
  for (const row of rows) {
    if (!row.itemNumber) continue;
    const key = normalizeItemNumber(row.itemNumber);
    if (!key) continue;
    const list = byItemNo.get(key) ?? [];
    list.push(row);
    byItemNo.set(key, list);
  }
  for (const group of byItemNo.values()) {
    if (group.length < 2) continue;
    const lines = group.map((r) => r.lineNumber);
    for (const row of group) {
      addConflict(row, 'duplicate_item_no', `编号 ${row.itemNumber} 在多行重复出现`, lines);
    }
  }

  // Cross-row conflict checks per normalized model
  const byModel = new Map<string, LineReviewRow[]>();
  for (const row of rows) {
    if (!row.model) continue;
    const key = normalizeModelKey(row.model);
    const list = byModel.get(key) ?? [];
    list.push(row);
    byModel.set(key, list);
  }

  for (const group of byModel.values()) {
    if (group.length < 2) continue;

    // 1. Quantity or unit conflict on same model
    const withQty = group.filter((r) => Boolean(r.quantityRaw));
    const distinctQtys = new Set(withQty.map((r) => r.quantityRaw!.trim().toLowerCase()));
    const distinctUnits = new Set(
      withQty.map((r) => normalizeUnit(r.unit)).filter((u): u is string => Boolean(u)),
    );
    if (distinctQtys.size > 1 || distinctUnits.size > 1) {
      const lines = withQty.map((r) => r.lineNumber);
      for (const row of withQty) {
        addConflict(row, 'model_quantity_conflict', '同型号在多行存在不同数量或单位，请核对最终数量', lines);
      }
    }

    // 2. Spec conflicts (frequency / voltage / incoterm) on same model
    const freqRows = group.filter((r) => (specsByRow.get(r.lineNumber)?.freqs.length ?? 0) > 0);
    const distinctFreqs = new Set(freqRows.flatMap((r) => specsByRow.get(r.lineNumber)?.freqs ?? []));
    const voltRows = group.filter((r) => (specsByRow.get(r.lineNumber)?.volts.length ?? 0) > 0);
    const distinctVolts = new Set(voltRows.flatMap((r) => specsByRow.get(r.lineNumber)?.volts ?? []));
    const incotermRows = group.filter((r) => (specsByRow.get(r.lineNumber)?.incoterms.length ?? 0) > 0);
    const distinctIncoterms = new Set(incotermRows.flatMap((r) => specsByRow.get(r.lineNumber)?.incoterms ?? []));

    if (distinctFreqs.size > 1) {
      const lines = freqRows.map((r) => r.lineNumber);
      for (const row of freqRows) {
        addConflict(row, 'model_spec_conflict', `同型号存在频率冲突（${[...distinctFreqs].join(' / ')}）`, lines);
      }
    }
    if (distinctVolts.size > 1) {
      const lines = voltRows.map((r) => r.lineNumber);
      for (const row of voltRows) {
        addConflict(row, 'model_spec_conflict', `同型号存在电压冲突（${[...distinctVolts].join(' / ')}）`, lines);
      }
    }
    if (distinctIncoterms.size > 1) {
      const lines = incotermRows.map((r) => r.lineNumber);
      for (const row of incotermRows) {
        addConflict(row, 'model_spec_conflict', `同型号存在贸易条款冲突（${[...distinctIncoterms].join(' / ')}）`, lines);
      }
    }

    // 3. Price hint conflict on same model
    const priceRows = group.filter((r) => Boolean(r.priceHint));
    const distinctPrices = new Set(priceRows.map((r) => r.priceHint!.replace(/\s+/g, ' ').toUpperCase()));
    if (distinctPrices.size > 1) {
      const lines = priceRows.map((r) => r.lineNumber);
      for (const row of priceRows) {
        addConflict(row, 'model_price_conflict', '同型号存在不同价格线索，请以核准报价为准', lines);
      }
    }
  }

  // Final status reconciliation: never drop unmatched; matched + any conflict -> needs_confirm
  let matchedCount = 0;
  let needsConfirmCount = 0;
  let unmatchedCount = 0;
  let conflictRowCount = 0;

  for (const row of rows) {
    if (row.conflicts.length > 0) {
      conflictRowCount += 1;
    }
    if (row.matchedModels.length === 0) {
      row.status = 'unmatched';
      unmatchedCount += 1;
    } else if (row.conflicts.length > 0) {
      row.status = 'needs_confirm';
      needsConfirmCount += 1;
    } else {
      row.status = 'matched';
      matchedCount += 1;
    }
  }

  const inputFormat: LineReviewSummary['inputFormat'] =
    tsvRowCount > 0 && plainRowCount > 0
      ? 'mixed'
      : tsvRowCount > 0 || headerLine
        ? 'tsv'
        : 'plain';

  return {
    rawText,
    inputFormat,
    headerSkipped: Boolean(headerLine),
    headerLine,
    knownModels,
    rows,
    totalLines: allLines.length,
    nonEmptyLines,
    blankLines,
    matchedCount,
    needsConfirmCount,
    unmatchedCount,
    conflictRowCount,
  };
}
