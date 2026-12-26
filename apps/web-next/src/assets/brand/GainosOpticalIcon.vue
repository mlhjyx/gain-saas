<script lang="ts">
export type GainosOpticalIconName =
  | 'today'
  | 'sourcing'
  | 'buyers'
  | 'contacts'
  | 'inbox'
  | 'catalog'
  | 'proof'
  | 'shield'
  | 'outreach'
  | 'quotes'
  | 'handover'
  | 'rules'
  | 'analytics'
  | 'social'
  | 'vault'
  | 'ai'
  | 'customs'
  | 'web'
  | 'verified'
</script>

<script setup lang="ts">
import { computed, useId } from 'vue'

const props = withDefaults(
  defineProps<{
    name: GainosOpticalIconName
    size?: number | string
    title?: string
  }>(),
  {
    size: 20,
    title: '',
  },
)

const uid = useId()
const id = (suffix: string) => `goi-${uid}-${suffix}`
const refUrl = (suffix: string) => `url(#${id(suffix)})`

const dimension = computed(() =>
  typeof props.size === 'number' ? `${props.size}` : props.size,
)
</script>

<template>
  <svg
    class="gainos-optical-icon"
    xmlns="http://www.w3.org/2000/svg"
    :width="dimension"
    :height="dimension"
    viewBox="0 0 24 24"
    fill="none"
    :role="title ? 'img' : undefined"
    :aria-label="title || undefined"
    :aria-hidden="title ? undefined : 'true'"
  >
    <title v-if="title">{{ title }}</title>

    <defs>
      <!-- 国际炽橙主梯度 -->
      <linearGradient :id="id('or-rich')" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FB923C" />
        <stop offset="0.55" stop-color="#EA580C" />
        <stop offset="1" stop-color="#C2410C" />
      </linearGradient>

      <!-- 日光杏橙半透叠层 -->
      <linearGradient :id="id('or-soft')" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FED7AA" />
        <stop offset="0.52" stop-color="#FDBA74" />
        <stop offset="1" stop-color="#F97316" />
      </linearGradient>

      <!-- 暖珊瑚炽橙 -->
      <linearGradient :id="id('coral')" x1="4" y1="2" x2="20" y2="22" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FDBA74" />
        <stop offset="0.5" stop-color="#F97316" />
        <stop offset="1" stop-color="#DC2626" />
      </linearGradient>

      <!-- 暖琥珀铜金 -->
      <linearGradient :id="id('amber')" x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FDE68A" />
        <stop offset="0.5" stop-color="#F59E0B" />
        <stop offset="1" stop-color="#D97706" />
      </linearGradient>

      <!-- 暖瓷白磨砂纸面（在纯白卡片底上依然清晰立挺） -->
      <linearGradient :id="id('porcelain')" x1="3" y1="2" x2="20" y2="22" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FFFDF9" />
        <stop offset="0.52" stop-color="#FFF2E3" />
        <stop offset="1" stop-color="#ECD6BE" />
      </linearGradient>

      <!-- 暖石板工业金属 -->
      <linearGradient :id="id('slate')" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#A8A29E" />
        <stop offset="0.55" stop-color="#78716C" />
        <stop offset="1" stop-color="#57534E" />
      </linearGradient>

      <!-- 暖灰半透磨砂 -->
      <linearGradient :id="id('slate-soft')" x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#F5F5F4" />
        <stop offset="0.55" stop-color="#D6D3D1" />
        <stop offset="1" stop-color="#A8A29E" />
      </linearGradient>

      <!-- 翡翠合规绿（仅用于 shield / verified 及复盘达成柱） -->
      <linearGradient :id="id('emerald')" x1="4" y1="2" x2="20" y2="22" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#34D399" />
        <stop offset="0.52" stop-color="#10B981" />
        <stop offset="1" stop-color="#059669" />
      </linearGradient>

      <!-- 翡翠半透高光面 -->
      <linearGradient :id="id('emerald-soft')" x1="4" y1="3" x2="18" y2="19" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#ECFDF5" stop-opacity="0.72" />
        <stop offset="1" stop-color="#6EE7B7" stop-opacity="0.08" />
      </linearGradient>

      <!-- 顶部光学微高光 -->
      <linearGradient :id="id('sheen')" x1="4" y1="2" x2="18" y2="16" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.75" />
        <stop offset="1" stop-color="#FFFFFF" stop-opacity="0" />
      </linearGradient>

      <!-- 太阳/中心柔光 -->
      <radialGradient :id="id('sun-glow')" cx="50%" cy="50%" r="50%">
        <stop offset="0" stop-color="#FFF7ED" />
        <stop offset="0.55" stop-color="#FDBA74" />
        <stop offset="1" stop-color="#EA580C" />
      </radialGradient>

      <!-- today 卡片裁剪 -->
      <clipPath :id="id('clip-today')">
        <rect x="2.5" y="3.5" width="19" height="17" rx="4" />
      </clipPath>
    </defs>

    <!-- 1. today · 今日概览（暖瓷窗口 + 炽橙朝阳地平线） -->
    <g v-if="name === 'today'">
      <rect x="2.5" y="3.5" width="19" height="17" rx="4" :fill="refUrl('porcelain')" stroke="#FDBA74" stroke-width="0.9" />
      <g :clip-path="refUrl('clip-today')">
        <!-- 顶部炽橙窗栏 -->
        <rect x="2.5" y="3.5" width="19" height="4.8" :fill="refUrl('or-rich')" />
        <circle cx="5.6" cy="5.9" r="0.8" fill="#FFF7ED" />
        <circle cx="8.1" cy="5.9" r="0.8" fill="#FED7AA" />
        <circle cx="10.6" cy="5.9" r="0.8" fill="#FDBA74" />
        <!-- 暖阳与放射微光 -->
        <circle cx="12" cy="15.8" r="6.2" fill="#FDBA74" fill-opacity="0.34" />
        <circle cx="12" cy="15.8" r="4.1" :fill="refUrl('sun-glow')" />
        <!-- 磨砂地平线玻璃层 -->
        <rect x="2.5" y="15.4" width="19" height="5.2" fill="#FFF7ED" fill-opacity="0.82" />
        <line x1="4.5" y1="15.5" x2="19.5" y2="15.5" stroke="#FB923C" stroke-width="1.15" stroke-linecap="round" />
        <line x1="7.5" y1="17.8" x2="16.5" y2="17.8" stroke="#FDBA74" stroke-width="1" stroke-linecap="round" />
      </g>
      <path d="M5 4.4H19" :stroke="refUrl('sheen')" stroke-width="0.9" stroke-linecap="round" />
    </g>

    <!-- 2. sourcing · 全球寻源（日光杏橙光学罗盘 + 精密双色菱针） -->
    <g v-else-if="name === 'sourcing'">
      <circle cx="12" cy="12" r="9.5" :fill="refUrl('or-soft')" />
      <circle cx="12" cy="12" r="9.1" stroke="#EA580C" stroke-opacity="0.32" stroke-width="0.8" />
      <!-- 内磨砂表盘 -->
      <circle cx="12" cy="12" r="6.9" :fill="refUrl('porcelain')" fill-opacity="0.92" />
      <!-- 四向微刻度 -->
      <path d="M12 6.1V7.2M12 16.8V17.9M6.1 12H7.2M16.8 12H17.9" stroke="#D6D3D1" stroke-width="1" stroke-linecap="round" />
      <!-- 东北指向炽橙针 + 西南暖石板针 -->
      <path d="M15.8 8.2L13.4 13.4L10.6 10.6Z" :fill="refUrl('or-rich')" />
      <path d="M8.2 15.8L10.6 10.6L13.4 13.4Z" :fill="refUrl('slate')" fill-opacity="0.88" />
      <circle cx="12" cy="12" r="1.45" fill="#FFF7ED" stroke="#EA580C" stroke-width="0.9" />
      <!-- 顶沿玻璃高光 -->
      <path d="M6.8 6.4A7.6 7.6 0 0 1 15.6 5.2" :stroke="refUrl('sheen')" stroke-width="1.2" stroke-linecap="round" />
    </g>

    <!-- 3. buyers · 买家客户（双层实业厂房 + 炽橙实证链接徽） -->
    <g v-else-if="name === 'buyers'">
      <!-- 后层附楼（半透明暖灰玻璃） -->
      <rect x="11.5" y="8.2" width="7.2" height="11.8" rx="1.6" :fill="refUrl('slate-soft')" />
      <!-- 前层主厂房（暖石板工业建筑） -->
      <path d="M4.2 5.4A1.5 1.5 0 0 1 5.7 3.9H12.3A1.5 1.5 0 0 1 13.8 5.4V20H4.2Z" :fill="refUrl('slate')" />
      <!-- 窗格细节 -->
      <rect x="6.2" y="6.8" width="2.2" height="2" rx="0.5" fill="#FFF7ED" fill-opacity="0.9" />
      <rect x="9.6" y="6.8" width="2.2" height="2" rx="0.5" fill="#FFF7ED" fill-opacity="0.9" />
      <rect x="6.2" y="10.4" width="2.2" height="2" rx="0.5" fill="#FED7AA" fill-opacity="0.85" />
      <rect x="9.6" y="10.4" width="2.2" height="2" rx="0.5" fill="#FED7AA" fill-opacity="0.85" />
      <rect x="7.7" y="14.5" width="2.6" height="5.5" rx="0.7" fill="#FFF7ED" fill-opacity="0.78" />
      <!-- 右下破框叠压炽橙认证徽章 -->
      <circle cx="16.8" cy="16.4" r="4.6" :fill="refUrl('or-rich')" stroke="#FFF7ED" stroke-width="1.15" />
      <path d="M14.9 16.5L16.2 17.8L18.8 15.1" stroke="#FFFFFF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </g>

    <!-- 4. contacts · 联系人（前后双层半透明炽橙人形剪影） -->
    <g v-else-if="name === 'contacts'">
      <!-- 后层副联系人（日光杏橙半透明） -->
      <circle cx="15.8" cy="8.2" r="3" :fill="refUrl('or-soft')" fill-opacity="0.92" />
      <path d="M11.6 18.8C11.8 15.3 13.8 13.4 16.2 13.4C18.8 13.4 20.8 15.2 21.1 18.4C21.2 19.3 20.5 20 19.6 20H12.4" :fill="refUrl('or-soft')" fill-opacity="0.88" />
      <!-- 前层主联系人（国际炽橙） -->
      <circle cx="9.2" cy="8.4" r="3.6" :fill="refUrl('or-rich')" />
      <path d="M2.9 18.9C3.2 14.9 5.9 13 9.2 13C12.5 13 15.2 14.9 15.5 18.9C15.6 19.8 14.9 20.5 14 20.5H4.4C3.5 20.5 2.8 19.8 2.9 18.9Z" :fill="refUrl('or-rich')" fill-opacity="0.94" />
      <!-- 顶部柔光边缘 -->
      <path d="M7.3 6.5A2.5 2.5 0 0 1 10.6 5.9" :stroke="refUrl('sheen')" stroke-width="1.1" stroke-linecap="round" />
      <path d="M5.6 15.3C6.8 14.3 8 14 9.2 14" :stroke="refUrl('sheen')" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 5. inbox · 消息沟通（双层半透明对话气泡 + 瓷白脉冲） -->
    <g v-else-if="name === 'inbox'">
      <!-- 后层气泡（暖琥珀珊瑚） -->
      <path
        d="M9.5 9.2C9.5 7.7 10.7 6.5 12.2 6.5H18.8C20.3 6.5 21.5 7.7 21.5 9.2V14.8C21.5 16.3 20.3 17.5 18.8 17.5H17.8L19 20.1L15.4 17.5H12.2C10.7 17.5 9.5 16.3 9.5 14.8V9.2Z"
        :fill="refUrl('or-soft')"
        fill-opacity="0.92"
      />
      <!-- 前层气泡（国际炽橙半透叠压） -->
      <path
        d="M2.5 6.8C2.5 5.2 3.8 3.9 5.4 3.9H13.6C15.2 3.9 16.5 5.2 16.5 6.8V12.2C16.5 13.8 15.2 15.1 13.6 15.1H8.4L4.8 17.8L5.7 15.1H5.4C3.8 15.1 2.5 13.8 2.5 12.2V6.8Z"
        :fill="refUrl('or-rich')"
        fill-opacity="0.94"
      />
      <!-- 瓷白实时脉搏波形 -->
      <path
        d="M5.4 9.6H7.4L8.5 7.3L10.3 11.7L11.5 9.6H13.6"
        stroke="#FFF7ED"
        stroke-width="1.45"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <path d="M5.2 5.1H13.6" :stroke="refUrl('sheen')" stroke-width="0.95" stroke-linecap="round" />
    </g>

    <!-- 6. catalog · 企业画册（双页展开半透明工业画册） -->
    <g v-else-if="name === 'catalog'">
      <!-- 底层厚壳封面 -->
      <path d="M2.6 6.8C5.6 5.8 9.2 6.2 12 7.8C14.8 6.2 18.4 5.8 21.4 6.8V18.8C18.4 17.8 14.8 18.2 12 19.8C9.2 18.2 5.6 17.8 2.6 18.8Z" :fill="refUrl('slate')" fill-opacity="0.35" />
      <!-- 左页：暖瓷磨砂规格页 -->
      <path d="M3.2 5.4C6.2 4.5 9.4 5 12 6.8V18.6C9.4 16.9 6.2 16.4 3.2 17.3Z" :fill="refUrl('porcelain')" stroke="#E7DDD2" stroke-width="0.7" />
      <!-- 右页：日光炽橙光学实证页 -->
      <path d="M20.8 5.4C17.8 4.5 14.6 5 12 6.8V18.6C14.6 16.9 17.8 16.4 20.8 17.3Z" :fill="refUrl('or-rich')" fill-opacity="0.92" />
      <!-- 中缝折光高光线 -->
      <line x1="12" y1="6.8" x2="12" y2="18.6" stroke="#FFF7ED" stroke-width="1.15" stroke-opacity="0.85" />
      <!-- 左页技术排线 & 右页高亮标签 -->
      <path d="M5.6 9.3H9.5M5.6 12H9.2M5.6 14.5H8.4" stroke="#A8A29E" stroke-width="1.1" stroke-linecap="round" />
      <rect x="14.2" y="8.6" width="4.4" height="3.2" rx="0.9" fill="#FFF7ED" fill-opacity="0.85" />
      <path d="M14.2 14H18.4" stroke="#FED7AA" stroke-width="1.15" stroke-linecap="round" />
    </g>

    <!-- 7. proof · 页级实证（暖瓷画册单页 + 炽橙放大镜） -->
    <g v-else-if="name === 'proof'">
      <!-- 单页文档主体 -->
      <path d="M4 4.2A1.8 1.8 0 0 1 5.8 2.4H13.4L17.4 6.4V18.2A1.8 1.8 0 0 1 15.6 20H5.8A1.8 1.8 0 0 1 4 18.2Z" :fill="refUrl('porcelain')" stroke="#D6CCC2" stroke-width="0.85" />
      <path d="M13.2 2.4V6.4H17.2Z" fill="#FED7AA" />
      <!-- 规格数据排线 -->
      <path d="M6.8 8.4H12.4M6.8 11.4H11.2M6.8 14.4H9.8" stroke="#A8A29E" stroke-width="1.25" stroke-linecap="round" />
      <!-- 破框叠压炽橙放大镜 -->
      <path d="M17.8 17.2L20.8 20.2" :stroke="refUrl('or-rich')" stroke-width="2.6" stroke-linecap="round" />
      <circle cx="14.6" cy="14" r="4.6" fill="#FFF7ED" fill-opacity="0.88" :stroke="refUrl('or-rich')" stroke-width="1.9" />
      <circle cx="14.6" cy="14" r="2.7" :fill="refUrl('or-soft')" fill-opacity="0.45" />
      <path d="M12.6 12.4A2.8 2.8 0 0 1 15.2 11.4" stroke="#FFFFFF" stroke-width="1.1" stroke-linecap="round" />
    </g>

    <!-- 8. shield · 合规护栏（多层半透明翡翠合规盾 + 纯白对勾） -->
    <g v-else-if="name === 'shield'">
      <!-- 底层翡翠盾牌主体 -->
      <path
        d="M12 2.5L19.6 5.4V11.2C19.6 16.3 16.4 19.9 12 21.6C7.6 19.9 4.4 16.3 4.4 11.2V5.4L12 2.5Z"
        :fill="refUrl('emerald')"
      />
      <!-- 左侧光学折射半透明玻璃切面 -->
      <path
        d="M12 3.4L5.3 6V11.1C5.3 15.4 8 18.6 12 20.4V3.4Z"
        :fill="refUrl('emerald-soft')"
      />
      <!-- 内细高光边 -->
      <path
        d="M12 3.3L18.8 5.9V11.2C18.8 15.8 15.9 19.1 12 20.7C8.1 19.1 5.2 15.8 5.2 11.2V5.9L12 3.3Z"
        stroke="#A7F3D0"
        stroke-opacity="0.55"
        stroke-width="0.75"
      />
      <!-- 纯白锐利校验对勾 -->
      <path
        d="M8.6 12.1L10.9 14.4L15.6 9.5"
        stroke="#FFFFFF"
        stroke-width="2.1"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </g>

    <!-- 9. outreach · 邮件外联（暖杏瓷信封 + 炽橙发信弯箭头） -->
    <g v-else-if="name === 'outreach'">
      <!-- 信封主体（暖杏磨砂半透层次） -->
      <rect x="2.4" y="4.8" width="16.4" height="12.2" rx="2.6" :fill="refUrl('porcelain')" stroke="#FB923C" stroke-opacity="0.72" stroke-width="0.95" />
      <!-- 半透明炽橙信封折盖 -->
      <path d="M3.1 6.1L10.6 11.7L18.1 6.1C17.8 5.3 17.1 4.8 16.2 4.8H5C4.1 4.8 3.4 5.3 3.1 6.1Z" :fill="refUrl('or-soft')" fill-opacity="0.96" />
      <path d="M3.4 6.4L10.6 11.6L17.8 6.4" stroke="#FFF7ED" stroke-width="0.95" stroke-linecap="round" />
      <!-- 右下破框叠压炽橙外发弧箭头 -->
      <path
        d="M11.6 19.6C12.3 16.4 14.3 14.5 17.2 14.5V12.2L21.8 15.9L17.2 19.6V17.4C15.1 17.4 13.5 18.1 11.6 19.6Z"
        :fill="refUrl('or-rich')"
        stroke="#FFF7ED"
        stroke-width="0.9"
        stroke-linejoin="round"
      />
    </g>

    <!-- 10. quotes · 商机报价（暖瓷报价单 + 琥珀金硬币） -->
    <g v-else-if="name === 'quotes'">
      <!-- 报价单据主体 -->
      <rect x="3.5" y="2.6" width="13.2" height="17.2" rx="2.4" :fill="refUrl('porcelain')" stroke="#D6CCC2" stroke-width="0.85" />
      <rect x="5.7" y="5.2" width="8.8" height="2.4" rx="0.8" :fill="refUrl('slate')" fill-opacity="0.72" />
      <!-- 明细格栅 -->
      <rect x="5.7" y="9.4" width="3.8" height="2.2" rx="0.6" fill="#FED7AA" />
      <rect x="10.7" y="9.4" width="3.8" height="2.2" rx="0.6" fill="#E7E5E4" />
      <rect x="5.7" y="13" width="3.8" height="2.2" rx="0.6" fill="#E7E5E4" />
      <rect x="10.7" y="13" width="3.8" height="2.2" rx="0.6" fill="#FED7AA" />
      <!-- 右下叠压暖琥珀金硬币 -->
      <circle cx="16.4" cy="16.3" r="4.8" :fill="refUrl('amber')" stroke="#FFF7ED" stroke-width="1" />
      <circle cx="16.4" cy="16.3" r="3.2" stroke="#FFFBEB" stroke-opacity="0.7" stroke-width="0.8" />
      <path d="M16.4 14.2V18.4M15.1 15.3H17.4C17.8 15.3 18 15.7 17.7 16.1L15.1 16.6C14.8 16.9 15 17.4 15.4 17.4H17.6" stroke="#FFFFFF" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
    </g>

    <!-- 11. handover · 离职交接（资产立方体 + 双色流转环箭） -->
    <g v-else-if="name === 'handover'">
      <!-- 上方炽橙右转流向箭 -->
      <path
        d="M5.2 9.4C6.4 6.4 9.2 4.6 12.6 4.8C14.8 4.9 16.6 5.9 17.9 7.3L19.4 5.9L19.8 10.4L15.3 9.8L16.6 8.5C15.6 7.5 14.2 6.8 12.5 6.7C10.1 6.6 8 7.9 7 10.1Z"
        :fill="refUrl('or-rich')"
      />
      <!-- 下方暖琥珀铜左转流向箭 -->
      <path
        d="M18.8 14.6C17.6 17.6 14.8 19.4 11.4 19.2C9.2 19.1 7.4 18.1 6.1 16.7L4.6 18.1L4.2 13.6L8.7 14.2L7.4 15.5C8.4 16.5 9.8 17.2 11.5 17.3C13.9 17.4 16 16.1 17 13.9Z"
        :fill="refUrl('amber')"
      />
      <!-- 中心立体客户资产立方体 -->
      <polygon points="12,8.4 15.8,10.4 12,12.4 8.2,10.4" :fill="refUrl('porcelain')" />
      <polygon points="8.2,10.4 12,12.4 12,16.4 8.2,14.4" :fill="refUrl('or-soft')" />
      <polygon points="15.8,10.4 12,12.4 12,16.4 15.8,14.4" :fill="refUrl('slate')" fill-opacity="0.72" />
      <path d="M12 8.4L15.8 10.4V14.4L12 16.4L8.2 14.4V10.4Z" stroke="#EA580C" stroke-opacity="0.35" stroke-width="0.65" />
    </g>

    <!-- 12. rules · 自动化流（三节点连接流程图） -->
    <g v-else-if="name === 'rules'">
      <!-- 精密连接路径 -->
      <path d="M9.6 6.8H13.5M17.2 10.5V14.2M6.4 10.1V15.4A1.8 1.8 0 0 0 8.2 17.2H13.8" stroke="#A8A29E" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      <!-- 左上触发节点（国际炽橙） -->
      <rect x="3" y="3.5" width="6.8" height="6.6" rx="2" :fill="refUrl('or-rich')" />
      <path d="M4.6 4.7H8.2" :stroke="refUrl('sheen')" stroke-width="0.95" stroke-linecap="round" />
      <!-- 右上判定菱形节点（暖珊瑚焦橙） -->
      <path d="M17.2 3L21 6.8L17.2 10.6L13.4 6.8Z" :fill="refUrl('coral')" />
      <circle cx="17.2" cy="6.8" r="1.15" fill="#FFF7ED" />
      <!-- 右下执行节点（暖琥珀金） -->
      <rect x="13.8" y="14" width="6.8" height="6.6" rx="2" :fill="refUrl('amber')" />
      <path d="M15.8 17.3L16.9 18.4L18.9 16.2" stroke="#FFFFFF" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
      <!-- 左下微节点 -->
      <circle cx="6.4" cy="17.2" r="2.2" :fill="refUrl('or-soft')" stroke="#EA580C" stroke-width="0.9" />
    </g>

    <!-- 13. analytics · 经营复盘（三层光学递增柱状图） -->
    <g v-else-if="name === 'analytics'">
      <!-- 底部基准线 -->
      <line x1="3" y1="20.2" x2="21" y2="20.2" stroke="#D6CCC2" stroke-width="1.2" stroke-linecap="round" />
      <!-- 柱 1：暖杏橙 -->
      <rect x="3.8" y="12.4" width="4.4" height="7.6" rx="1.6" :fill="refUrl('or-soft')" />
      <!-- 柱 2：国际炽橙 -->
      <rect x="9.8" y="8.2" width="4.4" height="11.8" rx="1.6" :fill="refUrl('or-rich')" />
      <!-- 柱 3：翡翠达标绿 -->
      <rect x="15.8" y="4.2" width="4.4" height="15.8" rx="1.6" :fill="refUrl('emerald')" />
      <!-- 顶沿微高光 -->
      <line x1="5" y1="13.5" x2="7" y2="13.5" stroke="#FFFFFF" stroke-opacity="0.7" stroke-width="0.9" stroke-linecap="round" />
      <line x1="11" y1="9.3" x2="13" y2="9.3" stroke="#FFFFFF" stroke-opacity="0.7" stroke-width="0.9" stroke-linecap="round" />
      <line x1="17" y1="5.3" x2="19" y2="5.3" stroke="#FFFFFF" stroke-opacity="0.7" stroke-width="0.9" stroke-linecap="round" />
    </g>

    <!-- 14. social · 社媒分发（炽橙发光核心环 + 三路分发节点） -->
    <g v-else-if="name === 'social'">
      <!-- 三路分发弧线 -->
      <path d="M11.6 10.3C13.6 9.5 14.8 7.4 17 6.5M12.2 12H17.2M11.6 13.7C13.6 14.5 14.8 16.6 17 17.5" stroke="#D6CCC2" stroke-width="1.35" stroke-linecap="round" />
      <!-- 左侧多色光学分发环 -->
      <circle cx="7.4" cy="12" r="4.8" :fill="refUrl('or-rich')" />
      <path d="M7.4 7.2A4.8 4.8 0 0 1 12.2 12H7.4Z" :fill="refUrl('amber')" fill-opacity="0.88" />
      <circle cx="7.4" cy="12" r="2.1" :fill="refUrl('porcelain')" />
      <!-- 右侧三渠节点 -->
      <rect x="16.4" y="4.2" width="4.6" height="4.6" rx="1.4" :fill="refUrl('coral')" />
      <rect x="16.8" y="9.8" width="4.6" height="4.6" rx="1.4" :fill="refUrl('or-rich')" />
      <rect x="16.4" y="15.4" width="4.6" height="4.6" rx="1.4" :fill="refUrl('amber')" />
    </g>

    <!-- 15. vault · 安全权限（暖石板锁梁 + 磨砂锁体 + 炽橙钥匙徽） -->
    <g v-else-if="name === 'vault'">
      <!-- 金属锁梁 -->
      <path d="M7.6 10.2V7.2A3.8 3.8 0 0 1 15.2 7.2V10.2" :stroke="refUrl('slate')" stroke-width="2.2" stroke-linecap="round" />
      <!-- 磨砂锁体 -->
      <rect x="4.2" y="9.8" width="14.4" height="10.8" rx="3" :fill="refUrl('slate-soft')" stroke="#A8A29E" stroke-width="0.8" />
      <rect x="4.2" y="9.8" width="14.4" height="5.2" rx="2.8" :fill="refUrl('sheen')" />
      <!-- 锁芯 -->
      <circle cx="11.4" cy="14.4" r="1.5" fill="#57534E" />
      <line x1="11.4" y1="15.6" x2="11.4" y2="17.8" stroke="#57534E" stroke-width="1.5" stroke-linecap="round" />
      <!-- 右下叠压炽橙权限钥匙 -->
      <circle cx="17.2" cy="16.4" r="3.6" :fill="refUrl('or-rich')" stroke="#FFF7ED" stroke-width="1" />
      <circle cx="17.2" cy="16.4" r="1.2" fill="#FFF7ED" />
    </g>

    <!-- 16. ai · AI 研判（多切面炽橙光学棱晶宝石） -->
    <g v-else-if="name === 'ai'">
      <!-- 主宝石外轮廓底色 -->
      <polygon points="6.6,4.2 17.4,4.2 21.4,9.6 12,20.4 2.6,9.6" :fill="refUrl('or-rich')" />
      <!-- 顶冠暖瓷杏光切面 -->
      <polygon points="6.6,4.2 17.4,4.2 15.2,9.6 8.8,9.6" :fill="refUrl('porcelain')" fill-opacity="0.88" />
      <!-- 左右侧冠半透日光切面 -->
      <polygon points="6.6,4.2 8.8,9.6 2.6,9.6" :fill="refUrl('or-soft')" fill-opacity="0.92" />
      <polygon points="17.4,4.2 21.4,9.6 15.2,9.6" :fill="refUrl('amber')" fill-opacity="0.86" />
      <!-- 中央下棱面高光 -->
      <polygon points="8.8,9.6 15.2,9.6 12,20.4" :fill="refUrl('or-soft')" fill-opacity="0.62" />
      <!-- 切面棱线微反光 -->
      <path d="M2.8 9.6H21.2M8.8 9.6L12 20.1L15.2 9.6" stroke="#FFF7ED" stroke-opacity="0.65" stroke-width="0.75" />
    </g>

    <!-- 17. customs · 海关提单（暖瓷单据 + 炽橙通关条 + 琥珀印章） -->
    <g v-else-if="name === 'customs'">
      <!-- 提单主体 -->
      <rect x="4" y="2.6" width="16" height="18.8" rx="2.6" :fill="refUrl('porcelain')" stroke="#E5D5C5" stroke-width="0.85" />
      <!-- 左侧国际炽橙通关边栏 -->
      <path d="M4 5.2A2.6 2.6 0 0 1 6.6 2.6H8V21.4H6.6A2.6 2.6 0 0 1 4 18.8Z" :fill="refUrl('or-rich')" />
      <!-- 提单明细条纹 -->
      <path d="M10.4 6.6H17.2M10.4 9.8H16.2M10.4 13H14.6" stroke="#78716C" stroke-width="1.25" stroke-linecap="round" />
      <!-- 右下琥珀铜通关核验章 -->
      <circle cx="15.8" cy="16.8" r="2.7" :fill="refUrl('amber')" fill-opacity="0.92" />
      <circle cx="15.8" cy="16.8" r="1.2" fill="#FFF7ED" />
    </g>

    <!-- 18. web · 官网核实（半透明日光炽橙经纬地球） -->
    <g v-else-if="name === 'web'">
      <circle cx="12" cy="12" r="9.2" :fill="refUrl('or-rich')" />
      <!-- 顶部柔光半透明球面 -->
      <path d="M4.2 8.2A8.6 8.6 0 0 1 18.8 6.8A12 12 0 0 1 4.2 8.2Z" :fill="refUrl('sheen')" />
      <!-- 瓷白精密经纬网格 -->
      <ellipse cx="12" cy="12" rx="4.2" ry="9" stroke="#FFF7ED" stroke-opacity="0.82" stroke-width="1.15" />
      <line x1="3.1" y1="12" x2="20.9" y2="12" stroke="#FFF7ED" stroke-opacity="0.82" stroke-width="1.15" />
      <path d="M4.6 7.8C6.9 9 9.4 9.5 12 9.5C14.6 9.5 17.1 9 19.4 7.8" stroke="#FED7AA" stroke-opacity="0.78" stroke-width="1" />
      <path d="M4.6 16.2C6.9 15 9.4 14.5 12 14.5C14.6 14.5 17.1 15 19.4 16.2" stroke="#FED7AA" stroke-opacity="0.78" stroke-width="1" />
      <!-- 右下暖琥珀实证定位点 -->
      <circle cx="17.8" cy="17.2" r="2.6" :fill="refUrl('amber')" stroke="#FFF7ED" stroke-width="1" />
    </g>

    <!-- 19. verified · 核验通过（多层半透明翡翠花瓣认证徽章） -->
    <g v-else-if="name === 'verified'">
      <!-- 外层八瓣柔和翡翠认证印章 -->
      <path
        d="M12 2.4L14.4 4.1L17.4 3.9L18.4 6.7L20.9 8.4L20.1 11.3L21.3 14L19.1 16L18.7 19L15.7 19.5L13.6 21.6L10.8 20.6L8 21.6L6.3 19.2L3.5 18.4L3.5 15.4L1.8 13L3.3 10.4L3 7.4L5.8 6.2L7.3 3.6L10.2 4.1Z"
        :fill="refUrl('emerald')"
      />
      <!-- 内圆半透明玻璃层 -->
      <circle cx="12" cy="12" r="6.8" :fill="refUrl('emerald-soft')" />
      <circle cx="12" cy="12" r="6.5" stroke="#A7F3D0" stroke-opacity="0.55" stroke-width="0.75" />
      <!-- 纯白锐利通过勾 -->
      <path
        d="M8.7 12.1L11 14.4L15.6 9.6"
        stroke="#FFFFFF"
        stroke-width="2.1"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </g>
  </svg>
</template>

<style scoped>
.gainos-optical-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}
</style>
