/**
 * go2rtc 面板：版本／說明、唯讀 API 查詢與 streams 設定驗證。
 *
 * API 只允許 loopback／私有 IP；設定驗證只接受 rtsp/rtsps/onvif/http/https，
 * 暫時實例只綁 127.0.0.1 並在查完後關閉。密碼在結果中遮罩。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const DEFAULT_STREAMS = '{\n  "cam1": "rtsp://192.168.1.64:554/stream1"\n}';

export function createGo2rtcView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: 'URL 中的密碼已遮罩；驗證只會啟動暫時實例，不會拉流或控制攝影機。',
  });

  const baseUrlInput = h('input', {
    class: 'input',
    id: 'go2rtc-base-url',
    placeholder: 'http://127.0.0.1:1984',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  baseUrlInput.value = 'http://127.0.0.1:1984';
  const timeoutInput = h('input', {
    class: 'input',
    id: 'go2rtc-timeout',
    type: 'number',
    min: '3',
    max: '120',
    value: '15',
  });
  const infoButton = h('button', { class: 'btn btn-primary', type: 'submit' }, 'API 資訊');
  const streamsButton = h('button', { class: 'btn', type: 'button' }, '串流清單');
  const onvifButton = h('button', { class: 'btn', type: 'button' }, 'ONVIF 探索');

  const apiForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('go2rtc Base URL', baseUrlInput, '只接受 loopback／私有 IP，預設埠 1984'),
      field('逾時 (秒)', timeoutInput, '3 – 120，預設 15'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      infoButton,
      streamsButton,
      onvifButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, 'ONVIF 探索需在與攝影機同一區網的主機上執行。'),
    ),
  );

  const streamsInput = h('textarea', {
    class: 'input',
    id: 'go2rtc-streams',
    rows: '8',
    spellcheck: 'false',
  });
  streamsInput.value = DEFAULT_STREAMS;
  const validateButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '驗證設定');
  const validateForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field(
        'streams JSON',
        streamsInput,
        '名稱 → URL，1 – 64 筆；只接受 rtsp／rtsps／onvif／http／https，拒絕 exec／ffmpeg。',
      ),
    ),
    h(
      'div',
      { class: 'form-actions' },
      validateButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '用暫時 go2rtc 實例（只綁 127.0.0.1）驗證，查完即關閉。'),
    ),
  );

  const toolButtons = [
    ['go2rtc_version', '版本'],
    ['go2rtc_help', '說明'],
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
        h('h2', {}, 'go2rtc 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h('div', { class: 'card-body' }, h('p', { class: 'field-hint' }, '版本與說明不連線；其餘皆為唯讀查詢或暫時實例驗證。')),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '讀取已啟動的 go2rtc API')),
      apiForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '驗證 streams 設定')),
      validateForm,
    ),
    outputCard.element,
  );

  function apiInput() {
    const input = { timeoutSec: Number(timeoutInput.value) || 15 };
    const baseUrl = baseUrlInput.value.trim();
    if (baseUrl !== '') input.baseUrl = baseUrl;
    return input;
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        baseUrl: baseUrlInput,
        timeoutSec: timeoutInput,
        streams: streamsInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `go2rtc 失敗：${code}`);
  }

  async function run(name, input) {
    for (const node of [baseUrlInput, timeoutInput, streamsInput]) node.removeAttribute('aria-invalid');
    setStatus('busy', `go2rtc ${name}…`);
    const startedAt = performance.now();
    const buttons = [infoButton, streamsButton, onvifButton, validateButton, ...toolButtons];
    for (const button of buttons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `go2rtc：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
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

  apiForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('go2rtc_api_info', apiInput());
  });

  streamsButton.addEventListener('click', () => {
    void run('go2rtc_list_streams', apiInput());
  });

  onvifButton.addEventListener('click', () => {
    void run('go2rtc_onvif_discover', apiInput());
  });

  validateForm.addEventListener('submit', (event) => {
    event.preventDefault();
    let streams;
    try {
      streams = JSON.parse(streamsInput.value);
    } catch (error) {
      streamsInput.setAttribute('aria-invalid', 'true');
      toast(`streams 不是合法 JSON：${error.message}`, 'error');
      return;
    }
    void run('go2rtc_validate_config', {
      streams,
      timeoutSec: Number(timeoutInput.value) || 15,
    });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'go2rtc');
    },
  };
}
