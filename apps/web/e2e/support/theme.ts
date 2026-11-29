import type { Page } from '@playwright/test';

import { expect } from '@playwright/test';

const darkClass = /(?:^|\s)dark(?:\s|$)/;

export async function switchTheme(page: Page, theme: 'dark' | 'light'): Promise<void> {
  const html = page.locator('html');
  const accountTrigger = page.locator('[data-gs="account-trigger"]');
  const accountPopup = page.locator('.gs-account-pop:visible');
  const themeToggle = accountPopup.locator('[data-gs="theme-toggle"]');

  await expect(html).not.toHaveClass(/\bnprogress-busy\b/);
  await accountTrigger.click();
  await expect(accountTrigger).toHaveAttribute('aria-expanded', 'true');
  // The popover is visible while Ant Design is still positioning and animating it.
  await expect(accountPopup).toHaveCSS('opacity', '1');
  await expect(accountPopup).not.toHaveClass(/\bant-zoom-big-(?:appear|enter|leave)\b/);

  if (theme === 'dark') {
    await expect(html).not.toHaveClass(darkClass);
  } else {
    await expect(html).toHaveClass(darkClass);
  }
  const initialLabel = await themeToggle.getAttribute('aria-label');
  expect(initialLabel).toMatch(/\S/);
  await themeToggle.click();
  if (theme === 'dark') {
    await expect(html).toHaveClass(darkClass);
  } else {
    await expect(html).not.toHaveClass(darkClass);
  }
  await expect(themeToggle).not.toHaveAttribute('aria-label', initialLabel ?? '');
  await expect(themeToggle).toHaveAttribute('aria-label', /\S/);

  await accountTrigger.click();
  await expect(accountPopup).toBeHidden();
}
