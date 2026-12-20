/** Who a message says it is from, for the groups that a sender's address alone decides. A name is never looked at: anyone can write one. */

/** The bare address of "Name <a@b.org>" or "a@b.org", in lower case; empty when there is none. */
export function senderAddress(sender: string): string {
  const inBrackets = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(sender);
  return (inBrackets ? inBrackets[1]! : /^\s*([^<>\s]+@[^<>\s]+)\s*$/.exec(sender)?.[1] ?? '').toLowerCase();
}

function fromDomain(sender: string, domain: string): boolean {
  const host = senderAddress(sender).split('@').at(-1) ?? '';
  return host === domain || host.endsWith(`.${domain}`);
}

export const isGithub = (sender: string): boolean => fromDomain(sender, 'github.com');
/** The studio only ever writes to an address under this domain (`DOT_MAIL_TO`), and the Dot answers from there. */
export const isDot = (sender: string): boolean => fromDomain(sender, 'dotmail.com');
