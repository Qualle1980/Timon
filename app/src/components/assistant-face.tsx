'use client';

import { ClaudeIcon } from '@/components/brand-icons';
import { cn } from '@/lib/utils';

/** The assistant's face, the same mark the chat draws beside its name. */
export function AssistantFace({ className }: { className?: string }) {
  return (
    <span
      data-assistant-mark=""
      aria-hidden="true"
      className={cn('grid size-4 shrink-0 place-items-center rounded bg-[#D97757] text-white', className)}
    >
      <ClaudeIcon className="size-2.5" />
    </span>
  );
}
