import { invokeCommand } from './api.js'
import { h, clear } from './dom.js'
export function createDiagnosticView({setStatus,catalog}) {
 const tools=catalog.filter(c=>c.annotations?.readOnlyHint===true)
 const select=h('select',{class:'input',id:'diag-tool'},tools.map(c=>h('option',{value:c.name},c.title+' · '+c.name)))
 const description=h('p',{class:'field-hint'})
 const schema=h('pre',{class:'field-hint',style:{whiteSpace:'pre-wrap'}})
 const params=h('textarea',{class:'input',id:'diag-input',rows:'11',spellcheck:'false',style:{width:'100%',fontFamily:'monospace'}})
 const output=h('pre',{role:'status',style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:'600px',overflow:'auto'}})
 const run=h('button',{class:'btn btn-primary',type:'submit'},'執行選擇的唯讀工具')
 let mounted=true
 function template(p){if(p.default!==undefined)return p.default;if(p.enum?.length)return p.enum[0];if(p.type==='string')return '';if(p.type==='number'||p.type==='integer')return p.minimum??1;if(p.type==='boolean')return false;if(p.type==='array')return [];return {}}
 function choose(){const c=tools.find(t=>t.name===select.value);if(!c)return;description.textContent=c.description;const s=c.input??{},props=s.properties??{},required=s.required??[];const form={};for(const [k,v] of Object.entries(props)){if(required.includes(k)||v.default!==undefined)form[k]=template(v)}
  params.value=JSON.stringify(form,null,2);schema.textContent=Object.entries(props).map(([k,v])=>k+(required.includes(k)?'（必填）':'（選填）')+': '+(v.description??v.type??'JSON')+(v.enum?' ['+v.enum.join(', ')+']':'')).join('\n')||'此工具不需要參數。';output.textContent='尚未執行。';}
 select.addEventListener('change',choose)
 const f=h('form',{class:'card-body'},h('div',{class:'field'},h('label',{for:'diag-tool'},'診斷工具'),select),description,
  h('div',{class:'field'},h('label',{for:'diag-input'},'參數 JSON（依欄位說明填寫）'),params,h('span',{class:'field-hint'},'只在你按下執行時才查詢。勿貼入密碼；案場設備需經授權。')),h('details',{},h('summary',{},'欄位說明'),schema),run)
 f.addEventListener('submit',async ev=>{ev.preventDefault();let input;try{input=JSON.parse(params.value);if(!input||Array.isArray(input)||typeof input!=='object')throw Error()}catch{output.textContent='請輸入合法的 JSON 物件。';return}
  run.disabled=true;select.disabled=true;setStatus('busy','執行診斷…');output.textContent='處理中…'
  try{const r=await invokeCommand(select.value,input);if(!mounted)return;output.textContent=JSON.stringify(r.result,null,2);setStatus('idle','診斷完成')}
  catch(e){if(!mounted)return;output.textContent='診斷未完成：'+String(e.message??e);setStatus('error','診斷未完成')}
  finally{run.disabled=false;select.disabled=false}
 })
 const element=h('div',{},h('section',{class:'card'},h('div',{class:'card-head'},h('h2',{},'診斷工具')),f),h('section',{class:'card'},h('div',{class:'card-head'},h('h2',{},'唯讀結果')),h('div',{class:'card-body'},output)))
 choose()
 return {element,unmount(){mounted=false}}
}
