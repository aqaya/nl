const tools = require('../../lib/tool-catalog');

Page({
  data:{tools},
  openLab() { wx.navigateTo({url:'/tools/pages/lab/index'}); },
  openTool(e) {
    const {id} = e.currentTarget.dataset;
    wx.navigateTo({url:id === 'showdown' || id === 'builder' ? `/tools/pages/${id}/index` : '/tools/pages/index/index?tool='+id});
  }
});
