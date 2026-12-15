const { suitParts } = require('../lib/suit-text');
// Call only with text already selected for display, never the underlying hand or feedback.
const displayParts = text => /[♠♣♥♦]/.test(text) ? suitParts(text) : [{text,tone:''}];
const positions = ['utg','hj','co','btn','sb','bb'];
const streets = {preflop:'翻牌前',flop:'翻牌',turn:'转牌',river:'河牌',settlement:'结算'};
const boardSize = {preflop:0,flop:3,turn:4,river:5};
const names = {fold:'弃牌',check:'过牌',call:'跟注',bet:'下注',raise:'加注',allin:'全下',resign:'提前弃牌并结算',settlement:'查看结算'};
const bb = n => Number.isFinite(n) ? `${n} BB` : '未记录';
const cards = list => (list || []).map(c => c[0]+({s:'♠',h:'♥',d:'♦',c:'♣'}[c[1]] || '')).join(' ') || '无';
const pos = p => (p || '—').toUpperCase();
const date = s => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString('zh-CN') : '时间未记录';
const actionText = a => `${a.action === 'raise' ? '加注到' : names[a.action] || a.action}${Number.isFinite(a.amount) && !['check','fold'].includes(a.action) ? ' '+bb(a.amount) : ''}`;
module.exports = {displayParts,positions,streets,boardSize,names,bb,cards,pos,date,actionText};
