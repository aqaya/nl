// Keep the entry loadable even if the deployed SDK or an application module is missing.
console.info('POKER_BOOT','ENTRY',process.version);
let sdk, services;
exports.main = async event => {
  let stage = 'SDK_LOAD', context;
  try {
    if (!sdk) {
      console.info('POKER_BOOT','SDK_LOAD');
      const cloud = require('wx-server-sdk');
      stage = 'SDK_INIT';
      cloud.init({env:cloud.DYNAMIC_CURRENT_ENV});
      sdk = cloud;
    }
    stage = 'WX_CONTEXT';
    context = sdk.getWXContext();
    if (!context) throw Error('WX_CONTEXT');
    if (!services) {
      stage = 'MODULES';
      console.info('POKER_BOOT','MODULES');
      services = {
        router:require('./router'), account:require('./account'), history:require('./history'),
        model:require('./ai'), exercise:require('./exercise')
      };
      console.info('POKER_BOOT','READY');
    }
  } catch (err) {
    // Do not expose SDK errors, environment variables, paths or request data.
    const reason = err?.code === 'MODULE_NOT_FOUND' ? 'MODULE_NOT_FOUND' : err instanceof SyntaxError ? 'SYNTAX' : 'FAILED';
    console.error('POKER_BOOT',stage,reason);
    const code = 'BOOT_' + stage;
    if (event?.Type === 'Timer') throw Error(code);
    const hint = {
      SDK_LOAD: reason === 'MODULE_NOT_FOUND'
        ? '微信云开发 SDK 或其依赖缺失，请检查部署包中的 node_modules。'
        : '微信云开发 SDK 加载失败，请核对依赖版本和 Node.js 运行环境。',
      SDK_INIT:'微信云开发 SDK 初始化失败，请核对云环境。',
      WX_CONTEXT:'无法读取微信云函数上下文，请检查运行环境。',
      MODULES:'业务模块加载失败，请检查部署包及 Node.js 版本。'
    }[stage];
    return {ok:false,status:503,error:`poker ${hint}（${code}）`,code};
  }
  const cloud = sdk, {OPENID,SOURCE} = context;
  const {dispatch,RouteError} = services.router;
  const {AccountError} = services.account;
  const {history,HistoryError} = services.history;
  const {ai,configuredModel,PublicError} = services.model;
  const {ExerciseError} = services.exercise;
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
