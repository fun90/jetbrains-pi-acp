// pi 扩展对话框转 ACP 表单时的文本整理。

// 选项依次以 "1. "、"2. "… 开头时去掉序号：ACP 表单的选项列表由客户端渲染，客户端会自行编号。
// 返回展示用选项；不满足条件或去掉后重复时返回原选项。
export function displayOptions(options) {
  const shown = options.map((option, index) => option.startsWith(`${index + 1}. `)
    ? option.slice(`${index + 1}. `.length).trimStart() : null);
  if (shown.some(option => !option) || new Set(shown).size !== shown.length) return options;
  return shown;
}

// rpiv-ask-user-question 在 RPC 模式下追加的自定义回答选项（各语言版本），选中后才另弹输入框。
const CUSTOM_ANSWER_LABELS = new Set(['Type something.', 'Schreibe etwas.', 'Escribe algo.', 'Écrivez quelque chose.',
  'Digite algo.', 'Escreva algo.', 'Введите что-нибудь.', 'Введіть щось.', '输入内容']);

// 末项为带序号的自定义回答选项时返回 true；该扩展把非选项文本当作用户自己的回答。
export function hasCustomAnswer(options) {
  const prefix = `${options.length}. `;
  const last = options.at(-1) ?? '';
  return options.length > 1 && last.startsWith(prefix) && CUSTOM_ANSWER_LABELS.has(last.slice(prefix.length).trim());
}

// 纯文本放进代码块，避免按 Markdown 渲染时丢失换行和缩进；围栏比内容中最长的反引号串更长。
export function fenced(text) {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  return `${fence}text\n${text}\n${fence}`;
}

// 把 "--- 1. 标签 preview ---" 后的纯文本预览放进代码块。
export function fencePreviews(title) {
  const [head, ...parts] = title.split(/\n\n--- (\d+\. .*?) preview ---\n/);
  let text = head;
  for (let index = 0; index < parts.length; index += 2) text += `\n\n**${parts[index]}**\n\n${fenced(parts[index + 1])}`;
  return text;
}
