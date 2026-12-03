'use client';

/**
 * Explains archiving before it happens. The data attributes are the ones the
 * list test drives. Deleting a mission is a later step and is not offered here.
 */

import { useState, type ReactElement, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/lib/i18n';

export function MissionArchiveDialog({
  open,
  title,
  missionTitle,
  description,
  kept,
  onArchive,
  onCancel,
}: {
  open: boolean;
  title: string;
  missionTitle: string;
  description: ReactNode;
  kept: readonly string[];
  /** Receives the "do not show this again" box. */
  onArchive: (dontShowAgain: boolean) => void;
  onCancel: () => void;
}): ReactElement {
  const [skip, setSkip] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent
        hideClose
        data-mission-removal-dialog=""
        overlayClassName="z-[100]"
        className="z-[100] max-w-md gap-5"
        onCloseAutoFocus={() => setSkip(false)}
      >
        <div className="flex flex-col gap-1.5">
          <DialogTitle className="m-0 text-base font-semibold leading-snug">{title}</DialogTitle>
          <p className="m-0 line-clamp-2 break-words text-sm font-medium text-foreground/80" data-mission-removal-name="">
            {missionTitle}
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <DialogDescription asChild>
            <div className="text-sm text-muted-foreground">{description}</div>
          </DialogDescription>
          <ul className="m-0 flex list-none flex-col gap-1.5 rounded-md bg-muted/50 p-3 text-[13px]">
            {kept.map((line) => (
              <li key={line} className="flex items-start gap-2">
                <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted-foreground">
            <input
              type="checkbox"
              data-mission-removal-skip=""
              checked={skip}
              onChange={(e) => setSkip(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            {t('missionRemoval.dontShowAgain')}
          </label>
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" data-mission-removal-choice="cancel" onClick={onCancel}>
            {t('confirmDialog.cancel')}
          </Button>
          <Button data-mission-removal-choice="archive" autoFocus onClick={() => onArchive(skip)}>
            {t('missionRemoval.archiveAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
