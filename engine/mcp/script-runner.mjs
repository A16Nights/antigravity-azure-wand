import vm from 'node:vm';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { TOOL_NAMES } from './catalog.mjs';
import { STOPPED, HUMAN_INPUT_PAUSED } from './takeover.mjs';

export const DEFAULT_SESSION_ID = 'default';
export const DEFAULT_MAX_STEPS = 40;
export const DEFAULT_TIMEOUT_MS = 30000;
export const DEFAULT_INSPECT_MAX_CHARS = 12000;
export const MAX_SLEEP_MS = 15000;
export const MAX_IMAGES = 4;
const actions = TOOL_NAMES.filter(name => !['tools', 'run_script', 'batch'].includes(name));
const workerTag = 'azure-wand:script';

// Compiled inside the context. Never pass host objects, promises, errors or
// callable capabilities to user code. The private bridge only carries JSON.
function bootstrap(send, names) {
  'use strict';
  const { parse, stringify } = JSON;
  const keys = Object.keys, state = {}, pending = new Map();
  let sequence = 0;
  const emit = (...parts) => send(stringify(parts));
  const ask = (kind, ...args) => new Promise(resolve => {
    const id = ++sequence;
    pending.set(id, resolve);
    emit(kind, id, ...args);
  });
  const call = (name, args = {}) => ask('call', name, args);
  const sleep = ms => ask('sleep', Number(ms));
  const inspect = (...values) => {
    for (const value of values) emit('inspect', value === undefined ? 'undefined' : value);
  };
  const wand = { state, call, sleep, tryCall: (name, args = {}) => ask('try', name, args) };
  for (const name of names) {
    const shortcut = name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    wand[shortcut] = args => call(name, args);
  }
  for (const [key, value] of Object.entries({ wand: Object.freeze(wand), inspect, sleep,
    process: undefined, require: undefined, module: undefined, global: undefined, fs: undefined,
    child_process: undefined, eval: undefined, Function: undefined, console: undefined })) {
    Object.defineProperty(globalThis, key, { value, writable: false, configurable: false });
  }
  return {
    reply(json) {
      const [id, value] = parse(json);
      const waiter = pending.get(id);
      pending.delete(id);
      waiter(value);
    },
    async finish(promise) {
      try {
        const result = await promise;
        if (pending.size) throw Error('Await all wand calls and sleeps before returning');
        emit('done', result, keys(state));
      } catch (error) { emit('error', String(error?.message ?? error)); }
    }
  };
}

function startWorker() {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const init = vm.runInContext(`(send) => (${bootstrap})(send, ${JSON.stringify(actions)})`, context);
  const api = init(json => { if (typeof json === 'string') parentPort.postMessage(json); });
  parentPort.on('message', message => {
    if (typeof message === 'string') return api.reply(message);
    // Node's dynamic import machinery can produce host-realm errors. It is
    // not a script capability, even when no module loader is installed.
    if (/\bimport\s*(?:\(|\/)/u.test(message.code)) throw Error('Dynamic import is disabled');
    const script = new vm.Script(`(async () => { "use strict";\n${message.code}\n})()`, { filename: 'wand.js' });
    api.finish(script.runInContext(context));
  });
}
if (workerData === workerTag) startWorker();

function unpack(response) {
  if (!Array.isArray(response?.content)) {
    if (response?.isError) throw Error(response.error || 'Tool failed');
    return response;
  }
  const texts = response.content.filter(block => block.type === 'text').map(block => block.text);
  const images = response.content.filter(block => block.type === 'image');
  let value = texts.shift() ?? {};
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch {} }
  if (response.isError) {
    const reason = value?.error ?? value?.message ?? value;
    throw Error(typeof reason === 'string' ? reason : JSON.stringify(reason));
  }
  if (images.length || texts.length) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) value = { value };
    if (texts.length) value._text = texts.join('\n');
    if (images.length) value._images = images;
  }
  return value;
}

