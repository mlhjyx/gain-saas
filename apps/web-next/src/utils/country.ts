type CountryCode = string | null | undefined;

// ISO 3166-1 alpha-2. Regional indicators alone also accept unassigned pairs such as ZZ.
const countries = new Set(`
  AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ
  BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM
  DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS
  GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
  KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ
  MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM
  PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV
  SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
  VN VU WF WS YE YT ZA ZM ZW
`.trim().split(/\s+/));

const markets: Record<string, [zh: string, en: string]> = {
  DE: ['德国', 'Germany'],
  NL: ['荷兰', 'Netherlands'],
  JP: ['日本', 'Japan'],
  US: ['美国', 'United States'],
  GB: ['英国', 'United Kingdom'],
  FR: ['法国', 'France'],
  IT: ['意大利', 'Italy'],
  ES: ['西班牙', 'Spain'],
  KR: ['韩国', 'South Korea'],
  AU: ['澳大利亚', 'Australia'],
  CA: ['加拿大', 'Canada'],
  SG: ['新加坡', 'Singapore'],
  MY: ['马来西亚', 'Malaysia'],
  TH: ['泰国', 'Thailand'],
  VN: ['越南', 'Vietnam'],
  ID: ['印度尼西亚', 'Indonesia'],
  IN: ['印度', 'India'],
  AE: ['阿联酋', 'United Arab Emirates'],
  SA: ['沙特阿拉伯', 'Saudi Arabia'],
  BR: ['巴西', 'Brazil'],
  MX: ['墨西哥', 'Mexico'],
  PL: ['波兰', 'Poland'],
  SE: ['瑞典', 'Sweden'],
  CH: ['瑞士', 'Switzerland'],
  AT: ['奥地利', 'Austria'],
  BE: ['比利时', 'Belgium'],
  DK: ['丹麦', 'Denmark'],
  NO: ['挪威', 'Norway'],
  FI: ['芬兰', 'Finland'],
  CZ: ['捷克', 'Czechia'],
  TR: ['土耳其', 'Türkiye'],
  ZA: ['南非', 'South Africa'],
  CN: ['中国', 'China'],
  HK: ['中国香港', 'Hong Kong'],
  TW: ['中国台湾', 'Taiwan'],
};

export function countryFlag(code: CountryCode): string {
  const value = code?.trim() ?? '';
  if (!/^[A-Za-z]{2}$/.test(value)) return '';
  const iso = value.toUpperCase();
  if (!countries.has(iso)) return '';
  const offset = 0x1f1e6 - 65; // Regional indicator A minus ASCII A.
  return String.fromCodePoint(offset + iso.charCodeAt(0), offset + iso.charCodeAt(1));
}

// Reuse the formatter for the current language across filters and table rows.
let regions: { locale: string; names: Intl.DisplayNames } | undefined;

export function countryName(code: CountryCode, locale: string): string {
  const iso = code?.trim().toUpperCase() ?? '';
  if (!countries.has(iso)) return iso;
  const market = markets[iso];
  if (market && /^zh(?:-|$)/i.test(locale)) return market[0];
  if (market && /^en(?:-|$)/i.test(locale)) return market[1];
  try {
    if (regions?.locale !== locale) {
      regions = { locale, names: new Intl.DisplayNames(locale, { type: 'region' }) };
    }
    return regions.names.of(iso) ?? iso;
  } catch {
    return iso;
  }
}

export function formatCountryLabel(code: CountryCode, locale: string, withFlag = true): string {
  const flag = withFlag ? countryFlag(code) : '';
  const name = countryName(code, locale);
  return flag ? `${flag} ${name}` : name;
}
