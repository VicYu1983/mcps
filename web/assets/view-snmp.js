/**
 * net-snmp 面板：系統資訊、單一 OID GET 與子樹 WALK。
 *
 * 只包 snmpget／snmpwalk 的唯讀查詢；community 只送進子程序 argv，不寫入結果。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

function numberOr(input, fallback) {
  if (input.value.trim() === '') return fallback;
  const value = Number(input.value);
  return Number.isFinite(value) ? value : fallback;
}

export function createSnmpView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '輸出上限 30000 字元；community 不會出現在結果中。',
  });

  const hostInput = h('input', {
    class: 'input',
    id: 'snmp-host',
    placeholder: '例如 192.168.1.1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const communityInput = h('input', {
    class: 'input',
    id: 'snmp-community',
    type: 'password',
    placeholder: 'public',
    autocomplete: 'off',
  });
  const versionSelect = h(
    'select',
    { class: 'input', id: 'snmp-version' },
    h('option', { value: '2c' }, 'v2c（預設）'),
    h('option', { value: '1' }, 'v1'),
  );
  const portInput = h('input', {
    class: 'input',
    id: 'snmp-port',
    type: 'number',
    min: '1',
    max: '65535',
    value: '161',
  });
  const timeoutInput = h('input', {
    class: 'input',
    id: 'snmp-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: '5',
  });
  const systemButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '讀取系統資訊');

  const connectionForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('設備主機', hostInput, 'IP 或主機名稱，例如 192.168.1.1'),
      field('Community', communityInput, '留空預設 public；只作為 argv 傳入，不會回傳'),
      field('SNMP 版本', versionSelect, '只支援 v1／v2c，不支援 v3'),
      field('UDP Port', portInput, '1 – 65535，預設 161'),
      field('逾時 (秒)', timeoutInput, '1 – 30，預設 5'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      systemButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '唯讀：sysDescr／sysName／sysUpTime／sysLocation／sysContact。'),
    ),
  );

  const getOidInput = h('input', {
    class: 'input',
    id: 'snmp-get-oid',
    placeholder: '例如 1.3.6.1.2.1.2.2.1.10.1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const getButton = h('button', { class: 'btn', type: 'submit' }, 'GET OID');
  const getForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h('div', { class: 'grid-form' }, field('OID', getOidInput, '數字 OID，可省略前導點')),
    h(
      'div',
      { class: 'form-actions' },
      getButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '唯讀 GET；例如 ifInOctets 計數器。'),
    ),
  );

  const walkOidInput = h('input', {
    class: 'input',
    id: 'snmp-walk-oid',
    placeholder: '例如 1.3.6.1.2.1.2.2.1.2',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const walkButton = h('button', { class: 'btn', type: 'submit' }, 'WALK 子樹');
  const walkForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h('div', { class: 'grid-form' }, field('子樹 OID', walkOidInput, '例如 1.3.6.1.2.1.1 系統群組')),
    h(
      'div',
      { class: 'form-actions' },
      walkButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '唯讀 WALK；輸出上限 30000 字元，子樹太大請縮小。'),
    ),
  );

  const toolButtons = [
    ['snmp_version', '版本'],
    ['snmp_help', '說明'],
  ].map(([name, label]) =>
    h('button', { class: 'btn btn-sm', type: 'button', dataset: { tool: name } }, label),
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
        h('h2', {}, 'net-snmp 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h('div', { class: 'card-body' }, h('p', { class: 'field-hint' }, '版本與說明不連線；其餘皆為唯讀查詢，不提供 snmpset。')),
    ),
    section('連線設定', connectionForm),
    section('單一 OID GET', getForm),
    section('子樹 WALK', walkForm),
    outputCard.element,
  );

  function section(title, body) {
    return h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, title)),
      body,
    );
  }

  function connectionInput() {
    const input = {
      host: hostInput.value.trim(),
      version: versionSelect.value,
      port: numberOr(portInput, 161),
      timeoutSec: numberOr(timeoutInput, 5),
    };
    const community = communityInput.value;
    if (community !== '') input.community = community;
    return input;
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        host: hostInput,
        community: communityInput,
        version: versionSelect,
        port: portInput,
        timeoutSec: timeoutInput,
        oid: getOidInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `SNMP 失敗：${code}`);
  }

  async function run(name, input, after) {
    setStatus('busy', `SNMP ${name}…`);
    const startedAt = performance.now();
    const buttons = [systemButton, getButton, walkButton, ...toolButtons];
    for (const button of buttons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      after?.(result);
      setStatus('idle', `SNMP：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => {
      void run(button.dataset.tool, {});
    });
  }

  connectionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('snmp_system_info', connectionInput());
  });

  getForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('snmp_get', { ...connectionInput(), oid: getOidInput.value.trim() });
  });

  walkForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('snmp_walk', { ...connectionInput(), oid: walkOidInput.value.trim() });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'snmp');
    },
  };
}
