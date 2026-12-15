const {startRfiRound, answerRfi, nextRfi, retryRfi, rfiView} = require('../../rfi-drill');

Page({
  data: {seats:6, depth:100, seatOptions:[6,9], depthOptions:[100,150,200], view:null},
  onLoad() { this.start(this.data.seats, this.data.depth); },
  start(seats, depth) {
    this.round = startRfiRound(seats, depth);
    this.setData({seats, depth, view:rfiView(this.round)});
  },
  choose(e) {
    const {key, value} = e.currentTarget.dataset;
    const options = key === 'seats' ? this.data.seatOptions : key === 'depth' ? this.data.depthOptions : [];
    const n = Number(value);
    if (!options.includes(n) || this.data[key] === n) return;
    this.start(key === 'seats' ? n : this.data.seats, key === 'depth' ? n : this.data.depth);
  },
  answer(e) {
    const {action} = e.currentTarget.dataset;
    if (this.data.view.phase !== 'question' || !['open','fold'].includes(action)) return;
    answerRfi(this.round, action === 'open');
    this.setData({view:rfiView(this.round)});
  },
  next() {
    if (this.data.view.phase !== 'feedback') return;
    nextRfi(this.round);
    this.setData({view:rfiView(this.round)});
  },
  retry() {
    if (this.data.view.phase !== 'done' || !this.data.view.wrong) return;
    this.round = retryRfi(this.round);
    this.setData({view:rfiView(this.round)});
  },
  restart() {
    if (this.data.view.phase === 'done') this.start(this.data.seats, this.data.depth);
  }
});
