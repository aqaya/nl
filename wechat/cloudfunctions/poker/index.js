const cloud = require('wx-server-sdk');
const {dispatch,RouteError} = require('./router');
const {AccountError} = require('./account');
const {history,HistoryError} = require('./history');
const {ai,modelOptions,PublicError} = require('./ai');
cloud.init({env:cloud.DYNAMIC_CURRENT_ENV});
exports.main = async event => {
  try {
    const {OPENID} = cloud.getWXContext();
    const data = await dispatch({db:cloud.database(),openid:OPENID,history,ai,modelOptions},event);
    return {ok:true,data};
  } catch (err) {
    if (err instanceof AccountError || err instanceof RouteError || err instanceof HistoryError || err instanceof PublicError) {
      return {ok:false,status:err.status || 400,error:err.message};
    }
    return {ok:false,status:503,error:'云服务暂不可用，请检查网络、云环境和数据集合。'};
  }
};
