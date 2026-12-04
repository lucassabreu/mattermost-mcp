import { loadChromium } from '../../src/authentication/browserLogin.js';

const [browsersDirectory] = process.argv.slice(2);

/* Real playwright import: only the path is computed, Chromium is neither launched nor downloaded */
const chromium = await loadChromium(browsersDirectory);
process.stdout.write(chromium.executablePath());
