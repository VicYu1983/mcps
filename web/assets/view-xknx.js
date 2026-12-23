/**
 * xknx 面板：版本／說明、KNX/IP 閘道掃描、群組唯讀讀取、離線 DPT 解碼與位址解析。
 *
 * 模組刻意只讀：不提供 group write 或 monitor；group read 只送讀取請求。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

export function createXknxView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '輸出上限 30000 字元；模組只讀，不提供群組寫入或 monitor。',
  });

  const helpSelect = h(
    'select',
    { class: 'input', id: 'xknx-help-subcommand' },
    h('option', { value: '' }, '主指令'),
    h('option', { value: 'group' }, 'group'),
    h('option', { value: 'group read' }, 'group read'),
    h('option', { value: 'scan' }, 'scan'),
  );
  const helpButton = h('button', { class: 'btn btn-sm', type: 'button' }, '說明');

  const scanTimeoutInput = h('input', {
    class: 'input',
    id: 'xknx-scan-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: '5',
  });
  const localIpInput = h('input', {
    class: 'input',
    id: 'xknx-local-ip',
    placeholder: '選填：本機私有 IP',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const scanButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '掃描閘道');
  const scanForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('掃描秒數', scanTimeoutInput, '1 – 30，預設 5；UDP multicast 探索'),
      field('本機 IP', localIpInput, '選填；只接受私有 IP，不可帶埠號'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      scanButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '需在與閘道同一區網的主機上執行。'),
    ),
  );

  const gatewayInput = h('input', {
    class: 'input',
    id: 'xknx-gateway',
    placeholder: '例如 192.168.1.10:3671',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const groupAddressInput = h('input', {
    class: 'input',
    id: 'xknx-group-address',
    placeholder: '例如 1/2/3',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const valueTypeInput = h('input', {
    class: 'input',
    id: 'xknx-value-type',
    placeholder: '選填：9.001 或 temperature',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const readTimeoutInput = h('input', {
    class: 'input',
    id: 'xknx-read-timeout',
    type: 'number',
    min: '3',
    max: '120',
    value: '15',
  });
  const readButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '讀取群組位址');
  const readForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('閘道 IP', gatewayInput, '私有 IP，選填埠號（預設 3671）'),
      field('群組位址', groupAddressInput, '主 0-31／中 0-7／子 0-255，例如 1/2/3'),
      field('DPT 型別', valueTypeInput, '選填，例如 temperature、percent、switch 或 9.001'),
      field('逾時 (秒)', readTimeoutInput, '3 – 120，預設 15'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      readButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '只送讀取請求，不會寫入或控制 KNX 設備。'),
    ),
  );

  const decodeTypeInput = h('input', {
    class: 'input',
    id: 'xknx-decode-type',
    placeholder: '例如 9.001',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const decodeHexInput = h('input', {
    class: 'input',
    id: 'xknx-decode-hex',
    placeholder: '例如 0C1A',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const decodeButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '解碼 DPT');
  const decodeForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('DPT 型別', decodeTypeInput, '例如 9.001、temperature、5.001、1.001'),
      field('Hex 位元組', decodeHexInput, '最多 32 位元組；可含空白／冒號／逗號／連字號'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      decodeButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '離線解碼，不連任何設備。'),
    ),
  );

  const kindSelect = h(
    'select',
    { class: 'input', id: 'xknx-parse-kind' },
    h('option', { value: 'group' }, 'group（群組位址 1/2/3）'),
    h('option', { value: 'individual' }, 'individual（個體位址 1.1.5）'),
  );
  const parseAddressInput = h('input', {
    class: 'input',
    id: 'xknx-parse-address',
    placeholder: '例如 1/2/3',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const parseButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '解析位址');
  const parseForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('位址種類', kindSelect, '群組位址或個體位址'),
      field('位址', parseAddressInput, '群組 1/2/3（主 0-31／中 0-7／子 0-255）；個體 1.1.5（區域 0-15／線路 0-15／設備 0-255）'),
    ),
    h('div', { class: 'form-actions' }, parseButton),
  );

  const versionButton = h('button', { class: 'btn btn-sm', type: 'button' }, '版本');

  const root = h(
    'div',
    { class: 'view' },
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'card-head' },
        h('h2', {}, 'xknx 工具'),
        h('span', { class: 'card-head-spacer' }),
        helpSelect,
        helpButton,
        versionButton,
      ),
      h('div', { class: 'card-body' }, h('p', { class: 'field-hint' }, '版本與說明不連線；所有工具皆為唯讀或離線計算。')),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '掃描 KNX/IP 閘道')),
      scanForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '唯讀群組位址')),
      readForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '離線解碼 DPT')),
      decodeForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '離線解析位址')),
      parseForm,
    ),
    outputCard.element,
  );

  const allButtons = [versionButton, helpButton, scanButton, readButton, decodeButton, parseButton];
  const invalidatable = [
    helpSelect,
    scanTimeoutInput,
    localIpInput,
    gatewayInput,
    groupAddressInput,
    valueTypeInput,
    readTimeoutInput,
    decodeTypeInput,
    decodeHexInput,
    kindSelect,
    parseAddressInput,
  ];

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        subcommand: helpSelect,
        localIp: localIpInput,
        gateway: gatewayInput,
        groupAddress: groupAddressInput,
        valueType: valueTypeInput,
        timeoutSec: readTimeoutInput,
        hexBytes: decodeHexInput,
        address: parseAddressInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `xknx 失敗：${code}`);
  }

  async function run(name, input) {
    for (const node of invalidatable) node.removeAttribute('aria-invalid');
    setStatus('busy', `xknx ${name}…`);
    const startedAt = performance.now();
    for (const button of allButtons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `xknx：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of allButtons) button.disabled = false;
    }
  }

  versionButton.addEventListener('click', () => void run('xknx_version', {}));
  helpButton.addEventListener('click', () => void run('xknx_help', { subcommand: helpSelect.value }));

  scanForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = { timeoutSec: Number(scanTimeoutInput.value) || 5 };
    const localIp = localIpInput.value.trim();
    if (localIp !== '') input.localIp = localIp;
    void run('xknx_scan_gateways', input);
  });

  readForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = {
      gateway: gatewayInput.value.trim(),
      groupAddress: groupAddressInput.value.trim(),
      timeoutSec: Number(readTimeoutInput.value) || 15,
    };
    const valueType = valueTypeInput.value.trim();
    if (valueType !== '') input.valueType = valueType;
    void run('xknx_group_read', input);
  });

  decodeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('xknx_decode_dpt', {
      valueType: decodeTypeInput.value.trim(),
      hexBytes: decodeHexInput.value.trim(),
    });
  });

  parseForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('xknx_parse_address', {
      kind: kindSelect.value,
      address: parseAddressInput.value.trim(),
    });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'xknx');
    },
  };
}
