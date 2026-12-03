'use client';

import dynamic from 'next/dynamic';
import { Compass } from 'lucide-react';
import { registerNavItem } from './nav';
import { registerPage } from './page';
import { registerWidget } from './widget';
import { widgetPicto } from './widget-pictos';
import { t } from '@/lib/i18n';
import type { BundledClientPlugin } from './types';

// Loaded on demand (docs/BUNDLE-SIZE.md): statically imported, every page of the app paid for it.
const BriefingWidget = dynamic(() => import('./general/briefing-widget').then((m) => m.BriefingWidget), { ssr: false });
const LessonsWidget = dynamic(() => import('./general/lessons-widget').then((m) => m.LessonsWidget), { ssr: false });
const GeneralCockpit = dynamic(() => import('./general/general-cockpit').then((m) => m.GeneralCockpit), { ssr: false });

/**
 * The General's cockpit: the widget board of `/` with an arrangement of its own, the main
 * agent's chat in the centre. The former P13 view (chat, plans, the approval card, answered
 * by the daemon module `@timon/general`) stays reachable under `/general?p13=1`.
 */
export const generalClient: BundledClientPlugin = {
  module: '@timon/general',
  apply(ctx) {
    registerNavItem(ctx, { href: '/general', labelKey: 'nav.general', icon: Compass, order: 25, zone: 'nav.general' });
    registerPage(ctx, { route: '/general', Component: GeneralCockpit });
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
  },
};