// A worker per session lets the parent interrupt CPU loops (including after
// await), stalled promises and runaway microtasks without blocking takeover.
export function createScriptRunner({ callAction, isAborted, maxSessions = 16 }) {
  const sessions = new Map();
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw Error('Invalid maxSessions');
  function destroy(key) {
    const session = sessions.get(key);
    sessions.delete(key);
    session?.worker.terminate();
  }
  function acquire(key, reset) {
    if (sessions.get(key)?.busy) throw Error('COMPUTER_USE_BUSY: script session in use');
    if (reset) destroy(key);
    let session = sessions.get(key);
    if (!session) {
      if (sessions.size >= maxSessions) {
        const idle = [...sessions].find(([, item]) => !item.busy);
        if (!idle) throw Error('COMPUTER_USE_BUSY: all script sessions in use');
        destroy(idle[0]);
      }
      const worker = new Worker(new URL(import.meta.url), { workerData: workerTag, execArgv: [], env: {},
        resourceLimits: { maxOldGenerationSizeMb: 64 } });
      session = { worker };
      const failed = error => {
        if (sessions.get(key) !== session) return;
        sessions.delete(key);
        session.fail?.(error.message);
      };
      worker.on('error', failed);
      worker.on('exit', code => failed(Error(`Script worker exited (${code})`)));
    }
    sessions.delete(key);
    sessions.set(key, session);
    session.busy = true;
    session.worker.ref();
    return session;
  }

  async function run({ code, sessionId = DEFAULT_SESSION_ID, reset = false, timeoutMs = DEFAULT_TIMEOUT_MS,
    maxSteps = DEFAULT_MAX_STEPS, inspectMaxChars = DEFAULT_INSPECT_MAX_CHARS } = {}, request) {
    const start = Date.now(), deadline = start + timeoutMs;
    const images = [], logs = [];
    let stepsExecuted = 0, remaining = inspectMaxChars, finished = false, timer, session;
    function attach({ type, data, mimeType }) {
      if (type !== 'image' || typeof data !== 'string' || typeof mimeType !== 'string') return;
      const index = images.findIndex(image => image.data === data && image.mimeType === mimeType);
      if (index >= 0) images.splice(index, 1);
      images.push({ type, data, mimeType });
      if (images.length > MAX_IMAGES) images.shift();
    }
    function withoutImages(key, value) {
      if (value?.type === 'image' && typeof value.data === 'string') {
        attach(value);
        return '[image]';
      }
      if (key === '_images' && Array.isArray(value)) {
        for (const image of value) if (image) attach(image);
        return undefined;
      }
      return value;
    }
    function guard() {
      const reason = isAborted?.(request);
      if (reason) throw Error(reason.message ?? reason);
      if (Date.now() >= deadline) throw Error('SCRIPT_TIMEOUT: timeoutMs exceeded');
    }
    return new Promise(resolve => {
      function finish(reason, result, stateKeys) {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        if (session) {
          session.worker.off('message', receive);
          session.worker.unref();
          session.busy = false;
          session.fail = null;
          if (reason && sessions.get(sessionId) === session) destroy(sessionId);
        }
        const base = { sessionId, stepsExecuted, durationMs: Date.now() - start, logs };
        const stoppedByUser = reason?.includes('COMPUTER_USE_STOPPED_BY_USER') ?? false;
        const pausedByHuman = reason?.includes('COMPUTER_USE_PAUSED_BY_HUMAN_INPUT') ?? false;
        const error = stoppedByUser ? STOPPED : pausedByHuman ? HUMAN_INPUT_PAUSED : reason;
        const body = error ? { ok: false, ...base, error, stoppedByUser, pausedByHuman }
          : { ok: true, ...base, result: result ?? null, stateKeys };
        resolve({ ...(error ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(body) }, ...images] });
      }
      const fail = error => finish(String(error?.message ?? error) || 'Script failed');
      let queue = Promise.resolve();
      function receive(json) {
        queue = queue.then(() => handle(JSON.parse(json))).catch(fail);
      }
      async function handle([kind, id, name, args]) {
        if (finished) return;
        guard();
        if (kind === 'error') return fail(id);
        if (kind === 'done') return finish(null, JSON.parse(JSON.stringify(id, withoutImages)), name);
        if (kind === 'inspect') {
          const text = typeof id === 'string' ? id : JSON.stringify(id, withoutImages);
          if (remaining && text) {
            logs.push(text.slice(0, remaining));
            remaining = Math.max(0, remaining - text.length);
          }
          return;
        }
        let value;
        if (kind === 'sleep') {
          if (!Number.isFinite(name)) throw Error('Invalid sleep duration');
          const until = Date.now() + Math.min(MAX_SLEEP_MS, name);
          while (!finished && Date.now() < until) {
            await new Promise(done => setTimeout(done, Math.min(50, until - Date.now())));
            guard();
          }
        } else {
          if (stepsExecuted >= maxSteps) throw Error('SCRIPT_STEP_LIMIT: maxSteps exceeded');
          const action = typeof name === 'string' && name.replace(/^windows_computer_use_/, '');
          if (!actions.includes(action)) throw Error('Invalid or forbidden script action');
          if (!args || typeof args !== 'object' || Array.isArray(args) || Object.hasOwn(args, '_wcuApproval')) throw Error('Invalid script arguments');
          stepsExecuted++;
          try {
            const response = await callAction(action, args, request);
            guard();
            if (finished) return;
            value = unpack(response);
            if (action === 'screenshot') value?._images?.forEach(attach);
          } catch (error) {
            guard();
            const message = String(error?.message ?? error);
            if (kind !== 'try' || /COMPUTER_USE_(STOPPED_BY_USER|PAUSED_BY_HUMAN_INPUT|CANCELLED)/.test(message)) throw error;
            value = { ok: false, error: message };
          }
        }
        if (!finished) session.worker.postMessage(JSON.stringify([id, value]));
      }
      try {
        if (typeof code !== 'string' || typeof sessionId !== 'string' ||
            !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000 ||
            !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100 ||
            !Number.isInteger(inspectMaxChars) || inspectMaxChars < 500 || inspectMaxChars > 40000) throw Error('Invalid script options');
        guard();
        session = acquire(sessionId, reset);
        session.fail = fail;
        session.worker.on('message', receive);
        timer = setInterval(() => { try { guard(); } catch (error) { fail(error); } }, 50);
        session.worker.postMessage({ code });
      } catch (error) { fail(error); }
    });
  }
  return { run };
}
