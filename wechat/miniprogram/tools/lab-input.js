function num(raw, label, min = 0, max = 1e9, integer = false) {
  const text = String(raw ?? '').trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw Error(`${label}须填写非负数字。`);
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw Error(`${label}须为 ${min} 至 ${max} 的${integer ? '整数' : '数字'}。`);
  }
  return value;
}
function list(raw, label, min = 0, max = 1e9, integer = false) {
  const text = String(raw ?? '').trim();
  const values = text.split(/\s*[,，、]\s*|\s+/);
  if (!text || values.length > 9 || values.some(s => !s)) throw Error(`${label}须填写 1 至 9 项，用逗号或空格隔开。`);
  return values.map(s => num(s,label,min,max,integer));
}
module.exports = {num,list};
