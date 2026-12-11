import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PiProcess } from './pi.js';
import { commandText, convertPrompt, fallbackTitle, typedText } from './convert.js';
import { authRequired, invalid } from './errors.js';
import { READ_ONLY_TOOLS, toolCall, toolResult } from './tools.js';
import { displayOptions, fencePreviews, hasCustomAnswer } from './dialog.js';
import { t } from './i18n.js';
import { isCustomAnswerDialog, isQuestionDialog, parseQuestions, QUESTIONNAIRE_TOOL, questionnaireAnswers,
  questionnaireMessage, questionnaireSchema } from './questionnaire.js';

export const extensionPath = fileURLToPath(new URL('../extensions/acp.ts', import.meta.url));
// 权限模式 id → i18n key；说明文案的 key 为 `${key}Description`。
const MODES = { plan: 'modePlan', 'read-only': 'modeReadOnly', standard: 'modeStandard', full: 'modeFull' };
const RESTRICTED = ['plan', 'read-only'];
const LOCAL_COMMANDS = /^\/(status|compact|reload)(?:\s+([\s\S]*))?$/;
const modelKey = model => `${model.provider}/${model.id}`;
// pi 发起请求前检查凭据失败时的错误开头。
export const AUTH_FAILURE = /^(?:No API key found for |Authentication failed for )/;
// pi-background-tasks 的任务状态 → i18n key。
const BACKGROUND_STATUS = { running: 'backgroundRunning', succeeded: 'backgroundSucceeded', failed: 'backgroundFailed',
  cancelled: 'backgroundCancelled', timed_out: 'backgroundTimedOut', output_limit: 'backgroundOutputLimit' };
// 命名扩展通常在回复后几秒内完成；超过此时间仍未命名才推送兜底标题。
const TITLE_DELAY = 10000;
// 缓存的正文超过此长度仍未出现工具调用，按最终回复开始流式发送。
const NARRATION_LIMIT = 400;
// 不在对话中新增条目的更新，不会隔开客户端拼接的相邻思考片段。
const STATE_UPDATES = new Set(['usage_update', 'session_info_update', 'available_commands_update', 'config_option_update',
  'current_mode_update', 'openidea_background_tasks']);

// 一个 ACP 会话，对应一个 pi RPC 子进程。负责配置、提示回合、pi 事件到 session/update 的转换和历史回放。
export class Session {
  constructor(agent, { id, cwd, mcpServers, path, mode = 'full' }) {
    Object.assign(this, { agent, id, cwd, mcpServers, path, mode });
    this.turn = null;
    this.command = null;
    this.changing = false;
    this.running = false;
    this.failure = null;
    this.tools = new Map();
    // 进行中的 ask_user_question 问卷，按工具调用 ID 登记。
    this.questionnaires = new Map();
    this.allowedTools = new Set();
    this.blocks = new Map();
    this.background = new Map();
    this.backgroundTimer = null;
    this.backgroundPendingFinish = false;
    this.backgroundReported = '[]';
    this.messageId = randomUUID();
    this.narration = null;
    this.held = '';
    this.cards = new Set();
    this.retryId = null;
    this.titled = false;
    this.titleTimer = null;
  }

  get busy() {
    return !!(this.turn || this.command || this.changing);
  }

  update(update) {
    if (!STATE_UPDATES.has(update.sessionUpdate)) this.lastChunk = null;
    this.agent.notify('session/update', { sessionId: this.id, update });
  }

