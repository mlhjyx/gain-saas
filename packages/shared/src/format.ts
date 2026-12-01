/**
 * 日期/时间显示的唯一口径（v3.0 ch07 QW14）。
 *
 * 租户界面此前 14 个视图各写各的 `toLocaleString()`：同一时刻在不同时区、
 * 不同浏览器 locale 下显示成完全不同的字符串，审计与截图无法对照。
 * 这里固定为「YYYY-MM-DD」「YYYY-MM-DD HH:mm」两种形状（本地时区），
 * 视图只能用 DateText 组件或本文件的函数；`scripts/lint-date-format.mjs`
 * 会在 CI 里禁止 views 直接调用 toLocale*。
 */

export type DateInput = Date | null | number | string | undefined;

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 日期：2026-11-09。无效输入返回空串（调用方自行决定占位符）。 */
export function formatDate(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 日期时间：2026-11-09 17:05（本地时区，24 小时制）。 */
export function formatDateTime(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '';
  return `${formatDate(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 日期时间到秒：2026-11-09 17:05:42（审计/轨迹这类需要精确时刻的场合）。 */
export function formatDateTimeSeconds(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '';
  return `${formatDateTime(date)}:${pad2(date.getSeconds())}`;
}

/** 默认美元兑人民币展示汇率（仅用于前端人民币展示折算，不改变底层 micro-USD 接口字段）。 */
export const DEFAULT_USD_TO_CNY_RATE = 7.2;

/**
 * 将引擎 micro-USD 数值按可配置汇率折算为人民币（¥）展示：
 * - 非零极小值（< ¥0.01）保留 4 位小数避免单次模型调用成本误显示为 ¥0.00；
 * - 常规金额保留 2 位小数并加千分位逗号。
 */
export function formatMicrosCny(
  microsUsd: string | bigint | number | null | undefined,
  fxRate: number = DEFAULT_USD_TO_CNY_RATE,
): string {
  if (microsUsd === null || microsUsd === undefined) return '¥0.00';
  const rate = Number.isFinite(fxRate) && fxRate > 0 ? fxRate : DEFAULT_USD_TO_CNY_RATE;
  const numericMicros =
    typeof microsUsd === 'bigint'
      ? Number(microsUsd)
      : typeof microsUsd === 'number'
        ? microsUsd
        : Number(microsUsd.trim());
  if (!Number.isFinite(numericMicros) || numericMicros === 0) return '¥0.00';
  const cny = (numericMicros / 1_000_000) * rate;
  return formatCnyAmount(cny);
}

/** 将美元金额按可配置汇率折算为人民币（¥）展示。 */
export function formatUsdToCny(
  usd: number | string | null | undefined,
  fxRate: number = DEFAULT_USD_TO_CNY_RATE,
): string {
  if (usd === null || usd === undefined) return '¥0.00';
  const rate = Number.isFinite(fxRate) && fxRate > 0 ? fxRate : DEFAULT_USD_TO_CNY_RATE;
  const num = typeof usd === 'number' ? usd : Number(String(usd).trim());
  if (!Number.isFinite(num) || num === 0) return '¥0.00';
  return formatCnyAmount(num * rate);
}

/** 直接格式化人民币（¥）金额展示（正负号、千分位、极小非零值保留 4 位小数）。 */
export function formatCny(cny: number | string | null | undefined): string {
  if (cny === null || cny === undefined) return '¥0.00';
  const num = typeof cny === 'number' ? cny : Number(String(cny).trim());
  if (!Number.isFinite(num) || num === 0) return '¥0.00';
  return formatCnyAmount(num);
}

function formatCnyAmount(cny: number): string {
  const negative = cny < 0;
  const abs = Math.abs(cny);
  const decimals = abs > 0 && abs < 0.01 ? 4 : 2;
  const fixed = abs.toFixed(decimals);
  const [intPart, fracPart] = fixed.split('.');
  const grouped = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}¥${grouped}.${fracPart ?? '00'}`;
}
