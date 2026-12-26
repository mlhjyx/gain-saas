/**
 * GainOS 轻量键盘快捷键注册器（useShortcuts）
 *
 * 覆盖核心快捷键规范：
 * - `mod+k`（macOS: ⌘K / Windows & Linux: Ctrl+K）：全局搜索与跳转面板
 * - `escape`（Esc）：关闭抽屉 / 弹窗 / 命令面板（按优先级与后注册先响应 LIFO 消费）
 * - `[`：折叠 / 展开侧栏（输入框聚焦或 IME 拼字期自动屏蔽防误触）
 *
 * 零 UI 库依赖，支持 Vue 3.5 `MaybeRefOrGetter` 响应式启用开关与脱离组件的单测复用。
 */

import { onMounted, onUnmounted, toValue, type MaybeRefOrGetter } from 'vue';

// ---------------------------------------------------------------------------
// 1. 预定义快捷键常量与平台徽标格式化
// ---------------------------------------------------------------------------

export const SHORTCUT_KEYS = {
  /** 全局搜索与跳转面板（⌘K / Ctrl+K） */
  COMMAND_PALETTE: 'mod+k',
  /** 关闭最顶层抽屉、浮层或面板（Esc） */
  CLOSE_OVERLAY: 'escape',
  /** 折叠 / 展开左侧导航栏（[） */
  TOGGLE_SIDEBAR: '[',
} as const;

export type ShortcutCombo = string;

export interface ShortcutBinding {
  /** 快捷键组合，例如 `'mod+k'`、`'escape'`、`'['`、`'mod+shift+p'` */
  combo: ShortcutCombo;
  /** 触发回调；若返回 `false`，视为未消费，事件可继续向下传递（用于 LIFO 浮层栈） */
  handler: (event: KeyboardEvent) => boolean | void;
  /** 响应式启停条件，默认 `true` */
  enabled?: MaybeRefOrGetter<boolean>;
  /**
   * 焦点位于输入控件（input / textarea / select / contenteditable）时是否仍允许触发。
   * - 带 `mod` / `ctrl` / `alt` 修饰键或 `escape` 须显式按需开启；
   * - 单键热键（如 `[`）默认 `false`，强制在输入态屏蔽防误触。
   */
  allowInInput?: boolean;
  /** 命中后是否调用 `event.preventDefault()`，默认 `true` */
  preventDefault?: boolean;
  /** 是否在长按重复 keydown（`event.repeat`）时忽略，默认 `true` */
  ignoreRepeat?: boolean;
  /** 数值越大越优先处理（同一按键如 Esc 可用 priority 区分命令面板 > 弹窗 > 抽屉） */
  priority?: number;
}

interface ParsedCombo {
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
  isSingleBareKey: boolean;
}

interface RegisteredEntry {
  id: number;
  parsed: ParsedCombo;
  binding: ShortcutBinding;
  order: number;
}

// ---------------------------------------------------------------------------
// 2. 平台检测与键位规范化
// ---------------------------------------------------------------------------

export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const navWithUAData = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const platform =
    navWithUAData.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** 格式化界面展示用的快捷键标签（如 macOS 显示 `⌘K`，Windows/Linux 显示 `Ctrl+K`） */
export function formatShortcutLabel(combo: ShortcutCombo, apple = isApplePlatform()): string {
  const parts = combo
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  const formatted = parts.map((part) => {
    switch (part) {
      case 'mod':
        return apple ? '⌘' : 'Ctrl';
      case 'meta':
      case 'cmd':
      case 'command':
        return apple ? '⌘' : 'Meta';
      case 'ctrl':
      case 'control':
        return apple ? '⌃' : 'Ctrl';
      case 'alt':
      case 'option':
        return apple ? '⌥' : 'Alt';
      case 'shift':
        return apple ? '⇧' : 'Shift';
      case 'escape':
      case 'esc':
        return 'Esc';
      default:
        return part.length === 1 ? part.toUpperCase() : part;
    }
  });

  return apple ? formatted.join('') : formatted.join('+');
}

