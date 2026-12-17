/**
 * Every registered setting must have English and German copy in the app
 * locales, so the German UI does not fall back to the daemon's English text.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SETTINGS } from './settings.js';

type FieldCopy = { label?: string; description?: string; unit?: string };

function loadSettingsFields(locale: 'en' | 'de'): Record<string, FieldCopy> {
  const file = new URL(`../../app/src/locales/${locale}/settingsFields.json`, import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { settingsFields: Record<string, FieldCopy> }).settingsFields;
}

test('every setting has non-empty en and de label and description, and a unit where declared', () => {
  const en = loadSettingsFields('en');
  const de = loadSettingsFields('de');
  const missing: string[] = [];

  for (const def of SETTINGS) {
    for (const [locale, fields] of [['en', en], ['de', de]] as const) {
      const entry = fields[def.key];
      if (!entry?.label?.trim()) missing.push(`${locale}/${def.key}: label`);
      // Settings declared without a description stay label-only in the locales.
      if (def.description != null && def.description !== '' && !entry?.description?.trim()) {
        missing.push(`${locale}/${def.key}: description`);
      }
      if (def.unit != null && def.unit !== '' && !entry?.unit?.trim()) {
        missing.push(`${locale}/${def.key}: unit`);
      }
    }
  }

  assert.equal(missing.length, 0, `missing settings copy:\n${missing.join('\n')}`);
});
