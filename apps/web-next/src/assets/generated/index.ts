import emptySecurity3d from './empty-security-3d.webp';
import emptySourcing3d from './empty-sourcing-3d.webp';
import emptyTodayClear3d from './empty-today-clear-3d.webp';
import loginHalftoneGlobeUrl from './login-halftone-globe.webp';
import loginHeroAtelier from './login-hero-atelier.webp';
import loginOrangeGlassStageUrl from './login-orange-glass-stage.webp';
import onboardingCatalog3d from './onboarding-catalog-3d.webp';
import onboardingCatalogDark3d from './onboarding-catalog-dark-3d.webp';

/**
 * GainOS Style 3 · 单色炽橙半调经纬 × 暖瓷白视觉资产（WebP 高保真压制）
 */
export const atelierMedia = {
  loginHero: loginHeroAtelier,
  loginHalftoneGlobe: loginHalftoneGlobeUrl,
  loginOrangeGlassStage: loginOrangeGlassStageUrl,
  onboardingCatalog: onboardingCatalog3d,
  onboardingCatalogDark: onboardingCatalogDark3d,
  emptySourcing: emptySourcing3d,
  emptySecurity: emptySecurity3d,
  emptyTodayClear: emptyTodayClear3d,
} as const;

export {
  emptySecurity3d,
  emptySourcing3d,
  emptyTodayClear3d,
  loginHalftoneGlobeUrl,
  loginHeroAtelier,
  loginOrangeGlassStageUrl,
  onboardingCatalog3d,
  onboardingCatalogDark3d,
};
