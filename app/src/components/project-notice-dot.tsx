import { t } from '@/lib/i18n';
import { noticeLabelKey, type ProjectNotice } from '@/lib/project-notices';
import { cn } from '@/lib/utils';

/**
 * The dot on a project. Two shapes, so colour is never the only sign: a plain dot that blinks while
 * something there is unseen, a larger one with an exclamation mark while something waits for the
 * person. Without motion it stands still, and its words are there for a screen reader.
 */
export function ProjectNoticeDot({ notice, className }: { notice: ProjectNotice | null | undefined; className?: string }) {
  if (!notice) return null;
  const label = t(noticeLabelKey(notice));
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-project-notice={notice.waiting ? 'waiting' : 'new'}
      className={cn('inline-grid shrink-0 place-items-center', className)}
    >
      <span
        aria-hidden
        className={cn(
          'grid place-items-center rounded-full',
          notice.waiting ? 'size-3.5 bg-warning text-[10px] font-bold leading-none text-background' : 'size-2 bg-primary',
          notice.new && 'motion-safe:animate-pulse',
        )}
      >
        {notice.waiting ? '!' : null}
      </span>
    </span>
  );
}
