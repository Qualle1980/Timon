'use client';

/**
 * "Learning": the counts the daemon reads from its own tables
 * (`lesson-summary.ts`). The person places the card. It shows those counts,
 * or one sentence when learning is off or nothing has been stored. It never
 * fills in an example.
 */

import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { apiErrorMessage } from '@/lib/api-error';
import { boardFilter, useBoardScope } from '@/lib/board-project';
import { t } from '@/lib/i18n';
import { useCallback, useEffect, useState } from 'react';
import {
  approveLearnedSkillBody,
  learnedSkillActions,
  learnedSkillSourceLabels,
  learnedSkillStatus,
  learnedSkillStatusKey,
  parseLearnedSkills,
  saveLearnedSkillBody,
  type LearnedSkill,
} from './learned-skills-view';

export type LessonRuleLine = {
  advice: string;
  count: number;
  lastSeen: number;
  /** Absent, like the figures below, from a daemon older than marks: the line then has no buttons. */
  id?: string;
  helpful?: number;
  harmful?: number;
  shown?: number;
  misses?: number;
  pinned?: boolean;
  /** The evaluator took this wording over by itself; `before`: what tasks were shown until then. */
  adopted?: { at: number; before: string | null } | null;
};

const DORMANT_REASONS = ['unhelped', 'harmful', 'capped', 'person'] as const;
type DormantReason = (typeof DORMANT_REASONS)[number];

/** A model's wording that no task is shown until the person takes it over. */
export type LessonWordingLine = { id: string; current: string; proposed: string; count: number; rule: boolean };

/** A quiet rule, shown to no task until the person keeps it. An older daemon gives no reason. */
export type LessonDormantLine = { id: string; advice: string; misses: number; since: number; reason?: DormantReason };

export type LessonSummary = {
  enabled: boolean;
  lessons: number;
  observed: number;
  verified: number;
  rules: number;
  /** Places taken in the rule book; absent from a daemon whose book has no bound. */
  bookUsed?: number;
  bookMax?: number;
  modelCallsToday: number;
  modelCallCap: number;
  failed: number;
  queued: number;
  recentRules: LessonRuleLine[];
  /** Absent from a daemon older than the confirmation step: read as none. */
  awaitingWording?: LessonWordingLine[];
  /** Absent from a daemon older than quiet rules: read as none. */
  dormantRules?: LessonDormantLine[];
};

function isDormant(value: unknown): value is LessonDormantLine {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.advice === 'string'
    && typeof row.misses === 'number' && typeof row.since === 'number'
    && (row.reason === undefined || (DORMANT_REASONS as readonly unknown[]).includes(row.reason));
}

const POLL_MS = 60_000;

function isWording(value: unknown): value is LessonWordingLine {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.current === 'string' && typeof row.proposed === 'string'
    && typeof row.count === 'number' && typeof row.rule === 'boolean';
}

function isAdopted(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.at === 'number' && (row.before === null || typeof row.before === 'string');
}

function isRule(value: unknown): value is LessonRuleLine {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const figures = ['helpful', 'harmful', 'shown', 'misses'] as const;
  return typeof row.advice === 'string' && typeof row.count === 'number' && typeof row.lastSeen === 'number'
    && (row.id === undefined || typeof row.id === 'string')
    && (row.pinned === undefined || typeof row.pinned === 'boolean')
    && isAdopted(row.adopted)
    && figures.every((key) => row[key] === undefined || typeof row[key] === 'number');
}

/** The advice as one sentence of the line: without the full stop the line adds itself. */
export function adviceInLine(advice: string): string {
  return advice.trim().replace(/\.+$/, '');
}

function dormantText(rule: LessonDormantLine): string {
  if (rule.reason === undefined || rule.reason === 'unhelped') {
    return t('cockpit.lessons.dormantLine', { misses: rule.misses, advice: rule.advice });
  }
  return t(`cockpit.lessons.dormantReason.${rule.reason}`, { advice: rule.advice });
}

const RULE_BUTTON = 'rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20';

/** What the person does with one shown rule. */
export type RuleAction = 'helpful' | 'harmful' | 'pin' | 'unpin' | 'undo';

