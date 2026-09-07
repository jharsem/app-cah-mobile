/**
 * Builds data/cards.json from crhallberg/json-against-humanity
 * (Cards Against Humanity is CC BY-NC-SA 2.0 licensed; this dataset mirrors it).
 *
 * Usage: node scripts/build-cards.js [path-to-cah-all-compact.json]
 */
const fs = require('fs');
const path = require('path');

const src = process.argv[2] || '/tmp/jah.json';
if (!fs.existsSync(src)) {
  console.error(`Dataset not found at ${src}. Download it first:
  curl -o /tmp/jah.json https://raw.githubusercontent.com/crhallberg/json-against-humanity/master/cah-all-compact.json`);
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(src, 'utf8'));

// Group official packs into categories for the deck picker
const GROUPS = {
  'CAH Base Set': 'base',
  'CAH: Main Deck': 'base',
  'CAH: First Expansion': 'expansions',
  'CAH: Second Expansion': 'expansions',
  'CAH: Third Expansion': 'expansions',
  'CAH: Fourth Expansion': 'expansions',
  'CAH: Fifth Expansion': 'expansions',
  'CAH: Sixth Expansion': 'expansions',
  'CAH: Green Box Expansion': 'expansions',
  'CAH: Blue Box Expansion': 'expansions',
  'CAH: Red Box Expansion': 'expansions',
  'CAH: Box Expansion': 'expansions',
  'Absurd Box Expansion': 'expansions',
};

const packs = data.packs.map((p, i) => {
  const black = [...new Set(p.black)].map(idx => ({
    t: data.black[idx].text,
    p: data.black[idx].pick || 1,
  }));
  const white = [...new Set(p.white)].map(idx => data.white[idx]);
  return {
    id: i,
    name: p.name,
    group: GROUPS[p.name] || (p.official ? 'themed' : 'community'),
    official: !!p.official,
    black,
    white,
  };
});

const out = { license: 'Cards Against Humanity content — CC BY-NC-SA 2.0 (dataset: json-against-humanity)', packs };
fs.mkdirSync(path.join(__dirname, '..', 'data'), { recursive: true });
fs.writeFileSync(path.join(__dirname, '..', 'data', 'cards.json'), JSON.stringify(out));

const b = packs.reduce((a, p) => a + p.black.length, 0);
const w = packs.reduce((a, p) => a + p.white.length, 0);
console.log(`Wrote data/cards.json — ${packs.length} packs, ${b} black, ${w} white cards.`);
