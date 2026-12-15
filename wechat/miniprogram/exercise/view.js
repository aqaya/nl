const {cardFace,suitParts} = require('../lib/suit-text');
const positions = {6:['utg','hj','co','btn','sb','bb'],9:['utg','utg1','mp','lj','hj','co','btn','sb','bb']};
const names = {random:'随机',utg:'枪口',utg1:'枪口+1',mp:'中位',lj:'低劫持',hj:'高劫持',co:'关煞',btn:'庄位',sb:'小盲',bb:'大盲'};
const streetNames = {preflop:'翻牌前',flop:'翻牌',turn:'转牌',river:'河牌'};
const verbs = {fold:'弃牌',check:'过牌',call:'跟注',bet:'下注',raise:'加注',allin:'全下',sb:'小盲注',bb:'大盲注'};
const defaults = {seats:6,mode:'single',pot:'random',hero:'random',villain:'random',street:'preflop',stack:100};
const menus = {mode:{single:'单题决策',play:'连续陪练'},pot:{random:'随机底池',srp:'单次加注','3bet':'3-Bet','4bet':'4-Bet',squeeze:'挤压'},street:streetNames};
const fields = {mode:'练习模式',pot:'底池类型',hero:'自己位置',villain:'对手位置',street:'起始决策街',stack:'有效筹码'};
function options(config) {
  return Object.keys(fields).map(key => {
    const position = key === 'hero' || key === 'villain';
    const values = position ? ['random',...positions[config.seats]] : key === 'stack' ? [50,100,200] : Object.keys(menus[key]);
    return {key,label:fields[key],more:key === 'street' || key === 'stack',items:values.map(value => ({value,
      label:position ? names[value] : key === 'stack' ? `${value} BB` : menus[key][value],selected:config[key] === value,
      disabled:position && value !== 'random' && value === config[key === 'hero' ? 'villain' : 'hero']}))};
  });
}
// Percentages are seat centres. The centre remains free for the pot and five cards.
const coords = {6:[[50,12],[84,31],[84,72],[50,88],[16,72],[16,31]],
  9:[[13,31],[35,12],[65,12],[87,31],[87,63],[76,86],[50,89],[24,86],[13,63]]};
function table(config,hand) {
  return positions[config.seats].map((pos,i) => {
    const seat = hand?.seats.find(s => s.pos === pos), paid = seat ? seat.paid : pos === 'bb' ? 1 : pos === 'sb' ? 0.5 : 0;
    const role = pos === (hand?.hero || config.hero) ? '我' : pos === (hand?.villain || config.villain) ? '敌' : '';
    const [x,y] = coords[config.seats][i];
    return {pos,label:names[pos],role,x,y,paid,stack:seat ? seat.stack : config.stack-paid,folded:!!seat?.folded};
  });
}
function decision(hand) {
  const legal = hand.phase === 'hero' ? hand.legal : null;
  return {phase:hand.phase,street:streetNames[hand.street],pot:hand.pot,hero:names[hand.hero],villain:names[hand.villain],
    board:hand.board.map(cardFace),cards:hand.heroCards.map(cardFace),history:hand.actions.map((a,i) => ({i,
      line:`${streetNames[a.street]} · ${names[a.pos]}  ${verbs[a.action] || a.action}${a.amount ? ` ${a.amount} BB` : ''}`})),
    moves:(legal?.actions || []).map(action => ({action,label:(verbs[action] || action)+(action === 'call' ? ` ${legal.call}` : '')})),
    sized:!!legal?.actions.some(a => a === 'bet' || a === 'raise'), min:legal?.min ?? 0,max:legal?.max ?? 0,
    result:hand.phase === 'done' ? hand.result : '',feedback:hand.phase === 'done' ? suitParts(hand.feedback) : []};
}
module.exports = {positions,defaults,options,table,decision};
