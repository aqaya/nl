// Presentation only. All inputs to sizing are visible at the table; only the server applies a move.
const POS = ['utg','hj','co','btn','sb','bb'];
const STACKS = [200,100,50,25];
const bb = n => Math.round(n * 10) / 10;
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const n = Math.floor(Math.random() * 16);
  return (c === 'x' ? n : (n & 3) | 8).toString(16);
});
function limits(h) {
  const s = h.seats.find(o => o.pos === h.actor), owed = Math.max(0,bb(h.highBet-s.contributed));
  const opponent = h.seats.some(o => o !== s && !o.folded && !o.allIn && o.stack > 0);
  return {call:Math.min(owed,s.stack),max:bb(s.stack+s.contributed),min:bb(h.highBet+h.minRaise),
    canRaise:!s.folded && !s.allIn && opponent && s.stack > owed && (!s.hasActed || owed >= h.minRaise)};
}
function sizes(h) {
  const {canRaise,min,max} = limits(h);
  if (!canRaise) return [];
  const choices = new Map();
  const add = (n,label) => { if (n >= min && n < max && !choices.has(n)) choices.set(n,label); };
  add(min,'最小');
  if (h.street === 'preflop') {
    for (const m of [2,2.5,3,3.5,4,5,6]) add(Math.ceil(h.highBet*m*10-1e-9)/10,`${m} 倍`);
  } else {
    for (const [m,label] of [[1/3,'1/3'],[0.5,'1/2'],[2/3,'2/3'],[0.75,'3/4'],[1,'1'],[1.25,'1.25'],[1.5,'1.5']]) add(bb(h.highBet+h.pot*m),`${label} 池`);
  }
  choices.set(max,'全下');
  return Array.from(choices, ([amount,label]) => ({amount,label:`${label} · ${amount} BB`}));
}
module.exports = {POS,STACKS,bb,uuid,limits,sizes};
