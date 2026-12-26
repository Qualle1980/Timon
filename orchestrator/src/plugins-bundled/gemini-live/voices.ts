/**
 * The prebuilt voices the Live API accepts (Live API capabilities guide; the
 * same roster an earlier project offers, and the one the TTS models speak). The voices of
 * Google's Gemini app (Orbit, Vega …) are not among them: the API does not
 * know those names. Kept apart from the routes so the settings table can offer
 * the list without importing the plugin.
 */
export const GEMINI_LIVE_VOICES = [
  'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Orus', 'Leda', 'Zephyr', 'Callirrhoe', 'Autonoe',
  'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
] as const;
