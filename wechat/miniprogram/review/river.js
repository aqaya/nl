const { abBestHandFrom7, abBuildDeck, abShuffle, abHoleCardsToKey } = require('../lib/cards');
const { parseRangeString } = require('../lib/range');
const { positions } = require('./format');
const bb = n => Math.round(n*10)/10;
function validCards(hero, board) {
  if (!Array.isArray(hero) || hero.length !== 2 || !Array.isArray(board) || board.length !== 5) return false;
  const cards = [...hero,...board];
  return cards.every(c => typeof c === 'string' && /^[2-9TJQKA][shdc]$/.test(c)) && new Set(cards).size === 7;
}
// Actions are post-action snapshots. Validate continuity and price the decision without reading its result.
function abRiverCallSpot(hand, step) {
  if (!Number.isInteger(step) || step < 2 || !Array.isArray(hand?.actions) || !Array.isArray(hand.seats)) return null;
  const { actions, seats, heroPos, initial } = hand, target = actions[step-1];
  if (target?.street !== 'river' || target.pos !== heroPos || target.seq !== step) return null;
  const validBB = n => Number.isFinite(n) && n >= 0 && bb(n) === n && Number.isSafeInteger(Math.round(n*10));
  if (!seats.every(s=>s && positions.includes(s.pos) && validBB(s.startStack))) return null;
  const live = new Set(seats.map(s=>s.pos)); if (live.size !== seats.length || !live.has(heroPos)) return null;
  const heroCards = seats.find(s=>s.pos===heroPos).holeCards, before = actions[step-2], board = before?.board;
  if (before?.street !== 'river' || !validCards(heroCards,board)) return null;
  const validSnapshot = (snap, size) => snap && validBB(snap.pot) && snap.stacks && Object.keys(snap.stacks).length === seats.length &&
    seats.every(({pos,startStack})=>validBB(snap.stacks[pos]) && snap.stacks[pos]<=startStack) &&
    snap.pot === bb(seats.reduce((sum,s)=>sum+(s.startStack-snap.stacks[s.pos]),0)) && Array.isArray(snap.board) && snap.board.length === size && snap.board.every((c,i)=>c===board[i]);
  if (!validSnapshot(initial,0)) return null;
  const streets = ['preflop','flop','turn','river'];
  let previous = initial, streetIndex = 0, entry, villain;
  for (let i=0;i<step-1;i++) {
    const a = actions[i], street = streets.indexOf(a?.street);
    if (!a || a.seq !== i+1 || street < streetIndex || street > streetIndex+1 || (!i && street !== 0) || !live.has(a.pos) || previous.stacks[a.pos]<=0 ||
        !validSnapshot(a,[0,3,4,5][street]) || seats.some(s=>s.pos!==a.pos && a.stacks[s.pos]!==previous.stacks[s.pos])) return null;
    const paid = previous.stacks[a.pos]-a.stacks[a.pos];
    if (paid<0 || ((a.action==='fold' || a.action==='check') !== (paid===0))) return null;
    if (street===3 && !entry) {
      if (live.size!==2 || !live.has(heroPos)) return null;
      villain = [...live].find(p=>p!==heroPos); entry = previous;
      const put = s=>bb(s.startStack-entry.stacks[s.pos]), matched = put(seats.find(s=>s.pos===heroPos));
      if (put(seats.find(s=>s.pos===villain))!==matched || seats.some(s=>put(s)>matched)) return null;
    }
    if (a.action==='fold') live.delete(a.pos); else if (!['check','call','bet','raise','allin'].includes(a.action)) return null;
    previous = a; streetIndex = street;
  }
  if (!entry || live.size!==2) return null;
  const owed = bb((entry.stacks[villain]-before.stacks[villain])-(entry.stacks[heroPos]-before.stacks[heroPos]));
  const cost = Math.min(owed,before.stacks[heroPos]); if (cost<=0) return null;
  const pot = before.pot, finalPot = bb(pot-(owed-cost)+cost);
  return { heroCards:[...heroCards], board:[...board], pot, cost, finalPot, threshold:cost/finalPot };
}
function validToken(token) {
  const m = /^([2-9TJQKAso]+)(?:\+|-([2-9TJQKAso]+))?(?::(\d+(?:\.\d*)?|\.\d+))?$/i.exec(token);
  if (!m || Number(m[3])>100) return false;
  const first = parseRangeString(m[1]).keys().next().value;
  if (!first || !m[2]) return !!first;
  const last = parseRangeString(m[2]).keys().next().value;
  return last && first.length===last.length && (first.length===2 || (first[0]===last[0] && first[2]===last[2]));
}
function abRiverCallEquity(spot, range) {
  if (!validCards(spot?.heroCards,spot?.board) || !(spot.cost>0) || !Number.isFinite(spot.finalPot) || spot.finalPot<=spot.cost || typeof range!=='string') return null;
  const text = range.trim().replace(/:[^,\s]*|10/g, x=>x==='10'?'T':x);
  const explicit = /^([2-9TJQKA])([shdc])[\s,]*([2-9TJQKA])([shdc])$/i.exec(text);
  const dead = new Set([...spot.heroCards,...spot.board]);
  const hero = abBestHandFrom7(spot.heroCards,spot.board).score;
  let share=0, total=0, combos=0;
  function add(pair, weight) {
    const score=abBestHandFrom7(pair,spot.board).score;
    share += weight*(hero>score?1:hero===score?0.5:0); total+=weight; combos++;
  }
  if (explicit) {
    const pair=[explicit[1].toUpperCase()+explicit[2].toLowerCase(), explicit[3].toUpperCase()+explicit[4].toLowerCase()];
    if (pair[0]===pair[1] || pair.some(c=>dead.has(c))) return null;
    add(pair,1);
  } else {
    if (!text || !text.split(/[\s,]+/).filter(Boolean).every(validToken)) return null;
    const weights=parseRangeString(text), deck=abBuildDeck().filter(c=>!dead.has(c));
    for (let i=1;i<deck.length;i++) for (let j=0;j<i;j++) {
      const pair=[deck[i],deck[j]], weight=weights.get(abHoleCardsToKey(pair)); if (weight>0) add(pair,weight/100);
    }
  }
  if (!total) return null;
  const equity=share/total; return {equity,ev:equity*spot.finalPot-spot.cost,combos};
}
function randomRange(spot) {
  const deck=abShuffle(abBuildDeck().filter(c=>!spot.heroCards.includes(c) && !spot.board.includes(c)));
  return [...new Set([abHoleCardsToKey(deck.slice(0,2)), abHoleCardsToKey(deck.slice(2,4))])].join(', ');
}
module.exports = {abRiverCallSpot,abRiverCallEquity,randomRange};
