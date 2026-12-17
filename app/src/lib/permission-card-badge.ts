/**
 * Label key on a permission / ask card: questions must not read as a
 * tool-permission badge ("permission" / "Berechtigung").
 */
export function permissionCardBadgeKey(toolName: string): string {
  if (toolName === 'ask_user' || toolName === 'AskUserQuestion') {
    return 'chatSurface.question';
  }
  return 'chatSurface.permission';
}