function normalizeKeyToken(rawKey: string): string {
  const lower = rawKey.toLowerCase();
  if (lower === 'esc') return 'escape';
  if (lower === 'spacebar' || lower === ' ') return 'space';
  return lower;
}

export function parseShortcutCombo(combo: ShortcutCombo): ParsedCombo {
  const tokens = combo
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);

  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (const rawToken of tokens) {
    const token = rawToken.toLowerCase();
    if (token === 'mod') {
      mod = true;
    } else if (token === 'ctrl' || token === 'control') {
      ctrl = true;
    } else if (token === 'meta' || token === 'cmd' || token === 'command') {
      meta = true;
    } else if (token === 'alt' || token === 'option') {
      alt = true;
    } else if (token === 'shift') {
      shift = true;
    } else {
      key = normalizeKeyToken(rawToken);
    }
  }

  const isSingleBareKey = !mod && !ctrl && !meta && !alt && key !== 'escape';

  return { mod, ctrl, meta, alt, shift, key, isSingleBareKey };
}

// ---------------------------------------------------------------------------
// 3. 输入态与 IME 组合态防误触判定
// ---------------------------------------------------------------------------

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

const EDITABLE_ARIA_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

function isEditableElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as Partial<HTMLElement> & {
    tagName?: string;
    type?: string;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };

  if (el.isContentEditable) return true;

  const tag = el.tagName?.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const inputType = (el.type ?? 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  const role = el.getAttribute?.('role')?.toLowerCase();
  if (role && EDITABLE_ARIA_ROLES.has(role)) return true;

  if (typeof el.closest === 'function') {
    const editableAncestor = el.closest(
      '[contenteditable="true"], [contenteditable=""], [role="textbox"], [role="searchbox"]',
    );
    if (editableAncestor) return true;
  }

  return false;
}

/**
 * 判定当前键盘事件是否处于可编辑输入态（含 Shadow DOM 路径与 IME 拼字期）。
 */
export function isTextInputFocused(event: KeyboardEvent): boolean {
  if (typeof event.composedPath === 'function') {
    for (const target of event.composedPath()) {
      if (isEditableElement(target)) return true;
    }
  }
  if (isEditableElement(event.target)) return true;
  if (typeof document !== 'undefined' && isEditableElement(document.activeElement)) {
    return true;
  }
  return false;
}

export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing === true || event.keyCode === 229;
}

