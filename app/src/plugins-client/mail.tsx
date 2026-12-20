'use client';

import dynamic from 'next/dynamic';
import { Mail } from 'lucide-react';
import { registerNavItem } from './nav';
import { registerPage } from './page';
import type { BundledClientPlugin } from './types';

// Loaded on demand (docs/BUNDLE-SIZE.md): statically imported, every page of the app paid for it.
const MailPage = dynamic(() => import('./mail/mail-page').then((m) => m.MailPage), { ssr: false });

/** Client half of `@timon/mail`: the person's mail, read only, its own page and menu entry. */
export const mailClient: BundledClientPlugin = {
  module: '@timon/mail',
  apply(ctx) {
    registerNavItem(ctx, { href: '/mail', labelKey: 'nav.mail', icon: Mail, order: 111, zone: 'nav.mail' });
    registerPage(ctx, { route: '/mail', Component: MailPage });
  },
};
