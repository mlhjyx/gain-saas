<script lang="ts">
import { defineComponent, h, type PropType } from 'vue'

export type BrandIconName =
  | 'evidence-badge'
  | 'compliance-shield'
  | 'trade-order'
  | 'atelier-spark'
  | 'redacted-lock'

interface IconNode {
  tag: 'path' | 'rect' | 'circle' | 'line'
  attrs: Record<string, string | number>
}

const ICON_REGISTRY: Record<BrandIconName, IconNode[]> = {
  /** 画册页级实证印章图标：折角画册页 + 右下精密校验圆章 */
  'evidence-badge': [
    { tag: 'path', attrs: { d: 'M12 20.25H6.25A1.75 1.75 0 0 1 4.5 18.5V5.5A1.75 1.75 0 0 1 6.25 3.75H14L18.5 8.25V11' } },
    { tag: 'path', attrs: { d: 'M13.75 3.75V8.5H18.5' } },
    { tag: 'line', attrs: { x1: 7.75, y1: 11, x2: 12.25, y2: 11 } },
    { tag: 'line', attrs: { x1: 7.75, y1: 14.25, x2: 10.5, y2: 14.25 } },
    { tag: 'circle', attrs: { cx: 16.5, cy: 16.5, r: 4.25 } },
    { tag: 'path', attrs: { d: 'M14.75 16.55L15.95 17.75L18.35 15.25' } },
  ],

  /** 6 重合规护盾图标：精密建筑盾徽 + 顶部校验基准 + 合规通过勾 */
  'compliance-shield': [
    { tag: 'path', attrs: { d: 'M12 2.75L19.5 5.65V11.35C19.5 16.25 16.35 19.65 12 21.25C7.65 19.65 4.5 16.25 4.5 11.35V5.65Z' } },
    { tag: 'path', attrs: { d: 'M9 7.6H15' } },
    { tag: 'path', attrs: { d: 'M8.75 12.35L10.95 14.55L15.4 10' } },
    { tag: 'line', attrs: { x1: 10.5, y1: 17.35, x2: 13.5, y2: 17.35 } },
  ],

  /** 实业集装箱 / 采购单图标：工业波纹货柜 + 底部采购单封签 */
  'trade-order': [
    { tag: 'rect', attrs: { x: 3, y: 4.25, width: 18, height: 10.25, rx: 1.75 } },
    { tag: 'line', attrs: { x1: 7.5, y1: 7, x2: 7.5, y2: 11.75 } },
    { tag: 'line', attrs: { x1: 12, y1: 7, x2: 12, y2: 11.75 } },
    { tag: 'line', attrs: { x1: 16.5, y1: 7, x2: 16.5, y2: 11.75 } },
    { tag: 'path', attrs: { d: 'M5.75 14.5V18.5A1.25 1.25 0 0 0 7 19.75H17A1.25 1.25 0 0 0 18.25 18.5V14.5' } },
    { tag: 'line', attrs: { x1: 8.75, y1: 17.15, x2: 13.25, y2: 17.15 } },
    { tag: 'line', attrs: { x1: 15.25, y1: 17.15, x2: 15.5, y2: 17.15 } },
  ],

  /** AI 精密校准星标：瑞士十字准星刻度 + 精密菱形校准星 */
  'atelier-spark': [
    { tag: 'path', attrs: { d: 'M12 5.25L13.75 10.25L18.75 12L13.75 13.75L12 18.75L10.25 13.75L5.25 12L10.25 10.25Z' } },
    { tag: 'line', attrs: { x1: 12, y1: 2.25, x2: 12, y2: 3.5 } },
    { tag: 'line', attrs: { x1: 12, y1: 20.5, x2: 12, y2: 21.75 } },
    { tag: 'line', attrs: { x1: 2.25, y1: 12, x2: 3.5, y2: 12 } },
    { tag: 'line', attrs: { x1: 20.5, y1: 12, x2: 21.75, y2: 12 } },
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 0.75, fill: 'currentColor', stroke: 'none' } },
  ],

  /** 脱敏安全锁图标：精密锁梁 + 横向脱敏遮罩条纹 */
  'redacted-lock': [
    { tag: 'path', attrs: { d: 'M8.25 10V7.25A3.75 3.75 0 0 1 15.75 7.25V10' } },
    { tag: 'rect', attrs: { x: 4.5, y: 10, width: 15, height: 10.25, rx: 2.25 } },
    { tag: 'line', attrs: { x1: 7.75, y1: 13.75, x2: 13.25, y2: 13.75 } },
    { tag: 'line', attrs: { x1: 15.75, y1: 13.75, x2: 16.25, y2: 13.75 } },
    { tag: 'line', attrs: { x1: 7.75, y1: 16.75, x2: 11, y2: 16.75 } },
    { tag: 'line', attrs: { x1: 13.5, y1: 16.75, x2: 16.25, y2: 16.75 } },
  ],
}

const iconProps = {
  size: {
    type: [Number, String] as PropType<number | string>,
    default: 20,
  },
  strokeWidth: {
    type: [Number, String] as PropType<number | string>,
    default: 1.5,
  },
  title: {
    type: String,
    default: '',
  },
}

function renderBrandSvg(
  name: BrandIconName,
  props: { size: number | string; strokeWidth: number | string; title: string },
  attrs: Record<string, unknown>,
) {
  const nodes = ICON_REGISTRY[name] ?? []
  const children = [
    ...(props.title ? [h('title', props.title)] : []),
    ...nodes.map((node) => h(node.tag, node.attrs)),
  ]
  return h(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      width: props.size,
      height: props.size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': props.strokeWidth,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      role: props.title ? 'img' : undefined,
      'aria-label': props.title || undefined,
      'aria-hidden': props.title ? undefined : 'true',
      ...attrs,
    },
    children,
  )
}

function createBrandIcon(displayName: string, name: BrandIconName) {
  return defineComponent({
    name: displayName,
    inheritAttrs: false,
    props: iconProps,
    setup(props, { attrs }) {
      return () => renderBrandSvg(name, props, attrs)
    },
  })
}

export const EvidenceBadgeIcon = createBrandIcon('EvidenceBadgeIcon', 'evidence-badge')
export const ComplianceShieldIcon = createBrandIcon('ComplianceShieldIcon', 'compliance-shield')
export const TradeOrderIcon = createBrandIcon('TradeOrderIcon', 'trade-order')
export const AtelierSparkIcon = createBrandIcon('AtelierSparkIcon', 'atelier-spark')
export const RedactedLockIcon = createBrandIcon('RedactedLockIcon', 'redacted-lock')

export default defineComponent({
  name: 'BrandIcons',
  inheritAttrs: false,
  props: {
    name: {
      type: String as PropType<BrandIconName>,
      required: true,
    },
    ...iconProps,
  },
  setup(props, { attrs }) {
    return () => renderBrandSvg(props.name, props, attrs)
  },
})
</script>
