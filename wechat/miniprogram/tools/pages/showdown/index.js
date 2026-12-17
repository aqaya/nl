const {exactChoices, randomExactGroup, exactDeal, exactShowdown} = require('../../reference');
const {cardFace} = require('../../../lib/suit-text');

const groups = [
  {name:'我方底牌', start:0, positions:[0,1], counts:[2]},
  {name:'对手底牌', start:2, positions:[2,3], counts:[2]},
  {name:'公共牌', start:4, positions:[4,5,6,7,8], counts:[3,4,5]}
];
const names = ['我方 1','我方 2','对手 1','对手 2','翻牌 1','翻牌 2','翻牌 3','转牌','河牌'];
const empty = Array(9).fill('');
const faces = slots => slots.map(c => c ? cardFace(c) : {text:'选牌',tone:'empty'});
const ds = e => e.currentTarget.dataset;
const suitNames = ['黑桃','红桃','方块','梅花'];
function rates({wins,ties,losses,total}) {
  const pct = count => (100*count/total).toFixed(2)+'%';
  return {wins,ties,losses,total,heroWin:pct(wins),villainWin:pct(losses),tieRate:pct(ties),equity:pct(wins+ties/2)};
}

Page({
  data:{groups,names,slots:empty,faces:faces(empty),active:-1,suits:[],ready:false,busy:false,progress:0,result:null,error:''},
  openSlot(e) {
    const i = Number(ds(e).index);
    if (!Number.isInteger(i) || i < 0 || i >= 9) return;
    const choices = exactChoices(this.data.slots,i);
    this.setData({active:i,suits:suitNames.map((name,s) => ({name,cards:choices.slice(s*13,s*13+13)}))});
  },
  cancelPicker() { this.setData({active:-1,suits:[]}); },
  pickCard(e) {
    const card = ds(e).card;
    if (!this.data.suits.some(s => s.cards.some(c => c.card === card && !c.disabled))) return;
    this.replaceCard(card);
  },
  clearSlot() { this.replaceCard(''); },
  replaceCard(card) {
    const {active,slots} = this.data;
    if (active < 0) return;
    if (slots[active] === card) return this.cancelPicker();
    const next = slots.slice(); next[active] = card; this.updateSlots(next);
  },
  randomGroup(e) {
    const start = Number(ds(e).start), count = Number(ds(e).count);
    if (groups.some(g => g.start === start && g.counts.includes(count))) this.updateSlots(randomExactGroup(this.data.slots,start,count));
  },
  updateSlots(slots) {
    this.stopRun();
    this.setData({slots,faces:faces(slots),active:-1,suits:[],ready:!!exactDeal(slots),busy:false,progress:0,result:null,error:''});
  },
  stopRun() {
    clearTimeout(this.timer); this.timer = null; this.run = null;
  },
  onHide() {
    this.stopRun(); this.setData({busy:false,progress:0,active:-1,suits:[]});
  },
  onUnload() { this.stopRun(); },
  calculate() {
    if (this.data.busy) return;
    const deal = exactDeal(this.data.slots);
    if (!deal) return;
    const run = this.run = exactShowdown(deal.hero,deal.villain,deal.board);
    this.setData({busy:true,progress:0,result:null,error:''});
    const step = () => {
      if (this.run !== run) return;
      try {
        const deadline = Date.now()+10;
        let next;
        for (let n=0; n<32; n++) {
          next = run.next();
          if (next.done) {
            this.stopRun(); this.setData({busy:false,progress:100,result:rates(next.value)}); return;
          }
          if (Date.now() >= deadline) break;
        }
        this.setData({progress:Math.min(99,Math.ceil(100*next.value))});
        this.timer = setTimeout(step,0);
      } catch (e) {
        this.stopRun(); this.setData({busy:false,progress:0,error:e.message || '计算失败，请重新选牌后再试。'});
      }
    };
    this.timer = setTimeout(step,0);
  }
});
