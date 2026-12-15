const glyphs = {s:'♠',c:'♣',h:'♥',d:'♦'};
const toneOf = text => /[♥♦]/.test(text) ? 'red' : /[♠♣]/.test(text) ? 'black' : '';
function cardFace(code) {
  const text = code.slice(0,-1) + glyphs[code.slice(-1)];
  return {text,tone:toneOf(text)};
}
function suitParts(value) {
  return String(value ?? '').split(/((?:10|[2-9TJQKA])?[♠♣♥♦][︎️]?)/).filter(Boolean)
    .map(text => ({text,tone:toneOf(text)}));
}
module.exports = {cardFace,suitParts};
