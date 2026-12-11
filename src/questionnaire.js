// rpiv-ask-user-question 的多题问卷合并为一个分页表单，最后一起提交。
// 该扩展在 RPC 模式下逐题弹框（格式依据 2.16.0 的 rpc-fallback.ts）：
// - 单选题调 select，标题以 "[header] 问题" 开头，选项为 "N. 标签 — 说明"，末项为自定义回答选项；
//   选中自定义回答选项后再调 input，原样收取输入文本。
// - 多选题调 input，标题为 "[header] 问题\n\n选项列表\n\n说明"，回复 "1,3; 自定义文本"。
// 适配器在工具开始时取得全部题目，首个对话框到达时一次收集所有答案，再按顺序代答后续对话框。
import { fenced, hasCustomAnswer } from './dialog.js';

export const QUESTIONNAIRE_TOOL = 'ask_user_question';

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// 与扩展的 prepareArguments 一致：模型偶尔把嵌套结构编码成 JSON 字符串。
function decode(value, check) {
  if (typeof value !== 'string') return value;
  try {
    const parsed = JSON.parse(value);
    return check(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

// 与扩展一致：\r\n 转为 \n，单独的 \r 删除。
const clean = text => text.replace(/\r\n/g, '\n').replace(/\r/g, '');

const line = (option, index) => `${index + 1}. ${option.label} — ${option.description}`;
const choice = option => `${option.label} — ${option.description}`;
const optionList = question => question.options.map(line).join('\n');

// 解析工具参数；格式不符或选项展示文本重复（无法按文本回查）时返回 null，不合并。
export function parseQuestions(args) {
  const questions = decode(isObject(args) ? args.questions : undefined, Array.isArray);
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const parsed = [];
  for (const item of questions) {
    const question = decode(item, isObject);
    const options = isObject(question) ? decode(question.options, Array.isArray) : undefined;
    if (typeof question?.question !== 'string' || !Array.isArray(options) || options.length === 0) return null;
    const decoded = options.map(option => decode(option, isObject));
    if (!decoded.every(option => isObject(option) && typeof option.label === 'string' &&
        typeof option.description === 'string' && ['string', 'undefined'].includes(typeof option.preview))) return null;
    const header = typeof question.header === 'string' ? clean(question.header) : '';
    const parsedOptions = decoded.map(option => ({ label: clean(option.label), description: clean(option.description),
      preview: option.preview ? clean(option.preview) : '' }));
    if (new Set(parsedOptions.map(choice)).size !== parsedOptions.length) return null;
    parsed.push({ prefix: `${header ? `[${header}] ` : ''}${clean(question.question)}`, multi: question.multiSelect === true,
      options: parsedOptions });
  }
  return parsed;
}

// 对话框是否为该题的首个对话框：单选题的 select 或多选题的 input。
export function isQuestionDialog(question, event) {
  if (question.multi) return event.method === 'input' && typeof event.title === 'string' &&
    event.title.startsWith(`${question.prefix}\n\n${optionList(question)}\n\n`);
  return event.method === 'select' && typeof event.title === 'string' && event.title.startsWith(question.prefix) &&
    Array.isArray(event.options) && event.options.length === question.options.length + 1 &&
    question.options.every((option, index) => event.options[index] === line(option, index)) && hasCustomAnswer(event.options);
}

// 对话框是否为单选题选中自定义回答选项后的追加输入框。
export function isCustomAnswerDialog(question, event) {
  return !question.multi && event.method === 'input' && typeof event.title === 'string' &&
    event.title.startsWith(`${question.prefix}\n\n${optionList(question)}\n\n`);
}

// 每题一个选择字段，紧跟 <字段>__other 输入框：JetBrains Air 把它折叠成选项列表末尾的 Other 行。
// 字段都不必填，用户可只填 Other；预览放进各题说明的代码块。
const previewsOf = question => question.options.filter(option => option.preview)
  .map(option => `**${option.label}**\n\n${fenced(option.preview)}`).join('\n\n');

// 表单说明：只有一题时 Air 只显示说明、不显示字段标题，因此把题目和预览放进说明；多题时各页显示字段标题。
export function questionnaireMessage(questions, fallback) {
  if (questions.length !== 1) return fallback;
  return [questions[0].prefix, previewsOf(questions[0])].filter(Boolean).join('\n\n');
}

export function questionnaireSchema(questions, customTitle) {
  const properties = {};
  questions.forEach((question, index) => {
    const previews = previewsOf(question);
    const choices = question.options.map(choice);
    properties[`q${index}`] = { title: question.prefix, ...(previews ? { description: previews } : {}),
      ...(question.multi ? { type: 'array', items: { type: 'string', enum: choices } } : { type: 'string', enum: choices }) };
    properties[`q${index}__other`] = { type: 'string', title: customTitle };
  });
  return { type: 'object', properties };
}

// 表单结果换算为每题的回答：单选 { option } 选项序号、{ text } 自定义文本或 {} 未作答；多选 { reply } 回复文本。
// JetBrains Air 把 Other 行的输入写进选择字段本身（__other 字段为空），因此选择字段中不属于选项的文本也算自定义回答。
export function questionnaireAnswers(questions, content) {
  return questions.map((question, index) => {
    const value = content?.[`q${index}`];
    const other = content?.[`q${index}__other`];
    const choices = question.options.map(choice);
    const values = (Array.isArray(value) ? value : [value]).filter(item => typeof item === 'string');
    const text = [typeof other === 'string' ? other : '', ...values.filter(item => !choices.includes(item))]
      .map(item => item.trim()).filter(Boolean).join('; ');
    if (question.multi) {
      const picked = [...new Set(values.map(item => choices.indexOf(item)))].filter(option => option >= 0).sort((a, b) => a - b);
      return { reply: `${picked.map(option => option + 1).join(',')}${text ? `; ${text}` : ''}` };
    }
    if (text) return { text };
    const option = choices.indexOf(value);
    return option >= 0 ? { option } : {};
  });
}
