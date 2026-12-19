/**
 * ffprobe 面板：版本／說明與唯讀串流探測。
 *
 * 只做探測；URL 中的密碼由命令核心遮罩後才回到面板。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

export function createFfprobeView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '摘要或原始 JSON 都是命令核心的 render() 輸出；URL 密碼已遮罩。',
  });

  const urlInput = h('input', {
    class: 'input',
    id: 'ffprobe-url',
    value: 'rtsp://admin:admin-12345@60.249.244.250:8554/1',
    placeholder: '例如 rtsp://192.168.1.10:554/stream1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const timeoutInput = h('input', {
    class: 'input',
    id: 'ffprobe-timeout',
    type: 'number',
    min: '1',
    max: '60',
    value: '10',
  });
  const transportSelect = h(
    'select',
    { class: 'input', id: 'ffprobe-transport' },
    h('option', { value: 'tcp' }, 'TCP（預設，較穩定）'),
    h('option', { value: 'udp' }, 'UDP（延遲較低）'),
  );
  const summaryButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '摘要探測');
  const rawButton = h('button', { class: 'btn', type: 'button' }, '原始 JSON');

  const probeForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field(
        '串流 URL 或本機檔案',
        urlInput,
        '只接受 rtsp／rtsps／http／https／file 或本機路徑；已預填台灣公開測試串流（高雄市環保局仁武廠），可自行替換。',
      ),
      field('逾時 (秒)', timeoutInput, '1 – 60，預設 10'),
      field('RTSP 傳輸', transportSelect, '只用於 rtsp:// 與 rtsps://'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      summaryButton,
      rawButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '密碼會在結果與錯誤訊息中遮罩；不對設備寫入或控制。'),
    ),
  );

  const toolButtons = [
    ['ffprobe_version', '版本'],
    ['ffprobe_help', '說明'],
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
        h('h2', {}, 'ffprobe 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h(
        'div',
        { class: 'card-body' },
        h('p', { class: 'field-hint' }, '版本與說明不連線；探測只建立一次唯讀連線讀取串流資訊。'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '唯讀探測')),
      probeForm,
    ),
    outputCard.element,
  );

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field === 'url') urlInput.setAttribute('aria-invalid', 'true');
    setStatus('error', `ffprobe 失敗：${code}`);
  }

  function buildInput() {
    const input = {
      url: urlInput.value.trim(),
      timeoutSec: Number(timeoutInput.value) || 10,
      rtspTransport: transportSelect.value,
    };
    return input;
  }

  async function run(name, input) {
    setStatus('busy', `ffprobe ${name}…`);
    const startedAt = performance.now();
    for (const button of [summaryButton, rawButton, ...toolButtons]) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `ffprobe：${result.formatName ?? result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of [summaryButton, rawButton, ...toolButtons]) button.disabled = false;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => {
      void run(button.dataset.tool, {});
    });
  }

  probeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    urlInput.removeAttribute('aria-invalid');
    await run('ffprobe_probe_stream', buildInput());
  });

  rawButton.addEventListener('click', async () => {
    urlInput.removeAttribute('aria-invalid');
    await run('ffprobe_probe_stream_json', buildInput());
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'ffprobe');
    },
  };
}
