import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import course from './wechat/cloudfunctions/poker/lib/exercise-course.js';

const seeds = JSON.parse(readFileSync(new URL('./wechat/cloudfunctions/poker/lib/course-seeds.json', import.meta.url)));
function questionAfter(stage, path = []) {
  const { question } = seeds.find(row => row.stage === stage);
  const s = course.deal({stage, anchor:question.heroCards[0]}, JSON.stringify(question));
  for (const amount of path) course.act(s, {action:'answer', amount});
  return course.view(s).question;
}

test('river call prices distinguish the pot after the bet from a pot including a call', () => {
  for (const q of [questionAfter(4), questionAfter(8, [2, 1, 0])]) {
    const cost = q.choices[1].match(/^跟注 ([\d.]+) BB$/)[1];
    assert.ok(q.context.includes(`底池已含大盲刚下的 ${cost} BB，不含你的跟注`));
  }
});

test('full-hand questions ask only about the current street and the line actually taken', () => {
  const pre = questionAfter(8), flop = questionAfter(8, [1]);
  assert.doesNotMatch(pre.prompt + pre.context, /翻牌|转牌|河牌|领打/);
  assert.doesNotMatch(flop.prompt + flop.context, /转牌|河牌|领打/);
  assert.match(pre.prompt, /开池.*多少 BB/);
  assert.match(flop.prompt, /翻牌.*过牌.*下注/);
  for (const flopChoice of [0, 2]) {
    const turn = questionAfter(8, [1, flopChoice]);
    assert.match(turn.prompt, flopChoice ? /翻牌跟了你的下注/ : /翻牌双方都过牌/);
    assert.doesNotMatch(turn.prompt + turn.context, /河牌|领打/);
    for (const turnChoice of [0, 2]) {
      const river = questionAfter(8, [1, flopChoice, turnChoice]);
      assert.match(river.prompt, turnChoice ? /过牌摊牌.*再下一注/ : /弃牌、跟注，还是加注/);
      assert.doesNotMatch(river.prompt + river.context, turnChoice ? /领打|跟平/ : /过牌摊牌/);
    }
  }
});
