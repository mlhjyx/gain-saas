import { useI18n } from 'vue-i18n';

export function useSettingsStatus() {
  const { t, te } = useI18n();
  return (value: unknown) => {
    const code = String(value ?? '').trim().toUpperCase();
    const key = `settings.statuses.${code}`;
    return /^[A-Z0-9_]+$/.test(code) && te(key) ? t(key) : String(value || t('settings.statuses.UNKNOWN'));
  };
}