  text(text) {
    this.update({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
  }

  async start() {
    this.directory = await mkdtemp(join(tmpdir(), 'pi-acp-'));
    const configPath = join(this.directory, 'config.json');
    await writeFile(configPath, JSON.stringify({ mcpServers: this.mcpServers }), { mode: 0o600 });
    this.pi = new PiProcess({ command: this.agent.command, cwd: this.cwd, env: { PI_ACP_CONFIG: configPath },
      args: [...this.agent.args, '--mode', 'rpc', ...(this.path ? ['--session', this.path] : ['--session-id', this.id]),
        '--extension', extensionPath],
      onEvent: event => this.event(event), onFailure: error => this.fail(error) });
    const state = await this.pi.request('get_state');
    if (state.sessionId !== this.id || !state.sessionFile) throw new Error(t('persistentSessionFailed'));
    this.title = state.sessionName;
    await this.refreshCommands();
    await this.refreshModels(state);
    if (this.mode === 'plan') await this.pi.request('prompt', { message: '/__acp_mode plan' });
  }

  fail(error) {
    this.settleNarration('text');
    this.failure = error;
    this.clearBackgroundTimer();
    this.backgroundPendingFinish = false;
    // pi 已退出，它启动的后台任务随之结束。
    this.reportBackground([]);
    this.agent.cancelRequests(this);
    for (const toolCallId of [...this.tools.keys(), ...this.cards]) this.failCall(toolCallId);
    this.tools.clear();
    this.cards.clear();
    if (this.turn) { this.turn.error = error; this.turn.done(); }
  }

  async close() {
    this.changing = true;
    this.clearBackgroundTimer();
    clearTimeout(this.titleTimer);
    this.backgroundPendingFinish = false;
    try { await this.cancel(); } catch { /* 进程已退出时直接关闭。 */ }
    this.agent.cancelRequests(this);
    // 适配器整体退出时客户端连接可能已断开，不再通知。
    if (!this.agent.closing) this.reportBackground([]);
    try { await this.pi?.close(); }
    finally { if (this.directory) await rm(this.directory, { recursive: true, force: true }); }
  }

  // ---- 配置 ----

  async refreshModels(state) {
    state ??= await this.pi.request('get_state');
    const models = (await this.pi.request('get_available_models'))?.models ?? [];
    // 没有可用模型时 pi 返回占位模型 unknown/unknown，不能当作当前模型。
    const selected = state.model && modelKey(state.model) !== 'unknown/unknown' ? state.model : undefined;
    if (selected && !models.some(model => modelKey(model) === modelKey(selected))) models.push(selected);
    const current = selected ?? models[0];
    if (!current) throw authRequired(t('noModels'));
    if (!selected) await this.pi.request('set_model', { provider: current.provider, modelId: current.id });
    this.models = models;
    this.modelId = modelKey(current);
    await this.refreshThinking();
  }

  async refreshThinking() {
    const [state, available] = await Promise.all([
      this.pi.request('get_state'), this.pi.request('get_available_thinking_levels')]);
    this.thinkingLevel = state.thinkingLevel;
    this.thinkingLevels = available?.levels ?? [];
  }

  // 扩展命令出现在列表中即说明扩展已加载；否则工具授权无法生效，不能继续。
  async refreshCommands() {
    const commands = (await this.pi.request('get_commands'))?.commands ?? [];
    if (!commands.some(command => command?.name === '__acp_mode')) throw new Error(t('extensionNotReady'));
    const local = [
      { name: 'status', description: t('cmdStatus') },
      { name: 'compact', description: t('cmdCompact'), input: { hint: t('cmdCompactHint') } },
      { name: 'reload', description: t('cmdReload') },
    ];
    this.commands = [...local, ...commands
      .filter(command => command?.name && !command.name.startsWith('__acp') && !local.some(item => item.name === command.name))
      .map(command => ({ name: command.name, description: command.description || command.name }))];
  }

  modes() {
    return Object.entries(MODES).map(([id, key]) => ({ id, name: t(key), description: t(`${key}Description`) }));
  }

  state() {
    return { configOptions: this.configOptions(), modes: { currentModeId: this.mode, availableModes: this.modes() } };
  }

  configOptions() {
    return [
      { id: 'model', name: t('configModel'), category: 'model', type: 'select', currentValue: this.modelId,
        options: this.models.map(model => ({ value: modelKey(model), name: model.name || model.id })) },
      { id: 'thinking', name: t('configThinking'), category: 'thought_level', type: 'select',
        currentValue: this.thinkingLevel, options: this.thinkingLevels.map(level => ({ value: level, name: level })) },
      { id: 'mode', name: t('configMode'), category: 'mode', type: 'select', currentValue: this.mode,
        options: this.modes().map(({ id, ...mode }) => ({ value: id, ...mode })) },
    ];
  }

  // 会话响应发出后再发布命令和用量，客户端此时已知道该会话。
  async publish() {
    this.update({ sessionUpdate: 'available_commands_update', availableCommands: this.commands });
    await this.usage().catch(error => process.stderr.write(`${t('refreshUsageFailed', { error: error.message })}\n`));
  }

  async setConfig(configId, value) {
    if (configId === 'mode') return this.setMode(value);
    if (!['model', 'thinking'].includes(configId)) throw invalid(t('unknownConfigOption'));
    if (this.busy) throw invalid(t('configDuringTurn'));
    this.changing = true;
    try {
      if (configId === 'model') {
        const model = this.models.find(candidate => modelKey(candidate) === value);
        if (!model) throw invalid(t('modelUnavailable'));
        await this.pi.request('set_model', { provider: model.provider, modelId: model.id });
        this.modelId = value;
      } else {
        if (!this.thinkingLevels.includes(value)) throw invalid(t('thinkingUnsupported'));
        await this.pi.request('set_thinking_level', { level: value });
      }
      await this.refreshThinking();
    } finally {
      this.changing = false;
    }
  }

  async setMode(mode) {
    if (!Object.hasOwn(MODES, mode)) throw invalid(t('unknownMode'));
    if (this.mode === mode) return;
    if ((mode === 'plan') !== (this.mode === 'plan')) {
      await this.pi.request('prompt', { message: `/__acp_mode ${mode === 'plan' ? 'plan' : 'default'}` });
    }
    this.mode = mode;
  }

  // ---- 提示回合 ----

  async prompt(blocks) {
    if (this.failure) throw this.failure;
    if (this.busy) throw invalid(t('promptRunning'));
    this.clearBackgroundTimer();
    this.clearFinishedBackground();
    const prompt = convertPrompt(blocks);
    // 带图片的输入按普通提示处理。
    const command = !prompt.images && LOCAL_COMMANDS.exec(commandText(blocks));
    if (command) return this.local(command[1], command[2]);
    const turn = { starts: 0, settled: false, disposition: null, cancelled: false, error: null, stopReason: 'end_turn' };
    turn.finished = new Promise(resolve => { turn.done = resolve; });
    this.turn = turn;
    try {
      // pi 忙于扩展发起的运行时 followUp 会排队，空闲时直接开始。
      // 扩展命令执行完 pi 才响应，期间可能一直等用户填表，因此不设超时；取消后不再等待响应。
      const request = this.pi.request('prompt', { ...prompt, streamingBehavior: 'followUp' }, 0);
      const accepted = await Promise.race([request, turn.finished.then(() => null)]);
      if (accepted === null) this.abortLate(request);
      else {
        turn.disposition = accepted?.disposition ?? 'handled';
        if (turn.cancelled) await this.abort();
        this.check();
        await turn.finished;
      }
    } catch (error) {
      if (!turn.cancelled) throw AUTH_FAILURE.test(error.message) ? authRequired(error.message) : error;
    } finally {
      this.turn = null;
      this.blocks.clear();
      if (turn.starts) this.scheduleTitle(blocks);
    }
    void this.usage().catch(() => {});
    if (turn.cancelled) return { stopReason: 'cancelled' };
    if (turn.error) throw turn.error;
    return { stopReason: turn.stopReason };
  }

  // 回合结束条件：提示已被 pi 受理，并且本回合的运行已经 settle；被扩展命令直接处理的提示没有运行。
  check() {
    const turn = this.turn;
    if (!turn?.disposition) return;
    if ((turn.disposition === 'handled' && !turn.starts) ||
        (turn.settled && (turn.starts || turn.disposition === 'queued'))) turn.done();
  }

  async abort() {
    await this.pi.request('clear_queue');
    await this.pi.request('abort');
  }

  // 回合结束后才到达的响应：pi 若仍开始了这次运行，且当前没有新回合，立即中止。
  abortLate(request) {
    request.then(accepted => {
      if (accepted?.disposition === 'started' && !this.turn) return this.abort();
    }).catch(() => {});
  }

  // 只处理新会话的首条消息；已保存会话的兜底标题由历史列表提供。
  scheduleTitle(blocks) {
    if (this.path || this.titled) return;
    this.titled = true;
    const title = fallbackTitle(typedText(blocks));
    if (!title) return;
    // 兜底标题只发给客户端，不写入 pi 会话名，命名扩展之后仍可命名并覆盖。
    this.titleTimer = setTimeout(() => {
      if (!this.title && !this.failure && !this.pi.closed) this.update({ sessionUpdate: 'session_info_update', title });
    }, TITLE_DELAY);
    this.titleTimer.unref?.();
  }

  async cancel() {
    this.agent.cancelRequests(this);
    if (this.command) {
      this.command.cancelled = true;
      await this.pi.request('abort');
    }
    const turn = this.turn;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    await this.abort();
    if (!this.running || !turn.disposition) turn.done();
  }

  // /status 和 /reload 不接受参数，多余内容忽略；/compact 的参数作为摘要要求。
  async local(name, customInstructions) {
    const command = { cancelled: false };
    this.command = command;
    try {
      if (name === 'status') await this.status();
      else if (name === 'reload') await this.reload();
      else {
        const result = await this.pi.request('compact', customInstructions ? { customInstructions } : {}, 300000);
        this.text(t('compactDone', { before: result?.tokensBefore ?? '?', after: result?.estimatedTokensAfter ?? '?' }));
        await this.usage();
      }
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (command.cancelled) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      this.command = null;
    }
  }

  async status() {
    const stats = await this.pi.request('get_session_stats');
    const context = stats.contextUsage;
    this.text([
      t('statusModel', { model: this.modelId }),
      t('statusThinking', { level: this.thinkingLevel }),
      t('statusMode', { mode: t(MODES[this.mode]) }),
      t('statusMessages', { messages: stats.totalMessages, toolCalls: stats.toolCalls }),
      t('statusTokens', { tokens: stats.tokens?.total ?? 0, cost: Number(stats.cost ?? 0).toFixed(4) }),
      context ? t('statusContext', { tokens: context.tokens ?? '?', window: context.contextWindow })
        : t('statusContextUnavailable'),
    ].join('\n'));
    this.sendUsage(stats);
  }

  // 重新加载 pi 配置后同步模型和命令；扩展重新加载会丢失规划模式，需要重新设置。
  async reload() {
    await this.pi.request('prompt', { message: '/__acp_reload' });
    if (this.mode === 'plan') await this.pi.request('prompt', { message: '/__acp_mode plan' });
    await this.refreshCommands();
    await this.refreshModels();
    this.update({ sessionUpdate: 'config_option_update', configOptions: this.configOptions() });
    this.update({ sessionUpdate: 'available_commands_update', availableCommands: this.commands });
    this.text(t('reloadDone'));
  }

  async usage() {
    if (!this.pi.closed) this.sendUsage(await this.pi.request('get_session_stats'));
  }

  sendUsage(stats) {
    const context = stats?.contextUsage;
    if (!Number.isFinite(context?.tokens) || !(context.contextWindow > 0)) return;
    this.update({ sessionUpdate: 'usage_update', used: context.tokens, size: context.contextWindow,
      ...(Number.isFinite(stats.cost) && stats.cost >= 0 ? { cost: { amount: stats.cost, currency: 'USD' } } : {}) });
  }

  // ---- pi 事件 ----

  event(event) {
    const turn = this.turn;
    switch (event.type) {
      case 'agent_start':
        this.running = true;
        if (turn) { turn.starts++; turn.settled = false; }
        break;
      case 'agent_settled':
        this.running = false;
        this.failUnexecutedTools();
        this.questionnaires.clear();
        if (this.backgroundPendingFinish) this.publishBackground();
        if (turn) {
          turn.settled = true;
          if (event.aborted) turn.cancelled = true;
          this.check();
        }
        break;
      case 'message_start':
        if (event.message?.role !== 'assistant') break;
        this.messageId = randomUUID();
        this.blocks.clear();
        this.narration = null;
        this.held = '';
        if (turn) { turn.error = null; turn.stopReason = 'end_turn'; }
        break;
      case 'message_update': {
        const delta = event.assistantMessageEvent;
        // 模型生成参数期间就展示工具调用，写大文件时界面不至于没有动静。
        if (delta?.type === 'toolcall_start') {
          this.settleNarration('thought');
          this.announceTool(delta.id, delta.toolName);
        }
        if (delta?.type === 'toolcall_end') {
          this.announceTool(delta.toolCall?.id, delta.toolCall?.name, delta.toolCall?.arguments);
        }
        if (delta?.type !== 'text_delta' && delta?.type !== 'thinking_delta') break;
        this.blocks.set(delta.contentIndex, (this.blocks.get(delta.contentIndex) ?? '') + delta.delta);
        if (delta.type === 'text_delta') this.say(delta.delta);
        else this.chunk('thinking', delta.delta);
        break;
      }
      case 'message_end': {
        const message = event.message;
        if (message?.role === 'custom' && message.customType === 'background-task-finished') this.trackBackground(message.details);
        if (message?.role !== 'assistant') break;
        this.settleNarration((message.content ?? []).some(block => block.type === 'toolCall') ? 'thought' : 'text');
        // 补发未流式输出的部分，例如不支持流式的提供商。
        for (const [index, block] of (message.content ?? []).entries()) {
          const text = block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : null;
          const streamed = this.blocks.get(index) ?? '';
          if (!text?.startsWith(streamed) || text.length <= streamed.length) continue;
          if (block.type === 'text') this.say(text.slice(streamed.length));
          else this.chunk('thinking', text.slice(streamed.length));
        }
        if (['error', 'aborted'].includes(message.stopReason)) this.failUnexecutedTools();
        if (!turn) break;
        if (message.stopReason === 'error') turn.error = new Error(message.errorMessage || t('modelFailed'));
        else if (message.stopReason === 'length') turn.stopReason = 'max_tokens';
        else if (message.stopReason === 'aborted') turn.cancelled = true;
        break;
      }
      case 'entry_appended': {
        // 回合进行中，完成通知由扩展在 turn_end/agent_before_settle 边界直接写入会话，pi 只发 entry_appended。
        const entry = event.entry;
        if (entry?.type === 'custom_message' && entry.customType === 'background-task-finished') this.trackBackground(entry.details);
        break;
      }
      case 'auto_retry_start':
        this.retryId ??= `retry-${randomUUID()}`;
        this.card(this.retryId, 'in_progress', t('retryRunning', { attempt: event.attempt, max: event.maxAttempts,
          seconds: Math.round(event.delayMs / 1000) }), event.errorMessage);
        break;
      case 'auto_retry_end':
        if (this.retryId) {
          this.card(this.retryId, event.success ? 'completed' : 'failed',
            t(event.success ? 'retrySucceeded' : 'retryFailed'), event.success ? undefined : event.finalError);
          this.retryId = null;
        }
        if (turn && !event.success) turn.error = new Error(event.finalError || t('retryFailed'));
        break;
      case 'tool_execution_start': {
        const sessionUpdate = this.tools.has(event.toolCallId) ? 'tool_call_update' : 'tool_call';
        this.tools.set(event.toolCallId, { name: event.toolName, args: event.args, started: true });
        const questions = event.toolName === QUESTIONNAIRE_TOOL ? parseQuestions(event.args) : null;
        if (questions) this.questionnaires.set(event.toolCallId, { id: event.toolCallId, questions, answers: null, index: 0, typing: false });
        this.update({ sessionUpdate, ...toolCall(this.cwd, event.toolCallId, event.toolName, event.args),
          status: READ_ONLY_TOOLS.includes(event.toolName) ? 'in_progress' : 'pending' });
        break;
      }
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const done = event.type === 'tool_execution_end';
        const tool = this.tools.get(event.toolCallId) ?? { name: event.toolName, args: event.args };
        this.update({ sessionUpdate: 'tool_call_update', toolCallId: event.toolCallId,
          status: !done ? 'in_progress' : event.isError ? 'failed' : 'completed',
          ...toolResult(this.cwd, tool.name, tool.args, done ? event.result : event.partialResult, event.isError, done) });
        if (done) {
          this.tools.delete(event.toolCallId);
          this.questionnaires.delete(event.toolCallId);
        }
        if (done && tool.name === 'background_task' && !event.isError) this.trackBackground(event.result?.details);
        break;
      }
      case 'compaction_start':
        this.compactionId = `compaction-${randomUUID()}`;
        this.card(this.compactionId, 'in_progress', t('compactionRunning'));
        break;
      case 'compaction_end':
        if (event.result) this.card(this.compactionId, 'completed', t('compactionCompleted'), event.result.summary);
        else if (event.aborted) this.card(this.compactionId, 'failed', t('compactionCancelled'));
        else this.card(this.compactionId, 'failed', t('compactionFailed'), event.errorMessage);
        break;
      case 'session_info_changed':
        this.title = event.name;
        this.update({ sessionUpdate: 'session_info_update', title: event.name ?? null });
        break;
      case 'thinking_level_changed':
        if (this.changing || !this.thinkingLevels) break;
        this.thinkingLevel = event.level;
        this.update({ sessionUpdate: 'config_option_update', configOptions: this.configOptions() });
        break;
      case 'extension_ui_request':
        this.ui(event).catch(error => {
          process.stderr.write(`${t('extensionUiFailed', { error: error.message })}\n`);
          this.respond(event, { cancelled: true });
        });
        break;
      case 'extension_error':
        // 本扩展出错时无法保证工具授权，结束会话。
        if (event.extensionPath === extensionPath) this.pi.fail(new Error(t('extensionFailed', { error: event.error })));
        break;
    }
  }

  // narration 是带工具调用的助手消息中的正文（过程说明），以思考发送，与模型自身的思考分开。
  chunk(type, text, messageId = this.messageId) {
    const thought = type === 'thinking' || type === 'narration';
    // 客户端把相邻的思考片段拼成一条，模型思考与过程说明之间补空行分隔。
    if (thought && this.lastChunk && this.lastChunk !== type && this.lastChunk !== 'text') text = `\n\n${text}`;
    this.update({ sessionUpdate: thought ? 'agent_thought_chunk' : 'agent_message_chunk',
      messageId: thought ? `${messageId}:${type === 'thinking' ? 'thought' : 'narration'}` : messageId,
      content: { type: 'text', text } });
    this.lastChunk = type;
  }

  // OpenIDEA 和 JetBrains IDE 只把思考和工具调用折叠成一组，正文会把组切断。带工具调用的消息中的正文是过程说明，改以思考发送，
  // 使一轮工作折叠为一组，只有最终回复单独显示。流式输出时尚不知道后面是否调用工具，先缓存正文：
  // 出现工具调用即按过程说明发送；消息结束仍无工具调用，或缓存超过 NARRATION_LIMIT，按回复发送。
  say(text) {
    if (!this.agent.narrate || this.narration === 'text') return this.chunk('text', text);
    if (this.narration === 'thought') return this.chunk('narration', text);
    this.held += text;
    if (this.held.length > NARRATION_LIMIT) this.settleNarration('text');
  }

  settleNarration(mode) {
    if (!this.agent.narrate || this.narration) return;
    this.narration = mode;
    const held = this.held;
    this.held = '';
    if (held) this.chunk(mode === 'text' ? 'text' : 'narration', held);
  }

  // 工具调用尚未执行：首次发送 tool_call，参数完整后补充标题、输入和位置。
  announceTool(toolCallId, name, args) {
    if (!toolCallId) return;
    const known = this.tools.get(toolCallId);
    if (known?.started) return;
    this.tools.set(toolCallId, { name, args, started: false });
    this.update({ sessionUpdate: known ? 'tool_call_update' : 'tool_call',
      ...toolCall(this.cwd, toolCallId, name, args), status: 'pending' });
  }

  failCall(toolCallId) {
    this.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
  }

  // 消息出错、中止或运行结束时，已展示但从未执行的工具调用标记为失败。
  failUnexecutedTools() {
    for (const [toolCallId, tool] of this.tools) {
      if (tool.started) continue;
      this.tools.delete(toolCallId);
      this.failCall(toolCallId);
    }
  }

  // JetBrains Air 不支持 compaction_update 和 notice，压缩与重试用标准工具调用卡片展示。
  card(toolCallId, status, title, text) {
    const sessionUpdate = this.cards.has(toolCallId) ? 'tool_call_update' : 'tool_call';
    if (status === 'in_progress') this.cards.add(toolCallId);
    else this.cards.delete(toolCallId);
    this.update({ sessionUpdate, toolCallId, title, kind: 'other', status,
      ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}) });
  }

  // ---- 后台任务 ----

  // pi-background-tasks 的启动/查询结果和完成通知带有任务快照，转成 ACP 计划显示在输入框上方。
  trackBackground(details) {
    const tasks = [details?.task, ...(Array.isArray(details?.tasks) ? details.tasks : [])]
      .filter(task => typeof task?.id === 'string' && Object.hasOwn(BACKGROUND_STATUS, task.status));
    let changed = false;
    for (const task of tasks) {
      // list 会带回早已结束的历史任务，只跟踪运行中出现过的任务。
      if (!this.background.has(task.id) && task.status !== 'running') continue;
      this.background.set(task.id, task);
      changed = true;
    }
    if (!changed) return;
    this.reportBackground([...this.background.values()].filter(task => task.status === 'running'));
    // 全部任务结束且 pi 正在处理完成通知时，等到模型回复结束（agent_settled）再发最终 completed 关闭面板。
    if (this.running && !this.hasRunningBackground()) {
      this.clearBackgroundTimer();
      this.backgroundPendingFinish = true;
      return;
    }
    this.publishBackground();
  }

  // OpenIDEA 会在会话空闲 5 分钟后结束 agent 进程（Task::release_when_idle），pi 的后台任务随之被终止。
  // 通过其 openidea_background_tasks 扩展更新告知运行中的任务，列表非空时它会推迟回收，清空后重新计时。
  reportBackground(tasks) {
    if (!this.agent.openidea) return;
    const list = tasks.map(task => ({ task_id: task.id, task_type: 'local_bash', description: task.description || task.id }));
    const reported = JSON.stringify(list);
    if (reported === this.backgroundReported) return;
    this.backgroundReported = reported;
    this.update({ sessionUpdate: 'openidea_background_tasks', tasks: list });
  }

  clearBackgroundTimer() {
    if (!this.backgroundTimer) return;
    clearTimeout(this.backgroundTimer);
    this.backgroundTimer = null;
  }

  hasRunningBackground() {
    return [...this.background.values()].some(task => task.status === 'running');
  }

  // 回合结束后客户端会异步收起本轮计划；延迟一小段时间重新发布，保持运行中的后台任务可见。
  scheduleBackgroundRepublish(delay = 100) {
    this.clearBackgroundTimer();
    if (!this.hasRunningBackground()) return;
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null;
      if (this.busy || this.failure || this.pi?.closed || !this.hasRunningBackground()) return;
      this.publishBackground();
    }, delay);
    this.backgroundTimer.unref?.();
  }

  // 已结束的任务保留到用户下一次提问。
  clearFinishedBackground() {
    let changed = false;
    for (const [id, task] of this.background) {
      if (task.status !== 'running') changed = this.background.delete(id);
    }
    if (changed) this.publishBackground();
  }

  publishBackground() {
    this.clearBackgroundTimer();
    this.backgroundPendingFinish = false;
    const entries = [...this.background.values()].map(task => {
      const status = t(BACKGROUND_STATUS[task.status]);
      const finished = task.status !== 'running';
      return { priority: 'medium', status: finished ? 'completed' : 'in_progress',
        content: t('backgroundEntry', { label: task.description || task.id,
          status: finished && Number.isFinite(task.elapsed_seconds)
            ? t('backgroundElapsed', { status, seconds: Math.round(task.elapsed_seconds) }) : status }) };
    });
    this.update({ sessionUpdate: 'plan', entries });
  }

  // ---- 扩展 UI ----

  respond(event, payload) {
    if (!this.pi.closed) this.pi.send({ type: 'extension_ui_response', id: event.id, ...payload });
  }

  async ui(event) {
    if (event.method === 'confirm' && event.title === 'PI_ACP_PERMISSION') return this.permission(event);
    if (['confirm', 'select', 'input', 'editor'].includes(event.method)) return this.elicit(event);
    if (event.method === 'notify' && event.message) this.notice(event);
  }

  notice(event) {
    if (this.agent.clientCapabilities.session?.notices != null) {
      this.update({ sessionUpdate: 'notice', title: event.message,
        severity: ['error', 'warning'].includes(event.notifyType) ? event.notifyType : 'info' });
    } else if (this.turn || this.command) this.text(`${event.message}\n`);
  }

  async permission(event) {
    const call = JSON.parse(event.message);
    const approved = await this.authorize(call);
    this.respond(event, { confirmed: approved });
    if (approved) this.update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'in_progress' });
  }

  async authorize(call) {
    if (this.turn?.cancelled || RESTRICTED.includes(this.mode)) return false;
    if (this.mode === 'full' || this.allowedTools.has(call.toolName)) return true;
    const result = await this.agent.request(this, 'session/request_permission', { sessionId: this.id,
      toolCall: { ...toolCall(this.cwd, call.toolCallId, call.toolName, call.args), status: 'pending' },
      options: [
        { optionId: 'allow_once', name: t('allowOnce'), kind: 'allow_once' },
        { optionId: 'allow_always', name: t('allowAlways', { tool: call.toolName }), kind: 'allow_always' },
        { optionId: 'reject_once', name: t('rejectOnce'), kind: 'reject_once' },
      ] });
    const option = result?.outcome?.outcome === 'selected' ? result.outcome.optionId : undefined;
    if (option === 'allow_always') this.allowedTools.add(call.toolName);
    // 等待期间切到受限模式或取消时，以最新状态为准。
    return ['allow_once', 'allow_always'].includes(option) && !this.turn?.cancelled && !RESTRICTED.includes(this.mode);
  }

  // 扩展的确认、选择和输入对话框转成表单 elicitation；客户端不支持时按取消处理。
  async elicit(event) {
    if (this.agent.clientCapabilities.elicitation?.form == null || !(this.turn || this.command) || this.turn?.cancelled ||
        (event.method === 'select' && !(Array.isArray(event.options) && event.options.every(option => typeof option === 'string')))) {
      this.respond(event, { cancelled: true });
      return;
    }
    if (await this.answerQuestionnaire(event)) return;
    // 自定义回答选项改为紧跟选择字段的 value__other 输入框：JetBrains Air 把它折叠成选项列表末尾的 Other 行，
    // 免去选中提交后再弹一次输入框，因此不再单列该选项。
    const custom = event.method === 'select' && hasCustomAnswer(event.options);
    const shown = event.method === 'select' ? displayOptions(event.options).slice(0, custom ? -1 : undefined) : undefined;
    const value = event.method === 'confirm' ? { type: 'boolean', default: false }
      : event.method === 'select' ? { type: 'string', enum: shown }
        : { type: 'string', ...(event.placeholder ? { title: event.placeholder } : {}),
          ...(typeof event.prefill === 'string' ? { default: event.prefill } : {}) };
    const result = await this.agent.request(this, 'elicitation/create', { sessionId: this.id, mode: 'form',
      message: [fencePreviews(event.title || t('piNeedsInput')), event.message].filter(Boolean).join('\n\n'),
      requestedSchema: { type: 'object', ...(custom ? {} : { required: ['value'] }),
        properties: { value, ...(custom ? { value__other: { type: 'string', title: t('customAnswer') } } : {}) } } });
    const content = result?.action === 'accept' ? result.content : undefined;
    // Air 把 Other 行的输入写进选择字段本身，不属于选项的文本同样算自定义回答。
    const typed = !custom ? '' : typeof content?.value__other === 'string' && content.value__other.trim() ? content.value__other.trim()
      : typeof content?.value === 'string' && !shown.includes(content.value) ? content.value.trim() : '';
    let answer = content?.value;
    // 选择题回传扩展提供的原始选项文本；填写了自定义回答时优先回传原文，都没填则回传自定义选项由扩展再弹输入框。
    if (typed) answer = typed;
    else if (shown) answer = event.options[shown.indexOf(answer)] ?? (custom && content ? event.options.at(-1) : undefined);
    if (event.method === 'confirm' && typeof answer === 'boolean') this.respond(event, { confirmed: answer });
    else if (event.method !== 'confirm' && typeof answer === 'string') this.respond(event, { value: answer });
    else this.respond(event, { cancelled: true });
  }

  // 多题问卷在首个对话框到达时合并成一个表单（Air 中分页作答、最后提交），后续对话框按收集的答案代答。
  // 已代答返回 true；对话框与预期不符时放弃该问卷，交回逐题处理。
  async answerQuestionnaire(event) {
    const open = [...this.questionnaires.values()].filter(state => state.index < state.questions.length);
    // 对话框不带工具调用 ID，并行的问卷无法区分归属。
    if (open.length !== 1) return false;
    const state = open[0];
    const question = state.questions[state.index];
    if (state.typing) {
      state.typing = false;
      if (!isCustomAnswerDialog(question, event)) {
        this.questionnaires.delete(state.id);
        return false;
      }
      const { text } = state.answers[state.index++];
      // 用户未作答时交给通用输入表单。
      if (!text) return false;
      this.respond(event, { value: text });
      return true;
    }
    if (!isQuestionDialog(question, event)) {
      this.questionnaires.delete(state.id);
      return false;
    }
    if (!state.answers) {
      const result = await this.agent.request(this, 'elicitation/create', { sessionId: this.id, mode: 'form',
        message: questionnaireMessage(state.questions, t('questionnaireMessage')), requestedSchema: questionnaireSchema(state.questions, t('customAnswer')) });
      if (result?.action !== 'accept' || this.questionnaires.get(state.id) !== state || this.turn?.cancelled) {
        this.questionnaires.delete(state.id);
        this.respond(event, { cancelled: true });
        return true;
      }
      state.answers = questionnaireAnswers(state.questions, result.content);
    }
    const answer = state.answers[state.index];
    if (question.multi) {
      state.index++;
      this.respond(event, { value: answer.reply });
    } else if (answer.option !== undefined) {
      state.index++;
      this.respond(event, { value: event.options[answer.option] });
    } else {
      // 自定义文本经自定义回答选项后的输入框原样传入，避免纯数字或与选项同名的文本被当作选项。
      state.typing = true;
      this.respond(event, { value: event.options.at(-1) });
    }
    return true;
  }

  // ---- 历史回放 ----

  // 按当前分支（从叶节点沿 parentId 回溯）重放消息、工具调用和压缩记录。
  async replay() {
    const { entries, leafId } = await this.pi.request('get_entries');
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const branch = [];
    for (let entry = byId.get(leafId); entry && !branch.includes(entry); entry = byId.get(entry.parentId)) branch.push(entry);
    const tools = new Map();
    for (const entry of branch.reverse()) {
      if (entry.type === 'compaction') {
        this.card(`compaction-${entry.id}`, 'completed', t('compactionCompleted'), entry.summary);
        continue;
      }
      const message = entry.type === 'message' ? entry.message : null;
      if (message?.role === 'toolResult') {
        const tool = tools.get(message.toolCallId) ?? { name: message.toolName };
        this.update({ sessionUpdate: 'tool_call_update', toolCallId: message.toolCallId,
          status: message.isError ? 'failed' : 'completed',
          ...toolResult(this.cwd, tool.name, tool.args, message, message.isError, true) });
      } else if (message?.role === 'user') {
        const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? [];
        for (const block of blocks) {
          const content = block.type === 'text' ? { type: 'text', text: block.text }
            : block.type === 'image' ? { type: 'image', data: block.data, mimeType: block.mimeType } : null;
          if (content) this.update({ sessionUpdate: 'user_message_chunk', messageId: entry.id, content });
        }
      } else if (message?.role === 'assistant') {
        const narrated = this.agent.narrate && (message.content ?? []).some(block => block.type === 'toolCall');
        for (const block of message.content ?? []) {
          if (block.type === 'text' && block.text) this.chunk(narrated ? 'narration' : 'text', block.text, entry.id);
          else if (block.type === 'thinking' && block.thinking) this.chunk('thinking', block.thinking, entry.id);
          else if (block.type === 'toolCall') {
            tools.set(block.id, { name: block.name, args: block.arguments });
            this.update({ sessionUpdate: 'tool_call', ...toolCall(this.cwd, block.id, block.name, block.arguments),
              status: 'pending' });
          }
        }
      }
    }
    if (this.title) this.update({ sessionUpdate: 'session_info_update', title: this.title });
  }
}
