const {positions,scenarios,makeScene} = require('./range-builder-scene');
const {buildRange,summarize,matchRange,remainderAction} = require('./range-builder-strategy');

function requestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c => {
    const v = Math.floor(Math.random()*16); return (c === 'x' ? v : (v&3)|8).toString(16);
  });
}

function reachLabel(weight) {
  const count = Math.round(weight);
  return count ? String(count) : '';
}

// 仅合并展示，保留原始座位和行动供范围计算、点评使用。
function tableView(scene, position) {
  const players = [], folded = [];
  for (const p of scene.players) {
    if (p.folded) folded.push(position(p.pos));
    else players.push({...p,label:position(p.pos),hero:p.pos === scene.config.hero});
  }
  function streetTurns(street, format) {
    const actions = scene.line.filter(a => a.street === street), turns = [];
    for (let i = 0; i < actions.length; i++) {
      const a = actions[i];
      if (a.action !== 'fold') { turns.push(format(a)); continue; }
      const seats = [position(a.pos)];
      while (actions[i+1]?.action === 'fold') seats.push(position(actions[++i].pos));
      turns.push(seats.join('、') + ' 弃牌');
    }
    return turns;
  }
  return {players,folded:folded.join('、'),streetTurns};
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
      const next = {...w.allocation}, selected = new Set(keys);
      for (const row of w.rows) {
        if (!selected.has(row.key)) continue;
        const parts = typeof mix === 'function' ? mix(row) : mix;
        if (parts.length) next[row.key] = parts.map(m => ({...m})); else delete next[row.key];
      }
      const updated = summarize(w.scene,w.rows,next);
      changed(); w.allocation = next; w.comment = ''; stats = updated;
      return keys.length;
    },
    remainderAction() {
      return remainderAction(w.scene);
    },
    strategy(row) {
      const first = w.allocation[row.key]?.[0];
      if (!first) return null;
      const total = row.weight;
      const count = first.action === w.remainderAction() ? 0 : first.count;
      return {action:first.action,to:first.to,count,total};
    },
    selection(expr) {
      const selected = w.targets(expr), keys = new Set(selected);
      const rows = w.rows.filter(r => keys.has(r.key)), sizes = rows.map(r => r.weight);
      const limit = rows.length ? Math.min(...sizes) : 0;
      // 选区内组合数不同，空值代表每手全部，不把大格的组数套给小格。
      const defaultCount = sizes.every(n => n === limit) ? String(limit) : '';
      const plans = rows.map(w.strategy), first = plans[0];
      const allFull = plans.every(p => p && p.count === p.total);
      const mixed = plans.some(p => p?.action !== first?.action || p?.to !== first?.to || (!allFull && p?.count !== first?.count));
      const saved = mixed ? null : first;
      const spec = w.scene.actions.find(a => a.id === saved?.action) || null;
      return {selected,mixed,limit,defaultCount,total:sizes.reduce((sum,n) => sum+n,0),spec,
        count:saved && !allFull ? String(saved.count) : defaultCount,to:String(saved?.to ?? '')};
    },
    presetSize(spec,fraction) {
      const s = w.scene, hero = s.players.find(p => p.pos === s.config.hero);
      const response = spec.id === 'check-raise' ? s.responseBet : 0, call = response || s.toCall;
      const size = hero.paid + call + (s.pot + response + call) * fraction;
      return Math.max(spec.min,Math.min(spec.max,Math.round(size*10)/10));
    },
    applyStrategy(expr,action,count,to) {
      const rest = w.remainderAction(), spec = w.scene.actions.find(a => a.id === action);
      if (!spec) throw Error('请选择一个可用策略。');
      if (spec.min != null && count !== 0 && (!Number.isFinite(to) || to < spec.min || to > spec.max || !Number.isInteger(to*10))) {
        throw Error(`尺度须在 ${spec.min}–${spec.max} BB 之间，精确至 0.1 BB。`);
      }
      return w.apply(expr,row => {
        const total = row.weight, n = count ?? total;
        if (!Number.isInteger(n) || n < 0 || n > total) throw Error(`${row.key} 的组合数须为 0–${total} 的整数。`);
        if (!n || action === rest) return [{action:rest,count:total}];
        const part = {action,count:n};
        if (to != null) part.to = to;
        return n === total ? [part] : [part,{action:rest,count:total - n}];
      });
    },
    stats() { return stats; },
    request(kind) {
      if (kind !== 'question' && kind !== 'review') throw Error('未知操作');
      if (kind === 'review' && !stats?.complete) throw Error('每手有效牌都须应用策略后才能点评');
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
module.exports = {createWorkbench,reachLabel,tableView};
