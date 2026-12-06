import { daemonNotificationText } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { settingsPath } from '@/lib/settings-path';
import { preferStopReason } from '@/lib/stop-reason';

/** Metadata is supplied only for recognized, system-created backend warnings. */
export type SystemNotificationPresentation = {
  kind: 'backend-binary';
  cmd: string;
  backends: string[];
  pinned: boolean;
  installCommand: string | null;
};

export type PresentableNotification = {
  title: string;
  body: string | null;
  presentation?: SystemNotificationPresentation;
  /** JSON code of a title and body the daemon wrote (TODO #845); null for anyone else's text. */
  message_code?: string | null;
};

/** Leave agent, plugin and user-authored text untouched, including Markdown. */
export function systemNotificationText(n: PresentableNotification): { title: string; body: string | null } {
  const metadata = n.presentation;
  if (metadata?.kind !== 'backend-binary') {
    const display = daemonNotificationText(n.message_code, { title: n.title, body: n.body });
    // The daemon's English body names who stopped the mission; the coded
    // interruption alone would say only "stopped by hand".
    if (display.body != null) {
      return { title: display.title, body: preferStopReason(n.body, display.body) };
    }
    return display;
  }
  const vars = {
    cmd: metadata.cmd,
    backends: metadata.backends.join(', '),
    configKey: `host.binaries.${metadata.cmd}`,
    // Composed from the settings tabs, so the path follows their labels in every locale. The path is
    // pinned, and the CLI checked again, from the Program section of the provider's own page.
    settings: `${settingsPath('models', 'backends')} → ${t('providerPage.program.title')}`,
    recheck: t('systemNotifications.backendBinary.recheck'),
  };
  return {
    title: t('systemNotifications.backendBinary.title', vars),
    body: [
      t('systemNotifications.backendBinary.description', vars),
      '',
      t(metadata.pinned ? 'systemNotifications.backendBinary.repairPinned' : 'systemNotifications.backendBinary.repairMissing', vars),
      ...(metadata.installCommand ? ['', t('systemNotifications.backendBinary.installCommand', { command: metadata.installCommand })] : []),
    ].join('\n'),
  };
}
