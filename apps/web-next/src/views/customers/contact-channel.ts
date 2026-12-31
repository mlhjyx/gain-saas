import { humanizeChannelType } from '@/utils/humanize-labels';
import { useI18n } from 'vue-i18n';
import type { ChannelName } from '@/assets/brand';

const brands: ChannelName[] = ['email', 'phone', 'whatsapp', 'linkedin', 'facebook', 'instagram', 'x', 'tiktok'];

export function useContactChannel() {
  const { t, locale } = useI18n();
  return (raw: string) => {
    const name = raw.trim().toLowerCase();
    const icon = brands.find((brand) => brand === (name === 'twitter' ? 'x' : name));
    if (icon) return { icon, label: t(`workbench.detail.channels.${icon}`) };
    switch (name) {
      case 'supplier_portal': return { label: t('workbench.detail.channels.supplierPortal') };
      case 'form':
      case 'form_url': return { label: t('workbench.detail.channels.form') };
      case 'website': return { label: t('workbench.detail.channels.website') };
      case 'external_id': return { label: t('workbench.detail.channels.externalId') };
      case 'youtube': return { label: t('workbench.detail.channels.youtube') };
      case 'wechat': return { label: t('workbench.detail.channels.wechat') };
      default: return { label: humanizeChannelType(name, locale.value) };
    }
  };
}
