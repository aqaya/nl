const {positions,scenarios,makeScene} = require('./range-builder-scene');
const {buildRange,summarize,matchRange} = require('./range-builder-strategy');

function requestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c => {
    const v = Math.floor(Math.random()*16); return (c === 'x' ? v : (v&3)|8).toString(16);
  });
}

function createWorkbench() {
  let revision = 0, serial = 0, operationIds = {}, stats;
  function changed() { revision++; operationIds = {}; }
  const w = {
    config:{seats:6,depth:100,street:'preflop',hero:'btn',kind:'rfi'},
    scene:null, rows:[], allocation:{}, focus:'', comment:'',
    positions() { return positions(w.config.seats); },
    kinds() { return scenarios(w.config); },
    configure(patch) {
      const next = {...w.config,...patch};
      const seats = positions(next.seats);
      if (!seats.includes(next.hero)) next.hero = seats[0];
      const kinds = scenarios(next);
      if (!kinds.includes(next.kind)) next.kind = kinds[0];
      if (Object.keys(next).every(k => next[k] === w.config[k])) return;
      changed(); Object.assign(w,{config:next,scene:null,rows:[],allocation:{},focus:'',comment:''}); stats = undefined;
    },
    start(seed,board,focus='') {
      const scene = makeScene(w.config,seed,board), rows = buildRange(scene);
      const fresh = summarize(scene,rows,{});
      changed(); Object.assign(w,{scene,rows,allocation:{},focus,comment:''}); stats = fresh;
    },
    setBoard(board) {
      if (!w.scene) throw Error('请先出题');
      if (w.scene.board.length === board.length && board.every((c,i) => c === w.scene.board[i])) return;
      w.start(w.scene.seed,board);
    },
    targets(expr) { return matchRange(expr,w.rows); },
    apply(expr,mix) {
      if (!w.scene) throw Error('请先出题');
      const keys = w.targets(expr);
      if (!keys.length) throw Error('当前进入范围中没有匹配的手牌');
      const next = {...w.allocation};
      for (const key of keys) {
        if (mix.length) next[key] = mix.map(m => ({...m})); else delete next[key];
      }
      const updated = summarize(w.scene,w.rows,next);
      changed(); w.allocation = next; w.comment = ''; stats = updated;
      return keys.length;
    },
    stats() { return stats; },
    request(kind) {
      if (kind !== 'question' && kind !== 'review') throw Error('未知操作');
      if (kind === 'review' && !stats?.complete) throw Error('每手有效牌须分配至 100% 后才能点评');
      const rev = revision, attempt = ++serial;
      const payload = {config:{...w.config},requestId:operationIds[kind] || (operationIds[kind]=requestId())};
      if (kind === 'review') Object.assign(payload,{seed:w.scene.seed,board:w.scene.board.slice(),allocation:w.allocation});
      return {payload,failed(retry) {
        if (retry === 'new' && rev === revision && attempt === serial) delete operationIds[kind];
      },accept(response) {
        if (rev !== revision || attempt !== serial) return false;
        if (kind === 'question') {
          if (!response || !Number.isInteger(response.seed) || !Array.isArray(response.board) || typeof response.focus !== 'string') throw Error('出题服务返回的题面无效');
          w.start(response.seed,response.board,response.focus);
        } else {
          if (typeof response?.comment !== 'string' || !response.comment.trim()) throw Error('点评内容为空');
          w.comment = response.comment;
        }
        return true;
      }};
    }
  };
  return w;
}
module.exports = {createWorkbench};
