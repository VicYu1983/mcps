/**
 * iperf3 面板：版本／說明、限時頻寬量測與本機 loopback 自我測試。
 *
 * 所有動作都透過 invokeCommand() 打到共用命令核心；表單只是 input 的可視化。
 * 量測會產生實際網路流量，只對有權測試的設備使用。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

function numberOr(input, fallback) {
  if (input.value.trim() === '') return fallback;
  const value = Number(input.value);
  return Number.isFinite(value) ? value : fallback;
}

export function createIperf3View({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '下面是 Agent 端 render() 收到的純文本；面板與 MCP 共用同一份命令處理器。',
  });

  const hostInput = h('input', {
    class: 'input',
    id: 'iperf3-host',
    placeholder: '例如 192.168.1.10',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const portInput = h('input', {
    class: 'input',
    id: 'iperf3-port',
    type: 'number',
    min: '1',
    max: '65535',
    value: '5201',
  });
  const durationInput = h('input', {
    class: 'input',
    id: 'iperf3-duration',
    type: 'number',
    min: '1',
    max: '30',
    value: '5',
  });
  const protocolSelect = h(
    'select',
    { class: 'input', id: 'iperf3-protocol' },
    h('option', { value: 'tcp' }, 'TCP（預設）'),
    h('option', { value: 'udp' }, 'UDP（jitter／遺失率）'),
  );
  const parallelInput = h('input', {
    class: 'input',
    id: 'iperf3-parallel',
    type: 'number',
    min: '1',
    max: '8',
    value: '1',
  });
  const bitrateInput = h('input', {
    class: 'input',
    id: 'iperf3-bitrate',
    type: 'number',
    min: '0',
    step: 'any',
    placeholder: '留空＝不限（UDP 建議填）',
  });
  const reverseInput = h('input', { type: 'checkbox', id: 'iperf3-reverse' });
  const clientButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '開始量測');

  const clientForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('目標主機', hostInput, '需已在目標上啟動 iperf3 -s'),
      field('Port', portInput, '1 – 65535，預設 5201'),
      field('量測秒數', durationInput, '1 – 30 秒，預設 5'),
      field('協定', protocolSelect, 'UDP 可觀察 jitter 與遺失率'),
      field('平行串流', parallelInput, '1 – 8，預設 1'),
      field('目標速率 (Mbps)', bitrateInput, 'TCP 留空為不限；上限 100000'),
      h(
        'div',
        { class: 'field' },
        h('label', {}, '方向'),
        h('label', { class: 'switch' }, reverseInput, h('span', {}, '反向（-R，由 server 送給 client）')),
      ),
    ),
    h(
      'div',
      { class: 'form-actions' },
      clientButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '會產生實際流量；請只對有權測試的設備使用。'),
    ),
  );

  const loopbackPortInput = h('input', {
    class: 'input',
    id: 'iperf3-loopback-port',
    type: 'number',
    min: '1024',
    max: '65535',
    value: '15201',
  });
  const loopbackDurationInput = h('input', {
    class: 'input',
    id: 'iperf3-loopback-duration',
    type: 'number',
    min: '1',
    max: '10',
    value: '2',
  });
  const loopbackButton = h('button', { class: 'btn', type: 'submit' }, '執行 loopback 自我測試');
  const loopbackForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('本機埠', loopbackPortInput, '1024 – 65535，預設 15201'),
      field('量測秒數', loopbackDurationInput, '1 – 10 秒，預設 2'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      loopbackButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '只起 127.0.0.1 暫時 server，測試完即結束，不連外。'),
    ),
  );

  const toolButtons = [
    ['iperf3_version', '版本'],
    ['iperf3_help', '說明'],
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
        h('h2', {}, 'iperf3 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h(
        'div',
        { class: 'card-body' },
        h('p', { class: 'field-hint' }, '版本與說明不連線；量測會對目標或本機 loopback 產生流量。'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '對目標主機量測')),
      clientForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '本機 loopback 自我測試')),
      loopbackForm,
    ),
    outputCard.element,
  );

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field === 'host') hostInput.setAttribute('aria-invalid', 'true');
    setStatus('error', `iperf3 失敗：${code}`);
  }

  async function run(name, input, busyLabel) {
    setStatus('busy', `iperf3 ${name}…`);
    const startedAt = performance.now();
    for (const button of [clientButton, loopbackButton, ...toolButtons]) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `iperf3：${result.summary ?? busyLabel}`, result.durationMs ? `${result.durationMs} ms` : '');
      return result;
    } catch (error) {
      reportError(error);
      return null;
    } finally {
      for (const button of [clientButton, loopbackButton, ...toolButtons]) button.disabled = false;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => {
      void run(button.dataset.tool, {}, button.textContent);
    });
  }

  clientForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    hostInput.removeAttribute('aria-invalid');
    const input = {
      host: hostInput.value.trim(),
      port: numberOr(portInput, 5201),
      durationSec: numberOr(durationInput, 5),
      protocol: protocolSelect.value,
      parallel: numberOr(parallelInput, 1),
      reverse: reverseInput.checked,
    };
    const bitrate = bitrateInput.value.trim();
    if (bitrate !== '') input.bitrateMbps = Number(bitrate);
    await run('iperf3_client_test', input, '量測完成');
  });

  loopbackForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    await run(
      'iperf3_loopback_test',
      {
        port: numberOr(loopbackPortInput, 15201),
        durationSec: numberOr(loopbackDurationInput, 2),
      },
      '自我測試完成',
    );
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'iperf3');
    },
  };
}
