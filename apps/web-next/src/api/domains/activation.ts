/**
 * 企业负责人与员工首次激活（/activate/owner & /activate/employee，无 :token）域 API 客户端。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/auth.controller.ts
 *  - apps/server/src/tenant/owner-activation.service.ts
 *
 * 关键红线：
 *  - /auth/owner-activation/* 与 /auth/employee-activation/* 全部在 401 豁免名单内；
 *  - policy 接口强制 noStore: true；
 *  - complete 不自动登录签发 Cookie，前端完成后须引导跳转 /login。
 */

import { httpGet, httpPost } from '../http';
import type { VerificationRequestedResult } from './registration';

export interface ActivationPolicy {
  verificationAvailable: boolean;
}

export interface ActivationCodeInput {
  email: string;
}

export interface ActivationVerifyInput {
  email: string;
  code: string;
}

export interface ActivationVerifyResult {
  ticket: string;
}

export interface ActivationCompleteInput {
  email: string;
  ticket: string;
  password: string;
}

export interface OwnerActivationCompleteResult {
  code: 'OWNER_ACTIVATED';
}

export interface EmployeeActivationCompleteResult {
  code: 'EMPLOYEE_ACTIVATED';
}

// ── 企业负责人首次激活（/activate/owner，无 :token，不自动登录签发 Cookie） ──

/** GET /api/auth/owner-activation/policy（no-store） */
export function getOwnerActivationPolicy(signal?: AbortSignal): Promise<ActivationPolicy> {
  return httpGet<ActivationPolicy>('/auth/owner-activation/policy', { noStore: true, signal });
}

/** POST /api/auth/owner-activation/code（202） */
export function sendOwnerActivationCode(
  input: ActivationCodeInput,
  signal?: AbortSignal,
): Promise<VerificationRequestedResult> {
  return httpPost<VerificationRequestedResult>('/auth/owner-activation/code', input, { signal });
}

/** POST /api/auth/owner-activation/verify（200，8 位码换 43 位内存 ticket） */
export function verifyOwnerActivationCode(
  input: ActivationVerifyInput,
  signal?: AbortSignal,
): Promise<ActivationVerifyResult> {
  return httpPost<ActivationVerifyResult>('/auth/owner-activation/verify', input, { signal });
}

/** POST /api/auth/owner-activation/complete（200 OWNER_ACTIVATED，不签 Cookie，须引导跳 /login） */
export function completeOwnerActivation(
  input: ActivationCompleteInput,
  signal?: AbortSignal,
): Promise<OwnerActivationCompleteResult> {
  return httpPost<OwnerActivationCompleteResult>('/auth/owner-activation/complete', input, { signal });
}

// ── 员工首次激活（/activate/employee，无 :token，不自动登录签发 Cookie） ──

/** GET /api/auth/employee-activation/policy（no-store） */
export function getEmployeeActivationPolicy(signal?: AbortSignal): Promise<ActivationPolicy> {
  return httpGet<ActivationPolicy>('/auth/employee-activation/policy', { noStore: true, signal });
}

/** POST /api/auth/employee-activation/code（202） */
export function sendEmployeeActivationCode(
  input: ActivationCodeInput,
  signal?: AbortSignal,
): Promise<VerificationRequestedResult> {
  return httpPost<VerificationRequestedResult>('/auth/employee-activation/code', input, { signal });
}

/** POST /api/auth/employee-activation/verify（200，8 位码换 43 位内存 ticket） */
export function verifyEmployeeActivationCode(
  input: ActivationVerifyInput,
  signal?: AbortSignal,
): Promise<ActivationVerifyResult> {
  return httpPost<ActivationVerifyResult>('/auth/employee-activation/verify', input, { signal });
}

/** POST /api/auth/employee-activation/complete（200 EMPLOYEE_ACTIVATED，不签 Cookie，须引导跳 /login） */
export function completeEmployeeActivation(
  input: ActivationCompleteInput,
  signal?: AbortSignal,
): Promise<EmployeeActivationCompleteResult> {
  return httpPost<EmployeeActivationCompleteResult>('/auth/employee-activation/complete', input, { signal });
}