function RuleItem({ rule, onRule }: { rule: LessonRuleLine; onRule?: (id: string, action: RuleAction) => void }) {
  const { id } = rule;
  return (
    <li className="flex flex-col gap-1 rounded-xl bg-card/70 px-3 py-2 text-[12px]">
      <span>{t('cockpit.lessons.ruleLine', { advice: adviceInLine(rule.advice), count: rule.count, when: day(rule.lastSeen) })}</span>
      {rule.adopted ? (
        <span className="text-[11px] text-muted-foreground">
          {t(rule.adopted.before === null ? 'cockpit.lessons.adoptedNew' : 'cockpit.lessons.adopted', {
            when: day(rule.adopted.at), before: rule.adopted.before ?? '',
          })}
        </span>
      ) : null}
      {id !== undefined ? (
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {t('cockpit.lessons.ruleFigures', {
            helpful: rule.helpful ?? 0, harmful: rule.harmful ?? 0, shown: rule.shown ?? 0, misses: rule.misses ?? 0,
          })}
        </span>
      ) : null}
      {id !== undefined && onRule ? (
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className={RULE_BUTTON} onClick={() => { onRule(id, 'helpful'); }}>{t('cockpit.lessons.helps')}</button>
          <button type="button" className={RULE_BUTTON} title={t('cockpit.lessons.harmsHint')} onClick={() => { onRule(id, 'harmful'); }}>{t('cockpit.lessons.harms')}</button>
          <button type="button" className={RULE_BUTTON} aria-pressed={rule.pinned === true} title={t('cockpit.lessons.pinHint')} onClick={() => { onRule(id, rule.pinned ? 'unpin' : 'pin'); }}>
            {t(rule.pinned ? 'cockpit.lessons.unpin' : 'cockpit.lessons.pin')}
          </button>
          {rule.adopted ? (
            <button type="button" className={RULE_BUTTON} title={t('cockpit.lessons.undoHint')} onClick={() => { onRule(id, 'undo'); }}>{t('cockpit.lessons.undo')}</button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function isSummary(value: unknown): value is LessonSummary {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const numbers = ['lessons', 'observed', 'verified', 'rules', 'modelCallsToday', 'modelCallCap', 'failed', 'queued'] as const;
  return typeof row.enabled === 'boolean'
    && numbers.every((key) => typeof row[key] === 'number')
    && Array.isArray(row.recentRules)
    && row.recentRules.every(isRule)
    && (row.awaitingWording === undefined || (Array.isArray(row.awaitingWording) && row.awaitingWording.every(isWording)))
    && (row.dormantRules === undefined || (Array.isArray(row.dormantRules) && row.dormantRules.every(isDormant)));
}

/** Nothing stored yet: a zero table would look like made-up content. */
export function lessonsAreEmpty(summary: LessonSummary): boolean {
  return summary.lessons === 0
    && summary.rules === 0
    && summary.failed === 0
    && summary.queued === 0
    && summary.modelCallsToday === 0
    && summary.recentRules.length === 0
    && (summary.awaitingWording ?? []).length === 0
    && (summary.dormantRules ?? []).length === 0;
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function LearnedSkillsSection({
  skills,
  drafts,
  onDraftChange,
  onSave,
  onApprove,
  onRevoke,
  actionError,
}: {
  skills: LearnedSkill[];
  drafts: Record<string, string>;
  onDraftChange: (id: string, content: string) => void;
  onSave: (id: string) => void;
  onApprove: (id: string) => void;
  onRevoke: (id: string) => void;
  actionError: string | null;
}) {
  if (skills.length === 0) {
    return <p className="px-1 text-[11px] text-muted-foreground">{t('cockpit.lessons.skillsEmpty')}</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="px-1 text-[11px] font-medium text-muted-foreground">{t('cockpit.lessons.skillsTitle')}</p>
      {skills.map((skill) => {
        const draft = drafts[skill.id] ?? skill.content;
        const status = learnedSkillStatus(skill, draft, skill.content);
        const actions = learnedSkillActions(skill);
        const sources = learnedSkillSourceLabels(skill.sources).join(', ');
        return (
          <div key={skill.id} className="flex flex-col gap-1.5 rounded-xl bg-card/70 px-3 py-2 text-[12px]">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-medium">{skill.title}</span>
              <span className="text-[11px] text-muted-foreground">{t(learnedSkillStatusKey(status))}</span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t('cockpit.lessons.skillSources', { count: skill.sources.length, list: sources })}
            </p>
            <textarea
              value={draft}
              rows={4}
              onChange={(event) => { onDraftChange(skill.id, event.target.value); }}
              aria-label={skill.title}
              className="w-full resize-y rounded-lg bg-background/80 px-2 py-1.5 text-[12px] leading-snug outline-none focus:ring-1 focus:ring-primary/40"
            />
            <div className="flex flex-wrap gap-1.5">
              {actions.save ? (
                <button
                  type="button"
                  className="rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20"
                  onClick={() => { onSave(skill.id); }}
                >
                  {t('cockpit.lessons.skillSave')}
                </button>
              ) : null}
              {actions.approve ? (
                <button
                  type="button"
                  className="rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20"
                  onClick={() => { onApprove(skill.id); }}
                >
                  {t('cockpit.lessons.skillApprove')}
                </button>
              ) : null}
              {actions.revoke ? (
                <button
                  type="button"
                  className="rounded-lg bg-muted px-2 py-1 text-[11px] font-medium hover:bg-muted/80"
                  onClick={() => { onRevoke(skill.id); }}
                >
                  {t('cockpit.lessons.skillRevoke')}
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
      {actionError ? (
        <p className="px-1 text-[11px] text-destructive">{actionError}</p>
      ) : null}
    </div>
  );
}

export function LessonsPanel({ summary, failed, onTakeOver, takeOverFailed = false, onKeep, keepFailed = false, onRule, ruleError = null, skills = null, skillDrafts = {}, onSkillDraftChange, onSkillSave, onSkillApprove, onSkillRevoke, skillActionError = null }: {
  summary: LessonSummary | null;
  failed: boolean;
  /** Takes a waiting wording over. Without it the wording is shown, with no button. */
  onTakeOver?: (id: string) => void;
  takeOverFailed?: boolean;
  /** Keeps showing a quiet rule. Without it the rule is listed, with no button. */
  onKeep?: (id: string) => void;
  keepFailed?: boolean;
  /** Marks or pins a rule. Without it the rules are listed, with no buttons. */
  onRule?: (id: string, action: RuleAction) => void;
  ruleError?: string | null;
  skills?: LearnedSkill[] | null;
  skillDrafts?: Record<string, string>;
  onSkillDraftChange?: (id: string, content: string) => void;
  onSkillSave?: (id: string) => void;
  onSkillApprove?: (id: string) => void;
  onSkillRevoke?: (id: string) => void;
  skillActionError?: string | null;
}) {
  if (failed && !summary) {
    return <p className="px-1 py-3 text-center text-[11px] text-destructive">{t('cockpit.lessons.unreadable')}</p>;
  }
  if (!summary) return null;
  if (!summary.enabled) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.lessons.off')}</p>;
  }
  const skillsBlock = skills !== null && onSkillDraftChange && onSkillSave && onSkillApprove && onSkillRevoke ? (
    <LearnedSkillsSection
      skills={skills}
      drafts={skillDrafts}
      onDraftChange={onSkillDraftChange}
      onSave={onSkillSave}
      onApprove={onSkillApprove}
      onRevoke={onSkillRevoke}
      actionError={skillActionError}
    />
  ) : null;
  if (lessonsAreEmpty(summary)) {
    return (
      <div className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
        <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.lessons.empty')}</p>
        {skillsBlock}
      </div>
    );
  }
  return (
    <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px]">
        {t('cockpit.lessons.counts', { count: summary.lessons, observed: summary.observed, verified: summary.verified })}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px]">
        {t('cockpit.lessons.rules', { count: summary.rules })}
        {typeof summary.bookUsed === 'number' && typeof summary.bookMax === 'number' ? (
          <span className="block text-[11px] tabular-nums text-muted-foreground">
            {t('cockpit.lessons.book', { used: summary.bookUsed, max: summary.bookMax })}
          </span>
        ) : null}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px] tabular-nums">
        {t('cockpit.lessons.modelCalls', { used: summary.modelCallsToday, cap: summary.modelCallCap })}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px] tabular-nums">
        {t('cockpit.lessons.queue', { failed: summary.failed, queued: summary.queued })}
      </li>
      {summary.recentRules.map((rule, index) => (
        <RuleItem key={rule.id ?? `${rule.lastSeen}-${index}`} rule={rule} onRule={onRule} />
      ))}
      {ruleError ? <li className="px-1 text-[11px] text-destructive" role="alert">{ruleError}</li> : null}
      {(summary.awaitingWording ?? []).map((wording) => (
        <li key={wording.id} className="flex flex-col gap-1 rounded-xl bg-amber-500/10 px-3 py-2 text-[12px]">
          <span>{t('cockpit.lessons.wordingProposed', { proposed: wording.proposed })}</span>
          {/* A rule the evaluator suggests is new: no task is shown anything for it yet. */}
          {wording.current !== wording.proposed ? (
            <span className="text-muted-foreground">{t('cockpit.lessons.wordingCurrent', { current: wording.current })}</span>
          ) : null}
          {onTakeOver ? (
            <button
              type="button"
              className="self-start rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20"
              onClick={() => { onTakeOver(wording.id); }}
            >
              {t('cockpit.lessons.takeOver')}
            </button>
          ) : null}
        </li>
      ))}
      {takeOverFailed ? (
        <li className="px-1 text-[11px] text-destructive">{t('cockpit.lessons.takeOverFailed')}</li>
      ) : null}
      {(summary.dormantRules ?? []).map((rule) => (
        <li key={rule.id} className="flex flex-col gap-1 rounded-xl bg-muted/60 px-3 py-2 text-[12px]">
          <span>{dormantText(rule)}</span>
          {onKeep ? (
            <button
              type="button"
              className="self-start rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20"
              onClick={() => { onKeep(rule.id); }}
            >
              {t('cockpit.lessons.keepShowing')}
            </button>
          ) : null}
        </li>
      ))}
      {keepFailed ? (
        <li className="px-1 text-[11px] text-destructive">{t('cockpit.lessons.keepFailed')}</li>
      ) : null}
      {skillsBlock ? <li className="list-none">{skillsBlock}</li> : null}
    </ul>
  );
}

/**
 * While the board is on "New project" nothing of the existing projects belongs in view: the tile
 * is folded and opens on a click (as the other tiles hide their project data, `boardFilter` fresh).
 */
export function FreshFold({ fresh, children }: { fresh: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!fresh || open) return <>{children}</>;
  return (
    <div className="flex flex-col items-center gap-2 px-1 py-3 text-center">
      <p className="text-[11px] text-muted-foreground">{t('cockpit.lessons.newProjectHidden')}</p>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="pointer-events-auto rounded-md px-2 py-0.5 text-[11px] text-foreground/80 transition-colors hover:bg-card/80 hover:text-foreground"
      >
        {t('cockpit.lessons.newProjectShow')}
      </button>
    </div>
  );
}

export function LessonsWidget({ handle, className }: WidgetProps) {
  const fresh = boardFilter(useChatRail()?.slug ?? null, useBoardScope()).kind === 'fresh';
  const [summary, setSummary] = useState<LessonSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [skills, setSkills] = useState<LearnedSkill[] | null>(null);
  const [skillDrafts, setSkillDrafts] = useState<Record<string, string>>({});
  const [skillActionError, setSkillActionError] = useState<string | null>(null);

  const readSkills = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/lessons/skills', { cache: 'no-store' });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setSkillActionError(apiErrorMessage(body, { status: res.status }));
        return;
      }
      const list = parseLearnedSkills(body);
      if (!list) { setSkillActionError(t('cockpit.lessons.skillsUnreadable')); return; }
      setSkills(list);
      setSkillDrafts((prev) => {
        const next: Record<string, string> = {};
        for (const skill of list) {
          // Keep an in-progress edit when the same text is still on the server.
          next[skill.id] = prev[skill.id] !== undefined && prev[skill.id] !== skill.content
            ? prev[skill.id]!
            : skill.content;
        }
        return next;
      });
      setSkillActionError(null);
    } catch {
      setSkillActionError(t('cockpit.lessons.skillsUnreadable'));
    }
  }, []);

  const read = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/lessons/summary', { cache: 'no-store' });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok || !isSummary(body)) { setFailed(true); return; }
      setSummary(body);
      setFailed(false);
    } catch { setFailed(true); }
    await readSkills();
  }, [readSkills]);

  useEffect(() => {
    void read();
    const timer = setInterval(() => { void read(); }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [read]);

  const [takeOverFailed, setTakeOverFailed] = useState(false);
  const takeOver = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/ui/lessons/patterns/${encodeURIComponent(id)}/confirm-wording`, { method: 'POST' });
      setTakeOverFailed(!res.ok);
    } catch { setTakeOverFailed(true); }
    await read();
  }, [read]);

  const [keepFailed, setKeepFailed] = useState(false);
  const keep = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/ui/lessons/patterns/${encodeURIComponent(id)}/keep`, { method: 'POST' });
      setKeepFailed(!res.ok);
    } catch { setKeepFailed(true); }
    await read();
  }, [read]);

  const [ruleError, setRuleError] = useState<string | null>(null);
  const actOnRule = useCallback(async (id: string, action: RuleAction) => {
    const pins = action === 'pin' || action === 'unpin';
    const route = pins ? 'pin' : action === 'undo' ? 'undo-adoption' : 'mark';
    try {
      const res = await fetch(`/api/ui/lessons/patterns/${encodeURIComponent(id)}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pins ? { pinned: action === 'pin' } : action === 'undo' ? {} : { tag: action }),
      });
      const body: unknown = await res.json().catch(() => null);
      setRuleError(res.ok ? null : apiErrorMessage(body, { status: res.status }));
    } catch { setRuleError(t('cockpit.lessons.ruleFailed')); }
    await read();
  }, [read]);

  const skillSave = useCallback(async (id: string) => {
    const content = skillDrafts[id];
    if (content === undefined) return;
    try {
      const res = await fetch(`/api/ui/lessons/skills/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(saveLearnedSkillBody(content)),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) { setSkillActionError(apiErrorMessage(body, { status: res.status })); }
      else setSkillActionError(null);
    } catch { setSkillActionError(t('cockpit.lessons.skillsUnreadable')); }
    await readSkills();
  }, [readSkills, skillDrafts]);

  const skillApprove = useCallback(async (id: string) => {
    const skill = skills?.find((row) => row.id === id);
    if (!skill) return;
    try {
      const res = await fetch(`/api/ui/lessons/skills/${encodeURIComponent(id)}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(approveLearnedSkillBody(skill)),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) { setSkillActionError(apiErrorMessage(body, { status: res.status })); }
      else setSkillActionError(null);
    } catch { setSkillActionError(t('cockpit.lessons.skillsUnreadable')); }
    await readSkills();
  }, [readSkills, skills]);

  const skillRevoke = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/ui/lessons/skills/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) { setSkillActionError(apiErrorMessage(body, { status: res.status })); }
      else setSkillActionError(null);
    } catch { setSkillActionError(t('cockpit.lessons.skillsUnreadable')); }
    await readSkills();
  }, [readSkills]);

  return (
    <Tile
      title={t('cockpit.lessons.title')}
      actions={handle}
      className={className}
      bodyClassName="p-3"
    >
      <FreshFold fresh={fresh}>
        <LessonsPanel
          summary={summary}
          failed={failed}
          onTakeOver={(id) => { void takeOver(id); }}
          takeOverFailed={takeOverFailed}
          onKeep={(id) => { void keep(id); }}
          keepFailed={keepFailed}
          onRule={(id, action) => { void actOnRule(id, action); }}
          ruleError={ruleError}
          skills={skills}
          skillDrafts={skillDrafts}
          onSkillDraftChange={(id, content) => {
            setSkillDrafts((prev) => ({ ...prev, [id]: content }));
          }}
          onSkillSave={(id) => { void skillSave(id); }}
          onSkillApprove={(id) => { void skillApprove(id); }}
          onSkillRevoke={(id) => { void skillRevoke(id); }}
          skillActionError={skillActionError}
        />
      </FreshFold>
    </Tile>
  );
}
