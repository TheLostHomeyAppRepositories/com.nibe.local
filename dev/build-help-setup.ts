// Writes help/assets/setup-data.js, the data behind help/your-setup.html.
// Run from the repo root after `homey app build`: npx tsx dev/build-help-setup.ts
import {readFileSync, writeFileSync} from 'node:fs';
import {buildSetupData, renderSetupData, SETUP_DATA_PATH} from './help-setup';

const data = buildSetupData(JSON.parse(readFileSync('app.json', 'utf8')));
writeFileSync(SETUP_DATA_PATH, renderSetupData(data));
console.log(`${SETUP_DATA_PATH}: ${data.rows.length} rows for Nibe Live ${data.version}`);