function matchesEvent(parsed: ParsedCombo, event: KeyboardEvent, apple: boolean): boolean {
  const eventKey = normalizeKeyToken(event.key);
  if (!parsed.key || eventKey !== parsed.key) return false;

  if (parsed.mod) {
    const expectedMeta = apple;
    const expectedCtrl = !apple;
    if (event.metaKey !== expectedMeta || event.ctrlKey !== expectedCtrl) {
      return false;
    }
  } else {
    if (event.ctrlKey !== parsed.ctrl) return false;
    if (event.metaKey !== parsed.meta) return false;
  }

  if (event.altKey !== parsed.alt) return false;

  // 对于标点单键（如 `[`），不强制校验 shift 仅针对无 shift 修饰时的精确按键；
  // 若用户按住 Shift 产生 `{`，event.key 已经是 `{` 不会命中 `[`。
  if (parsed.shift && !event.shiftKey) return false;
  if (!parsed.shift && parsed.key.length === 1 && /[a-z]/.test(parsed.key) && event.shiftKey) {
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// 4. 全局单一事件监听注册中心（支持 LIFO 优先级栈与脱离 DOM 测试）
// ---------------------------------------------------------------------------

export interface ShortcutRegistry {
  register: (binding: ShortcutBinding) => () => void;
  dispatch: (event: KeyboardEvent) => boolean;
  size: () => number;
  clear: () => void;
}

export function createShortcutRegistry(options?: {
  target?: Window | Document | null;
  apple?: boolean;
}): ShortcutRegistry {
  const entries = new Map<number, RegisteredEntry>();
  let nextId = 1;
  let nextOrder = 1;
  let listenerAttached = false;

  const getTarget = (): Window | Document | null => {
    if (options && 'target' in options) return options.target ?? null;
    return typeof window !== 'undefined' ? window : null;
  };

  const dispatch = (event: KeyboardEvent): boolean => {
    // 中文 / 日文 / 韩文输入法拼字组合期绝不拦截任何快捷键（含 Esc）
    if (isImeComposing(event)) return false;

    const apple = options?.apple ?? isApplePlatform();
    const inInput = isTextInputFocused(event);

    // 按 priority 降序，同优先级按后注册先响应（LIFO）排序
    const sorted = Array.from(entries.values()).sort((a, b) => {
      const pDiff = (b.binding.priority ?? 0) - (a.binding.priority ?? 0);
      return pDiff !== 0 ? pDiff : b.order - a.order;
    });

    for (const entry of sorted) {
      const { binding, parsed } = entry;

      if (binding.enabled !== undefined && !toValue(binding.enabled)) {
        continue;
      }

      if ((binding.ignoreRepeat ?? true) && event.repeat) {
        continue;
      }

      if (!matchesEvent(parsed, event, apple)) {
        continue;
      }

      // 输入框聚焦保护：单键热键（如 `[`）默认强屏蔽，其他键按 allowInInput 决定
      const allowInInput = binding.allowInInput ?? !parsed.isSingleBareKey;
      if (inInput && !allowInInput) {
        continue;
      }

      const result = binding.handler(event);
      if (result === false) {
        continue;
      }

      if (binding.preventDefault ?? true) {
        event.preventDefault();
      }
      return true;
    }

    return false;
  };

  const handleKeyDown = (event: Event): void => {
    dispatch(event as KeyboardEvent);
  };

  const syncListener = (): void => {
    const target = getTarget();
    if (!target) return;
    if (entries.size > 0 && !listenerAttached) {
      target.addEventListener('keydown', handleKeyDown);
      listenerAttached = true;
    } else if (entries.size === 0 && listenerAttached) {
      target.removeEventListener('keydown', handleKeyDown);
      listenerAttached = false;
    }
  };

  const register = (binding: ShortcutBinding): (() => void) => {
    const id = nextId++;
    entries.set(id, {
      id,
      parsed: parseShortcutCombo(binding.combo),
      binding,
      order: nextOrder++,
    });
    syncListener();

    return () => {
      if (entries.delete(id)) {
        syncListener();
      }
    };
  };

  const clear = (): void => {
    entries.clear();
    syncListener();
  };

  return {
    register,
    dispatch,
    size: () => entries.size,
    clear,
  };
}

const globalRegistry = createShortcutRegistry();

// ---------------------------------------------------------------------------
// 5. Vue 3.5 Composable 导出
// ---------------------------------------------------------------------------

/**
 * 批量注册快捷键（在组件 `onMounted` 自动挂载、`onUnmounted` 自动卸载）。
 *
 * @example
 * useShortcuts([
 *   { combo: SHORTCUT_KEYS.COMMAND_PALETTE, allowInInput: true, handler: openPalette },
 *   { combo: SHORTCUT_KEYS.TOGGLE_SIDEBAR, handler: toggleSidebar },
 *   { combo: SHORTCUT_KEYS.CLOSE_OVERLAY, enabled: isDrawerOpen, handler: closeDrawer },
 * ]);
 */
export function useShortcuts(
  bindings: readonly ShortcutBinding[],
  registry: ShortcutRegistry = globalRegistry,
): { unregisterAll: () => void } {
  const cleanups: Array<() => void> = [];

  const registerAll = (): void => {
    if (cleanups.length > 0) return;
    for (const binding of bindings) {
      cleanups.push(registry.register(binding));
    }
  };

  const unregisterAll = (): void => {
    while (cleanups.length > 0) {
      const dispose = cleanups.pop();
      dispose?.();
    }
  };

  onMounted(registerAll);
  onUnmounted(unregisterAll);

  return { unregisterAll };
}

/** 注册单个快捷键的语法糖 */
export function useShortcut(
  combo: ShortcutCombo,
  handler: ShortcutBinding['handler'],
  options?: Omit<ShortcutBinding, 'combo' | 'handler'>,
  registry: ShortcutRegistry = globalRegistry,
): { unregisterAll: () => void } {
  return useShortcuts([{ combo, handler, ...options }], registry);
}
