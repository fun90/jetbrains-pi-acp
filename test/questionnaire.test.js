import test from 'node:test';
import assert from 'node:assert/strict';
import { isCustomAnswerDialog, isQuestionDialog, parseQuestions, questionnaireAnswers, questionnaireMessage } from '../src/questionnaire.js';

const question = { question: '选哪个？', header: '选择', options: [{ label: '甲', description: '一' }, { label: '乙', description: '二' }] };

test('问卷参数按扩展的方式解码 JSON 字符串并规范换行，格式不符或选项重复时不合并', () => {
  const parsed = [{ prefix: '[选择] 选哪个？', multi: false,
    options: [{ label: '甲', description: '一', preview: '' }, { label: '乙', description: '二', preview: '' }] }];
  assert.deepEqual(parseQuestions({ questions: [question] }), parsed);
  assert.deepEqual(parseQuestions({ questions: JSON.stringify([JSON.stringify(question)]) }), parsed);
  assert.deepEqual(parseQuestions({ questions: [{ ...question, options: JSON.stringify(question.options) }] }), parsed);
  assert.equal(parseQuestions({ questions: [{ ...question, question: '第一行\r\n第二\r行', header: '' }] })[0].prefix,
    '第一行\n第二行');
  for (const args of [undefined, {}, { questions: [] }, { questions: '[' }, { questions: [{ question: '缺选项' }] },
    { questions: [{ ...question, options: [{ label: '甲' }] }] },
    { questions: [{ ...question, options: [question.options[0], question.options[0]] }] }]) {
    assert.equal(parseQuestions(args), null);
  }
});

test('只认与题目对应的扩展对话框', () => {
  const [single] = parseQuestions({ questions: [question] });
  const [multi] = parseQuestions({ questions: [{ ...question, multiSelect: true }] });
  const options = ['1. 甲 — 一', '2. 乙 — 二', '3. Type something.'];
  assert.ok(isQuestionDialog(single, { method: 'select', title: '[选择] 选哪个？', options }));
  assert.ok(!isQuestionDialog(single, { method: 'select', title: '[选择] 选别的？', options }));
  assert.ok(!isQuestionDialog(single, { method: 'select', title: '[选择] 选哪个？', options: options.slice(0, 2) }));
  const input = { method: 'input', title: '[选择] 选哪个？\n\n1. 甲 — 一\n2. 乙 — 二\n\n说明' };
  assert.ok(isQuestionDialog(multi, input));
  assert.ok(!isQuestionDialog(single, input));
  assert.ok(isCustomAnswerDialog(single, input));
  assert.ok(!isCustomAnswerDialog(multi, input));
});

test('表单结果换算为逐题回答', () => {
  const questions = parseQuestions({ questions: [question, { ...question, question: '多选？', multiSelect: true }] });
  assert.deepEqual(questionnaireAnswers(questions, { q0: '乙 — 二', q1: ['乙 — 二', '甲 — 一', '乙 — 二', '未知'] }),
    [{ option: 1 }, { reply: '1,2; 未知' }]);
  assert.deepEqual(questionnaireAnswers(questions, { q0: '乙 — 二', q0__other: ' 自定义 ', q1__other: '只填文本' }),
    [{ text: '自定义' }, { reply: '; 只填文本' }]);
  assert.deepEqual(questionnaireAnswers(questions, { q0: '', q0__other: '  ' }), [{}, { reply: '' }]);
  // Air 把 Other 行的输入写进选择字段本身。
  assert.deepEqual(questionnaireAnswers(questions, { q0: ' 选1. 自定义 ', q0__other: '', q1: ['甲 — 一', '其他'] }),
    [{ text: '选1. 自定义' }, { reply: '1; 其他' }]);
});

test('只有一题时题目和预览放进表单说明，多题时使用通用说明', () => {
  const single = parseQuestions({ questions: [{ ...question, options: [{ ...question.options[0], preview: '代码' }, question.options[1]] }] });
  assert.equal(questionnaireMessage(single, '通用'), '[选择] 选哪个？\n\n**甲**\n\n```text\n代码\n```');
  assert.equal(questionnaireMessage(parseQuestions({ questions: [question] }), '通用'), '[选择] 选哪个？');
  assert.equal(questionnaireMessage(parseQuestions({ questions: [question, { ...question, question: '另一题？' }] }), '通用'), '通用');
});
