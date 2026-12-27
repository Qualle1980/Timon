/**
 * Translate one structured briefing line for the morning card and archive.
 */
import { t } from '@/lib/i18n';
import { missionStatusLabel } from '@/lib/mission-status-label';
import type { BriefingSection, BriefingStructuredItem } from '@/lib/briefing';
import { healthCheckLine, healthSummaryLine } from '@/lib/health';
import { STATE_LABEL, STEP_LABEL, type WorkdayStep, type WorkdayStepId } from '@/lib/workday-end';

export type BriefingLine = {
  text: string;
  important: boolean;
  href?: string;
  item?: BriefingStructuredItem;
};

function effortLabel(effort: string): string {
  if (effort === 'small' || effort === 'medium' || effort === 'large') {
    return t(`cockpit.briefing.effort.${effort}`);
  }
  return effort;
}

type NightItem = Extract<BriefingStructuredItem, { type: 'night_done' | 'night_waiting' }>;

/** A line of the night: the sentence, with the reason and what is missing from a copy. */
function nightText(item: NightItem): string {
  const omitted = { ignored: item.leftOut || item.ignored ? item.ignored ?? 0 : 0, leftOut: item.leftOut ?? 0 };
  const partly = omitted.ignored > 0 || omitted.leftOut > 0;
  if (item.type === 'night_done') {
    if (item.count) return t(`cockpit.briefing.line.doneMany.${item.what}`, { count: item.count });
    if (item.what === 'secured' && partly) return t('cockpit.briefing.line.done.securedPartly', { label: item.label, ...omitted });
    if (item.what === 'parked' && item.to) return t('cockpit.briefing.line.done.parkedTo', { label: item.label, to: item.to });
    return t(`cockpit.briefing.line.done.${item.what}`, { label: item.label });
  }
  const parts = [t(`cockpit.briefing.line.waiting.${item.what}`, { label: item.label, because: item.because ?? '' })];
  if (item.why) parts.push(t(`cockpit.briefing.line.why.${item.why}`));
  if (partly) parts.push(t('cockpit.briefing.line.omitted', omitted));
  return parts.join('. ');
}

/** Whether a folded part holds a section that could not be read: then it must not stay folded. */
export function hasUnread(sections: readonly { ok: boolean }[]): boolean {
  return sections.some((s) => !s.ok);
}

