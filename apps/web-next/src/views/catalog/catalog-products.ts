import type { CatalogClaim, CatalogOffering } from '@/api/domains/catalog';
import { safeExternalHref } from '@/utils/url';

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function values(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(' · ');
  if (record(value) && text(value.value)) return [text(value.value), text(value.unit)].filter(Boolean).join(' ');
  return text(value);
}

// Offering.attributes also carries internal selection and extraction metadata.
// Render only product fields or entries inside a structured specification list.
const fields = [
  ['model', 'model', 'modelNumber', 'model_number', 'modelNo', 'model_no', '型号'],
  ['sku', 'sku', 'SKU'],
  ['material', 'materials', 'material', '材质'],
  ['pressure', 'nominalPressure', 'nominal_pressure', '公称压力'],
  ['size', 'size', 'dimensions', 'specification', '规格'],
  ['type', 'productType', 'product_type', 'category', 'type', '产品类型'],
  ['certifications', 'certifications', 'certification', '认证'],
  ['moq', 'moq', 'MOQ', '起订量'],
  ['leadTime', 'lead_time', 'leadTime', '交期'],
  ['features', 'features', '特点'],
] as const;

interface Specification {
  field: typeof fields[number][0] | 'parameters';
  label?: string;
  value: string;
}

function specifications(attrs: Record<string, unknown>) {
  const rows: Specification[] = [];
  for (const [field, ...keys] of fields) {
    const value = keys.map(key => values(attrs[key])).find(Boolean);
    if (value) rows.push({ field, value });
  }
  const params = attrs.params ?? attrs.specifications ?? attrs.specs ?? attrs.parameters;
  if (record(params)) {
    for (const [label, raw] of Object.entries(params)) {
      const value = values(raw);
      if (label.trim() && value) rows.push({ field: 'parameters', label, value });
    }
  } else {
    for (const param of Array.isArray(params) ? params : [params]) {
      const value = values(param);
      const label = record(param) ? text(param.label ?? param.name ?? param.key) : '';
      if (value) rows.push({ field: 'parameters', label, value });
    }
  }
  return rows;
}

function productImage(attrs: Record<string, unknown>) {
  const path = text(attrs.productImageUrl ?? attrs.product_image_url ?? attrs.imageUrl ?? attrs.image_url);
  // An offering's source web page and a manual page are never product photos.
  if (/^\/(?![\\/])[^\\\s]+\.(?:avif|webp|png|jpe?g)(?:\?[^\s]*)?$/i.test(path)) return path;
  const href = safeExternalHref(path);
  return href?.startsWith('https://') ? href : undefined;
}

function isPageNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

export function manualSource(claim: CatalogClaim) {
  const source = claim.documentSource;
  if (source?.status !== 'CURRENT' || typeof source.documentId !== 'string') return null;
  const documentId = source.documentId.trim();
  if (!documentId || /^(null|undefined)$/i.test(documentId)) return null;
  const page = isPageNumber(source.pageNumber) ? source.pageNumber
    : Array.isArray(source.pages) ? source.pages.find(isPageNumber) : undefined;
  return {
    documentId,
    filename: text(source.documentFilename),
    page,
    hasPageImage: Boolean(page && source.pageImageAvailable === true),
  };
}

export function approvedMaterials(claims: readonly CatalogClaim[], companyId: string | null) {
  return claims.flatMap(claim => {
    const statement = claim.statement?.trim();
    if (!companyId || claim.companyId !== companyId || claim.status !== 'APPROVED' ||
        claim.requiresTypeReview || !statement || claim.type.toLowerCase() === 'forbidden_expression_candidate') return [];
    const source = manualSource(claim);
    if (claim.documentSource && !source) return [];
    return [{ id: claim.id, type: claim.type.toLowerCase(), statement, source }];
  });
}

export type ApprovedMaterial = ReturnType<typeof approvedMaterials>[number];

export interface CatalogProduct {
  id: string;
  name: string;
  subtitle: string;
  image?: string;
  description?: string;
  evidence?: string;
  href?: string;
  specs: Specification[];
  materials: ApprovedMaterial[];
  primarySource?: ApprovedMaterial['source'];
}

export function selectedOfferings(offerings: readonly CatalogOffering[]) {
  const hasSelection = offerings.some(item => typeof item.attributes?.selectedByUser === 'boolean');
  return hasSelection ? offerings.filter(item => item.attributes?.selectedByUser === true) : offerings;
}

export function catalogProducts(offerings: readonly CatalogOffering[], materials: readonly ApprovedMaterial[]) {
  const selected = new Set(selectedOfferings(offerings));
  const products: CatalogProduct[] = [];
  const byName = new Map<string, CatalogProduct | null>();
  for (const offering of offerings) {
    const name = text(offering.name);
    if (!name) continue;
    const attrs = offering.attributes ?? {};
    const specs = specifications(attrs);
    const product: CatalogProduct = {
      id: offering.id, name, specs,
      image: productImage(attrs),
      description: text(offering.description),
      evidence: text(offering.evidence),
      href: safeExternalHref(offering.sourceUrl),
      subtitle: specs.filter(row => row.value !== name).slice(0, 2).map(row => row.value).join(' · '),
      materials: [],
    };
    if (selected.has(offering)) products.push(product);
    // A duplicate model or withdrawn offering must never claim another row's evidence.
    const identifiers = specs.filter(row => row.field === 'model' || row.field === 'sku').map(row => row.value);
    for (const key of new Set([name, ...identifiers])) {
      byName.set(key, selected.has(offering) && !byName.has(key) ? product : null);
    }
  }

  for (const material of materials) {
    // Catalog parameter statements preserve the full model on line one, including
    // ordering codes. A series label, substring or filename cannot identify a SKU.
    if (material.type === 'param' && material.source) {
      const [heading, ...lines] = material.statement.split(/\r?\n/);
      const name = heading?.trim();
      if (!name) continue;
      const product = byName.get(name);
      if (product) product.materials.push(material);
      else if (!byName.has(name) && lines.some(line => /^.+[:：]\s*\S/.test(line))) {
        // A manual can contain models absent from the company's editable list.
        // Keep each original record separate, even for repeated series names.
        products.push({
          id: 'manual-' + material.id, name, specs: [], materials: [material],
          subtitle: material.source.filename,
        });
      }
    } else if (material.type === 'capability' && material.statement.startsWith('主营产品/服务：')) {
      // Exact text emitted by the approved company-profile draft, not a keyword match.
      byName.get(material.statement.slice('主营产品/服务：'.length).trim())?.materials.push(material);
    }
  }
  for (const product of products) {
    product.primarySource = product.materials.find(item => item.source?.hasPageImage)?.source
      ?? product.materials.find(item => item.source)?.source;
  }
  return products;
}
