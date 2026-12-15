const {courses} = require('../../lib/course-ui');
Page({
  data: {courses,opening:false, error:''},
  enterCourse(e) {
    const stage = Number(e.currentTarget.dataset.stage);
    if (courses.some(c => c.stage === stage)) this.open(`/exercise/pages/course/index?stage=${stage}`);
  },
  enterRfi() { this.open('/exercise/pages/rfi/index'); },
  enter() { this.open('/exercise/pages/table/index'); },
  open(url) {
    if (this.data.opening) return;
    this.setData({opening:true,error:''});
    wx.navigateTo({url,
      fail:() => this.setData({error:'练习页面未能打开，请重试。'}),
      complete:() => this.setData({opening:false})});
  }
});
