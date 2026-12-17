import { preferences } from '@vben/preferences';

import { requestClient } from '#/api/request';

type Capabilities = { mailPause?: boolean; manualReply: boolean; mail: boolean; whatsapp: boolean };
const disabled: Capabilities = Object.freeze({ manualReply: false, mail: false, whatsapp: false });

export function communicationHeaders() {
  return { 'X-Communication-Locale': preferences.app.locale === 'en-US' ? 'en-US' : 'zh-CN' };
}

export async function fetchCommunicationCapabilities(): Promise<Capabilities> {
  if (!import.meta.env.DEV || import.meta.env.VITE_COMMUNICATION_MODE !== 'stub') return disabled;
  try {
    const options = { headers: communicationHeaders(), silentErrorToast: true };
    const value = await requestClient.get<Capabilities>('/communication/capabilities', options);
    return { mailPause: value.mailPause === true, manualReply: value.manualReply === true, mail: value.mail === true, whatsapp: value.whatsapp === true };
  } catch {
    return disabled;
  }
}
