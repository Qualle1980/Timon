import { arbeitnow } from './arbeitnow.js';
import { arbeitsagentur } from './arbeitsagentur.js';
import { himalayas } from './himalayas.js';
import type { JobSource } from './http.js';

/** Every source, read one after the other; a new one is one more file and one more line here. */
export const SOURCES: readonly JobSource[] = [arbeitsagentur, himalayas, arbeitnow];
