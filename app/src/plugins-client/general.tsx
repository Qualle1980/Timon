'use client';

import dynamic from 'next/dynamic';
import { Compass } from 'lucide-react';
import { registerNavItem } from './nav';
import { registerPage } from './page';
import type { BundledClientPlugin } from './types';

// Loaded on demand (docs/BUNDLE-SIZE.md): statically imported, every page of the app paid for it.
const GeneralPage = dynamic(() => import('./general/general-page').then((m) => m.GeneralPage), { ssr: false });

/**
 * The General's own slim view (P13 design 11.2): chat, plans with progress, the approval
 * card. The daemon module `@timon/general` answers only its owner; with `TIMON_GENERAL=off`
 * the page explains how to switch it on.
 */
export const generalClient: BundledClientPlugin = {
  module: '@timon/general',
  apply(ctx) {
    registerNavItem(ctx, { href: '/general', labelKey: 'nav.general', icon: Compass, order: 25, zone: 'nav.general' });
    registerPage(ctx, { route: '/general', Component: GeneralPage });
  },
};
