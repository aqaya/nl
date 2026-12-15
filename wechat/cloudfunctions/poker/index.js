const cloud = require('wx-server-sdk');
const {dispatch,RouteError} = require('./router');
const {AccountError} = require('./account');
const {history,HistoryError} = require('./history');
const {ai,configuredModel,PublicError} = require('./ai');
const {ExerciseError} = require('./exercise');
cloud.init({env:cloud.DYNAMIC_CURRENT_ENV});
exports.main = async event => {
  const {OPENID,SOURCE} = cloud.getWXContext();
  if (!OPENID && SOURCE === 'wx_trigger' && event?.Type === 'Timer' && event.TriggerName === 'pokerCoach') {
    // Coach gets first claim on every tick. Never append a second 50s call
    // after even a fast coach response. Reserve time for storage/finalization.
    const db = cloud.database(), startBy = Date.now() + 4000;
    let coached = false;
    try {
      await require('./coach-worker').drainCoach(db, (...args) => { coached = true; return ai(...args); });
    } catch { throw Error('POKER_COACH_STORAGE'); }
    if (!coached && Date.now() <= startBy && configuredModel()) {
      try { await require('./course-refill').drainCloudRefill(db, {startBy}); }
      catch { throw Error('POKER_COURSE_REFILL_STORAGE'); }
    }
    return {ok:true};
  }
  try {
    const data = await dispatch({db:cloud.database(),openid:OPENID,history,ai},event);
    return {ok:true,data};
  } catch (err) {
    if (err instanceof ExerciseError) return {ok:false,status:err.status,error:err.message,code:err.code,retry:err.retry};
    if (err instanceof AccountError || err instanceof RouteError || err instanceof HistoryError || err instanceof PublicError) {
      return {ok:false,status:err.status || 400,error:err.message};
    }
    return {ok:false,status:503,error:'云服务暂不可用，请检查网络、云环境和数据集合。'};
  }
};
