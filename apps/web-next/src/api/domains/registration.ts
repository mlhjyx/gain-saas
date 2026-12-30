/**
 * 企业入驻 3-Tab（/register）域 API 客户端。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/auth.controller.ts
 *  - apps/server/src/tenant/registration.service.ts
 *
 * 关键红线：
 *  - 进页必先调 GET /api/auth/registration-policy；
 *  - /auth/register / /auth/registration-policy / /auth/registration/* 均在 401 豁免名单内；
 *  - POST /api/auth/register（202）JSON 体上限 16KB，同表单重提须复用同一 uuidV4 requestId；
 *  - verificationAvailable=false 时 code/progress/supplement 返 503 VERIFICATION_UNAVAILABLE。
 */

import { httpGet, httpPost } from '../http';

export interface RegistrationPolicy {
  inviteCodeRequired: boolean;
  verificationAvailable: boolean;
}

export interface SubmitRegistrationInput {
  requestId: string;
  companyName: string;
  email: string;
  region?: string;
  registrationNumber?: string;
  inviteCode?: string;
}

export interface SubmitRegistrationResult {
  code: 'APPLICATION_RECEIVED';
  reference: string;
}

export interface SendRegistrationCodeInput {
  reference: string;
  email: string;
  purpose: 'progress' | 'supplement';
}

export interface VerificationRequestedResult {
  code: 'VERIFICATION_REQUESTED';
}

export interface QueryRegistrationProgressInput {
  reference: string;
  email: string;
  code: string;
}

export interface SubmitRegistrationSupplementInput {
  reference: string;
  email: string;
  code: string;
  requestId: string;
  text: string;
}

export interface RegistrationProgressResult {
  reference: string;
  status: string;
  submittedAt: string;
  supplementPrompt?: string;
  supplementCount: number;
}

/** GET /api/auth/registration-policy */
export function getRegistrationPolicy(signal?: AbortSignal): Promise<RegistrationPolicy> {
  return httpGet<RegistrationPolicy>('/auth/registration-policy', { signal });
}

/** POST /api/auth/register（202，严格字段，JSON 体上限 16KB；同表单提交复用同一 uuidV4 requestId）。 */
export function submitRegistration(
  input: SubmitRegistrationInput,
  signal?: AbortSignal,
): Promise<SubmitRegistrationResult> {
  const payload: SubmitRegistrationInput = {
    requestId: input.requestId,
    companyName: input.companyName,
    email: input.email,
    ...(input.region !== undefined && input.region !== '' ? { region: input.region } : {}),
    ...(input.registrationNumber !== undefined && input.registrationNumber !== ''
      ? { registrationNumber: input.registrationNumber }
      : {}),
    ...(input.inviteCode !== undefined && input.inviteCode !== '' ? { inviteCode: input.inviteCode } : {}),
  };
  return httpPost<SubmitRegistrationResult>('/auth/register', payload, { signal });
}

/** POST /api/auth/registration/code（202，8 位码 10 分钟有效；verificationAvailable=false 时返 503）。 */
export function sendRegistrationCode(
  input: SendRegistrationCodeInput,
  signal?: AbortSignal,
): Promise<VerificationRequestedResult> {
  return httpPost<VerificationRequestedResult>('/auth/registration/code', input, { signal });
}

/** POST /api/auth/registration/progress（200） */
export function queryRegistrationProgress(
  input: QueryRegistrationProgressInput,
  signal?: AbortSignal,
): Promise<RegistrationProgressResult> {
  return httpPost<RegistrationProgressResult>('/auth/registration/progress', input, { signal });
}

/** POST /api/auth/registration/supplement（200，text <= 2000） */
export function submitRegistrationSupplement(
  input: SubmitRegistrationSupplementInput,
  signal?: AbortSignal,
): Promise<RegistrationProgressResult> {
  return httpPost<RegistrationProgressResult>('/auth/registration/supplement', input, { signal });
}
