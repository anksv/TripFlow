// Plan a trip from the terminal, with the same code the web page runs. Map data is cached in
// data/cache/. Usage: node scripts/plan.js trip.json [--json]
//   trip.json: { "destination": "Lisbon, Portugal", "hotel": "Baixa", "arrivalAt": "2027-05-03T10:30",
//                "departureAt": "2027-05-06T18:00", "arrivalKind": "airport", "prefs": ["famous"], "pace": "normal" }
// Env: OVERPASS_URL (comma-separated endpoints), SEARCH_RADIUS_KM, PLAN_LANG (en or de, default en).
import fs from 'node:fs';
import { configure } from '../lib/osm.js';
import { planTrip, loadDay } from '../lib/trip.js';
import { fileCache } from './fileCache.js';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/plan.js trip.json [--json]');
  process.exit(2);
}
configure({ cache: fileCache(), overpassUrls: process.env.OVERPASS_URL?.split(',').map((s) => s.trim()).filter(Boolean) });
const plan = await planTrip(JSON.parse(fs.readFileSync(file, 'utf8')), {
  searchRadiusKm: Number(process.env.SEARCH_RADIUS_KM) || undefined,
  lang: process.env.PLAN_LANG || 'en',
  onProgress: (m) => console.error(m),
});
// The page loads each day's transport and restaurants when its tab is opened; here, all of them.
for (let i = 0; i < plan.days.length; i++) {
  console.error(`Day ${i + 1}: public transport and restaurants…`);
  plan.days[i] = await loadDay(plan, i);
}
delete plan.basis;

if (flag === '--json') {
  console.log(JSON.stringify(plan, null, 2));
} else {
  console.log(`${plan.destination.name}: ${plan.days.length} days, ${plan.sightsConsidered} sights considered`);
  plan.warnings.forEach((w) => console.log(`! ${w}`));
  for (const d of plan.days) {
    console.log(`\n${d.weekday} ${d.date} — ${d.title}`);
    for (const s of d.steps) {
      const extra = s.leg ? ` (${s.leg.text}, ~${s.leg.minutes} min)` : s.restaurants?.length ? `: ${s.restaurants.map((r) => r.name).join(', ')}` : '';
      console.log(`  ${s.time}${s.endTime && s.kind !== 'travel' ? `–${s.endTime}` : ''}  ${s.title}${extra}`);
    }
  }
}
