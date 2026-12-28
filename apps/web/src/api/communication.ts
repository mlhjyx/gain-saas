import { preferences } from '@vben/preferences';

import { requestClient } from '#/api/request';

export type ManualReplyMode = 'formal' | 'stub' | 'disabled';
export type Capabilities = {
  unavailable?: boolean;
  mailPause?: boolean;
  manualReply: boolean;
  manualReplyMode?: ManualReplyMode;
  mail: boolean;
  whatsapp: boolean;
};
const unavailable: Capabilities = Object.freeze({
  unavailable: true,
  manualReply: false,
  manualReplyMode: 'disabled',
  mail: false,
  whatsapp: false,
});

export function communicationHeaders() {
  return { 'X-Communication-Locale': preferences.app.locale === 'en-US' ? 'en-US' : 'zh-CN' };
}

export async function fetchCommunicationCapabilities(): Promise<Capabilities> {
  const isStubBuild = Boolean(import.meta.env.DEV && import.meta.env.VITE_COMMUNICATION_MODE === 'stub');
  try {
    const options = { headers: communicationHeaders(), silentErrorToast: true };
    const value = await requestClient.get<Capabilities>('/communication/capabilities', options);
    if (isStubBuild) {
      const manualReply = value.manualReply === true;
      const manualReplyMode: ManualReplyMode =
        value.manualReplyMode === 'formal' || value.manualReplyMode === 'stub' || value.manualReplyMode === 'disabled'
          ? value.manualReplyMode
          : manualReply
            ? 'stub'
            : 'disabled';
      return {
        mailPause: value.mailPause === true,
        manualReply,
        manualReplyMode,
        mail: value.mail === true,
        whatsapp: value.whatsapp === true,
      };
    }
    // Formal/production builds never enable stub simulation, AI mail, WhatsApp, or isolated pause controls.
    if (typeof value.manualReply !== 'boolean' ||
        value.manualReplyMode !== (value.manualReply ? 'formal' : 'disabled')) return unavailable;
    const manualReply = value.manualReply;
    return {
      manualReply,
      manualReplyMode: manualReply ? 'formal' : 'disabled',
      mail: false,
      whatsapp: false,
    };
  } catch {
    return unavailable;
  }
}
