// Shared with the embedded desktop course module (kept identical by course-ui tests).
const courses = [
  ['转牌对双方范围的影响',5], ['价值下注与过度保护',5], ['河牌诈唬与阻断牌',5], ['组合数与抓诈唬',5],
  ['多人底池决策',4], ['深筹码3bet底池',4], ['针对娱乐玩家的剥削',4], ['完整牌局动态决策',5]
].map(([name, stars], i) => ({stage:i+1, name, stars, rating:'★'.repeat(stars)}));

function readLesson(v, stage, body, verb) {
  if (!v || v.id !== body.id || v.stage !== stage || !Number.isSafeInteger(v.version) ||
      (body.version != null && verb !== 'get' && v.version <= body.version)) throw Error('收到的题目不匹配，请同步进度。');
  if (!['hero','done'].includes(v.phase)) throw Object.assign(Error('此题不支持预生成解析，请切换到新版题库后重新抽题。'),{retry:'restart'});
  const {id, version, phase, step, total} = v, q = v.question;
  const text = x => typeof x === 'string' ? x : '';
  const cards = xs => (Array.isArray(xs) ? xs : []).filter(c => /^([2-9TJQKA]|10)[cdhs]$/.test(c)).map(c => ({text:c.slice(0,-1).replace('T','10')+({c:'♣',d:'♦',h:'♥',s:'♠'}[c.slice(-1)]),red:/[dh]$/.test(c)}));
  if (phase === 'hero' && (!q || !text(q.prompt) || !Array.isArray(q.choices) || q.choices.length < 2 || !q.choices.every(s => text(s)))) throw Error('题面不完整，请同步进度。');
  // Whitelist the public fields. Never bind model feedback or a solution on an unanswered step.
  const solution = phase === 'done' && v.solution || {};
  const reviews = phase === 'done' && Array.isArray(v.reviewSteps) ? v.reviewSteps : [];
  const parts = reviews.flatMap(r => [
    {label:`${r.street} · 决策复盘`,text:`你的选择：${r.selection}\n建议选择：${r.recommended}\n${r.explanation}`},
    {label:`${r.street} · 选项对比`,text:r.options.map(o => `${o.label}：${o.note}`).join('\n')},
    {label:`${r.street} · 带走一点`,text:r.takeaway}
  ]);
  if (phase === 'done' && Array.isArray(v.examples)) v.examples.forEach((example,i) => parts.push({label:`相似例子 ${i+1}`,text:example}));
  return {id,version,phase,step,total, prompt:text(q?.prompt),context:text(q?.context),heroCards:cards(q?.heroCards),board:cards(q?.board),
    choices:phase === 'hero' ? q.choices.map((label,index) => ({index,label,letter:String.fromCharCode(65+index)})) : [],
    selection:phase === 'done' ? text(v.selection) : '',
    feedback:phase === 'done' && !reviews.length ? text(v.feedback) : '',
    solution:parts.length ? parts : [['建议选择','recommended'],['解题思路','explanation'],['选项对比','comparison'],['带走一点','takeaway']]
      .map(([label,key]) => ({label,text:text(solution[key])})).filter(x => x.text)};
}

function lesson(stage, uuid, call, render) {
  let hand = null, pending = null, busy = '', error = '', epoch = 0;
  const draw = () => render({hand,busy,error, retry:!busy && pending ? (pending.verb === 'get' ? '同步进度' : '重试这一步') : ''});
  async function send(verb, body) {
    if (busy) return;
    const ticket = ++epoch;
    pending = {verb,body}; error = ''; busy = {start:'正在从题库抽题…',act:'正在提交答案…',get:'正在同步进度…'}[verb]; draw();
    try {
      const result = await call(verb, body);
      if (ticket !== epoch) return;
      if (hand?.id === body.id && result?.version < hand.version) throw Error('题目进度已变化，请同步进度。');
      hand = readLesson(result,stage,body,verb); pending = null;
    } catch (e) {
      if (ticket !== epoch) return;
      error = e.status === 429 ? '练习额度暂不可用，请稍后再试。' : e.message || '请求未确认，请重试这一步。';
      if (e.retry === 'get' || e.retry === 'original' || e.status === 409 || /请同步进度/.test(error)) pending = {verb:'get',body:{id:body.id}};
      else if (e.retry === 'new' && verb !== 'get') pending = {verb,body:{...body,requestId:uuid()}};
      else if (['change','restart'].includes(e.retry) || [401,403,404,410,422].includes(e.status)) {
        pending = null;
        if (hand?.id === body.id && e.retry !== 'change') hand = null;
      }
    } finally { if (ticket === epoch) { busy = ''; draw(); } }
  }
  return {
    start() { if (!busy && !pending) return send('start',{id:uuid(),requestId:uuid(),config:{stage}}); },
    answer(index) { if (!busy && !pending && hand?.phase === 'hero' && Number.isInteger(index) && hand.choices[index]) return send('act',{id:hand.id,version:hand.version,requestId:uuid(),action:'answer',amount:index}); },
    retry() { if (!busy && pending) return send(pending.verb,pending.body); },
    pause() { ++epoch; if (busy) { busy = ''; error = '上一步尚未确认，可重试原请求。'; draw(); } }
  };
}
module.exports = {courses,lesson};
