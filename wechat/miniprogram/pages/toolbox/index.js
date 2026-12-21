const tools = require('../../lib/tool-catalog');
const groups = [...new Set(tools.map(t=>t.group))].map(title=>({title,tools:tools.filter(t=>t.group===title)}));

Page({
  data:{groups},
  openLab() { wx.navigateTo({url:'/tools/pages/lab/index'}); },
  openTool(e) {
    const {id} = e.currentTarget.dataset;
    wx.navigateTo({url:id === 'showdown' || id === 'builder' ? `/tools/pages/${id}/index` : '/tools/pages/index/index?tool='+id});
  }
});
