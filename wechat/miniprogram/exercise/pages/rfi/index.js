const {startRfiRound, answerRfi, nextRfi, retryRfi, rfiView} = require('../../rfi-drill');
const {reportRfi} = require('../../rfi-report');
const {readJournal, writeJournal, recordScore} = require('../../rfi-journal');
const {OPEN_RANGES, seatLabels} = require('../../../lib/range-charts');

Page({
  data: {seatOptions:[6,9], depthOptions:[100,150,200], countOptions:[5,10,20], view:null,
    review:'', showHistory:false},
  onLoad() {
    const {round, settings, history} = readJournal(wx);
    this.history = history;
    this.configure(settings);
    if (round && round.seats === settings.seats && round.depth === settings.depth &&
        (round.retryOnly || round.questions.length === settings.count) &&
        (!settings.seat || round.questions.every(q => q.seat === settings.seat))) {
      this.round = round;
      this.render();
    } else this.start();
  },
  configure(settings) {
    const positions = ['', ...Object.keys(OPEN_RANGES[`${settings.seats}max-100bb`]).filter(p => p !== 'bb')];
    this.settings = {...settings, seat:positions.includes(settings.seat) ? settings.seat : ''};
    this.setData({...this.settings, positions, positionLabels:positions.map(p => seatLabels[p] || '全部位置'),
      positionIndex:positions.indexOf(this.settings.seat)});
  },
  render() {
    const {round, settings, history} = this;
    const saved = writeJournal(wx, {round, settings, history});
    this.setData({saved, view:rfiView(round), report:reportRfi(round),
      scores:history.map((s,i) => ({...s, slot:i+1, label:seatLabels[s.seat] || '全部位置'}))});
  },
  start() {
    const {seats, depth, count, seat} = this.settings;
    this.round = startRfiRound(seats, depth, Math.random, {count, seat});
    this.setData({review:''});
    this.render();
  },
  choose(e) {
    const {key, value} = e.currentTarget.dataset;
    const options = {seats:this.data.seatOptions, depth:this.data.depthOptions, count:this.data.countOptions}[key];
    const n = Number(value);
    if (!Array.isArray(options) || !options.includes(n) || this.settings[key] === n) return;
    this.configure({...this.settings, [key]:n}); this.start();
  },
  choosePosition(e) {
    const seat = this.data.positions[Number(e.detail.value)];
    if (seat === undefined || seat === this.settings.seat) return;
    this.configure({...this.settings, seat}); this.start();
  },
  answer(e) {
    const {action} = e.currentTarget.dataset;
    if (this.round.phase !== 'question' || !['open','fold'].includes(action)) return;
    answerRfi(this.round, action === 'open');
    if (this.round.phase === 'done') this.history = recordScore(this.history, this.round);
    this.render();
  },
  next() {
    if (this.round.phase !== 'feedback') return;
    nextRfi(this.round); this.render();
  },
  retry() {
    if (this.round.phase !== 'done' || !this.data.view.wrong) return;
    this.round = retryRfi(this.round); this.setData({review:''}); this.render();
  },
  restart() {
    if (this.round.phase === 'done') this.start();
  },
  toggleReview(e) {
    const mode = e.currentTarget.dataset.mode;
    this.setData({review:this.data.review === mode ? '' : mode});
  },
  toggleHistory() { this.setData({showHistory:!this.data.showHistory}); }
});
