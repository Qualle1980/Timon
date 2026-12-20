'use client';

import dynamic from 'next/dynamic';
import { BriefcaseBusiness } from 'lucide-react';
import { registerNavItem } from './nav';
import { registerPage } from './page';
import type { BundledClientPlugin } from './types';

// Loaded on demand (docs/BUNDLE-SIZE.md): statically imported, every page of the app paid for it.
const JobsPage = dynamic(() => import('./jobs/jobs-page').then((m) => m.JobsPage), { ssr: false });

/** Client half of `@timon/jobs`: the person's job search, its own page and menu entry. */
export const jobsClient: BundledClientPlugin = {
  module: '@timon/jobs',
  apply(ctx) {
    registerNavItem(ctx, { href: '/jobs', labelKey: 'nav.jobs', icon: BriefcaseBusiness, order: 110, zone: 'nav.jobs' });
    registerPage(ctx, { route: '/jobs', Component: JobsPage });
  },
};
