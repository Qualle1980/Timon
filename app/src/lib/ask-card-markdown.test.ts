/**
 * Safe markdown for the question card: `**bold**` renders; raw HTML does not.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { askCardHtml } from './ask-card-markdown';

test('askCardHtml renders **bold** and strips raw HTML', () => {
  const html = askCardHtml('May I open **the receipt in your real app**? <script>x</script>');
  assert.match(html, /<strong>the receipt in your real app<\/strong>/);
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, />x</);
});

test('askCardHtml returns empty for blank input', () => {
  assert.equal(askCardHtml(''), '');
});
