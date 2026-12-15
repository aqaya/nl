const tools = require('../../lab');

function example(index) {
  const {assumption, fields} = tools[index];
  return {index, assumption, fields:fields.map(([key, label, value]) => ({key, label, value})), lines:[], error:''};
}

Page({
  data:{titles:tools.map(tool => tool.title), ...example(0)},
  choose(e) {
    const index = Number(e.detail.value);
    if (tools[index] && index !== this.data.index) this.setData(example(index));
  },
  reset() { this.setData(example(this.data.index)); },
  edit(e) {
    const {index} = e.currentTarget.dataset;
    this.setData({[`fields[${index}].value`]:e.detail.value, lines:[], error:''});
  },
  calculate() {
    const values = {};
    for (const {key, value} of this.data.fields) values[key] = value;
    try {
      this.setData({lines:tools[this.data.index].run(values), error:''});
    } catch (e) {
      this.setData({lines:[], error:e.message});
    }
  }
});
