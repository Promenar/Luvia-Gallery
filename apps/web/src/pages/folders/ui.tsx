import { cn } from '@/lib/cn';

/** 统一圆角胶囊操作按钮；on 为强调色填充。 */
export const chip = (on?: boolean, sm?: boolean) =>
  cn(
    'inline-flex shrink-0 items-center gap-[7px] rounded-full border border-line-2 whitespace-nowrap text-fg-2 transition-colors hover:bg-accent-soft hover:text-fg disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4',
    sm ? 'h-[30px] px-[11px] text-[12.5px]' : 'h-[34px] px-[13px] text-[13px]',
    on && 'border-transparent bg-accent text-accent-fg hover:bg-accent hover:text-accent-fg [&_svg.fill-on]:fill-current',
  );
