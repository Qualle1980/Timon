'use client';

import dynamic from 'next/dynamic';
import { Newspaper } from 'lucide-react';
import { registerNavItem, NAV_SECONDARY_ORDER } from './nav';
import { registerPage } from './page';
import { registerWidget } from './widget';
import { widgetPicto } from './widget-pictos';
import { t } from '@/lib/i18n';
import type { BundledClientPlugin } from './types';

// Loaded on demand (docs/BUNDLE-SIZE.md): statically imported, every page of the app paid for it.
const BriefingWidget = dynamic(() => import('./general/briefing-widget').then((m) => m.BriefingWidget), { ssr: false });
const BriefingsPage = dynamic(() => import('./general/briefings-page').then((m) => m.BriefingsPage), { ssr: false });
const LessonsWidget = dynamic(() => import('./general/lessons-widget').then((m) => m.LessonsWidget), { ssr: false });
const EvaluationWidget = dynamic(() => import('./general/evaluation-widget').then((m) => m.EvaluationWidget), { ssr: false });
const RankingWidget = dynamic(() => import('./general/ranking-widget').then((m) => m.RankingWidget), { ssr: false });
const GeneralRedirect = dynamic(() => import('./general/general-cockpit').then((m) => m.GeneralRedirect), { ssr: false });

/**
 * The General's widgets. The person talks to the General on the cockpit `/`, as in the
 * original (13/12/2026): `/general` has no menu entry any more and forwards to `/`. The
 * former P13 view (chat, plans, the approval card, answered by the daemon module
 * `@timon/general`) stays reachable under `/general?p13=1`.
 */
export const generalClient: BundledClientPlugin = {
  module: '@timon/general',
  apply(ctx) {
    registerPage(ctx, { route: '/general', Component: GeneralRedirect });
    registerPage(ctx, { route: '/briefings', Component: BriefingsPage });
    registerNavItem(ctx, {
      href: '/briefings',
      labelKey: 'nav.briefings',
      icon: Newspaper,
      order: NAV_SECONDARY_ORDER + 40,
    });
    // The day's briefing (daemon `daily-briefing.ts`): waiting in the palette, the person places it.
    registerWidget(ctx, {
      key: 'briefing',
      widget: {
        title: t('widgetCatalog.briefing.title'), icon: widgetPicto('briefing'), description: t('widgetCatalog.briefing.description'),
        zone: 'gauche',
        height: 320,
        minHeight: 160,
        frame: 'none',
      },
      Component: BriefingWidget,
    });
    // What learning has stored (`lesson-summary.ts`): waiting in the palette, the person places it.
    registerWidget(ctx, {
      key: 'lessons',
      widget: {
        title: t('widgetCatalog.lessons.title'), icon: widgetPicto('lessons'), description: t('widgetCatalog.lessons.description'),
        zone: 'gauche',
        height: 320,
        minHeight: 160,
        frame: 'none',
      },
      Component: LessonsWidget,
    });
    // How the last jobs scored (`evaluation.ts`): waiting in the palette, the person places it.
    registerWidget(ctx, {
      key: 'evaluation',
      widget: {
        title: t('widgetCatalog.evaluation.title'), icon: widgetPicto('evaluation'), description: t('widgetCatalog.evaluation.description'),
        zone: 'gauche',
        height: 360,
        minHeight: 160,
        frame: 'none',
      },
      Component: EvaluationWidget,
    });
    // Agents and models compared (`evaluation-ranking.ts`): waiting in the palette, the person places it.
    registerWidget(ctx, {
      key: 'ranking',
      widget: {
        title: t('widgetCatalog.ranking.title'), icon: widgetPicto('ranking'), description: t('widgetCatalog.ranking.description'),
        zone: 'gauche',
        height: 360,
        minHeight: 160,
        frame: 'none',
      },
      Component: RankingWidget,
    });
  },
};
