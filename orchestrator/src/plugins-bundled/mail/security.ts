/**
 * Real security warnings, found by plain rules: a changed password or recovery way, an unknown or suspicious sign-in, a
 * locked account, a leaked secret. The rules look at every message when the page is built, so a warning shows before the
 * model has rated it and whatever the model says later. In doubt a message counts as a warning: one line too many at the
 * top is a nuisance, a buried one is a loss. Ordinary sign-in notices and codes are left to the model.
 *
 * The text is compared without accents and umlauts, so one spelling of a pattern is enough.
 */
import { senderAddress } from './senders.js';

/** Lower case, accents off, one kind of space. */
export const fold = (text: string): string =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\u00df/g, 'ss').toLowerCase().replace(/\s+/g, ' ');

const PASSWORD = '(?:passwor[dt]e?s?|kennwort|passcode|passphrase)';
const CHANGED = '(?:ge(?:a|ae)ndert|aktualisiert|zur(?:u|ue)ckgesetzt|neu gesetzt|changed|updated|modified|has been reset|was reset|is reset)';
/** Ways back into an account, or extra keys to it. */
const WAY_IN = '(?:(?:recovery|backup|wiederherstellungs|kontowiederherstellungs|sicherheits|security)[- ]?(?:e-?mail|phone|telefon|handy|number|nummer|rufnummer|address|adresse|info|information|informationen|daten|option|optionen|method|methode|keys?|schl(?:u|ue)ssel)'
  + '|zwei-?(?:faktor|stufen|schritt)[a-z-]*|2fa|mfa|two-?(?:factor|step)[a-z -]{0,20}|passkey|ssh (?:key|schl(?:u|ue)ssel)|public key|deploy key|access token|app[- ]?passwor[dt]|third-party oauth application|authenticator)';
const TOUCHED = '(?:added|removed|changed|updated|replaced|created|enabled|disabled|turned off|deleted|regenerated|hinzugef(?:u|ue)gt|entfernt|ge(?:a|ae)ndert|aktualisiert|ersetzt|erstellt|deaktiviert|aktiviert|ausgeschaltet|abgeschaltet|gel(?:o|oe)scht)';
const ODD = '(?:unusual|suspicious|unrecogni[sz]ed|unknown|unfamiliar|unauthori[sz]ed|ungew(?:o|oe)hnlich[a-z]*|verd(?:a|ae)chtig[a-z]*|unbekannt[a-z]*|unbefugt[a-z]*|fremd(?:e|er|es|en|em)|nicht erkannt[a-z]*)';
const ENTRY = '(?:sign(?:ed)?[- ]?in|log(?:ged)?[- ]?in|anmeld[a-z]*|angemeldet|login[a-z]*|eingeloggt|zugriff[a-z]*|access|activity|aktivit(?:a|ae)t[a-z]*|device|ger(?:a|ae)t[a-z]*|attempt|versuch[a-z]*|standort|location)';
const ACCOUNT = '(?:konto[a-z]*|account|zugang|profil|profile|online-?banking|karte)';
const LOCKED = '(?:gesperrt|entsperren|locked|suspended|disabled|deaktiviert|eingeschr(?:a|ae)nkt|restricted|(?:has been|is|was) limited|blockiert|blocked|kompromittiert|compromised|gehackt|hacked|(?:u|ue)bernommen)';
const SECRET = '(?:secrets?|tokens?|api[- ]?(?:key|schl(?:u|ue)ssel)s?|credentials?|zugangsdaten|private key|passw(?:or[dt]s?|(?:o|oe)rter)|geheimnis(?:se)?)';
const LEAKED = '(?:leak(?:ed|s)?|exposed|detected|compromised|ver(?:o|oe)ffentlicht|offengelegt|geleakt|gestohlen|stolen|breach(?:ed)?|datenleck|entdeckt|im internet)';

const near = (a: string, b: string, gap = 60): RegExp => new RegExp(`${a}.{0,${gap}}${b}|${b}.{0,${gap}}${a}`);

const LEAK = [near(SECRET, LEAKED, 40), /secret scanning|data breach|datenleck|datenpanne/];
/** True whatever sentence they stand in: "if you did not change it" is said about a change that happened. */
const ALWAYS = [near(PASSWORD, CHANGED), ...LEAK];
/** Only outside the usual "if this was not you, ..." sentence, which every ordinary notice and code carries. */
const STATED = [
  near(WAY_IN, TOUCHED), near(`\\b${ODD}`, ENTRY, 40), near(`\\b${ACCOUNT}`, LOCKED),
  near('(?:recovery|backup|wiederherstellungs)[- ]?codes?', '(?:used|verwendet|benutzt|generated|regenerated|viewed|downloaded|erstellt)'),
  near(`\\b${ENTRY}`, '(?:blocked|prevented|blockiert|verhindert|abgewehrt|abgelehnt|refused)', 40),
  /pass(?:word|wort)[- ]?reset|reset (?:of )?your password request|zur(?:u|ue)cksetz(?:en|ung) (?:deines|ihres|des) (?:passwort|kennwort)/,
];
/** In a subject the word alone is enough. */
const HEADLINE = [
  /security (?:alert|warning|notice|incident)|sicherheits(?:warnung|alarm|hinweis\b|vorfall|problem|meldung)|critical security|reset your (?:\w+ )?password|(?:passwort|kennwort) zur(?:u|ue)cksetzen/,
];

/** "If this was not you, ..." up to the end of the sentence: advice, not news. */
const withoutAdvice = (text: string): string => text.replace(/(^|[.!?:;,)\u2013-] ?)(?:if|wenn|falls|sollten?|in case|did(?:n't| not)|war(?:st|en)? (?:du|sie) das nicht)\b[^.!?]*[.!?]?/g, '$1 ');

const any = (patterns: readonly RegExp[], text: string): boolean => patterns.some((p) => p.test(text));

/** True when the message says, by its own words, that something about the safety of an account happened. */
export function isSecurityWarning(mail: { sender: string; subject: string; snippet: string }): boolean {
  const subject = fold(mail.subject);
  const text = fold(mail.snippet);
  // What people write on GitHub about code ("fix: password changed mail") is no news about an account; a found secret is.
  if (senderAddress(mail.sender) === 'notifications@github.com') return any(LEAK, subject) || any(LEAK, text);
  if (any(ALWAYS, subject) || any(STATED, subject) || any(HEADLINE, subject)) return true;
  return any(ALWAYS, text) || any(STATED, withoutAdvice(text));
}
