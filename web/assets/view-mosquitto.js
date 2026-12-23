/**
 * Mosquitto 面板：版本／說明、設定檔驗證、broker 檢查、$SYS、單次訂閱與 topic 比對。
 *
 * 只訂閱、不發佈；broker 只允許 loopback／私有 IP；帳密由後端環境變數
 * MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD 讀取，面板不提供帳密欄位。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

export function createMosquittoView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '輸出上限 30000 字元；只會訂閱，不會發佈或控制設備；密碼不會出現在結果中。',
  });

  const whichSelect = h(
    'select',
    { class: 'input', id: 'mosquitto-help-which' },
    h('option', { value: 'sub' }, 'sub（mosquitto_sub --help）'),
    h('option', { value: 'broker' }, 'broker（mosquitto -h）'),
    h('option', { value: 'pub' }, 'pub（mosquitto_pub --help）'),
  );

  const configPathInput = h('input', {
    class: 'input',
    id: 'mosquitto-config-path',
    placeholder: '例如 C:/Program Files/mosquitto/mosquitto.conf',
    autocomplete: 'off',
    spellcheck: 'false',
  });

  const hostInput = h('input', {
    class: 'input',
    id: 'mosquitto-host',
    placeholder: '例如 192.168.1.10',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const portInput = h('input', {
    class: 'input',
    id: 'mosquitto-port',
    type: 'number',
    min: '1',
    max: '65535',
    value: '1883',
  });
  const timeoutInput = h('input', {
    class: 'input',
    id: 'mosquitto-timeout',
    type: 'number',
    min: '1',
    max: '60',
    value: '10',
  });
  const cafileInput = h('input', {
    class: 'input',
    id: 'mosquitto-cafile',
    placeholder: '選填：TLS CA 憑證檔路徑',
    autocomplete: 'off',
    spellcheck: 'false',
  });

  const checkButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '檢查 broker');
  const sysButton = h('button', { class: 'btn', type: 'button' }, '讀取 $SYS');
  const subscribeButton = h('button', { class: 'btn', type: 'button' }, '訂閱收訊息');

  const sysSuffixInput = h('input', {
    class: 'input',
    id: 'mosquitto-sys-suffix',
    placeholder: '# 或 clients/connected',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  sysSuffixInput.value = '#';
  const sysCountInput = h('input', {
    class: 'input',
    id: 'mosquitto-sys-count',
    type: 'number',
    min: '1',
    max: '50',
    value: '15',
  });

  const topicInput = h('input', {
    class: 'input',
    id: 'mosquitto-topic',
    placeholder: '例如 site/+/temp',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const subCountInput = h('input', {
    class: 'input',
    id: 'mosquitto-sub-count',
    type: 'number',
    min: '1',
    max: '20',
    value: '1',
  });
  const qosSelect = h(
    'select',
    { class: 'input', id: 'mosquitto-qos' },
    h('option', { value: '0' }, '0'),
    h('option', { value: '1' }, '1'),
    h('option', { value: '2' }, '2'),
  );
  const retainedInput = h('input', { type: 'checkbox', id: 'mosquitto-retained-only' });

  const clientForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('Broker 私有 IP', hostInput, '只接受 loopback／私有／link-local IP，不接受主機名稱'),
      field('埠號', portInput, '1 – 65535，預設 1883（TLS 通常 8883）'),
      field('逾時 (秒)', timeoutInput, '1 – 60，預設 10'),
      field('CA 憑證檔', cafileInput, '選填；連 8883 自簽憑證時使用'),
      field('$SYS 後綴', sysSuffixInput, '$SYS/broker/ 之後，預設 #（全部）'),
      field('$SYS 筆數', sysCountInput, '1 – 50，預設 15'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      checkButton,
      sysButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '帳密由後端環境變數 MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD 提供。'),
    ),
    h('hr', { class: 'divider' }),
    h(
      'div',
      { class: 'grid-form' },
      field('Topic filter', topicInput, '例如 site/+/temp、tele/+/SENSOR、homeassistant/#'),
      field('收幾筆', subCountInput, '1 – 20，預設 1'),
      field('QoS', qosSelect, '0 – 2，預設 0'),
      field('只收 retained', retainedInput, '勾選會加 --retained-only'),
    ),
    h('div', { class: 'form-actions' }, subscribeButton),
  );

  const toolButtons = [
    ['mosquitto_version', '版本'],
  ].map(([name, label]) =>
    h('button', { class: 'btn btn-sm', type: 'button', dataset: { tool: name } }, label),
  );
  const helpButton = h('button', { class: 'btn btn-sm', type: 'button' }, '說明');

  const testConfigButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '驗證設定檔');
  const configForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('mosquitto.conf 路徑', configPathInput, '只驗證設定檔，不啟動 broker；支援 ~ 展開'),
    ),
    h('div', { class: 'form-actions' }, testConfigButton),
  );

  const filterInput = h('input', {
    class: 'input',
    id: 'mosquitto-match-filter',
    placeholder: '例如 site/+/temp',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const matchTopicInput = h('input', {
    class: 'input',
    id: 'mosquitto-match-topic',
    placeholder: '例如 site/pump1/temp',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const matchButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '比對 topic');
  const matchForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('Filter', filterInput, '可含 +／# 萬用字元'),
      field('Topic', matchTopicInput, '實際發佈的 topic，不可含萬用字元'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      matchButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '離線比對 MQTT 規則，含 $SYS 系統主題例外。'),
    ),
  );

  const root = h(
    'div',
    { class: 'view' },
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'card-head' },
        h('h2', {}, 'Mosquitto 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h(
        'div',
        { class: 'card-body form-actions' },
        h('span', { class: 'field-hint' }, '版本與說明不連線；模組不提供發佈工具。'),
        h('span', { class: 'form-actions-spacer' }),
        whichSelect,
        helpButton,
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '驗證 mosquitto.conf（離線）')),
      configForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '訂閱檢查（唯讀）')),
      clientForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '離線比對 topic filter')),
      matchForm,
    ),
    outputCard.element,
  );

  const allButtons = [helpButton, testConfigButton, checkButton, sysButton, subscribeButton, matchButton, ...toolButtons];
  const invalidatable = [
    whichSelect,
    configPathInput,
    hostInput,
    portInput,
    timeoutInput,
    cafileInput,
    sysSuffixInput,
    sysCountInput,
    topicInput,
    subCountInput,
    qosSelect,
    filterInput,
    matchTopicInput,
  ];

  function clientInput() {
    const input = {
      host: hostInput.value.trim(),
      port: Number(portInput.value) || 1883,
      timeoutSec: Number(timeoutInput.value) || 10,
    };
    const cafile = cafileInput.value.trim();
    if (cafile !== '') input.cafile = cafile;
    return input;
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        which: whichSelect,
        configPath: configPathInput,
        host: hostInput,
        port: portInput,
        timeoutSec: timeoutInput,
        cafile: cafileInput,
        sysSuffix: sysSuffixInput,
        count: sysCountInput,
        topic: topicInput,
        qos: qosSelect,
        topicFilter: filterInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `Mosquitto 失敗：${code}`);
  }

  async function run(name, input) {
    for (const node of invalidatable) node.removeAttribute('aria-invalid');
    setStatus('busy', `Mosquitto ${name}…`);
    const startedAt = performance.now();
    for (const button of allButtons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `Mosquitto：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of allButtons) button.disabled = false;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => void run(button.dataset.tool, {}));
  }
  helpButton.addEventListener('click', () => void run('mosquitto_help', { which: whichSelect.value }));

  configForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('mosquitto_test_config', { configPath: configPathInput.value.trim() });
  });

  checkButton.addEventListener('click', () => void run('mosquitto_check_broker', clientInput()));
  sysButton.addEventListener('click', () => {
    const suffix = sysSuffixInput.value.trim();
    void run('mosquitto_broker_sys', {
      ...clientInput(),
      ...(suffix !== '' ? { sysSuffix: suffix } : {}),
      count: Number(sysCountInput.value) || 15,
    });
  });
  subscribeButton.addEventListener('click', () => {
    void run('mosquitto_subscribe_once', {
      ...clientInput(),
      topic: topicInput.value.trim(),
      count: Number(subCountInput.value) || 1,
      qos: Number(qosSelect.value) || 0,
      retainedOnly: retainedInput.checked,
    });
  });

  matchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('mosquitto_topic_match', {
      topicFilter: filterInput.value.trim(),
      topic: matchTopicInput.value.trim(),
    });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'Mosquitto');
    },
  };
}
