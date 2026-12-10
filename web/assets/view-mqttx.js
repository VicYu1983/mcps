/**
 * mqttx 面板：发布訊息与单次订阅。
 *
 * 与 netscan / modbus 同一个原则：面板是命令的「图形外壳」，不是另一套实现。
 *   - 所有动作都通过 invokeCommand() 打到同一份命令处理器
 *   - 面板与 Agent 用同一组 mqttx_* 工具，表单只是 input 的可视化编辑
 *   - 密码只留在这一页的记忆体里：不写 localStorage、不写日志、不回显
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.mqttx.form/v1';
const VERSIONS = ['3.1.1', '5.0', '3.1'];
const QOS = [0, 1, 2];
const MAX_MESSAGE = 4096;

function readSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function select(options, value, id) {
  const node = h('select', { class: 'input', id });
  for (const option of options) {
    const entry = typeof option === 'object' ? option : { id: option, label: option };
    const item = h('option', { value: String(entry.id) }, entry.label);
    if (String(entry.id) === String(value)) item.selected = true;
    node.append(item);
  }
  return node;
}

export function createMqttxView({ setStatus }) {
  const saved = readSaved();
  const state = {
    profiles: Array.isArray(saved.profiles) ? saved.profiles : [],
    activeProfile: saved.activeProfile ?? '',
  };

  // ---- Broker
  const hostInput = h('input', {
    class: 'input',
    id: 'mq-host',
    placeholder: '127.0.0.1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  hostInput.value = saved.host ?? '127.0.0.1';
  const portInput = h('input', {
    class: 'input',
    id: 'mq-port',
    type: 'number',
    min: '1',
    max: '65535',
    value: String(saved.port ?? 1883),
  });
  const versionSelect = select(VERSIONS, saved.mqttVersion ?? '3.1.1', 'mq-version');
  const usernameInput = h('input', {
    class: 'input',
    id: 'mq-username',
    placeholder: '選填',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  usernameInput.value = saved.username ?? '';
  const passwordInput = h('input', {
    class: 'input',
    id: 'mq-password',
    type: 'password',
    placeholder: '選填；不儲存',
    autocomplete: 'new-password',
  });

  const presetSelect = select(
    [{ id: '', label: '目前設定' }, ...state.profiles.map((entry) => ({ id: entry.name, label: entry.name }))],
    state.activeProfile,
    'mq-preset',
  );
  const presetNameInput = h('input', {
    class: 'input',
    id: 'mq-preset-name',
    placeholder: 'Broker 名稱',
    autocomplete: 'off',
  });
  const savePresetButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '儲存 Broker');
  const deletePresetButton = h('button', { class: 'btn btn-ghost', type: 'button', disabled: state.activeProfile === '' }, '刪除 Broker');

  const brokerBody = h(
    'div',
    { class: 'card-body' },
    h(
      'div',
      { class: 'grid-form preset-row' },
      field('已存 Broker', presetSelect, '選擇後會填入位址、版本與帳號（密碼一律不還原）'),
      field('名稱', presetNameInput, '留白時使用 host:port'),
      h('div', { class: 'form-actions' }, savePresetButton, deletePresetButton),
    ),
    h(
      'div',
      { class: 'grid-form' },
      field('位址', hostInput, 'Broker IP 或主機名'),
      field('埠號', portInput, 'MQTT TCP 通常是 1883'),
      field('MQTT 版本', versionSelect, '3.1.1 對現場舊設備相容性最好；新 broker 可用 5.0'),
      field('帳號', usernameInput, '選填，只用於本次呼叫'),
      field('密碼', passwordInput, '選填；只傳給 CLI，不寫入 localStorage 或回傳值'),
    ),
  );

  // ---- CLI 自我檢查
  const cliState = h('span', { class: 'result-target empty' }, '尚未檢查');
  const versionButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '檢查版本');
  const helpButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '顯示說明');
  const cliBody = h(
    'div',
    { class: 'card-body' },
    h('div', { class: 'form-actions' }, versionButton, helpButton, h('span', { class: 'form-actions-spacer' }), cliState),
  );

  // ---- 發布
  const publishTopicInput = h('input', {
    class: 'input',
    id: 'mq-publish-topic',
    placeholder: 'home/sensor/living-room/temperature',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  publishTopicInput.value = saved.publishTopic ?? '';
  const messageInput = h('textarea', {
    class: 'input',
    id: 'mq-message',
    rows: '4',
    maxlength: String(MAX_MESSAGE),
    spellcheck: 'false',
    placeholder: '{"value": 26.5, "unit": "C"}',
  });
  const qosSelect = select(QOS, saved.qos ?? 0, 'mq-qos');
  const publishTimeoutInput = h('input', {
    class: 'input',
    id: 'mq-publish-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: String(saved.publishTimeoutSec ?? 15),
  });
  const publishButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '發布');
  const publishState = h('span', { class: 'result-target empty' }, '尚未發布');

  const publishForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('主題', publishTopicInput, '發布主題不可含萬用字元 # 或 +'),
      field('逾時 (秒)', publishTimeoutInput, '1 – 30 秒'),
      field('QoS', qosSelect, '0 最多一次、1 至少一次、2 恰好一次'),
      h(
        'div',
        { class: 'field span-all' },
        h('label', { for: 'mq-message' }, '訊息'),
        messageInput,
        h('span', { class: 'field-hint' }, `最多 ${MAX_MESSAGE} 字符；會直接送給 broker，請先確認主題與內容。`),
      ),
    ),
    h('div', { class: 'form-actions' }, publishButton, h('span', { class: 'form-actions-spacer' }), publishState),
  );

  // ---- 單次訂閱
  const subTopicInput = h('input', {
    class: 'input',
    id: 'mq-subscribe-topic',
    placeholder: 'home/sensor/#',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  subTopicInput.value = saved.subscribeTopic ?? '';
  const subTimeoutInput = h('input', {
    class: 'input',
    id: 'mq-subscribe-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: String(saved.subscribeTimeoutSec ?? 10),
  });
  const subscribeButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '訂閱一次');
  const subState = h('span', { class: 'result-target empty' }, '尚未訂閱');

  const subscribeForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('主題篩選', subTopicInput, '可以含萬用字元 # 與 +'),
      field('等待 (秒)', subTimeoutInput, '1 – 30 秒；逾時是正常結束，不是錯誤'),
    ),
    h('div', { class: 'form-actions' }, subscribeButton, h('span', { class: 'form-actions-spacer' }), subState),
  );

  // ---- 訂閱結果
  const receivedTag = h('span', { class: 'live-tag', hidden: '' }, '');
  const messagesBody = h('div', { class: 'card-body result-body' });
  const messagesCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, h('h2', {}, '收到的訊息'), h('span', { class: 'card-head-spacer' }), receivedTag),
    messagesBody,
  );

  const outputCard = createOutputCard({
    hint: '下面這段就是 Agent 端 render() 收到的純文本 —— 面板與 Agent 共用同一個處理器。',
  });

  const root = h(
    'div',
    { class: 'view' },
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'Broker')), brokerBody),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'CLI 自我檢查')), cliBody),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, '發布')), publishForm),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, '單次訂閱')), subscribeForm),
    messagesCard,
    outputCard.element,
  );

  // ---- 持久化（密碼與訊息內容刻意不存）
  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          host: hostInput.value.trim(),
          port: Number(portInput.value),
          mqttVersion: versionSelect.value,
          username: usernameInput.value.trim(),
          qos: Number(qosSelect.value),
          publishTopic: publishTopicInput.value,
          subscribeTopic: subTopicInput.value,
          publishTimeoutSec: Number(publishTimeoutInput.value),
          subscribeTimeoutSec: Number(subTimeoutInput.value),
          profiles: state.profiles,
          activeProfile: state.activeProfile,
        }),
      );
    } catch {
      /* 私密模式可能拒绝写入，不影响操作 */
    }
  }

  function renderPresets() {
    presetSelect.replaceChildren(
      h('option', { value: '' }, '目前設定'),
      ...state.profiles.map((entry) => h('option', { value: entry.name }, entry.name)),
    );
    presetSelect.value = state.activeProfile;
    deletePresetButton.disabled = state.activeProfile === '';
    savePresetButton.disabled = hostInput.value.trim() === '';
  }

  function savePreset() {
    const host = hostInput.value.trim();
    if (!host) {
      toast('請先填 broker 位址', 'error');
      hostInput.focus();
      return;
    }
    const name = presetNameInput.value.trim() || `${host}:${portInput.value.trim()}`;
    state.profiles = [
      ...state.profiles.filter((entry) => entry.name !== name),
      {
        name,
        host,
        port: portInput.value,
        mqttVersion: versionSelect.value,
        username: usernameInput.value.trim(),
      },
    ];
    state.activeProfile = name;
    presetNameInput.value = '';
    renderPresets();
    persist();
    toast('已儲存 broker', 'ok');
  }

  function choosePreset() {
    const name = presetSelect.value;
    state.activeProfile = name;
    if (name) {
      const profile = state.profiles.find((entry) => entry.name === name);
      if (profile) {
        hostInput.value = profile.host;
        portInput.value = String(profile.port);
        versionSelect.value = profile.mqttVersion ?? '3.1.1';
        usernameInput.value = profile.username ?? '';
        passwordInput.value = '';
      }
    }
    renderPresets();
    persist();
  }

  function endpointInput() {
    const host = hostInput.value.trim();
    if (host === '') {
      toast('請先填 broker 位址', 'error');
      hostInput.focus();
      return null;
    }
    const port = Number(portInput.value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast('埠號需介於 1 – 65535', 'error');
      portInput.focus();
      return null;
    }
    const input = { host, port, mqttVersion: versionSelect.value };
    const username = usernameInput.value.trim();
    if (username) input.username = username;
    if (passwordInput.value !== '') input.password = passwordInput.value;
    return input;
  }

  function setBusy(busy) {
    publishButton.disabled = busy;
    subscribeButton.disabled = busy;
  }

  function reportError(error, target, card) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    if (target) {
      target.textContent = '失敗';
      target.className = 'result-target';
    }
    if (card) card.show(`[${error?.code ?? 'error'}] ${message}`, undefined, 'error');
    setStatus('error', message);
    toast(message, 'error');
  }

  async function checkVersion({ silent = false } = {}) {
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand('mqttx_version', {});
      outputCard.show(text, performance.now() - began);
      cliState.textContent = `MQTTX CLI ${result.version}`;
      cliState.className = 'result-target';
      if (!silent) {
        setStatus('idle', `MQTTX CLI ${result.version}`);
        toast(`MQTTX CLI ${result.version}`, 'ok');
      }
    } catch (error) {
      cliState.textContent = 'CLI 無法執行';
      cliState.className = 'result-target';
      if (silent) {
        setStatus('error', 'MQTTX CLI 無法執行');
      } else {
        reportError(error, null, outputCard);
      }
    }
  }

  async function showHelp() {
    setStatus('busy', '讀取 CLI 說明…');
    try {
      const { text } = await invokeCommand('mqttx_help', {});
      outputCard.show(text);
      setStatus('idle', '已載入 CLI 說明');
    } catch (error) {
      reportError(error, null, outputCard);
    }
  }

  async function publish() {
    const endpoint = endpointInput();
    if (!endpoint) return;
    const topic = publishTopicInput.value.trim();
    if (topic === '') {
      toast('請填發布主題', 'error');
      publishTopicInput.focus();
      return;
    }
    const message = messageInput.value;
    if (message.length > MAX_MESSAGE) {
      toast(`訊息超過 ${MAX_MESSAGE} 字符`, 'error');
      messageInput.focus();
      return;
    }

    setBusy(true);
    setStatus('busy', `發布到 ${topic}…`);
    publishState.textContent = '發布中…';
    publishState.className = 'result-target empty';
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand('mqttx_publish', {
        ...endpoint,
        topic,
        message,
        qos: Number(qosSelect.value),
        timeoutSec: Number(publishTimeoutInput.value),
      });
      outputCard.show(text, performance.now() - began);
      publishState.textContent = `已發布 · ${formatDuration(result.durationMs)}`;
      publishState.className = 'result-target';
      setStatus('idle', `已發布至 ${topic}`);
      toast('訊息已發布', 'ok');
      persist();
    } catch (error) {
      reportError(error, publishState, outputCard);
    } finally {
      setBusy(false);
    }
  }

  function renderMessages(result, timeoutSec) {
    messagesCard.hidden = false;
    clear(messagesBody);
    const window = result.timedOut ? `等待 ${timeoutSec} 秒` : formatDuration(result.durationMs);
    subState.textContent = `${result.received} 則 · ${window}`;
    subState.className = 'result-target';
    receivedTag.hidden = false;
    receivedTag.textContent = result.received > 0 ? `${result.received} 則` : '無訊息';

    if (result.received === 0) {
      messagesBody.append(
        h(
          'div',
          { class: 'banner banner-info' },
          `等待 ${timeoutSec} 秒內沒有收到任何訊息。請確認主題篩選、broker 位址，以及裝置是否正在發送。`,
        ),
      );
      return;
    }
    for (const message of result.messages) {
      messagesBody.append(h('pre', { class: 'message-block' }, message));
    }
  }

  async function subscribeOnce() {
    const endpoint = endpointInput();
    if (!endpoint) return;
    const topic = subTopicInput.value.trim();
    if (topic === '') {
      toast('請填訂閱主題', 'error');
      subTopicInput.focus();
      return;
    }
    const timeoutSec = Number(subTimeoutInput.value);

    setBusy(true);
    setStatus('busy', `訂閱 ${topic}，最多等待 ${timeoutSec} 秒…`);
    subState.textContent = `等待中…最多 ${timeoutSec} 秒`;
    subState.className = 'result-target empty';
    receivedTag.hidden = true;
    try {
      const { result, text } = await invokeCommand('mqttx_subscribe_once', { ...endpoint, topic, timeoutSec });
      outputCard.show(text, result.durationMs);
      renderMessages(result, timeoutSec);
      const summary = result.received > 0 ? `收到 ${result.received} 則訊息` : `等待 ${timeoutSec} 秒內沒有訊息`;
      setStatus('idle', summary);
      toast(summary, result.received > 0 ? 'ok' : 'info');
      persist();
    } catch (error) {
      messagesCard.hidden = true;
      reportError(error, subState, outputCard);
    } finally {
      setBusy(false);
    }
  }

  // ---- 事件
  savePresetButton.addEventListener('click', savePreset);
  deletePresetButton.addEventListener('click', () => {
    if (!state.activeProfile) return;
    state.profiles = state.profiles.filter((entry) => entry.name !== state.activeProfile);
    state.activeProfile = '';
    renderPresets();
    persist();
  });
  presetSelect.addEventListener('change', choosePreset);
  hostInput.addEventListener('input', renderPresets);
  for (const input of [
    hostInput,
    portInput,
    usernameInput,
    qosSelect,
    publishTopicInput,
    subTopicInput,
    publishTimeoutInput,
    subTimeoutInput,
  ]) {
    input.addEventListener('change', persist);
  }
  versionSelect.addEventListener('change', persist);
  versionButton.addEventListener('click', () => void checkVersion());
  helpButton.addEventListener('click', () => void showHelp());
  publishForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void publish();
  });
  subscribeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void subscribeOnce();
  });

  return {
    element: root,
    async mount() {
      renderPresets();
      await checkVersion({ silent: true });
    },
  };
}
