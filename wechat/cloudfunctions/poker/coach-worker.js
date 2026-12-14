'use strict';
const {readDoc} = require('./account');
const {ai, modelTimeoutMs} = require('./ai');
const {saveFeedback} = require('./history');

const minute = 60000;
const closed = state => ({coachQueue:state, coach:null, coachDue:0});
async function consume(db, key, infer) {
  const claim = await db.runTransaction(async tx => {
    const ref = tx.collection('poker_live').doc(key), row = await readDoc(ref), now = Date.now();
    if (row?.coachQueue !== 'pending' || row.coachDue > now) return;
    const attempt = row.coachAttempts + 1;
    if (attempt > 8 || now >= row.coachUntil) {
      await ref.update({data:closed('expired')});
      return;
    }
    await ref.update({data:{coachAttempts:attempt, coachDue:now + modelTimeoutMs + minute}});
    return {owner:row.owner, job:row.coach, attempt};
  });
  if (!claim) return;
  const {owner,job,attempt} = claim;
  let update;
  try {
    await infer(db,owner,job);
    update = closed('done');
  } catch (e) {
    if (e.feedbackSaved === true) update = closed('unavailable');
    else if (['AI_INPUT','AI_QUOTA','AI_OFFLINE','AI_MODEL','AI_CONFLICT'].includes(e.code)) {
      await saveFeedback(db,owner,{kind:'coach',handId:job.handId,seq:job.seq,requestId:job.requestId,status:'unavailable'});
      update = closed('unavailable');
    } else update = {coachDue:Date.now() + minute * 2 ** (attempt - 1)};
  }
  await db.runTransaction(async tx => {
    const ref = tx.collection('poker_live').doc(key), row = await readDoc(ref);
    if (row?.coachQueue === 'pending' && row.coachAttempts === attempt) await ref.update({data:update});
  });
}
async function drainCoach(db, infer = ai) {
  const {data} = await db.collection('poker_live').where({coachQueue:'pending', coachDue:db.command.lte(Date.now())})
    .orderBy('coachDue','asc').limit(4).field({_id:true}).get();
  const results = await Promise.allSettled(data.map(row => consume(db,row._id,infer)));
  if (results.some(r => r.status === 'rejected')) throw Error('COACH_STORAGE');
}
module.exports = {drainCoach};