export function structuredLine(item: BriefingStructuredItem): BriefingLine {
  const important = item.important === true;
  switch (item.type) {
    case 'only_you': {
      const what = item.of
        ? structuredLine(item.of).text
        : t(`cockpit.briefing.line.onlyYou.${item.advice}`, { count: item.count ?? 0, title: item.section ? sectionLabel(item.section) : item.title ?? '' });
      return { text: t('cockpit.briefing.line.onlyYouAdvised', { what, advice: t(`cockpit.briefing.advice.${item.advice}`) }), important: true, item };
    }
    case 'only_you_more':
      return { text: t('cockpit.briefing.line.onlyYouMore', { count: item.count }), important: false, item };
    case 'night_done':
    case 'night_waiting': {
      const text = nightText(item);
      return { text: item.project ? `${text} (${item.project})` : text, important: false, item };
    }
    case 'health_summary':
      return { text: healthSummaryLine(item), important: false, item };
    case 'health_check':
      return { text: healthCheckLine(item), important, item };
    case 'mission_status':
      return { text: t('cockpit.briefing.line.missionStatus', { count: item.count, status: missionStatusLabel(item.status) }), important, item };
    case 'mission_ended':
      return { text: t('cockpit.briefing.line.missionEnded', { status: missionStatusLabel(item.status), name: item.name }), important, item };
    case 'project_activity':
      return { text: t('cockpit.briefing.line.projectActivity', { slug: item.slug, commits: item.commits, subject: item.subject }), important, item };
    case 'approval':
      return { text: t('cockpit.briefing.line.approval', { name: item.name }), important, item };
    case 'blocked_task':
      return {
        text: item.reason
          ? t('cockpit.briefing.line.blockedTask', { title: item.title, reason: item.reason })
          : t('cockpit.briefing.line.blockedTaskNoReason', { title: item.title }),
        important,
        item,
      };
    case 'upstream_release':
      return { text: t('cockpit.briefing.line.upstreamRelease', { repo: item.repo, tag: item.tag, date: item.date }), important, item };
    case 'vault_note':
      return { text: t('cockpit.briefing.line.vaultNote', { title: item.title, path: item.path }), important, item };
    case 'continue_project':
      return {
        text: item.next
          ? t('cockpit.briefing.line.continueNext', { slug: item.slug, finished: item.finished, open: item.open, next: item.next })
          : t('cockpit.briefing.line.continueNoNext', { slug: item.slug, finished: item.finished, open: item.open }),
        important,
        item,
      };
    case 'unsaved_project':
    case 'workday_unsaved':
      if (item.unreadable) return { text: t('cockpit.briefing.line.unsavedUnreadable', { slug: item.slug }), important: true, item };
      return {
        text: item.noRemote
          ? t('cockpit.briefing.line.unsavedNoRemote', { slug: item.slug, files: item.uncommitted })
          : t('cockpit.briefing.line.unsavedWork', { slug: item.slug, files: item.uncommitted, commits: item.unpushed ?? 0 }),
        important: true,
        item,
      };
    case 'news_proposal':
    case 'workday_news':
      return {
        text: t('cockpit.briefing.line.newsProposal', {
          title: item.title, repo: item.repo, tag: item.tag, effort: effortLabel(item.effort), why: item.why,
        }),
        important: true,
        item,
      };
    case 'job_match':
      return {
        text: t('cockpit.briefing.line.jobMatch', { title: item.title, company: item.company || t('cockpit.briefing.line.jobNoFirm'), score: item.score, fit: item.fit }),
        important: false,
        item,
      };
    case 'job_none':
      return { text: t(`cockpit.briefing.line.jobNone.${item.reason}`), important: false, item };
    case 'mail_account': {
      const account = t(`mailPage.account.${item.account}`);
      return {
        text: item.state === 'ok'
          ? t('cockpit.briefing.line.mailAccount', { account, recent: item.recent, important: item.importantCount })
          : t('cockpit.briefing.line.mailAccountProblem', { account, state: t(`mailPage.state.${item.state === 'pending' ? 'pending' : item.state}`, { when: '', count: 0 }) }),
        important: false,
        item,
      };
    }
    case 'mail_important':
      return {
        text: t('cockpit.briefing.line.mailImportant', {
          account: t(`mailPage.account.${item.account}`), subject: item.subject || t('mailPage.noSubject'), from: item.from || t('mailPage.noSender'),
          summary: item.summary ? `: ${item.summary}` : '',
        }),
        // A briefing made before there were badges knows only the level.
        important: item.badge ? item.badge !== 'important' : item.level >= 3,
        item,
      };
    case 'mail_unrated':
      return { text: t('cockpit.briefing.line.mailUnrated', { count: item.count }), important: false, item };
    case 'workday_step': {
      // The daemon's detail is English; the briefing names the step and its state in the
      // interface language and keeps the detail only where something went wrong.
      const stepKey = STEP_LABEL[item.id as WorkdayStepId];
      const stateKey = STATE_LABEL[item.state as WorkdayStep['state']];
      const step = stepKey ? t(stepKey) : item.id;
      const state = stateKey ? t(stateKey) : item.state;
      const failed = item.state === 'failed' || item.state === 'timeout';
      return {
        text: failed
          ? t('cockpit.briefing.line.workdayStepFailed', { step, state, detail: item.detail })
          : t('cockpit.briefing.line.workdayStepState', { step, state }),
        important,
        item,
      };
    }
    case 'workday_trashed': {
      const reason = item.reasonDe || item.reason;
      return {
        text: reason
          ? t('cockpit.briefing.line.workdayTrashedReason', { name: item.name, reason })
          : t('cockpit.briefing.line.workdayTrashed', { name: item.name }),
        important: true,
        item,
      };
    }
    case 'workday_lost':
      // The whole path, never only the name: the person has to know where to look.
      return { text: t('cockpit.briefing.line.workdayLost', { path: item.path || item.name }), important: true, item };
    case 'workday_leftovers': {
      const { found, trashed, binned, busy, notChecked } = item;
      return {
        text: busy > 0
          ? t('cockpit.briefing.line.workdayLeftoversBusy', { busy, found })
          : t('cockpit.briefing.line.workdayLeftovers', { found, trashed, binned, notChecked }),
        important: true,
        item,
      };
    }
    case 'workday_no_bin':
      return {
        text: t('cockpit.briefing.line.workdayNoBin', { drives: item.drives || t('cockpit.briefing.line.workdayNoBinDrive'), count: item.count }),
        important: true,
        item,
      };
    case 'workday_dream':
      return {
        text: t('cockpit.briefing.line.workdayDream', { title: item.title, kind: item.kind }),
        important: true,
        href: item.href || '/dreams',
        item,
      };
    case 'workday_backup':
      return { text: t('cockpit.briefing.line.workdayBackup', { detail: item.detail, state: item.state }), important, item };
    case 'workday_to_delete': {
      const name = item.labelDe || item.name;
      const deleteReason = item.reasonDe || item.reason;
      const line = deleteReason
        ? t('cockpit.briefing.line.toDeleteReason', { name, reason: deleteReason })
        : t('cockpit.briefing.line.toDelete', { name });
      return {
        text: item.parksOn ? `${line}. ${t('cockpit.briefing.line.parksOn', { day: item.parksOn })}` : line,
        important: true,
        item,
      };
    }
  }
}

