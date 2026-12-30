import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from './cn';

const buttonVariants = /* @__PURE__ */ cva(
  'gs-motion-press inline-flex cursor-pointer select-none items-center justify-center gap-1.5 rounded-sm border font-medium tracking-[-0.01em] whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus-visible:shadow-[0_0_0_4px_var(--gs-focus-ring-halo)] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45',
  {
    variants: {
      variant: {
        primary:
          'border-transparent bg-cta font-semibold text-cta-ink shadow-cta hover:bg-cta-hover active:bg-cta-active',
        emerald:
          'border-transparent bg-pine-solid text-on-pine shadow-level-1 hover:bg-pine-solid-hover active:bg-pine-solid-hover',
        secondary:
          'border-transparent bg-surface-subtle text-ink-primary hover:border-border-default hover:bg-surface-hover active:bg-surface-active',
        outline:
          'border-border-default bg-surface text-ink-primary hover:border-border-strong hover:bg-surface-hover active:bg-surface-active',
        ghost:
          'border-transparent bg-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary active:bg-surface-active',
        danger:
          'border-transparent bg-danger-solid text-on-danger shadow-level-1 hover:bg-danger-solid-hover',
      },
      size: {
        xs: 'h-7 px-2.5 text-xs',
        sm: 'h-8.5 px-3 text-[13px]',
        md: 'h-10 px-4 text-sm',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'sm',
    },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;

// Dense table actions can share the same resolved classes without mounting
// one component per cell. Loading and disabled behavior live in UiButton.
export function buttonClasses({ variant, size, class: extra }: ButtonVariants & { class?: string }) {
  return cn(buttonVariants({ variant, size }), extra);
}