export function sectionLines(section: BriefingSection): BriefingLine[] {
  if (section.structuredItems && section.structuredItems.length > 0) {
    return section.structuredItems.map(structuredLine);
  }
  return section.items.map((text) => ({ text, important: false }));
}

export function sectionLabel(key: string): string {
  switch (key) {
    case 'only_you': return t('cockpit.briefing.section.onlyYou');
    case 'night_done': return t('cockpit.briefing.section.nightDone');
    case 'night_waiting': return t('cockpit.briefing.section.nightWaiting');
    case 'health': return t('cockpit.briefing.section.health');
    case 'approvals': return t('cockpit.briefing.section.approvals');
    case 'blocked': return t('cockpit.briefing.section.blocked');
    case 'missions': return t('cockpit.briefing.section.missions');
    case 'projects': return t('cockpit.briefing.section.projects');
    case 'upstream': return t('cockpit.briefing.section.upstream');
    case 'vault': return t('cockpit.briefing.section.vault');
    case 'continue': return t('cockpit.briefing.section.continue');
    case 'unsaved': return t('cockpit.briefing.section.unsaved');
    case 'news': return t('cockpit.briefing.section.news');
    case 'jobs': return t('cockpit.briefing.section.jobs');
    case 'mail': return t('cockpit.briefing.section.mail');
    case 'films': return t('cockpit.briefing.section.films');
    case 'workday': return t('cockpit.briefing.section.workday');
    case 'to_delete': return t('cockpit.briefing.section.toDelete');
    default: return key;
  }
}

/**
 * The archive list's one-line summary (`approvals:10 · continue:2`, written in English keys by the
 * daemon) with the section names the person reads everywhere else.
 */
export function archiveSummaryText(summary: string): string {
  const parts = summary.split(' · ').map((part) => {
    const m = /^([a-z_]+):(\d+)$/.exec(part);
    return m ? `${sectionLabel(m[1]!)} ${m[2]}` : null;
  });
  if (parts.length === 0 || parts.some((p) => p === null)) return summary === 'empty' ? t('cockpit.briefing.archive.summaryEmpty') : summary;
  return parts.join(' · ');
}

/** Plain text for speechSynthesis: section titles and lines. */
export function briefingSpeechText(sections: { key: string; lines: BriefingLine[] }[]): string {
  return sections
    .map((s) => `${sectionLabel(s.key)}. ${s.lines.map((l) => l.text).join('. ')}`)
    .join('. ');
}
